//! Typed OpenShell SDK lifecycle owner.

use std::collections::HashMap;
use std::fs;
use std::io::{self, Read, Write};
use std::net::TcpStream;
use std::os::fd::{AsRawFd, OwnedFd};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
#[cfg(test)]
use std::time::Instant;

use http_body_util::BodyExt;
use hyper_util::rt::TokioIo;
use openshell_sdk::raw::proto::{
    CreateSandboxRequest, CreateSshSessionRequest, ExecSandboxEvent, ExecSandboxInput,
    ExecSandboxRequest, GpuResourceRequirements, ResourceRequirements, RevokeSshSessionRequest,
    SandboxPolicy, SandboxSpec as RawSandboxSpec, SandboxTemplate, TcpForwardFrame, TcpForwardInit,
    TcpRelayTarget, exec_sandbox_event, exec_sandbox_input, tcp_forward_frame, tcp_forward_init,
    workspace_selector,
};
use openshell_sdk::{
    DeleteOptions, DeletionOutcome, EdgeAuthInterceptor, ListOptions, OpenShellClient,
    SandboxPhase, SandboxRef, SandboxSpec, ServiceStatus,
};
use prost_types::{ListValue, Struct, Value as ProstValue, value::Kind};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio_stream::wrappers::ReceiverStream;
use tokio_stream::{Stream, StreamExt};
use tonic::codegen::Body as _;
use tonic::transport::{Certificate, Channel, ClientTlsConfig, Endpoint, Identity};
use tower::{Service, ServiceExt, service_fn};

use crate::environment_provider::{AbsenceProof, Absent, EnvironmentProvider, ProviderInventory};
#[cfg(test)]
use crate::environment_provider::{KeepAbsent, KeepPresent, LifecycleEffectError, Present};
use crate::epoch_coordinator::{
    CreateCertaintyLossPoint, EpochFault, MemberFailureSubject, WatchedTask,
    record_task_abort, record_task_return,
};
use crate::exec_ctx::{ExecCtx, ExecDeadline};
#[cfg(test)]
use crate::exec_ctx::{EpochCancelToken, OwnerBudget, SystemClock};
#[cfg(test)]
use crate::epoch_coordinator::CreateUncertainty;
use crate::nanocore_session::OuterRouteProjection;
use crate::openshell_address::{AddressError, BoundAddress, GATEWAY_WORKSPACE, IncarnationRow, ProviderScope};
use crate::openshell_release;
use crate::persistent_volume::{PERSISTENT_VOLUME_ROOT, StorageMount};
#[cfg(test)]
use crate::sandbox_bridge::BRIDGE_REESTABLISH_HARD_BOUND;
use crate::sandbox_bridge::{
    FORWARD_FRAME_CHANNEL_CAPACITY, OpenSandboxBridge,
    SANDBOX_INTEGRATION_TARGET, TcpForwardByteStream, serve_sandbox_http2,
};

/// Maximum bytes in one file-transfer input chunk or output event.
const FILE_EFFECT_CHUNK_BYTES: usize = 64 * 1024;

/// Maximum aggregate bytes moved by one V1 file effect.
const FILE_EFFECT_MAX_BYTES: usize = crate::file_transfer::FILE_BYTES as usize + 1;

/// Exact value-free worker-entry evidence accepted before bridge establishment.
const WORKER_ENTRY_MARKER: &[u8] = b"OPENKIT_WORKER_SHIM_ENTRY_V1\n";

/// Fixed first delay for typed Sandbox Ready observations.
const READY_POLL_INITIAL_DELAY: Duration = Duration::from_millis(250);

/// Fixed maximum delay between typed Sandbox Ready observations.
#[cfg(test)]
const READY_POLL_MAX_DELAY: Duration = Duration::from_secs(2);

/// Fixed Sandbox Ready deadline retained from the pinned SDK behavior.
#[cfg(test)]
const READY_POLL_TIMEOUT: Duration = Duration::from_secs(120);

/// Bounded internal result of classifying one typed Ready observation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg(test)]
enum ReadinessFailure {
    /// The observation lost certainty at one closed point.
    Uncertain(CreateCertaintyLossPoint),
    /// An observed identity differed from the accepted create identity.
    IdentityMismatch,
}

/// Classifies one typed Ready observation without retaining SDK diagnostics.
#[cfg(test)]
#[cfg(test)]
fn classify_ready_observation(
    observation: Result<(SandboxPhase, &str, &str), ()>,
    accepted_id: &str,
    accepted_name: &str,
    deadline_reached: bool,
) -> Result<bool, ReadinessFailure> {
    let (phase, observed_id, observed_name) = observation.map_err(|()| {
        ReadinessFailure::Uncertain(CreateCertaintyLossPoint::ReadyObservationUnproved)
    })?;
    if observed_id != accepted_id || observed_name != accepted_name {
        return Err(ReadinessFailure::IdentityMismatch);
    }
    match phase {
        SandboxPhase::Ready => Ok(true),
        SandboxPhase::Error => Err(ReadinessFailure::Uncertain(
            CreateCertaintyLossPoint::ReadyErrorPhase,
        )),
        _ if deadline_reached => Err(ReadinessFailure::Uncertain(
            CreateCertaintyLossPoint::ReadyTimeout,
        )),
        _ => Ok(false),
    }
}

/// Builds the sole NanoHost-generated Docker bind envelope for retained volumes.
#[cfg(test)]
pub(crate) fn storage_driver_config(mounts: &[StorageMount]) -> Result<Option<Struct>, EpochFault> {
    storage_driver_config_for_projection(mounts, None)
}

fn storage_driver_config_for_projection(
    mounts: &[StorageMount],
    projection: Option<&Path>,
) -> Result<Option<Struct>, EpochFault> {
    if mounts.is_empty() {
        return Ok(None);
    }
    let mut targets = std::collections::BTreeSet::new();
    let values = mounts
        .iter()
        .enumerate()
        .map(|(index, mount)| {
            let source = mount
                .source
                .to_str()
                .filter(|source| {
                    !source.chars().any(char::is_control)
                        && match &mount.credential {
                            None => mount.source.starts_with(PERSISTENT_VOLUME_ROOT),
                            Some(credential) => {
                                credential.source().is_ok_and(|path| path == mount.source)
                                    && credential.target() == mount.target
                            }
                        }
                })
                .ok_or(EpochFault::IdentityMismatch)?;
            let projected = projection.map(|root| root.join(index.to_string()));
            let source = match projected.as_deref() {
                Some(path) => path.to_str().ok_or(EpochFault::IdentityMismatch)?,
                None => source,
            };
            if !mount.target.starts_with('/')
                || mount.target.chars().any(char::is_control)
                || !targets.insert(mount.target.as_str())
            {
                return Err(EpochFault::IdentityMismatch);
            }
            Ok(ProstValue {
                kind: Some(Kind::StructValue(Struct {
                    fields: [
                        ("type".to_string(), prost_string("bind")),
                        ("source".to_string(), prost_string(source)),
                        ("target".to_string(), prost_string(&mount.target)),
                        (
                            "read_only".to_string(),
                            ProstValue {
                                kind: Some(Kind::BoolValue(mount.credential.is_some())),
                            },
                        ),
                        ("selinux_label".to_string(), prost_string("private")),
                    ]
                    .into_iter()
                    .collect(),
                })),
            })
        })
        .collect::<Result<Vec<_>, EpochFault>>()?;
    let docker = Struct {
        fields: [(
            "mounts".to_string(),
            ProstValue {
                kind: Some(Kind::ListValue(ListValue { values })),
            },
        )]
        .into_iter()
        .collect(),
    };
    Ok(Some(Struct {
        fields: [(
            "docker".to_string(),
            ProstValue {
                kind: Some(Kind::StructValue(docker)),
            },
        )]
        .into_iter()
        .collect(),
    }))
}

fn prost_string(value: &str) -> ProstValue {
    ProstValue {
        kind: Some(Kind::StringValue(value.to_string())),
    }
}

/// Linux `CLONE_NEWNET` flag used by the Gateway connector thread.
const CLONE_NEWNET: i32 = 0x4000_0000;

#[cfg(target_os = "linux")]
unsafe extern "C" {
    #[link_name = "setns"]
    fn linux_setns(fd: i32, namespace_type: i32) -> i32;
}

/// Calls Linux `setns`, or fails closed on unsupported build hosts.
unsafe fn setns(fd: i32, namespace_type: i32) -> i32 {
    #[cfg(target_os = "linux")]
    {
        // SAFETY: the caller owns the retained descriptor and namespace type.
        unsafe { linux_setns(fd, namespace_type) }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (fd, namespace_type);
        -1
    }
}

/// The compiled stock OpenShell SDK client used for typed lifecycle calls.
#[cfg_attr(not(test), allow(dead_code))]
pub type CompiledOpenShellClient = OpenShellClient;

/// Marks the stock SDK client as NanoHost's typed lifecycle client boundary.
#[cfg_attr(not(test), allow(dead_code))]
pub trait TypedOpenShellLifecycleClient {}

/// Selects the stock SDK client as the typed NanoHost lifecycle client.
impl TypedOpenShellLifecycleClient for OpenShellClient {}

/// Closed OpenShell lifecycle effects admitted from the authoritative session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(test), allow(dead_code))]
pub enum LifecycleEffectKind {
    /// Creates one already-authorized sandbox.
    CreateSandbox,
    /// Deletes one already-authorized sandbox.
    DeleteSandbox,
    /// Opens the fixed Sandbox Integration bridge.
    OpenBridge,
    /// Closes the current Sandbox Integration bridge.
    CloseBridge,
}

#[cfg_attr(not(test), allow(dead_code))]
impl LifecycleEffectKind {
    /// Parses the exact lifecycle effect vocabulary.
    ///
    /// # Errors
    ///
    /// Rejects shell, proxy, arbitrary OpenShell, and every unknown operation.
    pub fn parse(value: &str) -> Result<Self, &'static str> {
        match value {
            "sandbox.create" => Ok(Self::CreateSandbox),
            "sandbox.delete" => Ok(Self::DeleteSandbox),
            "bridge.open" => Ok(Self::OpenBridge),
            "bridge.close" => Ok(Self::CloseBridge),
            _ => Err("lifecycle effect rejected"),
        }
    }
}

/// Exact request, operation authority, and sandbox identity for one lifecycle effect.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(test), allow(dead_code))]
pub struct LifecycleEffectRequest {
    request_id: String,
    authority_id: String,
    sandbox_id: String,
    kind: LifecycleEffectKind,
}

#[cfg_attr(not(test), allow(dead_code))]
impl LifecycleEffectRequest {
    /// Creates one lifecycle request for later fail-closed validation.
    pub fn new(
        request_id: &str,
        authority_id: &str,
        sandbox_id: &str,
        kind: LifecycleEffectKind,
    ) -> Self {
        Self {
            request_id: request_id.to_string(),
            authority_id: authority_id.to_string(),
            sandbox_id: sandbox_id.to_string(),
            kind,
        }
    }

    /// Validates the non-empty identity tuple carried by this request.
    ///
    /// # Errors
    ///
    /// Rejects empty or control-bearing request, authority, and sandbox identities.
    pub fn validate(&self) -> Result<(), &'static str> {
        if [&self.request_id, &self.authority_id, &self.sandbox_id]
            .iter()
            .any(|value| value.is_empty() || value.contains(['\r', '\n', '\0']))
        {
            return Err("lifecycle effect identity rejected");
        }
        Ok(())
    }

    /// Verifies that one result belongs to the exact request and sandbox.
    ///
    /// # Errors
    ///
    /// Rejects malformed input or a request/sandbox identity mismatch.
    pub fn validate_result_identity(
        &self,
        request_id: &str,
        sandbox_id: &str,
    ) -> Result<(), &'static str> {
        self.validate()?;
        if self.request_id != request_id || self.sandbox_id != sandbox_id {
            return Err("lifecycle result identity mismatch");
        }
        Ok(())
    }

    /// Returns the exact request identity.
    pub fn request_id(&self) -> &str {
        &self.request_id
    }

    /// Returns the original attempt lineage admitted for this request.
    pub(crate) fn attempt_lineage(&self) -> &str {
        &self.authority_id
    }

    /// Returns the exact sandbox identity.
    pub fn sandbox_id(&self) -> &str {
        &self.sandbox_id
    }

    /// Returns the closed lifecycle operation selected by the fixed request path.
    pub fn kind(&self) -> LifecycleEffectKind {
        self.kind
    }
}

/// Direct result of one existing OpenShell lifecycle owner.
#[allow(dead_code)]
pub enum LifecycleEffectResult {
    /// Failed creation after exact native Sandbox absence; coordinator cleanup is still required.
    SandboxCreateFailed,
    /// Exact created sandbox identity returned by OpenShell.
    SandboxCreated(Box<SandboxRef>),
    /// Exact Gateway deletion read-back. Physical proof is still pending.
    SandboxDeleteObserved,
    /// Live fixed-target bridge and independent worker response monitor.
    BridgeOpened {
        /// Bridge retained for nested HTTP/2 serving.
        bridge: OpenSandboxBridge,
        /// Bootstrap response monitor retained through worker execution.
        exec_monitor: WorkerBootstrapMonitor,
    },
    /// Definite bridge close and authorization revocation.
    BridgeClosed,
}

/// Clean terminal output from one fixed raw interactive sandbox command.
pub struct ExecSandboxInteractiveResult {
    /// Bounded stdout bytes emitted before the terminal event.
    pub stdout_bytes: usize,
    /// The single proved helper exit status.
    pub exit_status: i32,
}

/// Exact static input for the fixed Harness-bootstrap Start.
pub struct WorkerBootstrapRequest {
    /// Current ready sandbox identity.
    pub sandbox_id: String,
    /// Current request lineage value.
    pub request_id: String,
    /// Static non-secret Harness binding retained only by NanoHost bridge context.
    pub sandbox_integration_binding_ref: String,
    /// Exact Sandbox binding kept with the live bridge, outside the Sandbox.
    pub sandbox_binding_ref: String,
}

impl WorkerBootstrapRequest {
    /// Validates the closed static bootstrap lineage.
    ///
    /// # Errors
    ///
    /// Rejects missing, oversized, or control-bearing bootstrap lineage.
    pub(crate) fn validate(&self) -> Result<(), EpochFault> {
        let lineage_valid = [
            &self.sandbox_id,
            &self.request_id,
            &self.sandbox_integration_binding_ref,
        ]
        .iter()
        .all(|value| {
            !value.is_empty()
                && value.len() <= 512
                && !value.contains(['\r', '\n', '\0'])
                && !value.chars().any(char::is_control)
        });
        if !lineage_valid
            || !crate::nanocore_session::valid_sandbox_bridge_binding(&self.sandbox_binding_ref)
        {
            return Err(EpochFault::IdentityMismatch);
        }
        Ok(())
    }
}

/// Retained independent response task for the fixed worker bootstrap.
pub struct WorkerBootstrapMonitor {
    response: WatchedTask<Result<WorkerBootstrapCompletion, EpochFault>>,
    bridge_route: Option<WatchedTask<Result<(), h2::Error>>>,
}

/// Existing response/route completion proofs with shared joins used only for diagnostics.
pub(crate) type HarnessTaskHandles = (
    WatchedTask<Result<WorkerBootstrapCompletion, EpochFault>>,
    WatchedTask<Result<(), h2::Error>>,
);

impl WorkerBootstrapMonitor {
    /// Returns whether the independent response stream remains live.
    pub fn is_live(&self) -> bool {
        !self.response.is_finished()
    }

    /// Shares completion proofs and diagnostic join ownership with the existing monitor.
    #[cfg(test)]
    pub(crate) fn task_handles(&self) -> Option<HarnessTaskHandles> {
        Some((self.response.clone(), self.bridge_route.clone()?))
    }

    /// Stops the process-local response task after exact Sandbox absence fenced its worker.
    pub fn discard_after_sandbox_deletion(self) {
        record_task_abort(MemberFailureSubject::HarnessResponse);
        self.response.abort();
    }
}

/// Exact local terminal facts produced by one clean bootstrap response monitor.
#[cfg_attr(not(test), allow(dead_code))]
pub struct WorkerBootstrapCompletion {
    /// True only after exactly one correlated Exit event.
    pub monitor_exit: bool,
    /// True only when the response ended cleanly after that Exit.
    pub clean_response: bool,
    /// Native shim exit status carried by the single Exit event.
    pub exit_status: i32,
}

/// Owns one supported-release SDK connection and its fail-stop lifecycle mapping.
#[derive(Clone)]
pub struct NanoHostOpenShellClient {
    endpoint: String,
    auth_path: PathBuf,
    network_namespace: Option<Arc<OwnedFd>>,
    client: Option<Arc<OpenShellClient>>,
    #[cfg(test)]
    ready_timeout: Duration,
    #[cfg(test)]
    fixture_accepted_create: Option<mpsc::UnboundedSender<(String, String)>>,
    #[cfg(test)]
    fixture_create_dispatch: Option<mpsc::UnboundedSender<String>>,
}

#[allow(dead_code)]
/// Aborts the route task when the opening future is dropped before the bridge takes it.
struct AbortOnDropJoin<T> {
    handle: Option<JoinHandle<T>>,
}

impl<T> AbortOnDropJoin<T> {
    fn new(handle: JoinHandle<T>) -> Self {
        Self {
            handle: Some(handle),
        }
    }

    fn is_finished(&self) -> bool {
        self.handle.as_ref().is_some_and(JoinHandle::is_finished)
    }

    fn abort(&mut self) {
        if let Some(handle) = &self.handle {
            handle.abort();
        }
    }

    fn disarm(mut self) -> JoinHandle<T> {
        self.handle.take().expect("route task")
    }
}

impl<T> Drop for AbortOnDropJoin<T> {
    fn drop(&mut self) {
        if let Some(handle) = self.handle.take() {
            handle.abort();
        }
    }
}

impl<T> std::future::Future for AbortOnDropJoin<T> {
    type Output = Result<T, tokio::task::JoinError>;

    fn poll(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Self::Output> {
        let handle = self.get_mut().handle.as_mut().expect("route task");
        std::pin::Pin::new(handle).poll(cx)
    }
}

/// Reads the connected Gateway's health and returns only its observed release identity.
pub(crate) async fn observed_release_identity(
    client: &OpenShellClient,
) -> Result<String, EpochFault> {
    let health = client
        .health()
        .await
        .map_err(|_| EpochFault::PartialStart)?;
    if Some(health.version.as_str()) != openshell_release::version().as_deref() {
        return Err(EpochFault::IdentityMismatch);
    }
    if health.status != ServiceStatus::Healthy {
        return Err(EpochFault::PartialStart);
    }
    Ok(health.version)
}

/// Reads the connected Gateway's health bounded by `ExecCtx` (D5).
#[allow(dead_code)]
pub(crate) async fn observed_release_identity_with_ctx(
    client: &OpenShellClient,
    ctx: &ExecCtx,
) -> Result<String, EpochFault> {
    ctx.run_cancellable(observed_release_identity(client))
        .await
        .map_err(|_| EpochFault::PartialStart)?
}

/// Classification of static provider activation failure at the delivery point (H-P4 / H-P5).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum StaticProviderActivationError {
    /// Read-only preflight refused or aborted BEFORE any Gateway provider write RPC was sent.
    PreWriteRefused(crate::openshell_provider::ProviderRefusal),
    /// Failed or aborted AT OR AFTER the first Gateway provider write RPC (`ImportProviderProfiles`,
    /// `CreateProvider`, `AttachSandboxProvider`, or post-write confirmation).
    PostWriteUnproved(crate::openshell_provider::ProviderRefusal),
}

impl NanoHostOpenShellClient {
    /// Returns the Gateway endpoint already bound to this Epoch's SDK.
    pub(crate) fn endpoint(&self) -> &str {
        &self.endpoint
    }

    /// Describes the epoch-local Gateway connection before it becomes ready.
    pub fn new(endpoint: String, auth_path: PathBuf) -> Self {
        Self {
            endpoint,
            auth_path,
            network_namespace: None,
            client: None,
            #[cfg(test)]
            ready_timeout: READY_POLL_TIMEOUT,
            #[cfg(test)]
            fixture_accepted_create: None,
            #[cfg(test)]
            fixture_create_dispatch: None,
        }
    }

    /// Binds the sole retained Runtime Epoch network namespace before connect.
    ///
    /// # Errors
    ///
    /// Returns an identity fault if a namespace was already bound.
    pub fn bind_network_namespace(
        &mut self,
        namespace_descriptor: Arc<OwnedFd>,
    ) -> Result<(), EpochFault> {
        if self
            .network_namespace
            .replace(namespace_descriptor)
            .is_some()
        {
            return Err(EpochFault::IdentityMismatch);
        }
        Ok(())
    }

    /// Connects the stock SDK through the epoch-local generated CA bounded by `ExecCtx` (D5).
    ///
    /// # Errors
    ///
    /// Returns [`EpochFault::PartialStart`] when the CA, channel, or `ExecCtx` fails.
    #[allow(dead_code)]
    pub(crate) async fn connect_with_ctx(&mut self, ctx: &ExecCtx) -> Result<(), EpochFault> {
        self.connect_with_deadline(Some(ctx.as_deadline())).await
    }

    /// Connects the stock SDK through the epoch-local generated CA.
    ///
    /// # Errors
    ///
    /// Returns [`EpochFault::PartialStart`] when the CA or channel is unavailable.
    pub async fn connect(&mut self) -> Result<(), EpochFault> {
        self.connect_with_deadline(None).await
    }

    async fn connect_with_deadline(
        &mut self,
        deadline: Option<&ExecDeadline>,
    ) -> Result<(), EpochFault> {
        if let Some(deadline) = deadline {
            deadline.check().map_err(|_| EpochFault::PartialStart)?;
        }
        let namespace_descriptor = Arc::clone(
            self.network_namespace
                .as_ref()
                .ok_or(EpochFault::PartialStart)?,
        );
        let ca = fs::read(self.auth_path.join("ca.crt")).map_err(|_| EpochFault::PartialStart)?;
        let cert = fs::read(self.auth_path.join("client/tls.crt"))
            .map_err(|_| EpochFault::PartialStart)?;
        let key = fs::read(self.auth_path.join("client/tls.key"))
            .map_err(|_| EpochFault::PartialStart)?;
        let tls = ClientTlsConfig::new()
            .domain_name("127.0.0.1")
            .ca_certificate(Certificate::from_pem(ca))
            .identity(Identity::from_pem(cert, key));
        // D5: no client-local connect or request timeout on the shared channel;
        // every RPC derives its bound solely from the caller's `ExecCtx`.
        let endpoint = Endpoint::from_shared(self.endpoint.clone())
            .map_err(|_| EpochFault::PartialStart)?
            .tls_config(tls)
            .map_err(|_| EpochFault::PartialStart)?;
        let connector = service_fn(move |uri: http::Uri| {
            let namespace_descriptor = Arc::clone(&namespace_descriptor);
            async move {
                let host = uri
                    .host()
                    .filter(|host| *host == "127.0.0.1")
                    .ok_or_else(|| io::Error::other("Gateway connector host rejected"))?
                    .to_string();
                let port = uri
                    .port_u16()
                    .filter(|port| *port == 17670)
                    .ok_or_else(|| io::Error::other("Gateway connector port rejected"))?;
                let worker = crate::attempt_runtime::spawn_epoch_thread(
                    "gateway-netns-connect",
                    move || {
                        // SAFETY: this dedicated connector thread changes only its
                        // own namespace and terminates after producing one socket.
                        if unsafe { setns(namespace_descriptor.as_raw_fd(), CLONE_NEWNET) } != 0 {
                            return Err(io::Error::last_os_error());
                        }
                        let stream = TcpStream::connect((host.as_str(), port))?;
                        stream.set_nonblocking(true)?;
                        Ok(stream)
                    },
                )?;
                let stream = worker
                    .join()
                    .map_err(|_| io::Error::other("Gateway connector thread panicked"))??;
                tokio::net::TcpStream::from_std(stream).map(TokioIo::new)
            }
        });
        let channel: Channel = {
            let connect_fut = endpoint.connect_with_connector(connector);
            if let Some(deadline) = deadline {
                deadline
                    .run_cancellable(connect_fut)
                    .await
                    .map_err(|_| EpochFault::PartialStart)?
                    .map_err(|_| EpochFault::PartialStart)?
            } else {
                connect_fut.await.map_err(|_| EpochFault::PartialStart)?
            }
        };
        self.client = Some(Arc::new(OpenShellClient::from_parts(
            channel,
            EdgeAuthInterceptor::noop(),
        )));
        Ok(())
    }

    /// Proves the connected Gateway is healthy and matches the supported release, bounded by `ExecCtx` (D5).
    #[allow(dead_code)]
    pub(crate) async fn health_with_ctx(&self, ctx: &ExecCtx) -> Result<(), EpochFault> {
        observed_release_identity_with_ctx(self.connected()?, ctx)
            .await
            .map(|_| ())
    }

    /// Proves the connected Gateway is healthy and matches the supported release.
    ///
    /// # Errors
    ///
    /// Returns an epoch-invalidating fault for unavailable or mismatched identity.
    pub async fn health(&self) -> Result<(), EpochFault> {
        observed_release_identity(self.connected()?)
            .await
            .map(|_| ())
    }

    /// Realizes one admitted static Provider under `ExecCtx` (D5, H-P4, H-P5), separating
    /// read-only preflight refusals (`PreWriteRefused`) from post-write uncertainty (`PostWriteUnproved`).
    pub(crate) async fn activate_static_provider_with_ctx(
        &self,
        ctx: &ExecCtx,
        sandbox: &SandboxRef,
        prior: &[crate::openshell_provider_delivery::StaticProviderBinding],
        binding: &crate::openshell_provider_delivery::StaticProviderBinding,
        material: &crate::staging::RevocableView,
    ) -> Result<serde_json::Value, StaticProviderActivationError> {
        let write_started = AtomicBool::new(false);
        match ctx
            .run_cancellable(self.activate_static_provider_inner(
                Some(ctx.as_deadline()),
                sandbox,
                prior,
                binding,
                material,
                &write_started,
            ))
            .await
        {
            Ok(Ok(proof)) => Ok(proof),
            Ok(Err(refusal)) => {
                if write_started.load(Ordering::SeqCst) {
                    Err(StaticProviderActivationError::PostWriteUnproved(refusal))
                } else {
                    Err(StaticProviderActivationError::PreWriteRefused(refusal))
                }
            }
            Err(_) => {
                let refusal = crate::openshell_provider::ProviderRefusal::NativeUnproved;
                if write_started.load(Ordering::SeqCst) {
                    Err(StaticProviderActivationError::PostWriteUnproved(refusal))
                } else {
                    Err(StaticProviderActivationError::PreWriteRefused(refusal))
                }
            }
        }
    }

    async fn activate_static_provider_inner(
        &self,
        deadline: Option<&ExecDeadline>,
        sandbox: &SandboxRef,
        prior: &[crate::openshell_provider_delivery::StaticProviderBinding],
        binding: &crate::openshell_provider_delivery::StaticProviderBinding,
        material: &crate::staging::RevocableView,
        write_started: &AtomicBool,
    ) -> Result<serde_json::Value, crate::openshell_provider::ProviderRefusal> {
        use crate::openshell_provider::{
            ProviderProjection, ProviderRefusal, profile_digest, project_instance,
        };
        use crate::openshell_provider_delivery::{expected_static_policy, static_protection_proof};
        use crate::openshell_provider_policy::verify_effective_policy;
        use crate::openshell_provider_refresh::{ProviderFacilities, require_facilities};
        use openshell_sdk::raw::proto::{
            AttachSandboxProviderRequest, GetSandboxConfigRequest, ListSandboxProvidersRequest,
            PolicySource,
        };
        let unproved = ProviderRefusal::NativeUnproved;
        let client = self.connected().map_err(|_| unproved)?;
        let openshell_release = observed_release_identity(client)
            .await
            .map_err(|_| unproved)?;
        let before = client
            .raw_grpc()
            .get_sandbox_config(GetSandboxConfigRequest {
                name: sandbox.name.clone(),
                workspace_scope: Some(workspace_selector(GATEWAY_WORKSPACE)),
                ..Default::default()
            })
            .await
            .map_err(|_| unproved)?
            .into_inner();
        // Provider facilities are always enabled on the pinned 0.1 Gateway.
        require_facilities(
            &ProviderFacilities {
                providers_v2: Some(true),
                effective_policy: Some(before.policy.is_some()),
                ..Default::default()
            },
            false,
        )?;
        if before.policy_source != PolicySource::Sandbox as i32
            || before.global_policy_version != 0
            || !before.supervisor_middleware_services.is_empty()
            || !["", "fail_closed"].contains(&before.policy_validation_failure_mode.as_str())
        {
            return Err(ProviderRefusal::PolicyUnproved);
        }
        verify_effective_policy(
            &expected_static_policy(&binding.base_policy, prior)?,
            before
                .policy
                .as_ref()
                .ok_or(ProviderRefusal::PolicyUnproved)?,
        )?;
        if prior.is_empty() {
            let attached = client
                .raw_grpc()
                .list_sandbox_providers(ListSandboxProvidersRequest {
                    sandbox: sandbox.name.clone(),
                    workspace_scope: Some(workspace_selector(GATEWAY_WORKSPACE)),
                    ..Default::default()
                })
                .await
                .map_err(|_| unproved)?
                .into_inner();
            if !attached.providers.is_empty() || !attached.next_page_token.is_empty() {
                return Err(ProviderRefusal::PolicyUnproved);
            }
        }
        let existing = prior
            .iter()
            .find(|value| value.provider_name == binding.provider_name);
        if let Some(existing) = existing {
            // A fresh request can re-prove the same immutable material, but cannot update a live generation.
            if [
                "grantId",
                "vaultReferenceId",
                "materialVersion",
                "credentialKey",
                "profileId",
            ]
            .iter()
            .any(|key| existing.metadata[*key] != binding.metadata[*key])
                || profile_digest(&existing.profile)? != profile_digest(&binding.profile)?
            {
                return Err(ProviderRefusal::InvalidProjection);
            }
        } else {
            if let Some(dl) = deadline
                && dl.check().is_err()
            {
                return Err(ProviderRefusal::NativeUnproved);
            }
            if material.is_zeroed() {
                return Err(ProviderRefusal::NativeUnproved);
            }
            // H-P4 / H-P5: first possible Gateway write RPC starts here; any subsequent
            // unproved failure or abort is classified as PostWriteUnproved and fences Epoch.
            write_started.store(true, Ordering::SeqCst);
            dormant_provider_import_inner(client, &binding.deployment, binding.profile.clone())
                .await?;
            let projection = ProviderProjection {
                profile: binding.profile.clone(),
            };
            let key = binding.metadata["credentialKey"]
                .as_str()
                .ok_or(ProviderRefusal::InvalidProjection)?;
            let provider = material
                .with_unsealed_utf8(|secret| {
                    project_instance(
                        &binding.deployment,
                        &binding.workspace,
                        &binding.grant,
                        &projection,
                        key,
                        secret,
                        binding.expires_at_ms,
                    )
                })
                .map_err(|_| ProviderRefusal::NativeUnproved)?
                .map_err(|_| ProviderRefusal::InvalidProjection)??;
            dormant_provider_create_inner(client, &binding.deployment, provider).await?;
            client
                .raw_grpc()
                .attach_sandbox_provider(AttachSandboxProviderRequest {
                    sandbox: sandbox.name.clone(),
                    provider: binding.provider_name.clone(),
                    workspace_scope: Some(workspace_selector(GATEWAY_WORKSPACE)),
                    ..Default::default()
                })
                .await
                .map_err(|_| unproved)?;
        }
        let mut admitted: Vec<_> = prior
            .iter()
            .filter(|value| value.provider_name != binding.provider_name)
            .cloned()
            .collect();
        admitted.push(binding.clone());
        let listed = client
            .raw_grpc()
            .list_sandbox_providers(ListSandboxProvidersRequest {
                sandbox: sandbox.name.clone(),
                workspace_scope: Some(workspace_selector(GATEWAY_WORKSPACE)),
                ..Default::default()
            })
            .await
            .map_err(|_| unproved)?
            .into_inner();
        let mut observed_names = Vec::new();
        for provider in &listed.providers {
            let name = provider
                .metadata
                .as_ref()
                .map(|value| value.name.as_str())
                .ok_or(unproved)?;
            let expected = admitted
                .iter()
                .find(|value| value.provider_name == name)
                .ok_or(ProviderRefusal::PolicyUnproved)?;
            if provider.r#type != expected.profile.id {
                return Err(ProviderRefusal::PolicyUnproved);
            }
            observed_names.push(name.to_string());
        }
        let mut expected_names: Vec<_> = admitted
            .iter()
            .map(|value| value.provider_name.clone())
            .collect();
        observed_names.sort();
        expected_names.sort();
        if observed_names != expected_names || !listed.next_page_token.is_empty() {
            return Err(ProviderRefusal::PolicyUnproved);
        }
        let after = client
            .raw_grpc()
            .get_sandbox_config(GetSandboxConfigRequest {
                name: sandbox.name.clone(),
                workspace_scope: Some(workspace_selector(GATEWAY_WORKSPACE)),
                ..Default::default()
            })
            .await
            .map_err(|_| unproved)?
            .into_inner();
        if after.policy_source != PolicySource::Sandbox as i32
            || after.global_policy_version != 0
            || !after.supervisor_middleware_services.is_empty()
            || !["", "fail_closed"].contains(&after.policy_validation_failure_mode.as_str())
        {
            return Err(ProviderRefusal::PolicyUnproved);
        }
        let digest = verify_effective_policy(
            &expected_static_policy(&binding.base_policy, &admitted)?,
            after
                .policy
                .as_ref()
                .ok_or(ProviderRefusal::PolicyUnproved)?,
        )?;
        // The environment RPC is a secret Supervisor input, not Worker-state proof. Probe a fixed read-only Worker command instead.
        let key = binding.metadata["credentialKey"]
            .as_str()
            .ok_or(ProviderRefusal::InvalidProjection)?;
        let mut output = Vec::new();
        let completion = self
            .exec_sandbox_interactive_inner(
                deadline,
                &sandbox.name,
                &["/usr/bin/printenv".into(), key.into()],
                &mut io::empty(),
                0,
                &mut output,
                512,
            )
            .await
            .map_err(|_| unproved)?;
        let placeholder = std::str::from_utf8(&output)
            .map_err(|_| unproved)?
            .strip_suffix('\n')
            .ok_or(unproved)?;
        let (revision, env_key) = placeholder
            .strip_prefix("openshell:resolve:env:v")
            .and_then(|value| value.split_once('_'))
            .ok_or(unproved)?;
        let leaks_material = material
            .with_unsealed_utf8(|secret| placeholder == secret)
            .unwrap_or(Ok(true))
            .unwrap_or(true);
        if completion.exit_status != 0
            || leaks_material
            || after.provider_env_revision == 0
            || revision.parse::<u64>().ok() != Some(after.provider_env_revision)
            || env_key != key
        {
            return Err(ProviderRefusal::EvidenceUnproved);
        }
        static_protection_proof(binding, &digest, &openshell_release)
    }

    /// Removes only known private projections after exact Sandbox absence, bounded by `ExecCtx` (D5).
    pub(crate) async fn remove_static_providers_with_ctx(
        &self,
        ctx: &ExecCtx,
        bindings: &[crate::openshell_provider_delivery::StaticProviderBinding],
    ) -> Result<(), EpochFault> {
        ctx.run_cancellable(self.remove_static_providers_inner(bindings))
            .await
            .map_err(|_| EpochFault::DeleteOutcomeUncertain)?
    }

    /// Removes only known private projections after exact Sandbox absence, never while a Worker can use them.
    #[cfg(test)]
    pub(crate) async fn remove_static_providers(
        &self,
        bindings: &[crate::openshell_provider_delivery::StaticProviderBinding],
    ) -> Result<(), EpochFault> {
        self.remove_static_providers_inner(bindings).await
    }

    async fn remove_static_providers_inner(
        &self,
        bindings: &[crate::openshell_provider_delivery::StaticProviderBinding],
    ) -> Result<(), EpochFault> {
        let client = self.connected()?;
        for binding in bindings {
            match client
                .raw_grpc()
                .delete_provider(openshell_sdk::raw::proto::DeleteProviderRequest {
                    name: binding.provider_name.clone(),
                    workspace_scope: Some(workspace_selector(GATEWAY_WORKSPACE)),
                    ..Default::default()
                })
                .await
            {
                Ok(_) => {}
                Err(error) if error.code() == tonic::Code::NotFound => {}
                Err(_) => return Err(EpochFault::DeleteOutcomeUncertain),
            }
            match client
                .raw_grpc()
                .get_provider(openshell_sdk::raw::proto::GetProviderRequest {
                    name: binding.provider_name.clone(),
                    workspace_scope: Some(workspace_selector(GATEWAY_WORKSPACE)),
                })
                .await
            {
                Err(error) if error.code() == tonic::Code::NotFound => {}
                _ => return Err(EpochFault::DeleteOutcomeUncertain),
            }
        }
        Ok(())
    }

    /// Test gateway fault fixture only. Production dispatch requires BoundAddress.
    ///
    /// # Errors
    ///
    /// Returns proved native cleanup for a definite create failure. Identity mismatch,
    /// ambiguous creation, and unproved cleanup remain Epoch faults.
    #[cfg(test)]
    pub async fn create_sandbox(
        &self,
        spec: SandboxSpec,
        policy: SandboxPolicy,
        attempt_lineage: &str,
        storage_mounts: &[StorageMount],
    ) -> Result<SandboxRef, LifecycleEffectError> {
        let started = Instant::now();
        let expected_name = spec
            .name
            .as_deref()
            .filter(|name| !name.is_empty())
            .ok_or(EpochFault::IdentityMismatch)?
            .to_string();
        if attempt_lineage.is_empty() {
            return Err(EpochFault::IdentityMismatch.into());
        }
        let uncertain = |certainty_loss| {
            EpochFault::CreateOutcomeUncertain(CreateUncertainty::new(
                certainty_loss,
                &expected_name,
                attempt_lineage,
                started.elapsed(),
            ))
        };
        let client = self.connected()?;
        let request = Self::sandbox_create_request(
            spec,
            policy,
            (storage_mounts, None),
            expected_name.clone(),
            GATEWAY_WORKSPACE,
        )?;
        let response = client.raw_grpc().create_sandbox(request).await;
        let sandbox = match response {
            Ok(response) => response,
            // These statuses reject the request before an accepted identity. A status
            // alone never proves absence; exact deletion below must also settle.
            Err(status)
                if matches!(
                    status.code(),
                    tonic::Code::InvalidArgument
                        | tonic::Code::FailedPrecondition
                        | tonic::Code::ResourceExhausted
                ) =>
            {
                return Err(self
                    .failed_create_after_absence(
                        &expected_name,
                        uncertain(CreateCertaintyLossPoint::CreateRequestUnproved),
                    )
                    .await);
            }
            Err(_) => return Err(uncertain(CreateCertaintyLossPoint::CreateRequestUnproved).into()),
        }
        .into_inner()
        .sandbox
        .and_then(|sandbox| sandbox.metadata)
        .ok_or_else(|| uncertain(CreateCertaintyLossPoint::CreateResponseInvalid))?;
        if sandbox.id.is_empty() || sandbox.name.is_empty() {
            return Err(uncertain(CreateCertaintyLossPoint::CreateResponseInvalid).into());
        }
        if expected_name != sandbox.name {
            return Err(EpochFault::IdentityMismatch.into());
        }
        #[cfg(test)]
        if let Some(accepted) = &self.fixture_accepted_create {
            let _ = accepted.send((sandbox.name.clone(), sandbox.id.clone()));
        }
        let deadline = ExecDeadline::from_budget(
            OwnerBudget::new(self.ready_timeout.as_millis() as u64, None, None),
            Arc::new(SystemClock::new()),
            EpochCancelToken::new(),
        );
        let mut delay = READY_POLL_INITIAL_DELAY;
        loop {
            let observation = match deadline
                .run_cancellable(client.get_sandbox(&sandbox.name))
                .await
            {
                Ok(observation) => observation,
                // Gateway absence cannot join an accepted provisioning task.
                Err(_) => return Err(uncertain(CreateCertaintyLossPoint::ReadyTimeout).into()),
            };
            let classified = classify_ready_observation(
                observation
                    .as_ref()
                    .map(|ready| (ready.phase, ready.id.as_str(), ready.name.as_str()))
                    .map_err(|_| ()),
                &sandbox.id,
                &sandbox.name,
                deadline.check().is_err(),
            );
            match classified {
                Ok(true) => {
                    return observation.map_err(|_| {
                        uncertain(CreateCertaintyLossPoint::ReadyObservationUnproved).into()
                    });
                }
                Ok(false) => {
                    if deadline.sleep_bounded(delay).await.is_err() {
                        return Err(uncertain(CreateCertaintyLossPoint::ReadyTimeout).into());
                    }
                }
                // The stock Gateway can publish Error before timed-out compute is reclaimed.
                Err(ReadinessFailure::Uncertain(point)) => return Err(uncertain(point).into()),
                Err(ReadinessFailure::IdentityMismatch) => {
                    return Err(EpochFault::IdentityMismatch.into());
                }
            }
            delay = (delay * 2).min(READY_POLL_MAX_DELAY);
        }
    }

    /// Bounds the complete exact-name delete and native absence proof after failed creation.
    #[cfg(test)]
    async fn failed_create_after_absence(
        &self,
        name: &str,
        unproved: EpochFault,
    ) -> LifecycleEffectError {
        let deadline = ExecDeadline::from_budget(
            OwnerBudget::new(READY_POLL_TIMEOUT.as_millis() as u64, None, None),
            Arc::new(SystemClock::new()),
            EpochCancelToken::new(),
        );
        match deadline
            .run_cancellable(self.delete_sandbox(name, None, READY_POLL_TIMEOUT))
            .await
        {
            Ok(Ok(())) => LifecycleEffectError::CreateCleanupProved,
            // Keep the original create lineage, loss point, and elapsed evidence
            // when compensating cleanup cannot prove the request has no effects.
            _ => unproved.into(),
        }
    }

    /// Envelope for a bound create in the Epoch-local gateway.
    fn sandbox_create_request(
        spec: SandboxSpec,
        policy: SandboxPolicy,
        storage: (&[StorageMount], Option<&Path>),
        name: String,
        workspace: &str,
    ) -> Result<CreateSandboxRequest, EpochFault> {
        let driver_config = storage_driver_config_for_projection(storage.0, storage.1)?;
        Ok(CreateSandboxRequest {
            spec: Some(RawSandboxSpec {
                environment: spec.environment,
                template: spec.image.map(|image| SandboxTemplate {
                    image,
                    driver_config,
                    ..SandboxTemplate::default()
                }),
                policy: Some(policy),
                providers: spec.providers,
                resource_requirements: spec.gpu.then_some(ResourceRequirements {
                    gpu: Some(GpuResourceRequirements { count: None }),
                }),
                ..RawSandboxSpec::default()
            }),
            name,
            labels: spec.labels,
            workspace_scope: Some(workspace_selector(workspace)),
            ..Default::default()
        })
    }

    /// Gets one sandbox and verifies the returned name, bounded by `ExecCtx` (D5).
    #[allow(dead_code)]
    pub(crate) async fn get_sandbox_with_ctx(
        &self,
        ctx: &ExecCtx,
        name: &str,
    ) -> Result<SandboxRef, EpochFault> {
        ctx.run_cancellable(self.get_sandbox_inner(name))
            .await
            .map_err(|_| EpochFault::MemberExited(None))?
    }

    /// Gets one sandbox and verifies the returned name.
    ///
    /// # Errors
    ///
    /// Returns an epoch-invalidating fault when the request fails or identity differs.
    /// Provider behavior tests call this. The production session loop does not.
    #[cfg(test)]
    pub async fn get_sandbox(&self, name: &str) -> Result<SandboxRef, EpochFault> {
        self.get_sandbox_inner(name).await
    }

    async fn get_sandbox_inner(&self, name: &str) -> Result<SandboxRef, EpochFault> {
        let sandbox = self
            .connected()?
            .get_sandbox(name)
            .await
            .map_err(|_| EpochFault::MemberExited(None))?;
        if sandbox.id.is_empty() || sandbox.name != name {
            return Err(EpochFault::IdentityMismatch);
        }
        Ok(sandbox)
    }

    /// Lists sandboxes through the typed SDK bounded by `ExecCtx` (D5).
    #[allow(dead_code)]
    pub(crate) async fn list_sandboxes_with_ctx(
        &self,
        ctx: &ExecCtx,
        options: ListOptions,
    ) -> Result<Vec<SandboxRef>, EpochFault> {
        ctx.run_cancellable(self.list_sandboxes(options))
            .await
            .map_err(|_| EpochFault::MemberExited(None))?
    }

    /// Lists sandboxes through the typed SDK and validates returned identities.
    ///
    /// # Errors
    ///
    /// Returns an epoch-invalidating fault for transport or identity failure.
    async fn list_sandboxes(
        &self,
        options: ListOptions,
    ) -> Result<Vec<SandboxRef>, EpochFault> {
        let sandboxes = self
            .connected()?
            .list_all_sandboxes(options)
            .await
            .map_err(|_| EpochFault::MemberExited(None))?;
        if sandboxes
            .iter()
            .any(|sandbox| sandbox.id.is_empty() || sandbox.name.is_empty())
        {
            return Err(EpochFault::IdentityMismatch);
        }
        Ok(sandboxes)
    }

    /// Deletes one sandbox and waits for terminal absence.
    ///
    /// # Errors
    ///
    /// Returns delete uncertainty unless a native acknowledgement or NotFound
    /// is followed by a separate terminal-absence proof through the typed SDK.
    #[cfg(test)]
    pub async fn delete_sandbox(
        &self,
        name: &str,
        expected_native_id: Option<&str>,
        timeout: Duration,
    ) -> Result<(), EpochFault> {
        match self
            .connected()?
            .delete_sandbox(name, DeleteOptions::default())
            .await
        {
            Ok(result)
                if matches!(
                    result.outcome,
                    DeletionOutcome::Completed | DeletionOutcome::Accepted
                ) =>
            {
                if let Some(expected) = expected_native_id
                    && result.sandbox_id.as_deref() != Some(expected)
                {
                    return Err(EpochFault::IdentityMismatch);
                }
                if !result.sandbox_id.as_ref().is_some_and(|id| !id.is_empty()) {
                    return Err(EpochFault::DeleteOutcomeUncertain);
                }
            }
            Err(openshell_sdk::SdkError::NotFound { .. }) => {}
            _ => return Err(EpochFault::DeleteOutcomeUncertain),
        }
        // A missing delete target is not enough: a separate exact-name observation
        // must still prove native NotFound before any owner releases resources.
        self.wait_deleted(name, timeout).await
    }

    /// Waits until the typed SDK proves terminal sandbox absence.
    ///
    /// # Errors
    ///
    /// Returns delete uncertainty when terminal absence is not proved.
    #[cfg(test)]
    pub async fn wait_deleted(&self, name: &str, timeout: Duration) -> Result<(), EpochFault> {
        self.connected()?
            .wait_deleted(name, timeout, None)
            .await
            .map_err(|_| EpochFault::DeleteOutcomeUncertain)
    }

    /// Opens the one stock forward pair for a sandbox's fixed Integration target under `ExecCtx` (D5).
    #[allow(dead_code)]
    pub(crate) async fn open_sandbox_bridge_with_ctx(
        &self,
        ctx: &ExecCtx,
        sandbox_name: &str,
        sandbox_id: &str,
        sandbox_integration_binding_ref: String,
        sandbox_binding_ref: String,
        route_projection: OuterRouteProjection,
    ) -> Result<(OpenSandboxBridge, WatchedTask<Result<(), h2::Error>>), EpochFault> {
        self.open_sandbox_bridge_inner(
            ctx.as_deadline(),
            sandbox_name,
            sandbox_id,
            sandbox_integration_binding_ref,
            sandbox_binding_ref,
            route_projection,
        )
        .await
    }

    /// Opens the one stock forward pair for a sandbox's fixed Integration target.
    ///
    /// The same connected SDK client first issues short-lived target authorization,
    /// then opens exactly one `ForwardTcp` stream. No target input is accepted.
    ///
    /// # Errors
    ///
    /// Returns an epoch-invalidating fault when authorization, identity validation,
    /// initialization, or the stock forward RPC fails.
    #[cfg(test)]
    pub async fn open_sandbox_bridge(
        &self,
        sandbox_name: &str,
        sandbox_id: &str,
        sandbox_integration_binding_ref: String,
        sandbox_binding_ref: String,
        route_projection: OuterRouteProjection,
    ) -> Result<(OpenSandboxBridge, WatchedTask<Result<(), h2::Error>>), EpochFault> {
        let deadline = ExecDeadline::from_budget(
            OwnerBudget::new(BRIDGE_REESTABLISH_HARD_BOUND.as_millis() as u64, None, None),
            Arc::new(SystemClock::new()),
            EpochCancelToken::new(),
        );
        self.open_sandbox_bridge_inner(
            &deadline,
            sandbox_name,
            sandbox_id,
            sandbox_integration_binding_ref,
            sandbox_binding_ref,
            route_projection,
        )
        .await
    }

    async fn open_sandbox_bridge_inner(
        &self,
        deadline: &ExecDeadline,
        sandbox_name: &str,
        sandbox_id: &str,
        sandbox_integration_binding_ref: String,
        sandbox_binding_ref: String,
        route_projection: OuterRouteProjection,
    ) -> Result<(OpenSandboxBridge, WatchedTask<Result<(), h2::Error>>), EpochFault> {
        deadline.check().map_err(|_| EpochFault::MemberExited(None))?;
        let client = self.connected()?;
        let mut grpc = client.raw_grpc();
        let session = deadline
            .run_cancellable(grpc.create_ssh_session(CreateSshSessionRequest {
                sandbox: sandbox_name.to_string(),
                workspace_scope: Some(workspace_selector(GATEWAY_WORKSPACE)),
            }))
            .await
            .map_err(|_| EpochFault::MemberExited(None))?
            .map_err(|_| EpochFault::MemberExited(None))?
            .into_inner();
        if session.token.is_empty() || session.sandbox_id != sandbox_id {
            return Err(EpochFault::IdentityMismatch);
        }

        let (host, port) = SANDBOX_INTEGRATION_TARGET
            .split_once(':')
            .ok_or(EpochFault::IdentityMismatch)?;
        let port = port
            .parse::<u32>()
            .map_err(|_| EpochFault::IdentityMismatch)?;
        loop {
            let (outbound, outbound_rx) = mpsc::channel(FORWARD_FRAME_CHANNEL_CAPACITY);
            let forward = grpc.forward_tcp(ReceiverStream::new(outbound_rx));
            if !matches!(
                deadline
                    .run_cancellable(outbound.send(TcpForwardFrame {
                        payload: Some(tcp_forward_frame::Payload::Init(TcpForwardInit {
                            sandbox: sandbox_name.to_string(),
                            workspace: GATEWAY_WORKSPACE.into(),
                            service_id: "openkit-sandbox-integration".to_string(),
                            target: Some(tcp_forward_init::Target::Tcp(TcpRelayTarget {
                                host: host.to_string(),
                                port,
                            })),
                            authorization_token: session.token.clone(),
                        })),
                    }))
                    .await,
                Ok(Ok(()))
            ) {
                drop(forward);
                let _ = grpc
                    .revoke_ssh_session(RevokeSshSessionRequest {
                        token: session.token,
                        allow_missing: false,
                    })
                    .await;
                return Err(EpochFault::MemberExited(None));
            }
            let response = match deadline.run_cancellable(forward).await {
                Ok(Ok(response)) => response,
                Ok(Err(_)) => {
                    if deadline
                        .sleep_bounded(Duration::from_millis(50))
                        .await
                        .is_err()
                    {
                        let _ = grpc
                            .revoke_ssh_session(RevokeSshSessionRequest {
                                token: session.token,
                                allow_missing: false,
                            })
                            .await;
                        return Err(EpochFault::MemberExited(None));
                    }
                    continue;
                }
                Err(_) => {
                    let _ = grpc
                        .revoke_ssh_session(RevokeSshSessionRequest {
                            token: session.token,
                            allow_missing: false,
                        })
                        .await;
                    return Err(EpochFault::MemberExited(None));
                }
            };

            let mut stream = TcpForwardByteStream::from_grpc(response.into_inner(), outbound);
            let (harness_ready, mut harness_ready_rx) = mpsc::channel(1);
            let projection = route_projection.clone();
            let route_sandbox_integration_binding_ref = sandbox_integration_binding_ref.clone();
            let route_sandbox_binding_ref = sandbox_binding_ref.clone();
            let mut route_server = AbortOnDropJoin::new(
                crate::attempt_runtime::spawn_epoch_standing_task(
                    "sandbox-bridge-route-server",
                    async move {
                let admission_binding_ref = route_sandbox_integration_binding_ref.clone();
                let result = serve_sandbox_http2(
                    &mut stream,
                    &admission_binding_ref,
                    move |family, request, respond| {
                        let projection = projection.clone();
                        let harness_ready = harness_ready.clone();
                        let sandbox_integration_binding_ref =
                            route_sandbox_integration_binding_ref.clone();
                        let sandbox_binding_ref = route_sandbox_binding_ref.clone();
                        async move {
                            if let Ok(true) = projection
                                .forward(
                                    family,
                                    request,
                                    respond,
                                    &sandbox_integration_binding_ref,
                                    &sandbox_binding_ref,
                                )
                                .await
                            {
                                let _ = harness_ready.try_send(());
                            }
                        }
                    },
                )
                .await;
                let error_kind = result.as_ref().err().map(|error| {
                    format!(
                        "h2:reason:{:?}:io:{:?}",
                        error.reason(),
                        error.get_io().map(io::Error::kind)
                    )
                });
                record_task_return(MemberFailureSubject::HarnessRoute, error_kind.as_deref());
                result
            }));
            let mut route_server_finished = false;
            let aborted = tokio::select! {
                biased;
                _ = deadline.wait_until_aborted() => true,
                readiness = harness_ready_rx.recv() => {
                    if readiness.is_some() && !route_server.is_finished() {
                        let bridge = OpenSandboxBridge::new(
                            route_server.disarm(),
                            session.token,
                            sandbox_integration_binding_ref,
                            true,
                        );
                        let route_monitor = bridge.task_handle();
                        return Ok((bridge, route_monitor));
                    }
                    false
                }
                _ = &mut route_server => {
                    route_server_finished = true;
                    false
                }
            };
            if !route_server_finished {
                record_task_abort(MemberFailureSubject::HarnessRoute);
                route_server.abort();
                let _ = route_server.await;
            }
            if !aborted {
                if deadline
                    .sleep_bounded(Duration::from_millis(50))
                    .await
                    .is_err()
                {
                    let _ = grpc
                        .revoke_ssh_session(RevokeSshSessionRequest {
                            token: session.token,
                            allow_missing: false,
                        })
                        .await;
                    return Err(EpochFault::MemberExited(None));
                }
                continue;
            }
            let _ = grpc
                .revoke_ssh_session(RevokeSshSessionRequest {
                    token: session.token,
                    allow_missing: false,
                })
                .await;
            return Err(EpochFault::MemberExited(None));
        }
    }

    /// Closes one bridge and revokes its short-lived authorization under `ExecCtx` (D5).
    pub(crate) async fn close_sandbox_bridge_with_ctx(
        &self,
        ctx: &ExecCtx,
        bridge: OpenSandboxBridge,
    ) -> Result<(), EpochFault> {
        ctx.run_cancellable(self.close_sandbox_bridge_inner(bridge))
            .await
            .map_err(|_| EpochFault::MemberExited(None))?
    }

    /// Closes one bridge and revokes or discards its short-lived authorization.
    ///
    /// # Errors
    ///
    /// Returns an epoch-invalidating fault when the connected Gateway does not
    /// accept the revocation request.
    #[cfg(test)]
    pub async fn close_sandbox_bridge(&self, bridge: OpenSandboxBridge) -> Result<(), EpochFault> {
        self.close_sandbox_bridge_inner(bridge).await
    }

    async fn close_sandbox_bridge_inner(&self, bridge: OpenSandboxBridge) -> Result<(), EpochFault> {
        let token = bridge.into_close_parts();
        self.connected()?
            .raw_grpc()
            .revoke_ssh_session(RevokeSshSessionRequest {
                token,
                allow_missing: false,
            })
            .await
            .map_err(|_| EpochFault::MemberExited(None))?;
        Ok(())
    }

    /// Opens or closes the bridge of a previously proved incarnation under `ExecCtx` (D5).
    #[allow(dead_code)]
    pub(crate) async fn execute_lifecycle_effect_with_ctx(
        &self,
        ctx: &ExecCtx,
        request: &LifecycleEffectRequest,
        bridge: Option<OpenSandboxBridge>,
        worker_bootstrap: Option<WorkerBootstrapRequest>,
        route_projection: Option<OuterRouteProjection>,
    ) -> Result<LifecycleEffectResult, EpochFault> {
        ctx.check().map_err(|_| EpochFault::MemberExited(None))?;
        request
            .validate()
            .map_err(|_| EpochFault::IdentityMismatch)?;
        if request.kind != LifecycleEffectKind::OpenBridge
            && (worker_bootstrap.is_some() || route_projection.is_some())
        {
            return Err(EpochFault::IdentityMismatch);
        }
        match request.kind {
            LifecycleEffectKind::CreateSandbox | LifecycleEffectKind::DeleteSandbox => {
                Err(EpochFault::IdentityMismatch)
            }
            LifecycleEffectKind::OpenBridge => {
                let bootstrap = worker_bootstrap.ok_or(EpochFault::IdentityMismatch)?;
                let routes = route_projection.ok_or(EpochFault::IdentityMismatch)?;
                let sandbox_id = bootstrap.sandbox_id.clone();
                let sandbox_integration_binding_ref =
                    bootstrap.sandbox_integration_binding_ref.clone();
                let sandbox_binding_ref = bootstrap.sandbox_binding_ref.clone();
                let mut exec_monitor = self
                    .exec_sandbox_worker_bootstrap_with_ctx(ctx, bootstrap, request.sandbox_id())
                    .await?;
                let (bridge, route_monitor) = tokio::select! {
                    bridge = self.open_sandbox_bridge_with_ctx(
                        ctx,
                        request.sandbox_id(),
                        &sandbox_id,
                        sandbox_integration_binding_ref,
                        sandbox_binding_ref,
                        routes,
                    ) => match bridge {
                        Ok(bridge) => bridge,
                        Err(fault) => {
                            record_task_abort(MemberFailureSubject::HarnessResponse);
                            exec_monitor.response.abort();
                            return Err(fault);
                        }
                    },
                    _ = &mut exec_monitor.response => return Err(EpochFault::MemberExited(None)),
                };
                exec_monitor.bridge_route = Some(route_monitor);
                if !bridge.harness_ready() || !exec_monitor.is_live() {
                    return Err(EpochFault::MemberExited(None));
                }
                Ok(LifecycleEffectResult::BridgeOpened {
                    bridge,
                    exec_monitor,
                })
            }
            LifecycleEffectKind::CloseBridge => {
                self.close_sandbox_bridge_with_ctx(
                    ctx,
                    bridge.ok_or(EpochFault::IdentityMismatch)?,
                )
                .await?;
                Ok(LifecycleEffectResult::BridgeClosed)
            }
        }
    }

    /// Opens or closes the bridge of a previously proved incarnation.
    ///
    /// # Errors
    ///
    /// Returns an identity fault for malformed or mismatched input and otherwise
    /// preserves the existing lifecycle owner's fail-stop error.
    #[cfg(test)]
    pub async fn execute_lifecycle_effect(
        &self,
        request: &LifecycleEffectRequest,
        create: Option<(SandboxSpec, SandboxPolicy, Vec<StorageMount>)>,
        bridge: Option<OpenSandboxBridge>,
        worker_bootstrap: Option<WorkerBootstrapRequest>,
        route_projection: Option<OuterRouteProjection>,
        deletion_target: Option<(&str, Duration)>,
    ) -> Result<LifecycleEffectResult, EpochFault> {
        request
            .validate()
            .map_err(|_| EpochFault::IdentityMismatch)?;
        if request.kind != LifecycleEffectKind::OpenBridge
            && (worker_bootstrap.is_some() || route_projection.is_some())
        {
            return Err(EpochFault::IdentityMismatch);
        }
        if request.kind != LifecycleEffectKind::CreateSandbox && create.is_some() {
            return Err(EpochFault::IdentityMismatch);
        }
        match request.kind {
            LifecycleEffectKind::CreateSandbox => {
                let (template, envelope, attachment) =
                    create.ok_or(EpochFault::IdentityMismatch)?;
                if template.name.as_deref() != Some(request.sandbox_id()) {
                    return Err(EpochFault::IdentityMismatch);
                }
                let sandbox = match self
                    .keep_present(
                        request.request_id(),
                        KeepPresent::Provision {
                            template,
                            envelope,
                            attachment,
                        },
                    )
                    .await
                {
                    Ok(Present::Provisioned(sandbox)) => sandbox,
                    Ok(Present::Carried { .. }) => return Err(EpochFault::IdentityMismatch),
                    Err(LifecycleEffectError::CreateCleanupProved) => {
                        return Ok(LifecycleEffectResult::SandboxCreateFailed);
                    }
                    Err(LifecycleEffectError::Epoch(fault)) => return Err(fault),
                };
                request
                    .validate_result_identity(request.request_id(), &sandbox.name)
                    .map_err(|_| EpochFault::IdentityMismatch)?;
                Ok(LifecycleEffectResult::SandboxCreated(Box::new(sandbox)))
            }
            LifecycleEffectKind::DeleteSandbox => {
                let (native_id, timeout) = deletion_target.ok_or(EpochFault::IdentityMismatch)?;
                let Absent::AwaitingPhysicalProof = self
                    .keep_absent(KeepAbsent::Sandbox {
                        name: request.sandbox_id(),
                        expected_native_id: native_id,
                        timeout,
                    })
                    .await?
                else {
                    return Err(EpochFault::IdentityMismatch);
                };
                Ok(LifecycleEffectResult::SandboxDeleteObserved)
            }
            LifecycleEffectKind::OpenBridge => {
                let bootstrap = worker_bootstrap.ok_or(EpochFault::IdentityMismatch)?;
                let routes = route_projection.ok_or(EpochFault::IdentityMismatch)?;
                match self
                    .keep_present(
                        request.request_id(),
                        KeepPresent::Carry((request.sandbox_id().to_owned(), bootstrap, routes)),
                    )
                    .await
                {
                    Ok(Present::Carried { bridge, monitor }) => {
                        Ok(LifecycleEffectResult::BridgeOpened {
                            bridge,
                            exec_monitor: monitor,
                        })
                    }
                    Err(LifecycleEffectError::Epoch(fault)) => Err(fault),
                    _ => Err(EpochFault::IdentityMismatch),
                }
            }
            LifecycleEffectKind::CloseBridge => {
                self.keep_absent(KeepAbsent::Carrier(
                    bridge.ok_or(EpochFault::IdentityMismatch)?,
                ))
                .await?;
                Ok(LifecycleEffectResult::BridgeClosed)
            }
        }
    }

    /// Executes one fixed helper command through the retained authenticated raw client.
    ///
    /// # Errors
    ///
    /// Rejects oversized input or events, any non-empty stderr, data after a
    /// terminal event, a missing or duplicate exit status, an exit other than
    /// the file-helper success statuses zero and two, or an unclean RPC end.
    /// The caller interprets status two only for an optional export.
    #[cfg(test)]
    pub async fn exec_sandbox_interactive(
        &self,
        sandbox_name: &str,
        command: &[String],
        stdin: &mut (dyn Read + Send),
        stdin_length: usize,
        stdout: &mut (dyn Write + Send),
        output_limit: usize,
    ) -> Result<ExecSandboxInteractiveResult, EpochFault> {
        self.exec_sandbox_interactive_inner(
            None,
            sandbox_name,
            command,
            stdin,
            stdin_length,
            stdout,
            output_limit,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn exec_sandbox_interactive_inner(
        &self,
        deadline: Option<&ExecDeadline>,
        sandbox_name: &str,
        command: &[String],
        stdin: &mut (dyn Read + Send),
        stdin_length: usize,
        stdout: &mut (dyn Write + Send),
        output_limit: usize,
    ) -> Result<ExecSandboxInteractiveResult, EpochFault> {
        if sandbox_name.is_empty()
            || command.is_empty()
            || stdin_length > FILE_EFFECT_MAX_BYTES
            || output_limit > FILE_EFFECT_MAX_BYTES
            || command
                .iter()
                .any(|value| value.is_empty() || value.contains(['\r', '\n', '\0']))
        {
            return Err(EpochFault::IdentityMismatch);
        }
        let execution_timeout = match deadline {
            Some(deadline) => {
                deadline.check().map_err(|_| EpochFault::MemberExited(None))?;
                let rem = deadline.remaining();
                Some(prost_types::Duration {
                    seconds: i64::try_from(rem.as_secs()).unwrap_or(i64::MAX),
                    nanos: rem.subsec_nanos() as i32,
                })
            }
            None => None,
        };
        let (input, input_rx) = mpsc::channel(4);
        let start = ExecSandboxInput {
            payload: Some(exec_sandbox_input::Payload::Start(ExecSandboxRequest {
                sandbox: sandbox_name.to_string(),
                workspace_scope: Some(workspace_selector(GATEWAY_WORKSPACE)),
                command: command.to_vec(),
                workdir: String::new(),
                environment: Default::default(),
                execution_timeout,
                stdin: Vec::new(),
                tty: false,
                cols: 0,
                rows: 0,
                ..Default::default()
            })),
        };
        let start_send = input.send(start);
        let start_ok = match deadline {
            Some(deadline) => deadline
                .run_cancellable(start_send)
                .await
                .is_ok_and(|res| res.is_ok()),
            None => start_send.await.is_ok(),
        };
        if !start_ok {
            return Err(EpochFault::MemberExited(None));
        }
        let mut grpc = self.connected()?.raw_grpc();
        let rpc_fut = grpc.exec_sandbox_interactive(ReceiverStream::new(input_rx));
        let rpc_result = match deadline {
            Some(deadline) => deadline.run_cancellable(rpc_fut).await.ok(),
            None => Some(rpc_fut.await),
        };
        let mut events = rpc_result
            .and_then(Result::ok)
            .ok_or_else(|| {
                eprintln!("stage=file-effect outcome=rpc-admission");
                EpochFault::MemberExited(None)
            })?
            .into_inner();
        let mut buffer = [0_u8; FILE_EFFECT_CHUNK_BYTES];
        let mut remaining = stdin_length;
        while remaining > 0 {
            let wanted = remaining.min(buffer.len());
            stdin
                .read_exact(&mut buffer[..wanted])
                .map_err(|_| EpochFault::IdentityMismatch)?;
            let send_fut = input.send(ExecSandboxInput {
                payload: Some(exec_sandbox_input::Payload::Stdin(
                    buffer[..wanted].to_vec(),
                )),
            });
            let sent = match deadline {
                Some(deadline) => deadline
                    .run_cancellable(send_fut)
                    .await
                    .is_ok_and(|res| res.is_ok()),
                None => send_fut.await.is_ok(),
            };
            if !sent {
                eprintln!("stage=file-effect outcome=request-stream");
                return Err(EpochFault::MemberExited(None));
            }
            remaining -= wanted;
        }
        let mut stdout_bytes = 0;
        let mut exit_status = None;
        loop {
            let next_event = match deadline {
                Some(deadline) => deadline.run_cancellable(events.message()).await.ok(),
                None => Some(events.message().await),
            }
            .and_then(Result::ok)
            .ok_or_else(|| {
                eprintln!("stage=file-effect outcome=event-stream");
                EpochFault::MemberExited(None)
            })?;
            let Some(event) = next_event else {
                break;
            };
            match event.payload {
                Some(exec_sandbox_event::Payload::Stdout(event))
                    if exit_status.is_none()
                        && event.data.len() <= FILE_EFFECT_CHUNK_BYTES
                        && stdout_bytes + event.data.len() <= output_limit =>
                {
                    stdout
                        .write_all(&event.data)
                        .map_err(|_| EpochFault::IdentityMismatch)?;
                    stdout_bytes += event.data.len();
                }
                Some(exec_sandbox_event::Payload::Stderr(event))
                    if exit_status.is_none() && event.data.is_empty() => {}
                Some(exec_sandbox_event::Payload::Stderr(event)) if !event.data.is_empty() => {
                    eprintln!("stage=file-effect outcome=stderr");
                    return Err(EpochFault::MemberExited(None));
                }
                Some(exec_sandbox_event::Payload::Exit(event)) if exit_status.is_none() => {
                    exit_status = Some(event.exit_code);
                }
                _ => {
                    eprintln!("stage=file-effect outcome=invalid-event");
                    return Err(EpochFault::MemberExited(None));
                }
            }
        }
        drop(input);
        match exit_status {
            Some(exit_status @ (0 | 2 | 3)) => Ok(ExecSandboxInteractiveResult {
                stdout_bytes,
                exit_status,
            }),
            Some(124) => {
                eprintln!("stage=file-effect outcome=timeout");
                Err(EpochFault::MemberExited(None))
            }
            Some(_) => {
                eprintln!("stage=file-effect outcome=nonzero-exit");
                Err(EpochFault::MemberExited(None))
            }
            None => {
                eprintln!("stage=file-effect outcome=missing-exit");
                Err(EpochFault::MemberExited(None))
            }
        }
    }

    /// Starts the timeout-zero Harness, accepts its exact entry marker, and retains its monitor.
    ///
    /// # Errors
    ///
    /// Rejects malformed static lineage, request admission failure, a
    /// missing or malformed entry marker, and any unclean terminal response.
    #[cfg(test)]
    pub async fn exec_sandbox_worker_bootstrap(
        &self,
        request: WorkerBootstrapRequest,
        sandbox_name: &str,
    ) -> Result<WorkerBootstrapMonitor, EpochFault> {
        self.exec_sandbox_worker_bootstrap_inner(None, request, sandbox_name)
            .await
    }

    async fn exec_sandbox_worker_bootstrap_inner(
        &self,
        deadline: Option<&ExecDeadline>,
        request: WorkerBootstrapRequest,
        sandbox_name: &str,
    ) -> Result<WorkerBootstrapMonitor, EpochFault> {
        if let Some(deadline) = deadline {
            deadline.check().map_err(|_| EpochFault::MemberExited(None))?;
        }
        request.validate()?;
        let WorkerBootstrapRequest {
            sandbox_id: _,
            request_id,
            sandbox_integration_binding_ref: _,
            sandbox_binding_ref: _,
        } = request;
        let _request_id = request_id;
        let mut grpc = self.connected()?.raw_grpc();
        let rpc_fut = grpc.exec_sandbox(ExecSandboxRequest {
                sandbox: sandbox_name.to_string(),
                workspace_scope: Some(workspace_selector(GATEWAY_WORKSPACE)),
                command: vec!["/usr/local/bin/openkit-worker-shim".to_string()],
                workdir: "/workspace".to_string(),
                environment: HashMap::new(),
                execution_timeout: None,
                stdin: Vec::new(),
                tty: false,
                cols: 0,
                rows: 0,
                ..Default::default()
            });
        let events = match deadline {
            Some(deadline) => deadline
                .run_cancellable(rpc_fut)
                .await
                .map_err(|_| EpochFault::MemberExited(None))?,
            None => rpc_fut.await,
        }
        .map_err(|_| EpochFault::MemberExited(None))?
        .into_inner();
        let (marker_ready, marker_received) = oneshot::channel();
        let mut response = spawn_bootstrap_monitor(events, marker_ready);
        if let Some(deadline) = deadline {
            tokio::select! {
                biased;
                _ = deadline.wait_until_aborted() => {
                    record_task_abort(MemberFailureSubject::HarnessResponse);
                    response.abort();
                    Err(EpochFault::MemberExited(None))
                }
                _ = &mut response => Err(EpochFault::MemberExited(None)),
                ready = marker_received => {
                    ready.map_err(|_| EpochFault::MemberExited(None))?;
                    if response.is_finished() {
                        return Err(EpochFault::MemberExited(None));
                    }
                    Ok(WorkerBootstrapMonitor { response: WatchedTask::new(response), bridge_route: None })
                }
            }
        } else {
            tokio::select! {
                biased;
                _ = &mut response => Err(EpochFault::MemberExited(None)),
                ready = marker_received => {
                    ready.map_err(|_| EpochFault::MemberExited(None))?;
                    if response.is_finished() {
                        return Err(EpochFault::MemberExited(None));
                    }
                    Ok(WorkerBootstrapMonitor { response: WatchedTask::new(response), bridge_route: None })
                }
            }
        }
    }

    /// Returns the connected SDK client or a fail-stop member fault.
    fn connected(&self) -> Result<&OpenShellClient, EpochFault> {
        self.client.as_deref().ok_or(EpochFault::MemberExited(None))
    }
}

/// Logs the actual producer return before completing the unchanged supervised task.
fn spawn_bootstrap_monitor<S>(
    events: S,
    marker_ready: oneshot::Sender<()>,
) -> JoinHandle<Result<WorkerBootstrapCompletion, EpochFault>>
where
    S: Stream<Item = Result<ExecSandboxEvent, tonic::Status>> + Unpin + Send + 'static,
{
    crate::attempt_runtime::spawn_epoch_standing_task(
        "worker-bootstrap-monitor",
        async move {
        let result = monitor_worker_bootstrap(events, marker_ready).await;
        let error_kind = result.as_ref().err().map(|fault| match fault {
            EpochFault::PartialStart => "partial-start",
            EpochFault::TerminalSession => "terminal-session-failure",
            EpochFault::MemberExited(_) => "member-exited",
            EpochFault::IdentityMismatch => "identity-mismatch",
            EpochFault::CreateOutcomeUncertain(_) => "create-outcome-uncertain",
            EpochFault::DeleteOutcomeUncertain => "delete-outcome-uncertain",
        });
        record_task_return(MemberFailureSubject::HarnessResponse, error_kind);
        result
    })
}

/// Accepts the exact worker-entry marker and monitors the response through clean exit.
async fn monitor_worker_bootstrap<S>(
    mut events: S,
    marker_ready: oneshot::Sender<()>,
) -> Result<WorkerBootstrapCompletion, EpochFault>
where
    S: Stream<Item = Result<ExecSandboxEvent, tonic::Status>> + Unpin,
{
    let mut marker_ready = Some(marker_ready);
    let mut marker_length = 0;
    let mut exit_status = None;
    while let Some(event) = events.next().await {
        let event = event.map_err(|_| EpochFault::MemberExited(None))?;
        match event.payload {
            Some(exec_sandbox_event::Payload::Stdout(event)) if event.data.is_empty() => {}
            Some(exec_sandbox_event::Payload::Stderr(event)) if event.data.is_empty() => {}
            Some(exec_sandbox_event::Payload::Stdout(event))
                if exit_status.is_none() && marker_length < WORKER_ENTRY_MARKER.len() =>
            {
                let remaining = &WORKER_ENTRY_MARKER[marker_length..];
                if event.data.len() > remaining.len()
                    || event.data.as_slice() != &remaining[..event.data.len()]
                {
                    return Err(EpochFault::MemberExited(None));
                }
                marker_length += event.data.len();
                if marker_length == WORKER_ENTRY_MARKER.len() {
                    marker_ready
                        .take()
                        .ok_or(EpochFault::MemberExited(None))?
                        .send(())
                        .map_err(|_| EpochFault::MemberExited(None))?;
                }
            }
            Some(exec_sandbox_event::Payload::Exit(event))
                if marker_length == WORKER_ENTRY_MARKER.len() && exit_status.is_none() =>
            {
                exit_status = Some(event.exit_code);
            }
            _ => return Err(EpochFault::MemberExited(None)),
        }
    }
    let exit_status = exit_status.ok_or(EpochFault::MemberExited(None))?;
    Ok(WorkerBootstrapCompletion {
        monitor_exit: true,
        clean_response: true,
        exit_status,
    })
}

// Static provider activation reaches import and create. Stock refresh configuration
// has no production caller. Never log SDK payloads.

/// Imports an already-projected non-secret profile bounded by `ExecCtx` (D5).
#[allow(dead_code)]
pub(crate) async fn dormant_provider_import_with_ctx(
    ctx: &ExecCtx,
    client: &OpenShellClient,
    deployment: &str,
    profile: openshell_sdk::raw::proto::ProviderProfile,
) -> Result<(), crate::openshell_provider::ProviderRefusal> {
    ctx.run_cancellable(dormant_provider_import_inner(client, deployment, profile))
        .await
        .map_err(|_| crate::openshell_provider::ProviderRefusal::NativeUnproved)?
}

/// Imports an already-projected non-secret profile through the pinned SDK only.
#[cfg(test)]
pub(crate) async fn dormant_provider_import(
    client: &OpenShellClient,
    deployment: &str,
    profile: openshell_sdk::raw::proto::ProviderProfile,
) -> Result<(), crate::openshell_provider::ProviderRefusal> {
    dormant_provider_import_inner(client, deployment, profile).await
}

async fn dormant_provider_import_inner(
    client: &OpenShellClient,
    deployment: &str,
    profile: openshell_sdk::raw::proto::ProviderProfile,
) -> Result<(), crate::openshell_provider::ProviderRefusal> {
    use crate::openshell_provider::ProviderRefusal::NativeUnproved;
    use openshell_sdk::raw::proto::{ImportProviderProfilesRequest, ProviderProfileImportItem};
    if !crate::openshell_provider::identity_part(deployment)
        || !profile.id.starts_with(&format!("okp-{deployment}-"))
    {
        return Err(NativeUnproved);
    }
    let response = client
        .raw_grpc()
        .import_provider_profiles(ImportProviderProfilesRequest {
            profiles: vec![ProviderProfileImportItem {
                profile: Some(profile.clone()),
                source: String::new(),
            }],
            ..Default::default()
        })
        .await
        .map_err(|_| NativeUnproved)?
        .into_inner();
    let mut observed = response.profiles.first().cloned().ok_or(NativeUnproved)?;
    observed.resource_version = profile.resource_version;
    observed.source = profile.source.clone();
    observed.scope = profile.scope.clone();
    if observed != profile
        || !response.imported
        || !response.diagnostics.is_empty()
        || response.profiles.len() != 1
        || response.profiles[0].id != profile.id
    {
        return Err(NativeUnproved);
    }
    Ok(())
}

/// Supplies transient credential material directly to native instance creation under `ExecCtx` (D5).
#[allow(dead_code)]
pub(crate) async fn dormant_provider_create_with_ctx(
    ctx: &ExecCtx,
    client: &OpenShellClient,
    deployment: &str,
    provider: openshell_sdk::raw::proto::Provider,
) -> Result<serde_json::Value, crate::openshell_provider::ProviderRefusal> {
    ctx.run_cancellable(dormant_provider_create_inner(client, deployment, provider))
        .await
        .map_err(|_| crate::openshell_provider::ProviderRefusal::NativeUnproved)?
}

/// Supplies transient credential material directly to native instance creation.
#[cfg(test)]
pub(crate) async fn dormant_provider_create(
    client: &OpenShellClient,
    deployment: &str,
    provider: openshell_sdk::raw::proto::Provider,
) -> Result<serde_json::Value, crate::openshell_provider::ProviderRefusal> {
    dormant_provider_create_inner(client, deployment, provider).await
}

async fn dormant_provider_create_inner(
    client: &OpenShellClient,
    deployment: &str,
    provider: openshell_sdk::raw::proto::Provider,
) -> Result<serde_json::Value, crate::openshell_provider::ProviderRefusal> {
    use crate::openshell_provider::ProviderRefusal::NativeUnproved;
    let expected_name = provider
        .metadata
        .as_ref()
        .ok_or(NativeUnproved)?
        .name
        .clone();
    let expected_type = provider.r#type.clone();
    if !crate::openshell_provider::identity_part(deployment)
        || !expected_name.starts_with(&format!("oki-{deployment}-"))
        || !expected_type.starts_with(&format!("okp-{deployment}-"))
    {
        return Err(NativeUnproved);
    }
    let response = client
        .raw_grpc()
        .create_provider(openshell_sdk::raw::proto::CreateProviderRequest {
            provider: Some(provider),
            workspace_scope: Some(workspace_selector(GATEWAY_WORKSPACE)),
            ..Default::default()
        })
        .await
        .map_err(|_| NativeUnproved)?
        .into_inner();
    let observed = response.provider.ok_or(NativeUnproved)?;
    if observed.r#type != expected_type
        || !observed
            .metadata
            .as_ref()
            .is_some_and(|m| m.name == expected_name)
    {
        return Err(NativeUnproved);
    }
    crate::openshell_provider_evidence::normalize_provider(&observed)
}

/// Distinguishes a closed provider request from uncertain Create delivery.
pub(crate) enum IncarnationCreateFailure {
    /// No trustworthy error reply or ready object was received.
    Unproved(AddressError, #[cfg_attr(not(test), allow(dead_code))] CreateCertaintyLossPoint),
    /// The peer replied, but the exact scoped inventory could not be proved.
    ObservationUnproved(&'static str),
}

impl From<AddressError> for IncarnationCreateFailure {
    fn from(error: AddressError) -> Self {
        Self::Unproved(error, CreateCertaintyLossPoint::CreateRequestUnproved)
    }
}

/// Observed disposition of the original Create on the pinned provider.
pub(crate) enum IncarnationCreate {
    Ready(SandboxRef),
    Rejected(Option<SandboxRef>),
}

/// Recognizes a well-formed final gRPC error field without using its code to decide Create.
fn has_final_grpc_error(headers: &http::HeaderMap) -> bool {
    let mut statuses = headers.get_all("grpc-status").iter();
    statuses
        .next()
        .is_some_and(|value| matches!(value.as_bytes(), [b'1'..=b'9'] | [b'1', b'0'..=b'6']))
        && statuses.next().is_none()
}

#[allow(dead_code)]
impl NanoHostOpenShellClient {
    /// Executes one fixed helper command through the retained authenticated raw client under `ExecCtx` (D5).
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn exec_sandbox_interactive_with_ctx(
        &self,
        ctx: &ExecCtx,
        sandbox_name: &str,
        command: &[String],
        stdin: &mut (dyn Read + Send),
        stdin_length: usize,
        stdout: &mut (dyn Write + Send),
        output_limit: usize,
    ) -> Result<ExecSandboxInteractiveResult, EpochFault> {
        self.exec_sandbox_interactive_inner(
            Some(ctx.as_deadline()),
            sandbox_name,
            command,
            stdin,
            stdin_length,
            stdout,
            output_limit,
        )
        .await
    }

    /// Starts the timeout-zero Harness and awaits its entry marker bounded by `ExecCtx` (D5).
    pub(crate) async fn exec_sandbox_worker_bootstrap_with_ctx(
        &self,
        ctx: &ExecCtx,
        request: WorkerBootstrapRequest,
        sandbox_name: &str,
    ) -> Result<WorkerBootstrapMonitor, EpochFault> {
        self.exec_sandbox_worker_bootstrap_inner(Some(ctx.as_deadline()), request, sandbox_name)
            .await
    }

    /// Reads the original operation address only, bounded by `ExecCtx` (D5).
    pub(crate) async fn inspect_incarnation_with_ctx(
        &self,
        ctx: &ExecCtx,
        bound: &BoundAddress<'_, '_>,
    ) -> Result<Option<SandboxRef>, AddressError> {
        ctx.run_cancellable(self.inspect_incarnation_inner(bound))
            .await
            .map_err(|_| AddressError::Unknown)?
    }

    /// Reads the original operation address only. A miss leaves delivery unknown.
    #[cfg(test)]
    pub(crate) async fn inspect_incarnation(
        &self,
        bound: &BoundAddress<'_, '_>,
    ) -> Result<Option<SandboxRef>, AddressError> {
        self.inspect_incarnation_inner(bound).await
    }

    async fn inspect_incarnation_inner(
        &self,
        bound: &BoundAddress<'_, '_>,
    ) -> Result<Option<SandboxRef>, AddressError> {
        let client = self.connected().map_err(|_| AddressError::Unknown)?;
        let observed = match client
            .workspace(bound.scope().workspace)
            .get_sandbox(bound.name())
            .await
        {
            Err(openshell_sdk::SdkError::NotFound { .. }) => return Ok(None),
            Err(_) => return Err(AddressError::Unknown),
            Ok(observed) => observed,
        };
        bound.observe(
            &observed.workspace,
            &observed.name,
            &observed.id,
            &observed.labels,
        )?;
        Ok(Some(observed))
    }

    /// Submits the already-authorized original create once under `ExecCtx` (D5).
    pub(crate) async fn create_incarnation_with_ctx(
        &self,
        ctx: &ExecCtx,
        bound: &BoundAddress<'_, '_>,
        original_intent: &str,
        spec: SandboxSpec,
        policy: SandboxPolicy,
        mounts: &[StorageMount],
    ) -> Result<SandboxRef, AddressError> {
        match self
            .create_projected_incarnation_with_ctx(
                ctx,
                bound,
                original_intent,
                spec,
                policy,
                (mounts, None),
            )
            .await
        {
            Ok(IncarnationCreate::Ready(sandbox)) => Ok(sandbox),
            Err(IncarnationCreateFailure::Unproved(error, _)) => Err(error),
            Ok(IncarnationCreate::Rejected(_))
            | Err(IncarnationCreateFailure::ObservationUnproved(_)) => Err(AddressError::Unknown),
        }
    }

    /// Submits the already-authorized original create once. Recovery calls inspect.
    #[cfg(test)]
    pub(crate) async fn create_incarnation(
        &self,
        bound: &BoundAddress<'_, '_>,
        original_intent: &str,
        spec: SandboxSpec,
        policy: SandboxPolicy,
        mounts: &[StorageMount],
        deadline: tokio::time::Instant,
    ) -> Result<SandboxRef, AddressError> {
        match self
            .create_projected_incarnation(
                bound,
                original_intent,
                spec,
                policy,
                (mounts, None),
                deadline,
            )
            .await
        {
            Ok(IncarnationCreate::Ready(sandbox)) => Ok(sandbox),
            Err(IncarnationCreateFailure::Unproved(error, _)) => Err(error),
            Ok(IncarnationCreate::Rejected(_))
            | Err(IncarnationCreateFailure::ObservationUnproved(_)) => Err(AddressError::Unknown),
        }
    }

    /// Sends the original Create with only the Epoch-owned daemon projections under `ExecCtx` (D5).
    pub(crate) async fn create_projected_incarnation_with_ctx(
        &self,
        ctx: &ExecCtx,
        bound: &BoundAddress<'_, '_>,
        original_intent: &str,
        spec: SandboxSpec,
        policy: SandboxPolicy,
        storage: (&[StorageMount], Option<&Path>),
    ) -> Result<IncarnationCreate, IncarnationCreateFailure> {
        self.create_projected_incarnation_inner(
            ctx.as_deadline(),
            bound,
            original_intent,
            spec,
            policy,
            storage,
        )
        .await
    }

    /// Sends the original Create with only the Epoch-owned daemon projections.
    #[cfg(test)]
    pub(crate) async fn create_projected_incarnation(
        &self,
        bound: &BoundAddress<'_, '_>,
        original_intent: &str,
        spec: SandboxSpec,
        policy: SandboxPolicy,
        storage: (&[StorageMount], Option<&Path>),
        deadline: tokio::time::Instant,
    ) -> Result<IncarnationCreate, IncarnationCreateFailure> {
        let deadline = ExecDeadline::from_std_deadline(deadline.into_std());
        self.create_projected_incarnation_inner(
            &deadline,
            bound,
            original_intent,
            spec,
            policy,
            storage,
        )
        .await
    }

    async fn create_projected_incarnation_inner(
        &self,
        deadline: &ExecDeadline,
        bound: &BoundAddress<'_, '_>,
        original_intent: &str,
        mut spec: SandboxSpec,
        policy: SandboxPolicy,
        storage: (&[StorageMount], Option<&Path>),
    ) -> Result<IncarnationCreate, IncarnationCreateFailure> {
        deadline.check().map_err(|_| AddressError::Unknown)?;
        bound.create_labels(original_intent, &mut spec.labels)?;
        if spec.name.is_some() {
            return Err(AddressError::Conflict.into());
        }
        let client = self.connected().map_err(|_| AddressError::Unknown)?;
        let request = Self::sandbox_create_request(
            spec,
            policy,
            storage,
            bound.name().to_owned(),
            bound.scope().workspace,
        )
        .map_err(|_| AddressError::Conflict)?;
        // Tonic synthesizes Status for missing trailers and transport errors. Mark
        // only an error status carried by this RPC's actual final response frame.
        let replied = Arc::new(AtomicBool::new(false));
        let channel = client.channel();
        let observe_reply = Arc::clone(&replied);
        let transport = service_fn(move |request| {
            let mut channel = channel.clone();
            let observe_reply = Arc::clone(&observe_reply);
            async move {
                let response = channel.ready().await?.call(request).await?;
                let grpc = response.status() == http::StatusCode::OK
                    && response
                        .headers()
                        .get(http::header::CONTENT_TYPE)
                        .and_then(|value| value.to_str().ok())
                        .is_some_and(|value| {
                            value == "application/grpc" || value.starts_with("application/grpc+")
                        });
                if grpc
                    && response.body().is_end_stream()
                    && has_final_grpc_error(response.headers())
                {
                    observe_reply.store(true, Ordering::Relaxed);
                }
                Ok::<_, tonic::transport::Error>(response.map(|body| {
                    tonic::body::Body::new(body.map_frame(move |frame| {
                        if grpc && frame.trailers_ref().is_some_and(has_final_grpc_error) {
                            observe_reply.store(true, Ordering::Relaxed);
                        }
                        frame
                    }))
                }))
            }
        });
        let mut grpc =
            openshell_sdk::raw::GrpcClient::with_interceptor(transport, client.auth_interceptor());
        deadline
            .run_cancellable(async {
                #[cfg(test)]
                if let Some(observer) = &self.fixture_create_dispatch {
                    let _ = observer.send(bound.name().to_owned());
                }
                let accepted_id = match grpc.create_sandbox(request).await {
                    Ok(response) => {
                        let meta = response
                            .into_inner()
                            .sandbox
                            .and_then(|item| item.metadata)
                            .ok_or(AddressError::Unknown)?;
                        bound.observe(&meta.workspace, &meta.name, &meta.id, &meta.labels)?;
                        meta.id
                    }
                    Err(_) if replied.load(Ordering::Relaxed) => {
                        return self
                            .observe_create_rejection_scope_inner(bound)
                            .await
                            .map(IncarnationCreate::Rejected)
                            .map_err(IncarnationCreateFailure::ObservationUnproved);
                    }
                    Err(_) => return Err(AddressError::Unknown.into()),
                };
                #[cfg(test)]
                if let Some(accepted) = &self.fixture_accepted_create {
                    let _ = accepted.send((bound.name().to_owned(), accepted_id.clone()));
                }
                loop {
                    let observed = self
                        .inspect_incarnation_inner(bound)
                        .await
                        .and_then(|sandbox| sandbox.ok_or(AddressError::Unknown))
                        .map_err(|error| {
                            IncarnationCreateFailure::Unproved(
                                error,
                                CreateCertaintyLossPoint::ReadyObservationUnproved,
                            )
                        })?;
                    if observed.id != accepted_id {
                        return Err(AddressError::Conflict.into());
                    }
                    match observed.phase {
                        SandboxPhase::Ready => return Ok(IncarnationCreate::Ready(observed)),
                        SandboxPhase::Error => {
                            return Err(IncarnationCreateFailure::Unproved(
                                AddressError::Unknown,
                                CreateCertaintyLossPoint::ReadyErrorPhase,
                            ));
                        }
                        SandboxPhase::Deleting => {
                            return Err(IncarnationCreateFailure::Unproved(
                                AddressError::Unknown,
                                CreateCertaintyLossPoint::ReadyObservationUnproved,
                            ));
                        }
                        _ => {
                            if deadline.sleep_bounded(READY_POLL_INITIAL_DELAY).await.is_err() {
                                return Err(AddressError::Unknown.into());
                            }
                        }
                    }
                }
            })
            .await
            .map_err(|_| {
                if replied.load(Ordering::Relaxed) {
                    IncarnationCreateFailure::ObservationUnproved(
                        "Sandbox Create rejection listing timed out",
                    )
                } else {
                    AddressError::Unknown.into()
                }
            })?
    }

    /// Reads the complete workspace census for a finished Create bounded by `ExecCtx` (D5).
    pub(crate) async fn observe_create_rejection_scope_with_ctx(
        &self,
        ctx: &ExecCtx,
        bound: &BoundAddress<'_, '_>,
    ) -> Result<Option<SandboxRef>, &'static str> {
        ctx.run_cancellable(self.observe_create_rejection_scope_inner(bound))
            .await
            .map_err(|_| "Sandbox Create rejection listing timed out")?
    }

    /// Reads the complete workspace census for a finished Create and verifies its original identity.
    #[cfg(test)]
    pub(crate) async fn observe_create_rejection_scope(
        &self,
        bound: &BoundAddress<'_, '_>,
    ) -> Result<Option<SandboxRef>, &'static str> {
        self.observe_create_rejection_scope_inner(bound).await
    }

    async fn observe_create_rejection_scope_inner(
        &self,
        bound: &BoundAddress<'_, '_>,
    ) -> Result<Option<SandboxRef>, &'static str> {
        use crate::openshell_address::INCARNATION_LABEL;

        let scope = bound.scope();
        let client = self.connected().map_err(|_| "Gateway unavailable")?;
        // A provider label selector would hide an incompatible occupant of the mapped name.
        let observed = client
            .workspace(scope.workspace)
            .list_all_sandboxes(ListOptions::default())
            .await
            .map_err(|_| "Sandbox Create rejection listing unavailable")?;
        if observed.iter().any(|row| row.workspace != scope.workspace) {
            return Err("Sandbox Create rejection listing identity conflicts");
        }
        let mut matches = observed.into_iter().filter(|row| {
            row.name == bound.name()
                || row
                    .labels
                    .get(INCARNATION_LABEL)
                    .is_some_and(|id| id == bound.incarnation())
        });
        let Some(sandbox) = matches.next() else {
            return Ok(None);
        };
        if matches.next().is_some() {
            return Err("Sandbox Create rejection listing is ambiguous");
        }
        bound
            .observe(
                &sandbox.workspace,
                &sandbox.name,
                &sandbox.id,
                &sandbox.labels,
            )
            .map_err(|_| "Sandbox Create rejection listing identity conflicts")?;
        Ok(Some(sandbox))
    }

    /// Validates complete stock inventory against the admitted incarnation map under `ExecCtx` (D5).
    pub(crate) async fn inventory_incarnations_with_ctx(
        &self,
        ctx: &ExecCtx,
        scope: ProviderScope<'_>,
        rows: &[IncarnationRow<'_>],
        page_size: i32,
    ) -> Result<ProviderInventory<SandboxRef>, AddressError> {
        ctx.run_cancellable(self.inventory_incarnations_inner(scope, rows, page_size))
            .await
            .map_err(|_| AddressError::Unknown)?
    }

    /// Validates complete stock inventory against the admitted incarnation map.
    #[cfg(test)]
    pub(crate) async fn inventory_incarnations(
        &self,
        scope: ProviderScope<'_>,
        rows: &[IncarnationRow<'_>],
        page_size: i32,
    ) -> Result<ProviderInventory<SandboxRef>, AddressError> {
        self.inventory_incarnations_inner(scope, rows, page_size)
            .await
    }

    async fn inventory_incarnations_inner(
        &self,
        scope: ProviderScope<'_>,
        rows: &[IncarnationRow<'_>],
        page_size: i32,
    ) -> Result<ProviderInventory<SandboxRef>, AddressError> {
        let client = self.connected().map_err(|_| AddressError::Unknown)?;
        let observed = client
            .workspace(scope.workspace)
            .list_all_sandboxes(ListOptions {
                page_size,
                ..Default::default()
            })
            .await
            .map_err(|_| AddressError::Unknown)?;
        let mut names = std::collections::HashSet::new();
        let mut ids = std::collections::HashSet::new();
        for sandbox in &observed {
            BoundAddress::observe_inventory(scope, rows, sandbox)?;
            if !names.insert(&sandbox.name) || !ids.insert(&sandbox.id) {
                return Err(AddressError::Conflict);
            }
        }
        Ok(ProviderInventory {
            observed,
            absence: AbsenceProof::EpochRenewalOnly,
        })
    }

    /// Dispatches name-addressed Delete under `ExecCtx` and reads back absence (D5).
    pub(crate) async fn delete_incarnation_with_ctx(
        &self,
        ctx: &ExecCtx,
        bound: &BoundAddress<'_, '_>,
        original_native_id: &str,
        original_attachment_generation: u64,
    ) -> Result<Absent, AddressError> {
        self.delete_incarnation_inner(
            ctx.as_deadline(),
            bound,
            original_native_id,
            original_attachment_generation,
        )
        .await
    }

    /// Dispatches name-addressed Delete under the caller's held row, then reads back absence.
    /// Stock inventory cannot join all accepted work, so release requires epoch renewal.
    #[cfg(test)]
    pub(crate) async fn delete_incarnation(
        &self,
        bound: &BoundAddress<'_, '_>,
        original_native_id: &str,
        original_attachment_generation: u64,
        deadline: tokio::time::Instant,
    ) -> Result<Absent, AddressError> {
        let deadline = ExecDeadline::from_std_deadline(deadline.into_std());
        self.delete_incarnation_inner(
            &deadline,
            bound,
            original_native_id,
            original_attachment_generation,
        )
        .await
    }

    async fn delete_incarnation_inner(
        &self,
        deadline: &ExecDeadline,
        bound: &BoundAddress<'_, '_>,
        original_native_id: &str,
        original_attachment_generation: u64,
    ) -> Result<Absent, AddressError> {
        deadline.check().map_err(|_| AddressError::Unknown)?;
        bound.check_delete(original_native_id, original_attachment_generation)?;
        let client = self.connected().map_err(|_| AddressError::Unknown)?;
        deadline
            .run_cancellable(async {
                if self.inspect_incarnation_inner(bound).await?.is_none() {
                    return Ok(Absent::AwaitingPhysicalProof);
                }
                let scoped = client.workspace(bound.scope().workspace);
                match scoped
                    .delete_sandbox(bound.name(), DeleteOptions::default())
                    .await
                {
                    Ok(receipt)
                        if matches!(
                            receipt.outcome,
                            DeletionOutcome::Completed | DeletionOutcome::Accepted
                        ) && receipt.sandbox_id.as_deref() == Some(original_native_id) => {}
                    Ok(_) => return Err(AddressError::Conflict),
                    Err(openshell_sdk::SdkError::NotFound { .. }) => {}
                    Err(_) => return Err(AddressError::Unknown),
                }
                while self.inspect_incarnation_inner(bound).await?.is_some() {
                    if deadline.sleep_bounded(READY_POLL_INITIAL_DELAY).await.is_err() {
                        return Err(AddressError::Unknown);
                    }
                }
                Ok(Absent::AwaitingPhysicalProof)
            })
            .await
            .map_err(|_| AddressError::Unknown)?
    }
}

impl EnvironmentProvider for NanoHostOpenShellClient {
    #[cfg(test)]
    type Template = SandboxSpec;
    #[cfg(test)]
    type Envelope = SandboxPolicy;
    #[cfg(test)]
    type Attachment = Vec<StorageMount>;
    #[cfg(test)]
    type CarrierOrder = (String, WorkerBootstrapRequest, OuterRouteProjection);
    type Sandbox = SandboxRef;
    #[cfg(test)]
    type Bridge = OpenSandboxBridge;
    #[cfg(test)]
    type Monitor = WorkerBootstrapMonitor;

    #[cfg(test)]
    async fn keep_present(
        &self,
        _operation_id: &str,
        order: KeepPresent<Self::Template, Self::Envelope, Self::Attachment, Self::CarrierOrder>,
    ) -> Result<Present<Self::Sandbox, Self::Bridge, Self::Monitor>, LifecycleEffectError> {
        match order {
            KeepPresent::Provision {
                template,
                envelope,
                attachment,
            } => self
                .create_sandbox(template, envelope, _operation_id, &attachment)
                .await
                .map(Present::Provisioned),
            KeepPresent::Carry((sandbox_name, worker_bootstrap, route_projection)) => {
                let sandbox_id = worker_bootstrap.sandbox_id.clone();
                let sandbox_integration_binding_ref =
                    worker_bootstrap.sandbox_integration_binding_ref.clone();
                let sandbox_binding_ref = worker_bootstrap.sandbox_binding_ref.clone();
                let mut exec_monitor = self
                    .exec_sandbox_worker_bootstrap(worker_bootstrap, &sandbox_name)
                    .await?;
                let (bridge, route_monitor) = tokio::select! {
                    bridge = self.open_sandbox_bridge(
                        &sandbox_name,
                        &sandbox_id,
                        sandbox_integration_binding_ref,
                        sandbox_binding_ref,
                        route_projection,
                    ) => match bridge {
                        Ok(bridge) => bridge,
                        Err(fault) => {
                            record_task_abort(MemberFailureSubject::HarnessResponse);
                            exec_monitor.response.abort();
                            return Err(fault.into());
                        }
                    },
                    _ = &mut exec_monitor.response => return Err(EpochFault::MemberExited(None).into()),
                };
                exec_monitor.bridge_route = Some(route_monitor);
                let harness_ready = bridge.harness_ready();
                if !harness_ready || !exec_monitor.is_live() {
                    return Err(EpochFault::MemberExited(None).into());
                }
                Ok(Present::Carried {
                    bridge,
                    monitor: exec_monitor,
                })
            }
        }
    }

    #[cfg(test)]
    async fn keep_absent(&self, order: KeepAbsent<'_, Self::Bridge>) -> Result<Absent, EpochFault> {
        match order {
            KeepAbsent::Carrier(bridge) => {
                self.close_sandbox_bridge(bridge).await?;
                Ok(Absent::CarrierClosed)
            }
            KeepAbsent::Sandbox {
                name,
                expected_native_id,
                timeout,
            } => {
                self.delete_sandbox(name, Some(expected_native_id), timeout)
                    .await?;
                Ok(Absent::AwaitingPhysicalProof)
            }
        }
    }

    async fn report_inventory(&self) -> Result<ProviderInventory<SandboxRef>, EpochFault> {
        let observed = self.list_sandboxes(ListOptions::default()).await?;
        let mut names = std::collections::HashSet::new();
        let mut ids = std::collections::HashSet::new();
        if observed.iter().any(|sandbox| {
            sandbox.name.is_empty()
                || sandbox.id.is_empty()
                || !names.insert(&sandbox.name)
                || !ids.insert(&sandbox.id)
        }) {
            return Err(EpochFault::IdentityMismatch);
        }
        Ok(ProviderInventory {
            observed,
            absence: AbsenceProof::EpochRenewalOnly,
        })
    }
}

#[cfg(test)]
impl NanoHostOpenShellClient {
    /// Reports the actual accepted identity before readiness polling in the stock fixture.
    pub(crate) fn fixture_track_accepted_create(
        &mut self,
    ) -> mpsc::UnboundedReceiver<(String, String)> {
        let (sender, receiver) = mpsc::unbounded_channel();
        self.fixture_accepted_create = Some(sender);
        receiver
    }

    /// Authenticates the stock provider's admitted identity before its delayed provisioning ends.
    pub(crate) async fn fixture_dispatch_pending_create(
        &self,
        bound: &BoundAddress<'_, '_>,
        original_intent: &str,
        mut spec: SandboxSpec,
        policy: SandboxPolicy,
        mounts: &[StorageMount],
        projection: &Path,
    ) -> Result<String, AddressError> {
        bound.create_labels(original_intent, &mut spec.labels)?;
        let request = Self::sandbox_create_request(
            spec,
            policy,
            (mounts, Some(projection)),
            bound.name().to_owned(),
            bound.scope().workspace,
        )
        .map_err(|_| AddressError::Conflict)?;
        let response = self
            .connected()
            .map_err(|_| AddressError::Unknown)?
            .raw_grpc()
            .create_sandbox(request)
            .await
            .map_err(|_| AddressError::Unknown)?;
        let meta = response
            .into_inner()
            .sandbox
            .and_then(|sandbox| sandbox.metadata)
            .ok_or(AddressError::Unknown)?;
        bound.observe(&meta.workspace, &meta.name, &meta.id, &meta.labels)?;
        Ok(meta.id)
    }

    /// Observes real Create dispatches, including refused provider calls.
    pub(crate) fn fixture_track_create_dispatch(&mut self) -> mpsc::UnboundedReceiver<String> {
        let (sender, receiver) = mpsc::unbounded_channel();
        self.fixture_create_dispatch = Some(sender);
        receiver
    }

    /// Shortens only the test caller's accepted-Create readiness deadline.
    pub(crate) fn fixture_create_ready_timeout(&mut self, timeout: Duration) {
        self.ready_timeout = timeout;
    }

    /// Installs a fixture-owned channel at the external Gateway boundary.
    pub(crate) fn fixture_client(&mut self, client: OpenShellClient) {
        self.client = Some(Arc::new(client));
    }
}

#[cfg(test)]
impl WorkerBootstrapMonitor {
    /// Creates a real response-task monitor for coordinator lifecycle regressions.
    pub(crate) fn from_test_task(
        response: JoinHandle<Result<WorkerBootstrapCompletion, EpochFault>>,
        bridge_route: WatchedTask<Result<(), h2::Error>>,
    ) -> Self {
        Self {
            response: WatchedTask::new(response),
            bridge_route: Some(bridge_route),
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::path::PathBuf;

    use openshell_sdk::SandboxPhase;
    use openshell_sdk::raw::proto::{
        ExecSandboxEvent, ExecSandboxExit, ExecSandboxStderr, ExecSandboxStdout, FilesystemPolicy,
        LandlockPolicy, ProcessPolicy, SandboxPolicy, exec_sandbox_event,
    };
    use tokio::sync::{mpsc, oneshot};
    use tokio::time::{Duration, timeout};
    use tokio_stream::wrappers::ReceiverStream;
    use tonic::Status;

    use super::{
        AbortOnDropJoin, CompiledOpenShellClient, LifecycleEffectKind, LifecycleEffectRequest,
        ReadinessFailure, TypedOpenShellLifecycleClient, WorkerBootstrapMonitor,
        classify_ready_observation, monitor_worker_bootstrap, storage_driver_config,
    };
    use crate::epoch_coordinator::CreateCertaintyLossPoint;
    use crate::persistent_volume::StorageMount;

    /// Exact fixed worker-entry vocabulary accepted from stdout.
    const WORKER_ENTRY_MARKER: &[u8] = b"OPENKIT_WORKER_SHIM_ENTRY_V1\n";

    /// Gives the composed debug SDK/session fixture enough stack without changing production.
    pub(crate) fn on_create_fixture_stack(test: impl FnOnce() + Send + 'static) {
        if let Err(panic) = std::thread::Builder::new()
            .name("native-create-fixture".into())
            .stack_size(16 * 1024 * 1024)
            .spawn(test)
            .expect("create fixture thread")
            .join()
        {
            std::panic::resume_unwind(panic);
        }
    }

    /// Shares RPC observations between the fixture peer and its assertions.
    type GatewayCalls = std::sync::Arc<std::sync::Mutex<Vec<(String, Vec<u8>)>>>;

    /// Records only fixture-owned RPC methods and request bytes for exact-name cleanup checks.
    pub(crate) struct CreateGatewayFixture {
        pub peer: tokio::task::JoinHandle<()>,
        pub calls: GatewayCalls,
    }

    /// Encodes a length-delimited fixture field in the pinned protobuf.
    fn field(tag: u8, value: &[u8]) -> Vec<u8> {
        let mut len = value.len();
        let mut bytes = vec![tag];
        while len >= 128 {
            bytes.push((len as u8 & 0x7f) | 0x80);
            len >>= 7;
        }
        bytes.push(len as u8);
        bytes.extend_from_slice(value);
        bytes
    }

    /// Encodes one pinned SandboxResponse without introducing another protobuf dependency.
    fn sandbox_response(
        id: &str,
        name: &str,
        phase: u8,
        identity: Option<(&str, &str)>,
    ) -> Vec<u8> {
        // openshell.proto: response.sandbox=1; sandbox.metadata=1, status=3.
        // datamodel.proto: metadata.id=1, name=2, labels=4, workspace=7; SandboxStatus.phase=6.
        let mut metadata = [field(0x0a, id.as_bytes()), field(0x12, name.as_bytes())].concat();
        if let Some((incarnation, epoch)) = identity {
            for (label, value) in [
                (crate::openshell_address::INCARNATION_LABEL, incarnation),
                (crate::openshell_address::EPOCH_LABEL, epoch),
            ] {
                if value.is_empty() {
                    continue;
                }
                let entry = [field(0x0a, label.as_bytes()), field(0x12, value.as_bytes())].concat();
                metadata.extend(field(0x22, &entry));
            }
            metadata.extend(field(0x3a, b"default"));
        }
        field(
            0x0a,
            &[field(0x0a, &metadata), field(0x1a, &[0x30, phase])].concat(),
        )
    }

    /// Runs only the external gRPC peer; the production SDK and lifecycle mapping stay intact.
    pub(crate) async fn create_gateway_fixture(
        case: &'static str,
    ) -> (openshell_sdk::OpenShellClient, CreateGatewayFixture) {
        create_gateway_fixture_for(case, "sandbox-one", None).await
    }

    /// Runs the scripted Gateway with the original provider name and immutable lineage.
    pub(crate) async fn create_gateway_fixture_for(
        case: &'static str,
        sandbox: &str,
        identity: Option<(&str, &str)>,
    ) -> (openshell_sdk::OpenShellClient, CreateGatewayFixture) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let calls = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = calls.clone();
        let sandbox = sandbox.to_owned();
        let identity =
            identity.map(|(incarnation, epoch)| (incarnation.to_owned(), epoch.to_owned()));
        let peer = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut connection = h2::server::handshake(socket).await.unwrap();
            let mut handlers = tokio::task::JoinSet::new();
            let deleted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            loop {
                tokio::select! {
                    completion = handlers.join_next(), if !handlers.is_empty() => {
                        completion.unwrap().expect("Gateway handler assertions");
                    }
                    stream = connection.accept() => {
                        let Some(stream) = stream else { break };
                        let (request, mut respond) = stream.expect("Gateway H2 stream");
                        let method = request.uri().path().rsplit('/').next().unwrap().to_string();
                        let observed = observed.clone();
                        let deleted = deleted.clone();
                        let sandbox = sandbox.clone();
                        let identity = identity.clone();
                        handlers.spawn(async move {
                            let sandbox = sandbox.as_str();
                            let identity = identity
                                .as_ref()
                                .map(|(incarnation, epoch)| (incarnation.as_str(), epoch.as_str()));
                            let mut body = request.into_body();
                            let mut bytes = Vec::new();
                            // Interactive execution keeps stdin open until the exit event.
                            // Read its initial gRPC frame, not EOF, before supplying file bytes.
                            if method == "ExecSandboxInteractive" && case == "ready-export" {
                                while bytes.len() < 5 || bytes.len() < 5 + u32::from_be_bytes(
                                    bytes[1..5].try_into().unwrap()
                                ) as usize {
                                    let chunk = body.data().await.unwrap().unwrap();
                                    body.flow_control().release_capacity(chunk.len()).unwrap();
                                    bytes.extend_from_slice(&chunk);
                                }
                                assert!(bytes.windows(sandbox.len()).any(|v| v == sandbox.as_bytes()));
                                observed.lock().unwrap().push((method, bytes));
                                let mut output = respond.send_response(
                                    http::Response::builder().status(200)
                                        .header("content-type", "application/grpc").body(()).unwrap(),
                                    false,
                                ).unwrap();
                                // ExecSandboxEvent: stdout.data, then exit with status 0.
                                for event in [field(0x0a, &field(0x0a, b"proof\n")), field(0x1a, &[])] {
                                    let mut frame = vec![0];
                                    frame.extend_from_slice(&(event.len() as u32).to_be_bytes());
                                    frame.extend_from_slice(&event);
                                    output.send_data(bytes::Bytes::from(frame), false).unwrap();
                                }
                                let mut trailers = http::HeaderMap::new();
                                trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
                                output.send_trailers(trailers).unwrap();
                                return;
                            }
                            while let Some(chunk) = body.data().await {
                                let chunk = chunk.unwrap();
                                body.flow_control().release_capacity(chunk.len()).unwrap();
                                bytes.extend_from_slice(&chunk);
                            }
                            if matches!(method.as_str(), "GetSandbox" | "DeleteSandbox") {
                                // Name is the pinned native lookup key for both deletion and NotFound proof.
                                let name = sandbox.as_bytes();
                                let mut expected = vec![0, 0, 0, 0, (name.len() + 13) as u8, 0x0a, name.len() as u8];
                                expected.extend_from_slice(name);
                                expected.extend_from_slice(b"\x12\x09\x0a\x07default");
                                assert_eq!(bytes, expected, "native cleanup must address the exact expected name in the default workspace");
                            }
                            if method == "ListSandboxes" && identity.is_some() {
                                let expected = field(0x22, &field(0x0a, b"default"));
                                assert_eq!(&bytes[5..], expected, "rejection listing must cover the complete original workspace");
                            }
                            let first_rejection_listing = {
                                let mut calls = observed.lock().unwrap();
                                let first = !calls.iter().any(|(previous, _)| previous == "ListSandboxes");
                                calls.push((method.clone(), bytes));
                                first
                            };
                            if method == "CreateSandbox" && case == "create-reply-lost" {
                                respond.send_reset(h2::Reason::NO_ERROR);
                                return;
                            }
                            let absent = deleted.load(std::sync::atomic::Ordering::SeqCst);
                            if (method == "DeleteSandbox" && case == "delete-stalled")
                                || (method == "GetSandbox" && absent && case == "absence-stalled")
                                || (method == "GetSandbox" && !absent && case == "ready-stalled") {
                                std::future::pending::<()>().await;
                            }
                            let (code, payload) = match method.as_str() {
                                "ListSandboxes" if case == "fresh-empty" => ("0", Vec::new()),
                                "ListSandboxes" if case == "fresh-present" => ("0", sandbox_response("native-id", sandbox, 2, identity)),
                                "ListSandboxes" if identity.is_some() => match case {
                                    "rejected-present" => ("0", sandbox_response("native-id", sandbox, 2, identity)),
                                    "rejected-reproof-conflict" if first_rejection_listing => ("0", Vec::new()),
                                    "rejected-reproof-conflict" => ("0", sandbox_response("different-native-id", sandbox, 2, identity)),
                                    "rejected-foreign" => ("0", sandbox_response("foreign-id", "foreign-sandbox", 2, identity)),
                                    "rejected-conflicting-name" => ("0", sandbox_response("foreign-id", sandbox, 2,
                                        identity.map(|(_, epoch)| ("sbxi_019af584-1234-7abc-8123-456789abcdee", epoch)))),
                                    "rejected-missing-label" => ("0", sandbox_response("foreign-id", sandbox, 2, Some(("", identity.unwrap().1)))),
                                    "invalid-argument" | "invalid-argument-delete-not-found"
                                    | "failed-precondition" | "resource-exhausted" => ("0", Vec::new()),
                                    _ => ("14", Vec::new()),
                                },
                                "CreateSandbox" => match case {
                                    "invalid-argument" | "invalid-argument-delete-not-found"
                                        | "rejected-present" | "rejected-foreign"
                                        | "rejected-conflicting-name" | "rejected-missing-label"
                                        | "rejected-reproof-conflict"
                                        | "delete-not-found-unproved" | "delete-unproved" | "absence-error"
                                        | "absence-unproved" | "delete-stalled" | "absence-stalled" => ("3", Vec::new()),
                                    "failed-precondition" => ("9", Vec::new()),
                                    "resource-exhausted" => ("8", Vec::new()),
                                    "unavailable" => ("14", Vec::new()),
                                    "deadline" => ("4", Vec::new()),
                                    "aborted" => ("10", Vec::new()),
                                    "already-exists" => ("6", Vec::new()),
                                    "invalid-response" => ("0", Vec::new()),
                                    "wrong-name" => ("0", sandbox_response("native-id", "other-name", 1, identity)),
                                    _ => ("0", sandbox_response("native-id", sandbox, 1, identity)),
                                },
                                "GetSandbox" if absent && matches!(case, "absence-error" | "delete-not-found-unproved") => ("14", Vec::new()),
                                "GetSandbox" if absent && case != "absence-unproved" => ("5", Vec::new()),
                                "GetSandbox" => match case {
                                    "observation-unproved" => ("14", Vec::new()),
                                    "wrong-id" => ("0", sandbox_response("other-id", sandbox, 2, identity)),
                                    "wrong-error-id" => ("0", sandbox_response("other-id", sandbox, 3, identity)),
                                    "wrong-pending-name" => ("0", sandbox_response("native-id", "other-name", 1, identity)),
                                    "timeout" => ("0", sandbox_response("native-id", sandbox, 1, identity)),
                                    "foreign-delete-completed" | "foreign-delete-accepted" | "ready-collection" | "ready-export" => ("0", sandbox_response("native-id", sandbox, 2, identity)),
                                    _ => ("0", sandbox_response("native-id", sandbox, 3, identity)),
                                },
                                "DeleteSandbox" => {
                                    deleted.store(true, std::sync::atomic::Ordering::SeqCst);
                                    (match case {
                                        "delete-unproved" => "14",
                                        "invalid-argument-delete-not-found" | "delete-not-found-unproved" => "5",
                                        _ => "0",
                                    }, match case {
                                        "foreign-delete-completed" => b"\x10\x01\x1a\x08other-id".to_vec(),
                                        "foreign-delete-accepted" => b"\x10\x02\x1a\x08other-id".to_vec(),
                                        _ => b"\x10\x01\x1a\x09native-id".to_vec(),
                                    })
                                }
                                // Receipt witnesses deliberately have no Worker Shim endpoint.
                            "ExecSandbox" if case == "foreign-delete-completed" => ("14", Vec::new()),
                            _ => panic!("unexpected Gateway method {method}"),
                            };
                            if code != "0" && case == "rejected-present" && method == "CreateSandbox" {
                                let mut stream = respond.send_response(http::Response::builder().status(200)
                                    .header("content-type", "application/grpc")
                                    .body(()).unwrap(), false).unwrap();
                                let mut trailers = http::HeaderMap::new();
                                trailers.insert("grpc-status", http::HeaderValue::from_static(code));
                                stream.send_trailers(trailers).unwrap();
                            } else if code != "0" {
                                respond.send_response(http::Response::builder().status(200)
                                    .header("content-type", "application/grpc")
                                    .header("grpc-status", code).body(()).unwrap(), true).unwrap();
                            } else {
                                let mut stream = respond.send_response(http::Response::builder().status(200)
                                    .header("content-type", "application/grpc").body(()).unwrap(), false).unwrap();
                                let mut frame = vec![0];
                                frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
                                frame.extend_from_slice(&payload);
                                stream.send_data(bytes::Bytes::from(frame), false).unwrap();
                                let mut trailers = http::HeaderMap::new();
                                trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
                                stream.send_trailers(trailers).unwrap();
                            }
                        });
                    }
                }
            }
            while let Some(completion) = handlers.join_next().await {
                completion.expect("Gateway handler assertions");
            }
        });
        let channel = tonic::transport::Endpoint::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        (
            openshell_sdk::OpenShellClient::from_parts(
                channel,
                openshell_sdk::EdgeAuthInterceptor::noop(),
            ),
            CreateGatewayFixture { peer, calls },
        )
    }

    /// Both the ready deadline and failed absence proof use the production bounded cleanup path.
    #[test]
    fn create_failure_ready_timeout_and_unproved_absence_are_bounded() {
        on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    for case in [
                        "timeout",
                        "ready-stalled",
                        "absence-unproved",
                        "delete-stalled",
                        "absence-stalled",
                    ] {
                        let ready_timeout = matches!(case, "timeout" | "ready-stalled");
                        let (sdk, fixture) = create_gateway_fixture(case).await;
                        let mut client = super::NanoHostOpenShellClient::new("fixture".into(), PathBuf::new());
                        client.fixture_client(sdk);
                        tokio::time::pause();
                        let started = tokio::time::Instant::now();
                        let create = client.create_sandbox(
                            openshell_sdk::SandboxSpec {
                                name: Some("sandbox-one".into()),
                                image: Some("fixture-image".into()),
                                labels: Default::default(),
                                environment: Default::default(),
                                providers: Vec::new(),
                                gpu: false,
                                ..Default::default()
                            },
                            SandboxPolicy::default(),
                            "request-one",
                            &[],
                        );
                        tokio::pin!(create);
                        let mut advanced = false;
                        let mut result = None;
                        for _ in 0..100_000 {
                            tokio::select! {
                                biased;
                                outcome = &mut create => { result = Some(outcome); break; }
                                () = tokio::task::yield_now() => {}
                            }
                            let advance = {
                                let calls = fixture.calls.lock().unwrap();
                                let deleted_at = calls
                                    .iter()
                                    .position(|(method, _)| method == "DeleteSandbox");
                                !advanced
                                    && if ready_timeout {
                                        calls.iter().any(|(method, _)| method == "GetSandbox")
                                    } else if case == "delete-stalled" {
                                        deleted_at.is_some()
                                    } else {
                                        deleted_at.is_some_and(|at| {
                                            calls[at + 1..]
                                                .iter()
                                                .any(|(method, _)| method == "GetSandbox")
                                        })
                                    }
                            };
                            if advance {
                                tokio::time::advance(Duration::from_secs(119)).await;
                                for _ in 0..1_000 {
                                    tokio::select! {
                                        biased;
                                        _ = &mut create => panic!("the production deadline expired before 120 seconds"),
                                        () = tokio::task::yield_now() => {}
                                    }
                                }
                                if ready_timeout {
                                    assert!(
                                        !fixture
                                            .calls
                                            .lock()
                                            .unwrap()
                                            .iter()
                                            .any(|(method, _)| method == "DeleteSandbox"),
                                        "a pending create cannot enter timeout cleanup before its ready deadline"
                                    );
                                }
                                tokio::time::advance(Duration::from_secs(1)).await;
                                // Tokio's timer driver can settle the deadline on its next millisecond tick.
                                tokio::time::advance(Duration::from_millis(1)).await;
                                advanced = true;
                            }
                        }
                        assert!(
                            advanced,
                            "fixture must reach the bounded production observation"
                        );
                        let result = result.unwrap_or_else(|| {
                            let calls = fixture.calls.lock().unwrap();
                            let methods: Vec<_> = calls.iter().map(|(method, _)| method.as_str()).collect();
                            panic!("case={case}: native deadline did not settle; elapsed={:?}; RPCs={methods:?}",
                                tokio::time::Instant::now() - started);
                        });
                        eprintln!("native deadline case={case} elapsed={:?} result={result:?}",
                            tokio::time::Instant::now() - started);
                        assert!(
                            matches!(
                                result,
                                Err(super::LifecycleEffectError::Epoch(
                                    crate::epoch_coordinator::EpochFault::CreateOutcomeUncertain(_)
                                ))
                            ),
                            "case={case}: accepted Create timeout or incomplete cleanup must fence the epoch"
                        );
                        let elapsed = tokio::time::Instant::now() - started;
                        assert!(
                            elapsed >= Duration::from_secs(120)
                                && elapsed <= Duration::from_secs(120) + Duration::from_millis(1)
                        );
                        {
                            let calls = fixture.calls.lock().unwrap();
                            let deletion = calls
                                .iter()
                                .position(|(method, _)| method == "DeleteSandbox");
                            if ready_timeout {
                                assert!(deletion.is_none(), "timed-out accepted Create must keep the claim for fencing");
                            } else if case != "delete-stalled" {
                                assert!(
                                    calls[deletion.expect("exact-name cleanup") + 1..]
                                        .iter()
                                        .any(|(method, _)| method == "GetSandbox"),
                                    "delete acknowledgement alone cannot prove absence"
                                );
                            } else {
                                assert!(deletion.is_some());
                            }
                        }
                        fixture.peer.abort();
                        if let Err(error) = fixture.peer.await {
                            assert!(error.is_cancelled(), "Gateway peer assertions: {error}");
                        }
                        tokio::time::resume();
                    }
                });
        });
    }

    #[tokio::test]
    async fn dropping_an_unfinished_route_join_aborts_it() {
        let started = std::sync::Arc::new(tokio::sync::Notify::new());
        let dropped = std::sync::Arc::new(tokio::sync::Notify::new());
        let started_task = std::sync::Arc::clone(&started);
        let dropped_task = std::sync::Arc::clone(&dropped);
        let started_wait = started.notified();
        tokio::pin!(started_wait);
        let guard = AbortOnDropJoin::new(tokio::spawn(async move {
            let _drop_notice = DropNotice(dropped_task);
            started_task.notify_one();
            std::future::pending::<()>().await
        }));
        started_wait.await;
        let dropped_wait = dropped.notified();
        tokio::pin!(dropped_wait);
        drop(guard);
        timeout(Duration::from_secs(2), dropped_wait)
            .await
            .expect("dropping the route join aborts the task");
    }

    struct DropNotice(std::sync::Arc<tokio::sync::Notify>);

    impl Drop for DropNotice {
        fn drop(&mut self) {
            self.0.notify_one();
        }
    }

    #[test]
    fn retained_storage_uses_the_pinned_docker_bind_driver_shape() {
        let config = storage_driver_config(&[StorageMount {
            source: PathBuf::from("/var/lib/openkit/nanohost-work/association/volumes/volume"),
            target: "/workspace".into(),
            credential: None,
        }])
        .unwrap()
        .unwrap();
        let docker = match config.fields["docker"].kind.as_ref() {
            Some(prost_types::value::Kind::StructValue(docker)) => docker,
            _ => panic!("driver-keyed Docker config"),
        };
        let mounts = match docker.fields["mounts"].kind.as_ref() {
            Some(prost_types::value::Kind::ListValue(mounts)) => mounts,
            _ => panic!("Docker mount list"),
        };
        let mount = match mounts.values[0].kind.as_ref() {
            Some(prost_types::value::Kind::StructValue(mount)) => mount,
            _ => panic!("Docker mount object"),
        };
        assert_eq!(
            mount.fields["type"].kind,
            Some(prost_types::value::Kind::StringValue("bind".into()))
        );
        assert_eq!(
            mount.fields["source"].kind,
            Some(prost_types::value::Kind::StringValue(
                "/var/lib/openkit/nanohost-work/association/volumes/volume".into()
            ))
        );
        assert_eq!(
            mount.fields["target"].kind,
            Some(prost_types::value::Kind::StringValue("/workspace".into()))
        );
        assert_eq!(
            mount.fields["read_only"].kind,
            Some(prost_types::value::Kind::BoolValue(false))
        );
        assert_eq!(
            mount.fields["selinux_label"].kind,
            Some(prost_types::value::Kind::StringValue("private".into()))
        );
        assert_eq!(mount.fields.len(), 5);
    }

    /// Builds one real stdout response event for monitor behavior checks.
    fn stdout_event(data: impl Into<Vec<u8>>) -> Result<ExecSandboxEvent, Status> {
        Ok(ExecSandboxEvent {
            payload: Some(exec_sandbox_event::Payload::Stdout(ExecSandboxStdout {
                data: data.into(),
            })),
        })
    }

    /// Builds one real stderr response event for monitor behavior checks.
    fn stderr_event(data: impl Into<Vec<u8>>) -> Result<ExecSandboxEvent, Status> {
        Ok(ExecSandboxEvent {
            payload: Some(exec_sandbox_event::Payload::Stderr(ExecSandboxStderr {
                data: data.into(),
            })),
        })
    }

    /// Builds one real Exit response event for monitor behavior checks.
    fn exit_event(exit_code: i32) -> Result<ExecSandboxEvent, Status> {
        Ok(ExecSandboxEvent {
            payload: Some(exec_sandbox_event::Payload::Exit(ExecSandboxExit {
                exit_code,
            })),
        })
    }

    /// Requires one response sequence to fail through the value-free member fault.
    async fn assert_worker_monitor_rejected(
        label: &str,
        events: Vec<Result<ExecSandboxEvent, Status>>,
    ) {
        let (marker_ready_tx, _marker_ready_rx) = oneshot::channel();
        let result = monitor_worker_bootstrap(tokio_stream::iter(events), marker_ready_tx).await;
        assert!(
            matches!(
                result,
                Err(crate::epoch_coordinator::EpochFault::MemberExited(None))
            ),
            "worker monitor accepted {label}"
        );
    }

    /** Requires the production client to implement the typed lifecycle boundary. */
    fn require_typed_client<T: TypedOpenShellLifecycleClient>() {}

    #[test]
    fn wp3a_u3a1_uses_the_compiled_typed_openshell_client_boundary() {
        require_typed_client::<CompiledOpenShellClient>();
    }

    #[test]
    fn classifies_only_bounded_ready_observations() {
        let cases = [
            (
                "observation failure",
                Err(()),
                false,
                Err(ReadinessFailure::Uncertain(
                    CreateCertaintyLossPoint::ReadyObservationUnproved,
                )),
            ),
            (
                "error phase",
                Ok((SandboxPhase::Error, "sandbox-id", "sandbox-name")),
                false,
                Err(ReadinessFailure::Uncertain(
                    CreateCertaintyLossPoint::ReadyErrorPhase,
                )),
            ),
            (
                "deadline",
                Ok((SandboxPhase::Provisioning, "sandbox-id", "sandbox-name")),
                true,
                Err(ReadinessFailure::Uncertain(
                    CreateCertaintyLossPoint::ReadyTimeout,
                )),
            ),
            (
                "pending",
                Ok((SandboxPhase::Provisioning, "sandbox-id", "sandbox-name")),
                false,
                Ok(false),
            ),
            (
                "ready",
                Ok((SandboxPhase::Ready, "sandbox-id", "sandbox-name")),
                false,
                Ok(true),
            ),
            (
                "ready identity mismatch",
                Ok((SandboxPhase::Ready, "other-id", "sandbox-name")),
                false,
                Err(ReadinessFailure::IdentityMismatch),
            ),
            (
                "ready name mismatch",
                Ok((SandboxPhase::Ready, "sandbox-id", "other-name")),
                false,
                Err(ReadinessFailure::IdentityMismatch),
            ),
        ];
        for (label, observation, deadline_reached, expected) in cases {
            assert_eq!(
                classify_ready_observation(
                    observation,
                    "sandbox-id",
                    "sandbox-name",
                    deadline_reached,
                ),
                expected,
                "unexpected classification for {label}"
            );
        }
    }

    #[test]
    fn nhc_imp_5o_connects_only_through_one_namespace_entering_thread() {
        let production = include_str!("openshell_client.rs")
            .split_once("\n#[cfg(test)]\n/// Classification of static provider activation failure at the delivery point (H-P4 / H-P5).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum StaticProviderActivationError {
    /// Read-only preflight refused or aborted BEFORE any Gateway provider write RPC was sent.
    PreWriteRefused(crate::openshell_provider::ProviderRefusal),
    /// Failed or aborted AT OR AFTER the first Gateway provider write RPC (`ImportProviderProfiles`,
    /// `CreateProvider`, `AttachSandboxProvider`, or post-write confirmation).
    PostWriteUnproved(crate::openshell_provider::ProviderRefusal),
}

impl NanoHostOpenShellClient {")
            .expect("OpenShell client production section")
            .0;
        let setns_declaration = production
            .split_once("unsafe extern \"C\" {")
            .expect("Linux setns declaration")
            .1
            .split_once("/// Calls Linux `setns`")
            .expect("end of Linux setns declaration")
            .0;
        assert_eq!(
            setns_declaration
                .matches("#[link_name = \"setns\"]")
                .count(),
            1
        );
        assert_eq!(
            setns_declaration
                .matches("fn linux_setns(fd: i32, namespace_type: i32) -> i32;")
                .count(),
            1
        );
        let setns_wrapper = production
            .split_once("unsafe fn setns(fd: i32, namespace_type: i32) -> i32 {")
            .expect("setns wrapper")
            .1
            .split_once("/// The compiled stock OpenShell SDK client")
            .expect("end of setns wrapper")
            .0;
        assert_eq!(
            setns_wrapper
                .matches("linux_setns(fd, namespace_type)")
                .count(),
            1
        );
        assert_eq!(setns_wrapper.matches("\n        -1\n").count(), 1);

        let connect = production
            .split_once("pub async fn connect(&mut self)")
            .expect("Gateway connect owner")
            .1
            .split_once("/// Proves the connected Gateway")
            .expect("end of Gateway connect owner")
            .0;
        let connector_start = connect
            .find("let connector = service_fn")
            .expect("dedicated connector owner");
        let connector_end = connect
            .find("let channel: Channel")
            .expect("end of dedicated connector owner");
        let connector = &connect[connector_start..connector_end];
        let exact_host = connector
            .find("filter(|host| *host == \"127.0.0.1\")")
            .expect("exact Gateway connector host");
        let exact_port = connector
            .find("filter(|port| *port == 17670)")
            .expect("exact Gateway connector port");
        let dedicated_thread = connector
            .find("let worker = crate::attempt_runtime::spawn_epoch_thread")
            .expect("dedicated connector thread");
        let namespace_entry = connector
            .find("if unsafe { setns(namespace_descriptor.as_raw_fd(), CLONE_NEWNET) } != 0")
            .expect("setns failure polarity");
        let namespace_failure = connector[namespace_entry..]
            .find("return Err(io::Error::last_os_error())")
            .map(|offset| namespace_entry + offset)
            .expect("setns fail-closed result");
        let socket_connect = connector
            .find("TcpStream::connect((host.as_str(), port))")
            .expect("post-setns Gateway socket");
        assert!(
            exact_host < exact_port
                && exact_port < dedicated_thread
                && dedicated_thread < namespace_entry
                && namespace_entry < namespace_failure
                && namespace_failure < socket_connect
        );
        assert_eq!(connector.matches("spawn_epoch_thread").count(), 1);
        assert_eq!(connector.matches("setns(").count(), 1);
        assert_eq!(connector.matches("TcpStream::connect").count(), 1);

        let typed_connect = connect
            .find(".connect_with_connector(connector)")
            .expect("typed dedicated connector consumption");
        assert!(connector_end < typed_connect);
        assert_eq!(connect.matches("connect_with_connector(").count(), 1);
        assert!(!connect.contains("endpoint.connect("));
        assert!(!connect.contains(".connect().await"));
    }

    #[tokio::test]
    async fn wp5_worker_entry_marker_accepts_every_stdout_split_boundary() {
        for split in 0..=WORKER_ENTRY_MARKER.len() {
            let (marker_ready_tx, marker_ready_rx) = oneshot::channel();
            let completion = monitor_worker_bootstrap(
                tokio_stream::iter(vec![
                    stdout_event(Vec::new()),
                    stdout_event(WORKER_ENTRY_MARKER[..split].to_vec()),
                    stderr_event(Vec::new()),
                    stdout_event(WORKER_ENTRY_MARKER[split..].to_vec()),
                    exit_event(0),
                    stdout_event(Vec::new()),
                    stderr_event(Vec::new()),
                ]),
                marker_ready_tx,
            )
            .await
            .expect("complete marker, one Exit, and clean EOF must settle");
            marker_ready_rx
                .await
                .expect("the complete marker must release bootstrap readiness");
            assert!(completion.monitor_exit, "split {split} missed Exit");
            assert!(completion.clean_response, "split {split} missed clean EOF");
            assert_eq!(completion.exit_status, 0, "split {split} changed Exit");
        }
    }

    #[tokio::test]
    async fn wp5_worker_entry_marker_releases_readiness_only_when_complete_and_not_completion() {
        let (event_tx, event_rx) = mpsc::channel(4);
        let (marker_ready_tx, mut marker_ready_rx) = oneshot::channel();
        let monitor = tokio::spawn(monitor_worker_bootstrap(
            ReceiverStream::new(event_rx),
            marker_ready_tx,
        ));
        let final_byte = WORKER_ENTRY_MARKER.len() - 1;

        event_tx
            .send(stdout_event(WORKER_ENTRY_MARKER[..final_byte].to_vec()))
            .await
            .expect("send incomplete marker");
        assert!(
            timeout(Duration::from_millis(10), &mut marker_ready_rx)
                .await
                .is_err(),
            "an incomplete marker released readiness"
        );
        assert!(
            !monitor.is_finished(),
            "an incomplete marker settled the monitor"
        );

        event_tx
            .send(stdout_event(WORKER_ENTRY_MARKER[final_byte..].to_vec()))
            .await
            .expect("send final marker byte");
        timeout(Duration::from_secs(1), &mut marker_ready_rx)
            .await
            .expect("complete marker readiness deadline")
            .expect("complete marker readiness sender");
        assert!(
            !monitor.is_finished(),
            "the marker replaced terminal completion"
        );

        event_tx.send(exit_event(0)).await.expect("send one Exit");
        tokio::task::yield_now().await;
        assert!(
            !monitor.is_finished(),
            "Exit without clean EOF settled the monitor"
        );

        drop(event_tx);
        let completion = monitor
            .await
            .expect("monitor task")
            .expect("one Exit followed by clean EOF");
        assert!(completion.monitor_exit);
        assert!(completion.clean_response);
        assert_eq!(completion.exit_status, 0);
    }

    /// Captures the actual journal sink in an isolated test child, not a formatter proxy.
    fn assert_task_outcome_log(kind: &str, test_name: &str) {
        const CHILD_KIND: &str = "OPENKIT_TEST_WATCHED_TASK_OUTCOME";
        if std::env::var(CHILD_KIND).ok().as_deref() == Some(kind) {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(task_outcome_fixture(kind));
            return;
        }
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", test_name, "--nocapture", "--test-threads=1"])
            .env(CHILD_KIND, kind)
            .output()
            .expect("owned diagnostic test child");
        assert!(output.status.success(), "diagnostic test child failed");
        let stderr = String::from_utf8(output.stderr).unwrap();
        let lines: Vec<_> = stderr
            .lines()
            .filter(|line| line.starts_with("nanohost watched task outcome "))
            .collect();
        let error_kind = if kind == "returned-err" {
            "member-exited"
        } else {
            "none"
        };
        assert_eq!(
            lines,
            [format!(
                "nanohost watched task outcome member=harness-response outcome={kind} error_kind={error_kind}"
            )]
        );
        if kind == "cancelled" {
            assert!(stderr.lines().any(|line| line
                == "nanohost watched task abort member=harness-response action=requested"));
        }
    }

    /// Drives the real response producer and completion classifier for each actual Tokio outcome.
    async fn task_outcome_fixture(kind: &str) {
        use crate::epoch_coordinator::{WatchedTask, fixture_finished_watched_task};
        let (events, incoming) = mpsc::channel(4);
        let mut keepalive = Some(events);
        match kind {
            "returned-ok" => {
                keepalive
                    .as_ref()
                    .unwrap()
                    .send(Ok(ExecSandboxEvent {
                        payload: Some(exec_sandbox_event::Payload::Stdout(ExecSandboxStdout {
                            data: WORKER_ENTRY_MARKER.to_vec(),
                        })),
                    }))
                    .await
                    .unwrap();
                keepalive
                    .as_ref()
                    .unwrap()
                    .send(Ok(ExecSandboxEvent {
                        payload: Some(exec_sandbox_event::Payload::Exit(ExecSandboxExit {
                            exit_code: 0,
                        })),
                    }))
                    .await
                    .unwrap();
                keepalive.take();
            }
            "returned-err" => {
                keepalive
                    .as_ref()
                    .unwrap()
                    .send(Err(Status::unavailable("untrusted-error-canary")))
                    .await
                    .unwrap();
                keepalive.take();
            }
            "panicked" => {
                keepalive
                    .as_ref()
                    .unwrap()
                    .send(Ok(ExecSandboxEvent { payload: None }))
                    .await
                    .unwrap();
            }
            "cancelled" => {}
            _ => panic!("invalid fixed test outcome"),
        }
        let (ready, _ready_receiver) = oneshot::channel();
        let stream = ReceiverStream::new(incoming);
        let response = if kind == "panicked" {
            super::spawn_bootstrap_monitor(
                tokio_stream::StreamExt::map(stream, |_| -> Result<ExecSandboxEvent, Status> {
                    panic!("untrusted-panic-canary")
                }),
                ready,
            )
        } else {
            super::spawn_bootstrap_monitor(stream, ready)
        };
        let route = WatchedTask::new(tokio::spawn(std::future::pending()));
        let monitor = WorkerBootstrapMonitor::from_test_task(response, route.clone());
        let tasks = monitor.task_handles().unwrap();
        if kind == "cancelled" {
            monitor.discard_after_sandbox_deletion();
        }
        tokio::time::timeout(Duration::from_secs(2), async {
            while !tasks.0.is_finished() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("actual task must complete before diagnostic observation");
        for _ in 0..2 {
            assert_eq!(
                fixture_finished_watched_task(&tasks).journal_tokens(),
                "subject=harness-response observation=finished"
            );
        }
        route.abort();
    }

    #[test]
    fn watched_task_logs_returned_ok() {
        assert_task_outcome_log(
            "returned-ok",
            "openshell_client::tests::watched_task_logs_returned_ok",
        );
    }

    #[test]
    fn watched_task_logs_returned_err() {
        assert_task_outcome_log(
            "returned-err",
            "openshell_client::tests::watched_task_logs_returned_err",
        );
    }

    #[test]
    fn watched_task_logs_panicked() {
        assert_task_outcome_log(
            "panicked",
            "openshell_client::tests::watched_task_logs_panicked",
        );
    }

    #[test]
    fn watched_task_logs_cancelled() {
        assert_task_outcome_log(
            "cancelled",
            "openshell_client::tests::watched_task_logs_cancelled",
        );
    }

    #[tokio::test]
    async fn nhc_fnd_060_definite_sandbox_deletion_discards_the_bootstrap_monitor() {
        let response = tokio::spawn(async {
            std::future::pending::<()>().await;
            unreachable!()
        });
        let abort = response.abort_handle();
        WorkerBootstrapMonitor {
            response: crate::epoch_coordinator::WatchedTask::new(response),
            bridge_route: None,
        }
        .discard_after_sandbox_deletion();
        tokio::task::yield_now().await;
        assert!(abort.is_finished());
    }

    #[tokio::test]
    async fn wp5_worker_entry_monitor_rejects_the_complete_invalid_matrix() {
        let mut duplicate_marker = WORKER_ENTRY_MARKER.to_vec();
        duplicate_marker.extend_from_slice(WORKER_ENTRY_MARKER);
        let mut prefixed_marker = b"x".to_vec();
        prefixed_marker.extend_from_slice(WORKER_ENTRY_MARKER);
        let mut suffixed_marker = WORKER_ENTRY_MARKER.to_vec();
        suffixed_marker.push(b'x');
        let incomplete = WORKER_ENTRY_MARKER[..WORKER_ENTRY_MARKER.len() - 1].to_vec();

        let cases = vec![
            ("EOF without marker", vec![]),
            ("Exit without marker", vec![exit_event(0)]),
            (
                "incomplete marker at EOF",
                vec![stdout_event(incomplete.clone())],
            ),
            (
                "incomplete marker before Exit",
                vec![stdout_event(incomplete), exit_event(0)],
            ),
            (
                "duplicate marker in one event",
                vec![stdout_event(duplicate_marker), exit_event(0)],
            ),
            (
                "duplicate marker in another event",
                vec![
                    stdout_event(WORKER_ENTRY_MARKER.to_vec()),
                    stdout_event(WORKER_ENTRY_MARKER.to_vec()),
                    exit_event(0),
                ],
            ),
            (
                "prefixed marker",
                vec![stdout_event(prefixed_marker), exit_event(0)],
            ),
            (
                "suffixed marker",
                vec![stdout_event(suffixed_marker), exit_event(0)],
            ),
            (
                "post-marker stdout",
                vec![
                    stdout_event(WORKER_ENTRY_MARKER.to_vec()),
                    stdout_event(b"x".to_vec()),
                    exit_event(0),
                ],
            ),
            (
                "pre-marker stderr",
                vec![stderr_event(b"x".to_vec()), exit_event(0)],
            ),
            (
                "post-marker stderr",
                vec![
                    stdout_event(WORKER_ENTRY_MARKER.to_vec()),
                    stderr_event(b"x".to_vec()),
                    exit_event(0),
                ],
            ),
            (
                "premature Exit",
                vec![exit_event(0), stdout_event(WORKER_ENTRY_MARKER.to_vec())],
            ),
            (
                "duplicate Exit",
                vec![
                    stdout_event(WORKER_ENTRY_MARKER.to_vec()),
                    exit_event(0),
                    exit_event(0),
                ],
            ),
            (
                "response event without payload",
                vec![
                    stdout_event(WORKER_ENTRY_MARKER.to_vec()),
                    Ok(ExecSandboxEvent { payload: None }),
                    exit_event(0),
                ],
            ),
            (
                "response failure before marker",
                vec![Err(Status::unavailable("response lost"))],
            ),
            (
                "response failure after marker",
                vec![
                    stdout_event(WORKER_ENTRY_MARKER.to_vec()),
                    Err(Status::unavailable("response lost")),
                ],
            ),
            (
                "complete marker EOF without Exit",
                vec![stdout_event(WORKER_ENTRY_MARKER.to_vec())],
            ),
        ];

        for (label, events) in cases {
            assert_worker_monitor_rejected(label, events).await;
        }
    }

    #[test]
    fn wp4_stock_bridge_orders_session_issue_forward_and_revocation_on_one_client() {
        let source = include_str!("openshell_client.rs")
            .split_once("\n#[cfg(test)]\n/// Classification of static provider activation failure at the delivery point (H-P4 / H-P5).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum StaticProviderActivationError {
    /// Read-only preflight refused or aborted BEFORE any Gateway provider write RPC was sent.
    PreWriteRefused(crate::openshell_provider::ProviderRefusal),
    /// Failed or aborted AT OR AFTER the first Gateway provider write RPC (`ImportProviderProfiles`,
    /// `CreateProvider`, `AttachSandboxProvider`, or post-write confirmation).
    PostWriteUnproved(crate::openshell_provider::ProviderRefusal),
}

impl NanoHostOpenShellClient {")
            .expect("OpenShell client production section")
            .0;
        let bridge = source
            .split_once("async fn open_sandbox_bridge_inner(")
            .expect("the stock bridge owner must be present")
            .1
            .split_once("/// Closes one bridge")
            .expect("end of the stock bridge owner")
            .0;
        let create_rpc = ["create", "_ssh_session"].concat();
        let forward_rpc = ["forward", "_tcp"].concat();
        let revoke_rpc = ["revoke", "_ssh_session"].concat();
        let create = bridge
            .find(&create_rpc)
            .expect("CreateSshSession must issue first");
        let forward = bridge
            .find(&forward_rpc)
            .expect("ForwardTcp must follow issuance");
        let revoke = bridge
            .find(&revoke_rpc)
            .expect("the short-lived session must be revoked or discarded");
        assert!(create < forward && forward < revoke);
        assert_eq!(
            bridge.matches(&forward_rpc).count(),
            1,
            "one source attempt owns one non-overlapping pair"
        );
        let fixed_target = bridge
            .find("SANDBOX_INTEGRATION_TARGET")
            .expect("one fixed bridge target");
        assert!(
            !bridge.contains("BRIDGE_REESTABLISH_HARD_BOUND"),
            "D5: open_sandbox_bridge_inner must use ExecCtx deadline, not a local 20s timer"
        );
        let attempt_loop = bridge.find("loop {").expect("bounded bridge attempt loop");
        let select = bridge
            .find("tokio::select!")
            .expect("Harness readiness and route completion race");
        let harness_ready = bridge[select..]
            .find("harness_ready_rx.recv()")
            .map(|position| select + position)
            .expect("exact Harness readiness observation");
        let success = bridge
            .find("OpenSandboxBridge::new")
            .expect("one authenticated current pair");
        let route_completion = bridge[select..]
            .find("&mut route_server")
            .map(|position| select + position)
            .expect("pre-ready route completion observation");
        let finished_state = bridge[..select]
            .rfind("let mut route_server_finished = false")
            .expect("active route handle state before select");
        let completion_record = bridge[route_completion..]
            .find("route_server_finished = true")
            .map(|position| route_completion + position)
            .expect("select completion records the consumed handle");
        let active_cleanup = bridge[completion_record..]
            .find("if !route_server_finished")
            .map(|position| completion_record + position)
            .expect("cleanup is guarded by an active handle");
        let abort = bridge[active_cleanup..]
            .find("route_server.abort()")
            .map(|position| active_cleanup + position)
            .expect("active attempt abort");
        let await_active = bridge[abort..]
            .find("route_server.await")
            .map(|position| abort + position)
            .expect("active attempt join");
        let backoff = bridge[await_active..]
            .find("sleep_bounded(Duration::from_millis(")
            .map(|position| await_active + position)
            .expect("short ExecCtx-bounded bridge attempt backoff");
        let final_revoke = bridge
            .rfind(&revoke_rpc)
            .expect("deadline revokes the shared SSH token");
        let final_failure = bridge
            .rfind("return Err(EpochFault::MemberExited(None))")
            .expect("deadline fails bridge admission");
        assert!(
            create < fixed_target
                && fixed_target < attempt_loop
                && attempt_loop < forward
                && forward < select
                && select < harness_ready
                && harness_ready < success
                && select < route_completion
                && finished_state < select
                && route_completion < completion_record
                && completion_record < active_cleanup
                && active_cleanup < abort
                && abort < await_active
                && await_active < backoff
                && backoff < final_revoke
                && final_revoke < final_failure,
            "bridge retries one completed pre-ready pair until exact Harness readiness or the existing hard bound"
        );
        assert!(!bridge[route_completion..backoff].contains("OpenSandboxBridge::new"));
        assert_eq!(bridge.matches("OpenSandboxBridge::new").count(), 1);
        assert_eq!(bridge.matches("spawn_epoch_standing_task").count(), 1);
        assert_eq!(bridge.matches("route_server.abort()").count(), 1);
        assert_eq!(bridge.matches("route_server.await").count(), 1);
        assert_eq!(bridge.matches(&create_rpc).count(), 1);
        assert_eq!(bridge.matches("SANDBOX_INTEGRATION_TARGET").count(), 1);
        assert!(bridge[attempt_loop..].contains("sandbox: sandbox_name.to_string()"));
        assert!(bridge[attempt_loop..].contains("authorization_token: session.token.clone()"));
        for forbidden in [
            ".exec_sandbox(",
            ".exec_sandbox_interactive(",
            ".create_sandbox(",
        ] {
            assert!(
                !bridge.contains(forbidden),
                "bridge attempt must not repeat {forbidden}"
            );
        }
    }

    #[test]
    fn wp5_lifecycle_effects_are_closed_identity_bound_and_use_existing_client_owners() {
        let policy = SandboxPolicy {
            version: 1,
            filesystem: Some(FilesystemPolicy {
                include_workdir: true,
                read_only: Vec::new(),
                read_write: vec!["/sandbox".to_string()],
            }),
            landlock: Some(LandlockPolicy {
                compatibility: "best_effort".to_string(),
            }),
            process: Some(ProcessPolicy {
                run_as_user: "sandbox".to_string(),
                run_as_group: "sandbox".to_string(),
            }),
            ..SandboxPolicy::default()
        };
        assert_eq!(policy.version, 1);
        let filesystem = policy.filesystem.as_ref().expect("filesystem policy");
        assert!(filesystem.include_workdir);
        assert_eq!(filesystem.read_write, ["/sandbox"]);
        assert_eq!(
            policy
                .landlock
                .as_ref()
                .map(|landlock| landlock.compatibility.as_str()),
            Some("best_effort")
        );
        assert_eq!(
            policy
                .process
                .as_ref()
                .map(|process| (process.run_as_user.as_str(), process.run_as_group.as_str())),
            Some(("sandbox", "sandbox"))
        );
        for (wire, expected) in [
            ("sandbox.create", LifecycleEffectKind::CreateSandbox),
            ("sandbox.delete", LifecycleEffectKind::DeleteSandbox),
            ("bridge.open", LifecycleEffectKind::OpenBridge),
            ("bridge.close", LifecycleEffectKind::CloseBridge),
        ] {
            assert_eq!(LifecycleEffectKind::parse(wire), Ok(expected));
        }
        for rejected in ["command.run", "gateway.forward", "sandbox.exec", ""] {
            assert!(
                LifecycleEffectKind::parse(rejected).is_err(),
                "accepted {rejected}"
            );
        }
        assert!(
            LifecycleEffectRequest::new(
                "request-lifecycle",
                "lease-a",
                "sandbox-a",
                LifecycleEffectKind::DeleteSandbox,
            )
            .validate_result_identity("request-other", "sandbox-a")
            .is_err()
        );

        let source = include_str!("openshell_client.rs");
        let handler = source
            .split_once("async fn execute_lifecycle_effect")
            .expect("the additive lifecycle effect handler must exist")
            .1
            .split_once("\n#[cfg(test)]\n/// Classification of static provider activation failure at the delivery point (H-P4 / H-P5).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum StaticProviderActivationError {
    /// Read-only preflight refused or aborted BEFORE any Gateway provider write RPC was sent.
    PreWriteRefused(crate::openshell_provider::ProviderRefusal),
    /// Failed or aborted AT OR AFTER the first Gateway provider write RPC (`ImportProviderProfiles`,
    /// `CreateProvider`, `AttachSandboxProvider`, or post-write confirmation).
    PostWriteUnproved(crate::openshell_provider::ProviderRefusal),
}

impl NanoHostOpenShellClient {")
            .expect("the handler remains production code")
            .0;
        for existing_owner in [
            "create_sandbox(",
            "delete_sandbox(",
            "open_sandbox_bridge(",
            "close_sandbox_bridge(",
            "exec_sandbox_worker_bootstrap(",
        ] {
            assert!(handler.contains(existing_owner), "missing {existing_owner}");
        }
        assert!(!handler.contains("exec_sandbox_interactive_worker_bootstrap("));
        let open_bridge = handler
            .split_once(
                "KeepPresent::Carry((sandbox_name, worker_bootstrap, route_projection)) => {",
            )
            .expect("closed carrier branch")
            .1
            .split_once("async fn keep_absent")
            .expect("end of keep present")
            .0;
        let mutable_monitor = open_bridge
            .find("let mut exec_monitor =")
            .expect("mutable bootstrap response monitor before bridge admission");
        let select = open_bridge
            .find("let (bridge, route_monitor) = tokio::select!")
            .expect("bridge admission must race bootstrap monitor completion");
        let select_block = open_bridge[select..]
            .split_once("};")
            .expect("bounded bridge/monitor race")
            .0;
        assert_eq!(select_block.matches(".open_sandbox_bridge(").count(), 1);
        assert_eq!(
            select_block.matches("&mut exec_monitor.response").count(),
            1
        );
        let monitor_arm = select_block
            .split_once("_ = &mut exec_monitor.response")
            .expect("value-free bootstrap monitor completion arm")
            .1;
        assert!(monitor_arm.contains("return Err(EpochFault::MemberExited(None).into())"));
        for forbidden in [
            ".await",
            "sleep(",
            "timeout(",
            "revoke_ssh_session",
            "eprintln!",
            "println!",
        ] {
            assert!(
                !monitor_arm.contains(forbidden),
                "monitor-first OpenBridge failure must not wait or expose {forbidden}"
            );
        }
        let harness_ready = open_bridge
            .find("bridge.harness_ready()")
            .expect("exact private-poll Harness readiness proof");
        let live_check = open_bridge
            .find("exec_monitor.is_live()")
            .expect("existing post-race monitor liveness proof");
        let retained = open_bridge
            .rfind("monitor: exec_monitor,")
            .expect("same bootstrap monitor retained on bridge success");
        assert!(
            mutable_monitor < select
                && select < harness_ready
                && select < live_check
                && harness_ready < retained
                && live_check < retained,
            "OpenBridge must race the mutable monitor before retaining one ready live Harness pair"
        );
        assert_eq!(open_bridge.matches("tokio::select!").count(), 1);
        assert_eq!(open_bridge.matches("exec_monitor.is_live()").count(), 1);
        let production = source
            .split_once("\n#[cfg(test)]\n/// Classification of static provider activation failure at the delivery point (H-P4 / H-P5).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum StaticProviderActivationError {
    /// Read-only preflight refused or aborted BEFORE any Gateway provider write RPC was sent.
    PreWriteRefused(crate::openshell_provider::ProviderRefusal),
    /// Failed or aborted AT OR AFTER the first Gateway provider write RPC (`ImportProviderProfiles`,
    /// `CreateProvider`, `AttachSandboxProvider`, or post-write confirmation).
    PostWriteUnproved(crate::openshell_provider::ProviderRefusal),
}

impl NanoHostOpenShellClient {")
            .expect("OpenShell client production section")
            .0;
        let create_owner = production
            .split_once("pub async fn create_sandbox")
            .expect("sandbox create owner")
            .1
            .split_once("/// Gets one sandbox")
            .expect("bounded sandbox create owner")
            .0;
        assert!(
            create_owner.contains("policy: SandboxPolicy"),
            "sandbox create must require the AEP-derived pinned policy"
        );
        let raw_request = create_owner
            .find("Self::sandbox_create_request(")
            .expect("pinned raw create request");
        let builder = create_owner
            .split_once("fn sandbox_create_request(")
            .expect("shared native request builder")
            .1;
        assert!(builder.contains("policy: Some(policy)"));
        let raw_create = create_owner
            .find(".create_sandbox(request)")
            .expect("raw create request dispatch");
        let create_request_unproved = create_owner
            .find("CreateCertaintyLossPoint::CreateRequestUnproved")
            .expect("unproved create request classification");
        let create_response_invalid = create_owner
            .find("CreateCertaintyLossPoint::CreateResponseInvalid")
            .expect("invalid create response classification");
        let accepted_identity = create_owner
            .find("expected_name != sandbox.name")
            .expect("accepted create identity validation");
        let deadline = create_owner
            .find("let deadline =")
            .expect("accepted create must establish the fixed Ready deadline");
        let get_sandbox = create_owner
            .find(".get_sandbox(&sandbox.name)")
            .expect("accepted create must use typed Ready observations");
        let classify = create_owner
            .find("classify_ready_observation(")
            .expect("typed Ready observations must retain closed failure classes");
        let ready_return = create_owner
            .find("return observation.map_err")
            .expect("only the identity-matched ready sandbox may return");
        assert!(
            raw_request < raw_create
                && raw_create < create_request_unproved
                && create_request_unproved < create_response_invalid
                && create_response_invalid < accepted_identity
                && accepted_identity < deadline
                && deadline < get_sandbox
                && get_sandbox < classify
                && classify < ready_return,
            "sandbox create must validate acceptance, classify typed Ready observations, then return"
        );
        for fixed_bound in [
            "Duration::from_millis(250)",
            "Duration::from_secs(2)",
            "Duration::from_secs(120)",
        ] {
            assert!(
                production.contains(fixed_bound),
                "missing Ready bound {fixed_bound}"
            );
        }
        assert!(!create_owner.contains(".wait_ready("));
        for required in [
            "exec_sandbox_interactive",
            "64 * 1024",
            "crate::file_transfer::FILE_BYTES",
            "exit_status",
            "stderr",
        ] {
            assert!(
                production.contains(required),
                "missing raw file stream rule {required}"
            );
        }
        assert!(!production.contains("openshell upload"));
        assert!(!production.contains("openshell download"));
        let interactive = production
            .split_once("pub async fn exec_sandbox_interactive(")
            .expect("fixed interactive file helper")
            .1
            .split_once("pub async fn exec_sandbox_worker_bootstrap(")
            .expect("end of fixed interactive file helper")
            .0;
        assert!(interactive.contains("ReceiverStream"));
        assert!(interactive.contains("[0_u8; FILE_EFFECT_CHUNK_BYTES]"));
        assert!(interactive.contains(".read_exact(&mut buffer[..wanted])"));
        assert!(!interactive.contains("read_to_end"));
        assert!(
            !interactive.contains("tokio::spawn"),
            "finite file-effect input must not use an independent producer task"
        );
        let start_send = interactive
            .find("input.send(start)")
            .expect("Start sent on the current sender");
        let raw_rpc = interactive
            .find(".exec_sandbox_interactive(ReceiverStream::new(input_rx))")
            .expect("raw bidirectional RPC admission");
        let chunk_loop = interactive
            .find("while remaining > 0")
            .expect("bounded sequential stdin chunks");
        let request_stream = interactive
            .find("stage=file-effect outcome=request-stream")
            .expect("fixed chunk-send failure classification");
        let event_stream = interactive
            .find("events.message()")
            .expect("response event consumption");
        let exit_event = interactive
            .find("exit_status = Some(event.exit_code)")
            .expect("retained sender through Exit");
        let sender_release = interactive
            .find("drop(input)")
            .expect("explicit sender release after response completion");
        let settlement = interactive
            .find("match exit_status")
            .expect("closed settlement classification");
        assert!(
            start_send < raw_rpc
                && raw_rpc < chunk_loop
                && chunk_loop < request_stream
                && request_stream < event_stream
                && event_stream < exit_event
                && exit_event < sender_release
                && sender_release < settlement,
            "file-effect input must retain its sender through response Exit, then release it before settlement"
        );
        let classifications = [
            "rpc-admission",
            "request-stream",
            "event-stream",
            "stderr",
            "invalid-event",
            "timeout",
            "nonzero-exit",
            "missing-exit",
        ]
        .map(|outcome| {
            let diagnostic = format!("eprintln!(\"stage=file-effect outcome={outcome}\")");
            let position = interactive
                .find(&diagnostic)
                .unwrap_or_else(|| panic!("missing fixed file effect outcome {outcome}"));
            assert_eq!(
                interactive.matches(&diagnostic).count(),
                1,
                "file effect outcome {outcome} must identify one exact branch"
            );
            position
        });
        assert!(
            classifications.windows(2).all(|pair| pair[0] < pair[1]),
            "file effect failure classification must follow rpc, request, event, stderr, invalid-event, timeout, nonzero, then missing-exit branch order"
        );
        assert!(!interactive.contains("stage=file-effect outcome=producer"));
        assert_eq!(
            interactive.matches("stage=file-effect outcome=").count(),
            classifications.len(),
            "file effect helper must expose only the fixed value-free outcome set"
        );
        assert_eq!(
            interactive.matches("eprintln!(").count(),
            classifications.len()
        );
        assert!(!interactive.contains("std::io::stderr"));
        let exit_match = interactive
            .split_once("match exit_status")
            .expect("closed file effect exit classification")
            .1;
        let successful_exit = exit_match
            .find("Some(exit_status @ (0 | 2 | 3))")
            .expect("closed file helper success exits");
        let timeout_exit = exit_match
            .find("Some(124)")
            .expect("exact upstream timeout exit");
        let timeout_diagnostic = exit_match
            .find("stage=file-effect outcome=timeout")
            .expect("fixed timeout classification");
        let nonzero_exit = exit_match.find("Some(_)").expect("other nonzero exit");
        let nonzero_diagnostic = exit_match
            .find("stage=file-effect outcome=nonzero-exit")
            .expect("fixed nonzero classification");
        let missing_exit = exit_match.find("None =>").expect("missing exit event");
        let missing_diagnostic = exit_match
            .find("stage=file-effect outcome=missing-exit")
            .expect("fixed missing-exit classification");
        assert!(
            successful_exit < timeout_exit
                && timeout_exit < timeout_diagnostic
                && timeout_diagnostic < nonzero_exit
                && nonzero_exit < nonzero_diagnostic
                && nonzero_diagnostic < missing_exit
                && missing_exit < missing_diagnostic,
            "exit classification must distinguish exact 124, other nonzero, and missing status"
        );
        let bootstrap = production
            .split_once("pub async fn exec_sandbox_worker_bootstrap(")
            .expect("fixed worker bootstrap owner")
            .1
            .split_once("/// Returns the connected SDK client")
            .expect("end of fixed worker bootstrap owner")
            .0;
        for bootstrap_rule in [
            "/usr/local/bin/openkit-worker-shim",
            "workdir: \"/workspace\"",
            "execution_timeout: None",
            "tty: false",
            "environment: HashMap::new()",
            "stdin: Vec::new()",
        ] {
            assert!(
                bootstrap.contains(bootstrap_rule),
                "missing fixed worker bootstrap rule {bootstrap_rule}"
            );
        }
        let validation = bootstrap
            .find("request.validate()?")
            .expect("validated static Harness bootstrap request");
        let unary = bootstrap
            .find(".exec_sandbox(ExecSandboxRequest {")
            .expect("raw unary worker bootstrap");
        let empty_stdin = bootstrap
            .find("stdin: Vec::new()")
            .expect("exact empty Harness stdin");
        assert!(validation < unary && unary < empty_stdin);
        assert!(!bootstrap.contains("--package"));
        assert!(!bootstrap.contains("/openkit/sessions/"));
        assert!(!production.contains("worker_control_token"));
        assert!(!production.contains("worker_inference_token"));
        assert_eq!(bootstrap.matches(".exec_sandbox(").count(), 1);
        for forbidden in [
            "exec_sandbox_interactive",
            "mpsc::channel",
            "ReceiverStream",
            "ExecSandboxInput",
            "drop(input)",
        ] {
            assert!(
                !bootstrap.contains(forbidden),
                "unary worker bootstrap retained interactive shape {forbidden}"
            );
        }
    }

    #[tokio::test]
    async fn l2_openshell_client_exec_ctx_honors_cancel_epoch_and_manual_deadline() {
        use std::sync::Arc;
        use crate::exec_ctx::{AttemptCancelHandle, Clock, EpochCancelToken, ExecCtx, ManualClock, OwnerBudget};
        use crate::host_control::AttemptId;

        // Verify connect() no longer installs client-local 10s/120s timeouts on the channel.
        let connect_src = include_str!("openshell_client.rs")
            .split_once("async fn connect_with_deadline(")
            .expect("connect_with_deadline")
            .1
            .split_once("pub(crate) async fn health_with_ctx(")
            .expect("end of connect_with_deadline")
            .0;
        assert!(!connect_src.contains(".timeout("));
        assert!(!connect_src.contains(".connect_timeout("));

        // Pre-cancelled / expired / epoch-failed ExecCtx aborts before touching any Gateway RPC.
        let epoch_id = "hepoch_01960000-0000-7000-8000-000000000001";
        let inc_id = "sbxi_01960000-0000-7000-8000-000000000001";
        let sandbox_name = crate::openshell_address::sandbox_name(inc_id).expect("sandbox name");
        let (sdk_client, _gateway) = create_gateway_fixture_for(
            "ready-stalled",
            &sandbox_name,
            Some((inc_id, epoch_id)),
        )
        .await;
        let mut client = super::NanoHostOpenShellClient::new(
            "https://127.0.0.1:17670".to_string(),
            PathBuf::from("/tmp"),
        );
        client.fixture_client(sdk_client);

        let clock = Arc::new(ManualClock::new(1_000));
        let cancel = AttemptCancelHandle::new();
        let epoch = EpochCancelToken::new();
        let ctx = ExecCtx::bind(
            AttemptId::for_test(201),
            OwnerBudget::new(60_000, None, None),
            clock.now(),
            clock.clone(),
            cancel.clone(),
            epoch.clone(),
        );
        cancel.cancel();
        assert!(client.health_with_ctx(&ctx).await.is_err());

        // In-flight create_projected_incarnation_with_ctx aborts promptly on ManualClock expiry
        // instead of waiting for any hardcoded 120s timer.
        let clock2 = Arc::new(ManualClock::new(2_000));
        let cancel2 = AttemptCancelHandle::new();
        let epoch2 = EpochCancelToken::new();
        let ctx2 = ExecCtx::bind(
            AttemptId::for_test(202),
            OwnerBudget::new(500, None, None),
            clock2.now(),
            clock2.clone(),
            cancel2,
            epoch2,
        );
        let scope = crate::openshell_address::ProviderScope {
            gateway: "https://127.0.0.1:17670",
            workspace: crate::openshell_address::GATEWAY_WORKSPACE,
            host_epoch: epoch_id,
        };
        let mut rows = [crate::openshell_address::IncarnationRow {
            scope,
            incarnation: inc_id,
            mapping_version: 1,
            create_intent: "intent-l2",
            native_id: None,
            attachment_generation: 1,
            stopped: false,
        }];
        let bound = crate::openshell_address::BoundAddress::from_rows(scope, &mut rows, inc_id)
            .expect("bind address");
        let spec = openshell_sdk::SandboxSpec::default();
        let policy = SandboxPolicy::default();
        let clock_adv = clock2.clone();
        let adv = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            clock_adv.advance_ms(500);
        });
        let started = std::time::Instant::now();
        let res = client
            .create_projected_incarnation_with_ctx(
                &ctx2,
                &bound,
                "intent-l2",
                spec,
                policy,
                (&[], None),
            )
            .await;
        adv.await.unwrap();
        assert!(res.is_err());
        assert!(started.elapsed() < Duration::from_secs(5));

        // Epoch invalidation aborts an in-flight delete_incarnation_with_ctx immediately.
        let (sdk_client_del, _gateway_del) = create_gateway_fixture_for(
            "delete-stalled",
            &sandbox_name,
            Some((inc_id, epoch_id)),
        )
        .await;
        let mut client_del = super::NanoHostOpenShellClient::new(
            "https://127.0.0.1:17670".to_string(),
            PathBuf::from("/tmp"),
        );
        client_del.fixture_client(sdk_client_del);
        let clock3 = Arc::new(ManualClock::new(3_000));
        let cancel3 = AttemptCancelHandle::new();
        let epoch3 = EpochCancelToken::new();
        let ctx3 = ExecCtx::bind(
            AttemptId::for_test(203),
            OwnerBudget::new(60_000, None, None),
            clock3.now(),
            clock3,
            cancel3,
            epoch3.clone(),
        );
        let mut del_rows = [crate::openshell_address::IncarnationRow {
            scope,
            incarnation: inc_id,
            mapping_version: 1,
            create_intent: "intent-l2",
            native_id: Some("native-id"),
            attachment_generation: 1,
            stopped: false,
        }];
        let bound_del =
            crate::openshell_address::BoundAddress::from_rows(scope, &mut del_rows, inc_id)
                .expect("bind delete address");
        let epoch_inv = epoch3.clone();
        let inv = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            epoch_inv.invalidate("epoch fault");
        });
        let started_del = std::time::Instant::now();
        let del_res = client_del
            .delete_incarnation_with_ctx(&ctx3, &bound_del, "native-id", 1)
            .await;
        inv.await.unwrap();
        assert!(del_res.is_err());
        assert!(started_del.elapsed() < Duration::from_secs(5));
    }
}
