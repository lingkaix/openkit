//! Typed OpenShell SDK lifecycle owner.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, Read, Write};
use std::net::TcpStream;
use std::os::fd::{AsRawFd, OwnedFd};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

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
use rustls::pki_types::{CertificateDer, pem::PemObject};
use sha2::{Digest, Sha256};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio::time::timeout;
use tokio_stream::wrappers::ReceiverStream;
use tokio_stream::{Stream, StreamExt};
use tonic::transport::{Certificate, Channel, ClientTlsConfig, Endpoint, Identity};
use tower::service_fn;

use crate::environment_provider::{
    AbsenceProof, Absent, EnvironmentProvider, KeepAbsent, KeepPresent, LifecycleEffectError,
    Present, ProviderInventory, ProviderReadiness,
};
use crate::epoch_coordinator::{
    CreateCertaintyLossPoint, CreateUncertainty, EpochFault, EpochPlan, EpochProcessRole,
    MemberFailureSubject, WatchedTask, record_task_abort, record_task_return,
};
use crate::nanocore_session::OuterRouteProjection;
use crate::openshell_address::{
    AddressError, BoundAddress, IncarnationRow, OriginalPlacement, ProviderScope,
};
use crate::openshell_release;
use crate::persistent_volume::{PERSISTENT_VOLUME_ROOT, StorageMount};
use crate::sandbox_bridge::{
    BRIDGE_REESTABLISH_HARD_BOUND, FORWARD_FRAME_CHANNEL_CAPACITY, OpenSandboxBridge,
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
const READY_POLL_MAX_DELAY: Duration = Duration::from_secs(2);

/// Fixed Sandbox Ready deadline retained from the pinned SDK behavior.
const READY_POLL_TIMEOUT: Duration = Duration::from_secs(120);

/// Bounded internal result of classifying one typed Ready observation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReadinessFailure {
    /// The observation lost certainty at one closed point.
    Uncertain(CreateCertaintyLossPoint),
    /// An observed identity differed from the accepted create identity.
    IdentityMismatch,
}

/// Identifies the Gateway statuses that refuse Create before accepting a Sandbox identity.
fn create_refused_before_identity(code: tonic::Code) -> bool {
    matches!(
        code,
        tonic::Code::InvalidArgument
            | tonic::Code::FailedPrecondition
            | tonic::Code::ResourceExhausted
    )
}

/// Classifies one typed Ready observation without retaining SDK diagnostics.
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
pub(crate) fn storage_driver_config(mounts: &[StorageMount]) -> Result<Option<Struct>, EpochFault> {
    if mounts.is_empty() {
        return Ok(None);
    }
    let mut targets = std::collections::BTreeSet::new();
    let values = mounts
        .iter()
        .map(|mount| {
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

/// Captures one admitted native Create for the existing client Epoch, not durable authority.
struct IncarnationCreateAdmission {
    operation_id: String,
    attachment_generation: u64,
    request: CreateSandboxRequest,
    deadline: tokio::time::Instant,
    native_id: Option<String>,
}

impl IncarnationCreateAdmission {
    /// Refuses empty evidence or a replacement for this dispatch's first matched native ID.
    fn check_native_id(&self, native_id: &str) -> Result<(), AddressError> {
        if native_id.is_empty()
            || self
                .native_id
                .as_deref()
                .is_some_and(|first| first != native_id)
        {
            return Err(AddressError::Conflict);
        }
        Ok(())
    }
}

/// Shares only the original stopped lineage's local result, never physical release authority.
struct IncarnationDeleteAdmission {
    incarnation: String,
    host_epoch: String,
    native_id: String,
    attachment_generation: u64,
    deadline: tokio::time::Instant,
    outcome: tokio::sync::watch::Receiver<Option<Result<Absent, AddressError>>>,
}

/// Public bootstrap material pinned before connection; private keys never enter the readiness value.
// C1 step 1 API; remove non-test allowances here and below after A2 step 2 adds the paired call sites.
#[cfg_attr(not(test), allow(dead_code))]
struct ProviderBootstrap {
    readiness: ProviderReadiness,
    ca_pem: Vec<u8>,
    client_pem: Vec<u8>,
}

#[cfg_attr(not(test), allow(dead_code))]
impl ProviderBootstrap {
    /// Reads the selected public certificates; the managed installation owner supplies their provenance.
    fn from_public_material(
        ca_pem: Vec<u8>,
        client_pem: Vec<u8>,
        workspace: &str,
    ) -> Result<Self, EpochFault> {
        if workspace.is_empty() || workspace.len() > 512 || workspace.chars().any(char::is_control)
        {
            return Err(EpochFault::IdentityMismatch);
        }
        let anchors = CertificateDer::pem_slice_iter(&ca_pem)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| EpochFault::IdentityMismatch)?;
        // A dedicated installed anchor is not a general-purpose trust store or a CA-selection policy.
        if anchors.len() != 1 {
            return Err(EpochFault::IdentityMismatch);
        }
        let anchor = rustls::server::ParsedCertificate::try_from(&anchors[0])
            .map_err(|_| EpochFault::IdentityMismatch)?;
        let chain = CertificateDer::pem_slice_iter(&client_pem)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| EpochFault::IdentityMismatch)?;
        let leaf = chain.first().ok_or(EpochFault::IdentityMismatch)?;
        rustls::server::ParsedCertificate::try_from(leaf)
            .map_err(|_| EpochFault::IdentityMismatch)?;
        let fingerprint = |bytes: &[u8]| format!("sha256:{:x}", Sha256::digest(bytes));
        let readiness = ProviderReadiness::bound_client(
            fingerprint(anchor.subject_public_key_info().as_ref()),
            workspace.to_owned(),
            fingerprint(leaf.as_ref()),
        );
        Ok(Self {
            readiness,
            ca_pem,
            client_pem,
        })
    }
}

/// Owns one supported-release SDK connection and its fail-stop lifecycle mapping.
pub struct NanoHostOpenShellClient {
    endpoint: String,
    auth_path: PathBuf,
    network_namespace: Option<Arc<OwnedFd>>,
    client: Option<OpenShellClient>,
    /// Identity of the resolved original Gateway; never inferred from a workspace or label.
    /// Original-claim route expectation; the actual managed bootstrap must match it before connection.
    provider_gateway_ref: Option<String>,
    /// Bound only from the managed Gateway installation, never a readiness/caller label.
    provider_bootstrap: Option<ProviderBootstrap>,
    /// Only the production mTLS constructor can set this; installing a fixture SDK is not authentication.
    provider_authenticated: bool,
    #[cfg(test)]
    fixture_dial_address: Option<std::net::SocketAddr>,
    /// Admission is retained for this client Epoch even when Start loses its reply.
    worker_bootstrap_started: Mutex<HashSet<(String, String)>>,
    /// Original dispatch snapshots survive caller loss; duplicates inspect, never resend.
    incarnation_creates: Mutex<HashMap<(String, String), IncarnationCreateAdmission>>,
    /// Duplicate stops join the original RPC; caller loss leaves its outcome unknown.
    incarnation_deletes: Mutex<HashMap<(String, String), IncarnationDeleteAdmission>>,
    ready_timeout: Duration,
    #[cfg(test)]
    fixture_accepted_create: Option<mpsc::UnboundedSender<(String, String)>>,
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

impl NanoHostOpenShellClient {
    /// Describes the epoch-local Gateway connection before it becomes ready.
    pub fn new(endpoint: String, auth_path: PathBuf) -> Self {
        Self {
            endpoint,
            auth_path,
            network_namespace: None,
            client: None,
            provider_gateway_ref: None,
            provider_bootstrap: None,
            provider_authenticated: false,
            #[cfg(test)]
            fixture_dial_address: None,
            worker_bootstrap_started: Mutex::new(HashSet::new()),
            incarnation_creates: Mutex::new(HashMap::new()),
            incarnation_deletes: Mutex::new(HashMap::new()),
            ready_timeout: READY_POLL_TIMEOUT,
            #[cfg(test)]
            fixture_accepted_create: None,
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
        if self.network_namespace.is_some() {
            return Err(EpochFault::IdentityMismatch);
        }
        self.network_namespace = Some(namespace_descriptor);
        Ok(())
    }

    /// Binds public identities from the actual managed Gateway installation before any connection. EpochPlan owns its sole Gateway, dedicated bundle and mandatory mTLS configuration. The caller supplies the concrete SDK selector, not an omitted/default-on-delivery selector.
    ///
    /// # Errors
    ///
    /// Refuses an unbound namespace, another installation, changed binding or unavailable public material.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn bind_managed_gateway(
        &mut self,
        plan: &EpochPlan,
        workspace: &str,
    ) -> Result<(), EpochFault> {
        if self.network_namespace.is_none()
            || self.endpoint != plan.gateway_endpoint()
            || self.auth_path != plan.gateway_auth_path()
            || plan
                .members()
                .iter()
                .filter(|member| member.role() == EpochProcessRole::OpenShellGateway)
                .count()
                != 1
            || self.client.is_some()
        {
            return Err(EpochFault::IdentityMismatch);
        }
        if let Some(bound) = &self.provider_bootstrap {
            return if bound.readiness.provider_workspace() == workspace {
                Ok(())
            } else {
                Err(EpochFault::IdentityMismatch)
            };
        }
        self.bind_installed_provider(workspace)
    }

    /// Pins the public material read from this route's installed bundle, not a caller-provided CA.
    #[cfg_attr(not(test), allow(dead_code))]
    fn bind_installed_provider(&mut self, workspace: &str) -> Result<(), EpochFault> {
        let ca = fs::read(self.auth_path.join("ca.crt")).map_err(|_| EpochFault::PartialStart)?;
        let client = fs::read(self.auth_path.join("client/tls.crt"))
            .map_err(|_| EpochFault::PartialStart)?;
        self.install_provider_bootstrap(ProviderBootstrap::from_public_material(
            ca, client, workspace,
        )?)
    }

    /// Installs one immutable public identity snapshot; this alone never permits advertisement.
    #[cfg_attr(not(test), allow(dead_code))]
    fn install_provider_bootstrap(
        &mut self,
        bootstrap: ProviderBootstrap,
    ) -> Result<(), EpochFault> {
        if self.client.is_some()
            || self.provider_bootstrap.is_some()
            || self
                .provider_gateway_ref
                .as_deref()
                .is_some_and(|expected| expected != bootstrap.readiness.provider_gateway_ref())
        {
            return Err(EpochFault::IdentityMismatch);
        }
        if self.provider_gateway_ref.is_none() {
            self.bind_provider_gateway(bootstrap.readiness.provider_gateway_ref())
                .map_err(|_| EpochFault::IdentityMismatch)?;
        }
        self.provider_bootstrap = Some(bootstrap);
        Ok(())
    }

    /// Connects the stock SDK through the epoch-local generated CA.
    ///
    /// # Errors
    ///
    /// Returns [`EpochFault::PartialStart`] when the CA or channel is unavailable.
    pub async fn connect(&mut self) -> Result<(), EpochFault> {
        if self.client.is_some() {
            return if self.provider_authenticated {
                Ok(())
            } else {
                Err(EpochFault::IdentityMismatch)
            };
        }
        if self.network_namespace.is_none() || self.provider_bootstrap.is_none() {
            return Err(EpochFault::PartialStart);
        }
        let key = fs::read(self.auth_path.join("client/tls.key"))
            .map_err(|_| EpochFault::PartialStart)?;
        self.connect_with_private_key(key).await
    }

    /// Uses the exact frozen public identity on the existing Tonic mTLS constructor and sole connector.
    async fn connect_with_private_key(&mut self, key: Vec<u8>) -> Result<(), EpochFault> {
        let bootstrap = self
            .provider_bootstrap
            .as_ref()
            .ok_or(EpochFault::PartialStart)?;
        if self.client.is_some() {
            return Err(EpochFault::IdentityMismatch);
        }
        let namespace_descriptor = self.network_namespace.clone();
        #[cfg(test)]
        let fixture_address = self.fixture_dial_address;
        let tls = ClientTlsConfig::new()
            .domain_name("127.0.0.1")
            .ca_certificate(Certificate::from_pem(bootstrap.ca_pem.clone()))
            .identity(Identity::from_pem(bootstrap.client_pem.clone(), key));
        let endpoint = Endpoint::from_shared(self.endpoint.clone())
            .map_err(|_| EpochFault::PartialStart)?
            .tls_config(tls)
            .map_err(|_| EpochFault::PartialStart)?
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(120));
        let connector = service_fn(move |uri: http::Uri| {
            let namespace_descriptor = namespace_descriptor.clone();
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
                // The TLS fixture changes only namespace entry/destination, not the sole socket constructor.
                #[cfg(test)]
                let (host, port) = fixture_address.map_or((host, port), |address| {
                    (address.ip().to_string(), address.port())
                });
                let worker = thread::spawn(move || {
                    #[cfg(test)]
                    let enter_namespace = fixture_address.is_none();
                    #[cfg(not(test))]
                    let enter_namespace = true;
                    if enter_namespace {
                        let namespace_descriptor = namespace_descriptor
                            .ok_or_else(|| io::Error::other("Gateway namespace is unbound"))?;
                        // SAFETY: this dedicated connector thread changes only its own namespace and terminates after producing one socket.
                        if unsafe { setns(namespace_descriptor.as_raw_fd(), CLONE_NEWNET) } != 0 {
                            return Err(io::Error::last_os_error());
                        }
                    }
                    let stream = TcpStream::connect((host.as_str(), port))?;
                    stream.set_nonblocking(true)?;
                    Ok(stream)
                });
                let stream = worker
                    .join()
                    .map_err(|_| io::Error::other("Gateway connector thread panicked"))??;
                tokio::net::TcpStream::from_std(stream).map(TokioIo::new)
            }
        });
        let channel: Channel = endpoint
            .connect_with_connector(connector)
            .await
            .map_err(|_| EpochFault::PartialStart)?;
        self.client = Some(OpenShellClient::from_parts(
            channel,
            EdgeAuthInterceptor::noop(),
        ));
        self.provider_authenticated = true;
        Ok(())
    }

    /// Returns immutable non-secret facts only after this same managed mTLS client passes health. This is a readiness attestation, not a reservation, replay permission or lifecycle order.
    ///
    /// # Errors
    ///
    /// Refuses missing bootstrap/authentication, unavailable health or a mismatched stock release.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) async fn provider_readiness(&self) -> Result<ProviderReadiness, EpochFault> {
        if !self.provider_authenticated || self.client.is_none() {
            return Err(EpochFault::PartialStart);
        }
        let bootstrap = self
            .provider_bootstrap
            .as_ref()
            .ok_or(EpochFault::PartialStart)?;
        self.health().await?;
        Ok(bootstrap.readiness.clone())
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

    /// Realizes one admitted static Provider and verifies policy plus a fresh Worker-process placeholder.
    /// Raw material and probe output remain private to this call and are never logged.
    pub(crate) async fn activate_static_provider(
        &self,
        sandbox: &SandboxRef,
        prior: &[crate::openshell_provider_delivery::StaticProviderBinding],
        binding: &crate::openshell_provider_delivery::StaticProviderBinding,
        material: String,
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
        let workspace = binding
            .provider_workspace
            .as_deref()
            .filter(|workspace| {
                valid_provider_workspace(workspace) && *workspace == sandbox.workspace
            })
            .ok_or(unproved)?;
        if prior
            .iter()
            .any(|binding| binding.provider_workspace.as_deref() != Some(workspace))
        {
            return Err(unproved);
        }
        let client = self.connected().map_err(|_| unproved)?;
        let openshell_release = observed_release_identity(client)
            .await
            .map_err(|_| unproved)?;
        let before = client
            .raw_grpc()
            .get_sandbox_config(GetSandboxConfigRequest {
                name: sandbox.name.clone(),
                workspace_scope: Some(workspace_selector(workspace)),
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
                    workspace_scope: Some(workspace_selector(workspace)),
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
            dormant_provider_import(
                client,
                workspace,
                &binding.deployment,
                binding.profile.clone(),
            )
            .await?;
            let projection = ProviderProjection {
                profile: binding.profile.clone(),
            };
            let key = binding.metadata["credentialKey"]
                .as_str()
                .ok_or(ProviderRefusal::InvalidProjection)?;
            let provider = project_instance(
                &binding.deployment,
                &binding.workspace,
                &binding.grant,
                &projection,
                key,
                material.clone(),
                binding.expires_at_ms,
            )?;
            dormant_provider_create(client, workspace, &binding.deployment, provider).await?;
            client
                .raw_grpc()
                .attach_sandbox_provider(AttachSandboxProviderRequest {
                    sandbox: sandbox.name.clone(),
                    provider: binding.provider_name.clone(),
                    workspace_scope: Some(workspace_selector(workspace)),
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
                workspace_scope: Some(workspace_selector(workspace)),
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
                workspace_scope: Some(workspace_selector(workspace)),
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
            .exec_sandbox_interactive(
                &sandbox.name,
                workspace,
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
        if completion.exit_status != 0
            || placeholder == material
            || after.provider_env_revision == 0
            || revision.parse::<u64>().ok() != Some(after.provider_env_revision)
            || env_key != key
        {
            return Err(ProviderRefusal::EvidenceUnproved);
        }
        static_protection_proof(binding, &digest, &openshell_release)
    }

    /// Removes only known private projections after exact Sandbox absence, never while a Worker can use them.
    pub(crate) async fn remove_static_providers(
        &self,
        bindings: &[crate::openshell_provider_delivery::StaticProviderBinding],
    ) -> Result<(), EpochFault> {
        let client = self.connected()?;
        for binding in bindings {
            let workspace = binding
                .provider_workspace
                .as_deref()
                .filter(|workspace| valid_provider_workspace(workspace))
                .ok_or(EpochFault::DeleteOutcomeUncertain)?;
            match client
                .raw_grpc()
                .delete_provider(openshell_sdk::raw::proto::DeleteProviderRequest {
                    name: binding.provider_name.clone(),
                    workspace_scope: Some(workspace_selector(workspace)),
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
                    workspace_scope: Some(workspace_selector(workspace)),
                })
                .await
            {
                Err(error) if error.code() == tonic::Code::NotFound => {}
                _ => return Err(EpochFault::DeleteOutcomeUncertain),
            }
        }
        Ok(())
    }

    /// Creates one sandbox and rejects a returned identity mismatch.
    ///
    /// # Errors
    ///
    /// Returns proved native cleanup for a definite create failure. Identity mismatch,
    /// ambiguous creation, and unproved cleanup remain Epoch faults.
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
            storage_mounts,
            expected_name.clone(),
            "default",
        )?;
        let response = client.raw_grpc().create_sandbox(request).await;
        let sandbox = match response {
            Ok(response) => response,
            // These statuses reject the request before an accepted identity. A status
            // alone never proves absence; exact deletion below must also settle.
            Err(status) if create_refused_before_identity(status.code()) => {
                return Err(self
                    .failed_create_after_absence(
                        "default",
                        &expected_name,
                        tokio::time::Instant::now() + READY_POLL_TIMEOUT,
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
        let deadline = tokio::time::Instant::now() + self.ready_timeout;
        let mut delay = READY_POLL_INITIAL_DELAY;
        loop {
            let observation =
                match tokio::time::timeout_at(deadline, client.get_sandbox(&sandbox.name)).await {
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
                tokio::time::Instant::now() >= deadline,
            );
            match classified {
                Ok(true) => {
                    return observation.map_err(|_| {
                        uncertain(CreateCertaintyLossPoint::ReadyObservationUnproved).into()
                    });
                }
                Ok(false) => {
                    tokio::time::sleep_until((tokio::time::Instant::now() + delay).min(deadline))
                        .await;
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

    /// Bounds the exact scoped delete and separate native absence observation after a pre-identity refusal.
    async fn failed_create_after_absence(
        &self,
        workspace: &str,
        name: &str,
        deadline: tokio::time::Instant,
        unproved: EpochFault,
    ) -> LifecycleEffectError {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return unproved.into();
        }
        match tokio::time::timeout_at(
            deadline,
            self.delete_sandbox(workspace, name, None, remaining),
        )
        .await
        {
            Ok(Ok(())) if tokio::time::Instant::now() < deadline => {
                LifecycleEffectError::CreateCleanupProved
            }
            // Keep the original create lineage, loss point, and elapsed evidence
            // when compensating cleanup cannot prove the request has no effects.
            _ => unproved.into(),
        }
    }

    /// Shared native envelope for the retained and incarnation-scoped providers.
    fn sandbox_create_request(
        spec: SandboxSpec,
        policy: SandboxPolicy,
        storage_mounts: &[StorageMount],
        name: String,
        workspace: &str,
    ) -> Result<CreateSandboxRequest, EpochFault> {
        let driver_config = storage_driver_config(storage_mounts)?;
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

    /// Gets one sandbox and verifies the returned name.
    ///
    /// # Errors
    ///
    /// Returns an epoch-invalidating fault when the request fails or identity differs.
    pub async fn get_sandbox(&self, name: &str) -> Result<SandboxRef, EpochFault> {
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

    /// Lists sandboxes through the typed SDK and validates returned identities.
    ///
    /// # Errors
    ///
    /// Returns an epoch-invalidating fault for transport or identity failure.
    pub async fn list_sandboxes(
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
    pub async fn delete_sandbox(
        &self,
        workspace: &str,
        name: &str,
        expected_native_id: Option<&str>,
        timeout: Duration,
    ) -> Result<(), EpochFault> {
        if !valid_provider_workspace(workspace) {
            return Err(EpochFault::DeleteOutcomeUncertain);
        }
        let scoped = self.connected()?.workspace(workspace);
        match scoped.delete_sandbox(name, DeleteOptions::default()).await {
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
        scoped
            .wait_deleted(name, timeout, None)
            .await
            .map_err(|_| EpochFault::DeleteOutcomeUncertain)
    }

    /// Opens the one stock forward pair in the supplied explicit workspace for the Sandbox's fixed Integration target.
    ///
    /// The same connected SDK client first issues short-lived target authorization,
    /// then opens exactly one `ForwardTcp` stream. No target input is accepted.
    ///
    /// # Errors
    ///
    /// Returns an epoch-invalidating fault when authorization, identity validation,
    /// initialization, or the stock forward RPC fails.
    pub async fn open_sandbox_bridge(
        &self,
        sandbox_name: &str,
        sandbox_id: &str,
        sandbox_integration_binding_ref: String,
        sandbox_binding_ref: String,
        route_projection: OuterRouteProjection,
        workspace: &str,
    ) -> Result<(OpenSandboxBridge, WatchedTask<Result<(), h2::Error>>), EpochFault> {
        let client = self.connected()?;
        let mut grpc = client.raw_grpc();
        let session = grpc
            .create_ssh_session(CreateSshSessionRequest {
                sandbox: sandbox_name.to_string(),
                workspace_scope: Some(workspace_selector(workspace)),
            })
            .await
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
        let deadline = tokio::time::Instant::now() + BRIDGE_REESTABLISH_HARD_BOUND;
        loop {
            let (outbound, outbound_rx) = mpsc::channel(FORWARD_FRAME_CHANNEL_CAPACITY);
            let forward = grpc.forward_tcp(ReceiverStream::new(outbound_rx));
            if outbound
                .send(TcpForwardFrame {
                    payload: Some(tcp_forward_frame::Payload::Init(TcpForwardInit {
                        sandbox: sandbox_name.to_string(),
                        workspace: workspace.to_owned(),
                        service_id: "openkit-sandbox-integration".to_string(),
                        target: Some(tcp_forward_init::Target::Tcp(TcpRelayTarget {
                            host: host.to_string(),
                            port,
                        })),
                        authorization_token: session.token.clone(),
                    })),
                })
                .await
                .is_err()
            {
                drop(forward);
                let _ = grpc
                    .revoke_ssh_session(RevokeSshSessionRequest {
                        token: session.token,
                        allow_missing: false,
                    })
                    .await;
                return Err(EpochFault::MemberExited(None));
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let response = match timeout(remaining, forward).await {
                Ok(Ok(response)) => response,
                Ok(Err(_)) => {
                    if timeout(
                        deadline.saturating_duration_since(tokio::time::Instant::now()),
                        tokio::time::sleep(Duration::from_millis(50)),
                    )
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
            let mut route_server = AbortOnDropJoin::new(tokio::spawn(async move {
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
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let mut route_server_finished = false;
            let deadline_reached = tokio::select! {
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
                },
                _ = tokio::time::sleep(remaining) => true,
            };
            if !route_server_finished {
                record_task_abort(MemberFailureSubject::HarnessRoute);
                route_server.abort();
                let _ = route_server.await;
            }
            if !deadline_reached {
                if timeout(
                    deadline.saturating_duration_since(tokio::time::Instant::now()),
                    tokio::time::sleep(Duration::from_millis(50)),
                )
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

    /// Closes one bridge and revokes or discards its short-lived authorization.
    ///
    /// # Errors
    ///
    /// Returns an epoch-invalidating fault when the connected Gateway does not
    /// accept the revocation request.
    pub async fn close_sandbox_bridge(&self, bridge: OpenSandboxBridge) -> Result<(), EpochFault> {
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

    /// Dispatches one closed lifecycle effect through the existing direct owners.
    ///
    /// `create` is required only for `sandbox.create`; `bridge` is required
    /// only for `bridge.close`. The method remains uncomposed until the final cutover.
    ///
    /// # Errors
    ///
    /// Returns an identity fault for malformed or mismatched input and otherwise
    /// preserves the existing lifecycle owner's fail-stop error.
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
                        KeepPresent::Carry((
                            request.sandbox_id().to_owned(),
                            bootstrap,
                            routes,
                            "default".to_owned(),
                        )),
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
    #[allow(clippy::too_many_arguments)] // Keep the exact original target and bounded stream shape explicit at the wire boundary.
    pub async fn exec_sandbox_interactive(
        &self,
        sandbox_name: &str,
        workspace: &str,
        command: &[String],
        stdin: &mut dyn Read,
        stdin_length: usize,
        stdout: &mut dyn Write,
        output_limit: usize,
    ) -> Result<ExecSandboxInteractiveResult, EpochFault> {
        if sandbox_name.is_empty()
            || workspace.is_empty()
            || workspace.len() > 512
            || workspace.chars().any(char::is_control)
            || command.is_empty()
            || stdin_length > FILE_EFFECT_MAX_BYTES
            || output_limit > FILE_EFFECT_MAX_BYTES
            || command
                .iter()
                .any(|value| value.is_empty() || value.contains(['\r', '\n', '\0']))
        {
            return Err(EpochFault::IdentityMismatch);
        }
        let (input, input_rx) = mpsc::channel(4);
        let start = ExecSandboxInput {
            payload: Some(exec_sandbox_input::Payload::Start(ExecSandboxRequest {
                sandbox: sandbox_name.to_string(),
                workspace_scope: Some(workspace_selector(workspace)),
                command: command.to_vec(),
                workdir: String::new(),
                environment: Default::default(),
                execution_timeout: Some(prost_types::Duration {
                    seconds: 300,
                    nanos: 0,
                }),
                stdin: Vec::new(),
                tty: false,
                cols: 0,
                rows: 0,
                ..Default::default()
            })),
        };
        if input.send(start).await.is_err() {
            return Err(EpochFault::MemberExited(None));
        }
        let mut events = self
            .connected()?
            .raw_grpc()
            .exec_sandbox_interactive(ReceiverStream::new(input_rx))
            .await
            .map_err(|_| {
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
            if input
                .send(ExecSandboxInput {
                    payload: Some(exec_sandbox_input::Payload::Stdin(
                        buffer[..wanted].to_vec(),
                    )),
                })
                .await
                .is_err()
            {
                eprintln!("stage=file-effect outcome=request-stream");
                return Err(EpochFault::MemberExited(None));
            }
            remaining -= wanted;
        }
        let mut stdout_bytes = 0;
        let mut exit_status = None;
        while let Some(event) = events.message().await.map_err(|_| {
            eprintln!("stage=file-effect outcome=event-stream");
            EpochFault::MemberExited(None)
        })? {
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

    /// Starts the timeout-zero Harness in the supplied explicit workspace, accepts its exact entry marker, and retains its monitor.
    ///
    /// # Errors
    ///
    /// Rejects malformed static lineage, request admission failure, a
    /// missing or malformed entry marker, and any unclean terminal response.
    pub async fn exec_sandbox_worker_bootstrap(
        &self,
        request: WorkerBootstrapRequest,
        sandbox_name: &str,
        workspace: &str,
    ) -> Result<WorkerBootstrapMonitor, EpochFault> {
        request.validate()?;
        let WorkerBootstrapRequest {
            sandbox_id,
            request_id,
            sandbox_integration_binding_ref: _,
            sandbox_binding_ref: _,
        } = request;
        let _request_id = request_id;
        let client = self.connected()?;
        // Physical native-ID admission is monotone for the Epoch. A reused name
        // is a different object only with a new native ID; caller loss, monitor
        // cleanup, and deletion never reset the old object's Start admission.
        if !self
            .worker_bootstrap_started
            .lock()
            .map_err(|_| EpochFault::IdentityMismatch)?
            .insert((workspace.to_owned(), sandbox_id))
        {
            return Err(EpochFault::IdentityMismatch);
        }
        let events = client
            .raw_grpc()
            .exec_sandbox(ExecSandboxRequest {
                sandbox: sandbox_name.to_string(),
                workspace_scope: Some(workspace_selector(workspace)),
                command: vec!["/usr/local/bin/openkit-worker-shim".to_string()],
                workdir: "/workspace".to_string(),
                environment: HashMap::new(),
                execution_timeout: None,
                stdin: Vec::new(),
                tty: false,
                cols: 0,
                rows: 0,
                ..Default::default()
            })
            .await
            .map_err(|_| EpochFault::MemberExited(None))?
            .into_inner();
        let (marker_ready, marker_received) = oneshot::channel();
        let mut response = spawn_bootstrap_monitor(events, marker_ready);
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

    /// Returns the connected SDK client or a fail-stop member fault.
    fn connected(&self) -> Result<&OpenShellClient, EpochFault> {
        self.client.as_ref().ok_or(EpochFault::MemberExited(None))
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
    tokio::spawn(async move {
        let result = monitor_worker_bootstrap(events, marker_ready).await;
        let error_kind = result.as_ref().err().map(|fault| match fault {
            EpochFault::PartialStart => "partial-start",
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

/// Validates the exact named workspace before a workspace-scoped Provider call.
fn valid_provider_workspace(workspace: &str) -> bool {
    !workspace.is_empty() && workspace.len() <= 512 && !workspace.chars().any(char::is_control)
}

// #604 Slice 4 is dormant. These stock-SDK adapters have no production caller.
// Core authority, exact effective-policy acceptance and canonical receipts must
// be integrated before any dispatcher can reach them. Never log SDK payloads.

/// Imports an already-projected non-secret profile through the pinned SDK only.
#[allow(dead_code)]
pub(crate) async fn dormant_provider_import(
    client: &OpenShellClient,
    workspace: &str,
    deployment: &str,
    profile: openshell_sdk::raw::proto::ProviderProfile,
) -> Result<(), crate::openshell_provider::ProviderRefusal> {
    use crate::openshell_provider::ProviderRefusal::NativeUnproved;
    use openshell_sdk::raw::proto::{ImportProviderProfilesRequest, ProviderProfileImportItem};
    if !valid_provider_workspace(workspace)
        || !crate::openshell_provider::identity_part(deployment)
        || !profile.id.starts_with(&format!("okp-{deployment}-"))
    {
        return Err(NativeUnproved);
    }
    let response = client
        .raw_grpc()
        .import_provider_profiles(ImportProviderProfilesRequest {
            workspace_scope: Some(workspace_selector(workspace)),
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

/// Supplies transient credential material directly to native instance creation.
#[allow(dead_code)]
pub(crate) async fn dormant_provider_create(
    client: &OpenShellClient,
    workspace: &str,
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
    if !valid_provider_workspace(workspace)
        || !crate::openshell_provider::identity_part(deployment)
        || !expected_name.starts_with(&format!("oki-{deployment}-"))
        || !expected_type.starts_with(&format!("okp-{deployment}-"))
    {
        return Err(NativeUnproved);
    }
    let response = client
        .raw_grpc()
        .create_provider(openshell_sdk::raw::proto::CreateProviderRequest {
            provider: Some(provider),
            workspace_scope: Some(workspace_selector(workspace)),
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

/// Configures the stock Gateway refresher; it starts no NanoHost refresh engine.
#[allow(dead_code)]
pub(crate) async fn dormant_provider_configure_refresh(
    client: &OpenShellClient,
    deployment: &str,
    request: openshell_sdk::raw::proto::ConfigureProviderRefreshRequest,
) -> Result<serde_json::Value, crate::openshell_provider::ProviderRefusal> {
    use crate::openshell_provider::ProviderRefusal::NativeUnproved;
    let expected_provider = request.provider.clone();
    let expected_key = request.credential_key.clone();
    let expected_strategy = request.strategy;
    if !crate::openshell_provider::identity_part(deployment)
        || !expected_provider.starts_with(&format!("oki-{deployment}-"))
        || expected_key.is_empty()
    {
        return Err(NativeUnproved);
    }
    let response = client
        .raw_grpc()
        .configure_provider_refresh(request)
        .await
        .map_err(|_| NativeUnproved)?
        .into_inner();
    let observed = response.status.ok_or(NativeUnproved)?;
    if observed.provider != expected_provider
        || observed.credential_key != expected_key
        || observed.strategy != expected_strategy
    {
        return Err(NativeUnproved);
    }
    crate::openshell_provider_evidence::normalize_refresh_status(&observed)
}

/// Reads one caller-selected native status without polling or exposing native errors.
#[allow(dead_code)]
pub(crate) async fn dormant_provider_refresh_status(
    client: &OpenShellClient,
    deployment: &str,
    request: openshell_sdk::raw::proto::GetProviderRefreshStatusRequest,
) -> Result<Vec<serde_json::Value>, crate::openshell_provider::ProviderRefusal> {
    use crate::openshell_provider::ProviderRefusal::NativeUnproved;
    let expected_provider = request.provider.clone();
    let expected_key = request.credential_key.clone();
    if !crate::openshell_provider::identity_part(deployment)
        || !expected_provider.starts_with(&format!("oki-{deployment}-"))
        || expected_key.is_empty()
    {
        return Err(NativeUnproved);
    }
    let response = client
        .raw_grpc()
        .get_provider_refresh_status(request)
        .await
        .map_err(|_| NativeUnproved)?
        .into_inner();
    if expected_provider.is_empty()
        || expected_key.is_empty()
        || response.credentials.len() != 1
        || response
            .credentials
            .iter()
            .any(|s| s.provider != expected_provider || s.credential_key != expected_key)
    {
        return Err(NativeUnproved);
    }
    response
        .credentials
        .iter()
        .map(crate::openshell_provider_evidence::normalize_refresh_status)
        .collect()
}

// The current Host session has no admitted v1 incarnation-row projection.
#[allow(dead_code)]
impl NanoHostOpenShellClient {
    /// Binds the expected Gateway identity before opening the sole SDK connection. Production bootstrap derives it from the dedicated installed anchor; a retained claim must match that actual route. A connected or already-bound route cannot be relabelled to match another claim.
    pub(crate) fn bind_provider_gateway(&mut self, gateway_ref: &str) -> Result<(), AddressError> {
        if gateway_ref.is_empty()
            || gateway_ref.chars().any(char::is_control)
            || self.client.is_some()
            || self.provider_gateway_ref.is_some()
        {
            return Err(AddressError::Conflict);
        }
        self.provider_gateway_ref = Some(gateway_ref.to_owned());
        Ok(())
    }

    /// Refuses an original-claim operation on an unbound or different Gateway route.
    fn incarnation_client(
        &self,
        scope: ProviderScope<'_>,
    ) -> Result<&OpenShellClient, AddressError> {
        if self.provider_gateway_ref.as_deref() != Some(scope.gateway) {
            return Err(AddressError::Conflict);
        }
        self.connected().map_err(|_| AddressError::Unknown)
    }

    /// Carries only the checked original placement through exact inspection, one fixed Start and its bridge. The caller retains operation/stop authority; this method never selects a current/default Sandbox or creates a claim.
    pub(crate) async fn carry_incarnation(
        &self,
        original: &OriginalPlacement<'_>,
        worker_bootstrap: WorkerBootstrapRequest,
        route_projection: OuterRouteProjection,
    ) -> Result<Present<SandboxRef, OpenSandboxBridge, WorkerBootstrapMonitor>, LifecycleEffectError>
    {
        worker_bootstrap.validate()?;
        let native_id = original
            .native_id
            .filter(|id| !id.is_empty())
            .ok_or(EpochFault::IdentityMismatch)?;
        if original.release_proof_ref.is_some() || worker_bootstrap.sandbox_id != native_id {
            return Err(EpochFault::IdentityMismatch.into());
        }
        let mut rows = [original.incarnation_row(false)];
        let bound = BoundAddress::from_rows(original.scope, &mut rows, original.incarnation)
            .map_err(|_| EpochFault::IdentityMismatch)?;
        if bound.name() != original.address {
            return Err(EpochFault::IdentityMismatch.into());
        }
        let observed = self
            .inspect_incarnation(&bound)
            .await
            .map_err(|error| {
                if error == AddressError::Conflict {
                    EpochFault::IdentityMismatch
                } else {
                    EpochFault::MemberExited(None)
                }
            })?
            .ok_or(EpochFault::IdentityMismatch)?;
        if observed.phase != SandboxPhase::Ready {
            return Err(EpochFault::MemberExited(None).into());
        }
        let operation_id = worker_bootstrap.request_id.clone();
        self.keep_present(
            &operation_id,
            KeepPresent::Carry((
                bound.name().to_owned(),
                worker_bootstrap,
                route_projection,
                original.scope.workspace.to_owned(),
            )),
        )
        .await
    }

    /// Reads the original operation address only. A miss leaves delivery unknown.
    pub(crate) async fn inspect_incarnation(
        &self,
        bound: &BoundAddress<'_, '_>,
    ) -> Result<Option<SandboxRef>, AddressError> {
        let client = self.incarnation_client(bound.scope())?;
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
        self.remember_incarnation_native_id(
            &(bound.scope().workspace.to_owned(), bound.name().to_owned()),
            &observed.id,
        )?;
        Ok(Some(observed))
    }

    /// Submits the already-authorized original Create once with its exact nullable SDK UUID.
    ///
    /// # Errors
    ///
    /// A pre-identity refusal permits local cleanup only after scoped absence within the original deadline.
    /// Redelivery only inspects the original address. Late or unproved outcomes retain the admission.
    #[allow(clippy::too_many_arguments)] // Keep original UUID explicit without a second request/envelope owner.
    pub(crate) async fn create_incarnation(
        &self,
        bound: &BoundAddress<'_, '_>,
        original_intent: &str,
        mut spec: SandboxSpec,
        policy: SandboxPolicy,
        mounts: &[StorageMount],
        deadline: tokio::time::Instant,
        original_request_uuid: Option<&str>,
    ) -> Result<SandboxRef, LifecycleEffectError> {
        let started = Instant::now();
        let uncertain = |point| {
            EpochFault::CreateOutcomeUncertain(CreateUncertainty::new(
                point,
                bound.name(),
                original_intent,
                started.elapsed(),
            ))
        };
        let address_fault = |error, point| match error {
            AddressError::Conflict => EpochFault::IdentityMismatch,
            AddressError::Unknown => uncertain(point),
        };
        let request_fault =
            |error| address_fault(error, CreateCertaintyLossPoint::CreateRequestUnproved);
        let observation_fault =
            |error| address_fault(error, CreateCertaintyLossPoint::ReadyObservationUnproved);
        if !crate::openshell_address::valid_provider_request_uuid(original_request_uuid) {
            return Err(EpochFault::IdentityMismatch.into());
        }
        bound
            .create_labels(original_intent, &mut spec.labels)
            .map_err(request_fault)?;
        if spec.name.is_some() {
            return Err(EpochFault::IdentityMismatch.into());
        }
        let client = self
            .incarnation_client(bound.scope())
            .map_err(request_fault)?;
        let mut request = Self::sandbox_create_request(
            spec,
            policy,
            mounts,
            bound.name().to_owned(),
            bound.scope().workspace,
        )
        .map_err(|_| EpochFault::IdentityMismatch)?;
        // This is the original SDK UUID, not the Core operation's correlation hash.
        request.request_id = original_request_uuid.unwrap_or_default().to_owned();
        let key = (bound.scope().workspace.to_owned(), bound.name().to_owned());
        let (redelivery, deadline) = {
            let mut admitted = self
                .incarnation_creates
                .lock()
                .map_err(|_| uncertain(CreateCertaintyLossPoint::CreateRequestUnproved))?;
            if let Some(original) = admitted.get(&key) {
                if original.operation_id != original_intent
                    || original.attachment_generation != bound.attachment_generation()
                    || original.request != request
                    // Two known expectations must agree before even a read; a miss cannot hide conflict.
                    || original.native_id.as_deref().zip(bound.native_id())
                        .is_some_and(|(known, expected)| known != expected)
                {
                    return Err(EpochFault::IdentityMismatch.into());
                }
                (true, original.deadline.min(deadline))
            } else {
                // A bound row may recover a recognized request, never authorize a fresh Create.
                if bound.native_id().is_some() {
                    return Err(EpochFault::IdentityMismatch.into());
                }
                // Retain an expired first deadline too; redelivery cannot reopen its mutation window.
                admitted.insert(
                    key.clone(),
                    IncarnationCreateAdmission {
                        operation_id: original_intent.to_owned(),
                        attachment_generation: bound.attachment_generation(),
                        request: request.clone(),
                        deadline,
                        native_id: None,
                    },
                );
                (false, deadline)
            }
        };
        let mut deadline_loss = CreateCertaintyLossPoint::CreateRequestUnproved;
        if tokio::time::Instant::now() >= deadline {
            return Err(uncertain(deadline_loss).into());
        }
        let result = tokio::time::timeout_at(deadline, async {
            if redelivery {
                deadline_loss = CreateCertaintyLossPoint::ReadyTimeout;
                let observed = self
                    .inspect_incarnation(bound)
                    .await
                    .map_err(observation_fault)?
                    .ok_or_else(|| uncertain(CreateCertaintyLossPoint::ReadyObservationUnproved))?;
                return match observed.phase {
                    SandboxPhase::Ready => Ok(observed),
                    SandboxPhase::Error => {
                        Err(uncertain(CreateCertaintyLossPoint::ReadyErrorPhase).into())
                    }
                    _ => Err(uncertain(CreateCertaintyLossPoint::ReadyObservationUnproved).into()),
                };
            }
            let accepted_id = match client.raw_grpc().create_sandbox(request).await {
                Ok(response) => {
                    let meta = response
                        .into_inner()
                        .sandbox
                        .and_then(|item| item.metadata)
                        .ok_or_else(|| {
                            uncertain(CreateCertaintyLossPoint::CreateResponseInvalid)
                        })?;
                    bound
                        .observe(&meta.workspace, &meta.name, &meta.id, &meta.labels)
                        .map_err(request_fault)?;
                    meta.id
                }
                Err(status) if status.code() == tonic::Code::AlreadyExists => {
                    self.inspect_incarnation(bound)
                        .await
                        .map_err(request_fault)?
                        .ok_or(EpochFault::IdentityMismatch)?
                        .id
                }
                Err(status) if create_refused_before_identity(status.code()) => {
                    // The refusal grants no native identity. Treat any occupant or
                    // unavailable observation as uncertain to protect foreign data.
                    let observed = client
                        .workspace(bound.scope().workspace)
                        .get_sandbox(bound.name())
                        .await;
                    if matches!(observed, Err(openshell_sdk::SdkError::NotFound { .. })) {
                        return Err(LifecycleEffectError::CreateCleanupProved);
                    }
                    return Err(uncertain(CreateCertaintyLossPoint::CreateRequestUnproved).into());
                }
                Err(_) => {
                    return Err(uncertain(CreateCertaintyLossPoint::CreateRequestUnproved).into());
                }
            };
            self.remember_incarnation_native_id(&key, &accepted_id)
                .map_err(request_fault)?;
            deadline_loss = CreateCertaintyLossPoint::ReadyTimeout;
            loop {
                let observed = self
                    .inspect_incarnation(bound)
                    .await
                    .map_err(observation_fault)?
                    .ok_or_else(|| uncertain(CreateCertaintyLossPoint::ReadyObservationUnproved))?;
                if observed.id != accepted_id {
                    return Err(EpochFault::IdentityMismatch.into());
                }
                match observed.phase {
                    SandboxPhase::Ready => return Ok(observed),
                    SandboxPhase::Error => {
                        return Err(uncertain(CreateCertaintyLossPoint::ReadyErrorPhase).into());
                    }
                    SandboxPhase::Deleting => {
                        return Err(
                            uncertain(CreateCertaintyLossPoint::ReadyObservationUnproved).into(),
                        );
                    }
                    _ => tokio::time::sleep(READY_POLL_INITIAL_DELAY).await,
                }
            }
        })
        .await;
        // Ready or cleanup I/O can win timeout_at polling after expiry.
        if tokio::time::Instant::now() >= deadline {
            return Err(uncertain(deadline_loss).into());
        }
        result.map_err(|_| uncertain(deadline_loss))?
    }

    /// Keeps first matched native evidence for this dispatch; the Native owner still binds it durably.
    fn remember_incarnation_native_id(
        &self,
        key: &(String, String),
        native_id: &str,
    ) -> Result<(), AddressError> {
        let mut admitted = self
            .incarnation_creates
            .lock()
            .map_err(|_| AddressError::Unknown)?;
        let Some(original) = admitted.get_mut(key) else {
            // Read-only recovery without a local Create has only the original Native view.
            return Ok(());
        };
        original.check_native_id(native_id)?;
        original
            .native_id
            .get_or_insert_with(|| native_id.to_owned());
        Ok(())
    }

    /// Validates complete stock inventory against the admitted incarnation map.
    pub(crate) async fn inventory_incarnations(
        &self,
        scope: ProviderScope<'_>,
        rows: &[IncarnationRow<'_>],
        page_size: i32,
    ) -> Result<ProviderInventory<SandboxRef>, AddressError> {
        let client = self.incarnation_client(scope)?;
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
        let mut admitted = self
            .incarnation_creates
            .lock()
            .map_err(|_| AddressError::Unknown)?;
        // Validate the whole batch and all first-ID constraints under one lock before latching evidence.
        for sandbox in &observed {
            BoundAddress::observe_inventory(scope, rows, sandbox)?;
            if !names.insert(&sandbox.name) || !ids.insert(&sandbox.id) {
                return Err(AddressError::Conflict);
            }
            if let Some(original) =
                admitted.get(&(scope.workspace.to_owned(), sandbox.name.clone()))
            {
                original.check_native_id(&sandbox.id)?;
            }
        }
        for sandbox in &observed {
            if let Some(original) =
                admitted.get_mut(&(scope.workspace.to_owned(), sandbox.name.clone()))
            {
                original.native_id.get_or_insert_with(|| sandbox.id.clone());
            }
        }
        Ok(ProviderInventory {
            observed,
            absence: AbsenceProof::EpochRenewalOnly,
        })
    }

    /// Dispatches name-addressed Delete under the caller's held row, then reads back absence.
    /// Stock inventory cannot join all accepted work, so release requires epoch renewal.
    pub(crate) async fn delete_incarnation(
        &self,
        bound: &BoundAddress<'_, '_>,
        original_native_id: &str,
        original_attachment_generation: u64,
        deadline: tokio::time::Instant,
    ) -> Result<Absent, AddressError> {
        bound.check_delete(original_native_id, original_attachment_generation)?;
        let client = self.incarnation_client(bound.scope())?;
        let key = (bound.scope().workspace.to_owned(), bound.name().to_owned());
        let (completion, mut outcome, deadline) = {
            let mut admitted = self
                .incarnation_deletes
                .lock()
                .map_err(|_| AddressError::Unknown)?;
            if let Some(original) = admitted.get(&key) {
                if original.incarnation != bound.incarnation()
                    || original.host_epoch != bound.scope().host_epoch
                    || original.native_id != original_native_id
                    || original.attachment_generation != original_attachment_generation
                {
                    return Err(AddressError::Conflict);
                }
                (
                    None,
                    original.outcome.clone(),
                    original.deadline.min(deadline),
                )
            } else {
                // Retain an expired first deadline too; redelivery cannot reopen its mutation window.
                let (completion, outcome) = tokio::sync::watch::channel(None);
                admitted.insert(
                    key,
                    IncarnationDeleteAdmission {
                        incarnation: bound.incarnation().to_owned(),
                        host_epoch: bound.scope().host_epoch.to_owned(),
                        native_id: original_native_id.to_owned(),
                        attachment_generation: original_attachment_generation,
                        deadline,
                        outcome: outcome.clone(),
                    },
                );
                (Some(completion), outcome, deadline)
            }
        };
        if tokio::time::Instant::now() >= deadline {
            return Err(AddressError::Unknown);
        }
        let Some(completion) = completion else {
            let result = tokio::time::timeout_at(deadline, async {
                loop {
                    let observed = *outcome.borrow();
                    if let Some(result) = observed {
                        return result;
                    }
                    outcome.changed().await.map_err(|_| AddressError::Unknown)?;
                }
            })
            .await
            .unwrap_or(Err(AddressError::Unknown));
            // A ready watch value can win over an elapsed timeout when this waiter resumes.
            return if tokio::time::Instant::now() >= deadline {
                Err(AddressError::Unknown)
            } else {
                result
            };
        };
        let result = tokio::time::timeout_at(deadline, async {
            if self.inspect_incarnation(bound).await?.is_none() {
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
            while self.inspect_incarnation(bound).await?.is_some() {
                tokio::time::sleep(READY_POLL_INITIAL_DELAY).await;
            }
            Ok(Absent::AwaitingPhysicalProof)
        })
        .await
        .unwrap_or(Err(AddressError::Unknown));
        // Ready SDK I/O can win timeout_at's poll order after the original window has closed.
        let result = if tokio::time::Instant::now() >= deadline {
            Err(AddressError::Unknown)
        } else {
            result
        };
        let _ = completion.send_replace(Some(result));
        result
    }
}

impl EnvironmentProvider for NanoHostOpenShellClient {
    type Template = SandboxSpec;
    type Envelope = SandboxPolicy;
    type Attachment = Vec<StorageMount>;
    /// Private execution order carries an explicit namespace; checked Carry obtains it only from OriginalPlacement.
    type CarrierOrder = (String, WorkerBootstrapRequest, OuterRouteProjection, String);
    type Sandbox = SandboxRef;
    type Bridge = OpenSandboxBridge;
    type Monitor = WorkerBootstrapMonitor;

    async fn keep_present(
        &self,
        operation_id: &str,
        order: KeepPresent<Self::Template, Self::Envelope, Self::Attachment, Self::CarrierOrder>,
    ) -> Result<Present<Self::Sandbox, Self::Bridge, Self::Monitor>, LifecycleEffectError> {
        match order {
            KeepPresent::Provision {
                template,
                envelope,
                attachment,
            } => self
                .create_sandbox(template, envelope, operation_id, &attachment)
                .await
                .map(Present::Provisioned),
            KeepPresent::Carry((sandbox_name, worker_bootstrap, route_projection, workspace)) => {
                let sandbox_id = worker_bootstrap.sandbox_id.clone();
                let sandbox_integration_binding_ref =
                    worker_bootstrap.sandbox_integration_binding_ref.clone();
                let sandbox_binding_ref = worker_bootstrap.sandbox_binding_ref.clone();
                let mut exec_monitor = self
                    .exec_sandbox_worker_bootstrap(worker_bootstrap, &sandbox_name, &workspace)
                    .await?;
                let (bridge, route_monitor) = tokio::select! {
                    bridge = self.open_sandbox_bridge(
                        &sandbox_name,
                        &sandbox_id,
                        sandbox_integration_binding_ref,
                        sandbox_binding_ref,
                        route_projection,
                        &workspace,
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
                self.delete_sandbox("default", name, Some(expected_native_id), timeout)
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

    /// Prepares a fixture-owned Gateway's public identities; only the real mTLS constructor authenticates them.
    pub(crate) fn fixture_bind_installed_provider(
        &mut self,
        workspace: &str,
    ) -> Result<(), EpochFault> {
        self.bind_installed_provider(workspace)
    }

    /// Installs a fixture-owned channel at the external Gateway boundary.
    pub(crate) fn fixture_client(&mut self, client: OpenShellClient) {
        self.client = Some(client);
        self.provider_authenticated = false;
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
    use std::fs;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};

    use openshell_sdk::raw::proto::{
        ExecSandboxEvent, ExecSandboxExit, ExecSandboxStderr, ExecSandboxStdout, FilesystemPolicy,
        LandlockPolicy, ProcessPolicy, SandboxPolicy, exec_sandbox_event,
    };
    use openshell_sdk::{EdgeAuthInterceptor, OpenShellClient, SandboxPhase};
    use sha2::{Digest, Sha256};
    use tokio::sync::{mpsc, oneshot};
    use tokio::time::{Duration, timeout};
    use tokio_stream::wrappers::ReceiverStream;
    use tonic::Status;
    use tonic::transport::Endpoint;

    use super::{
        AbortOnDropJoin, CompiledOpenShellClient, LifecycleEffectKind, LifecycleEffectRequest,
        NanoHostOpenShellClient, ProviderBootstrap, ReadinessFailure,
        TypedOpenShellLifecycleClient, WorkerBootstrapMonitor, classify_ready_observation,
        monitor_worker_bootstrap, storage_driver_config,
    };
    use crate::environment_provider::{LifecycleEffectError, Present};
    use crate::epoch_coordinator::{CreateCertaintyLossPoint, EpochFault, EpochPlan};
    use crate::openshell_release;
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

    /// Controlled external read-back while the first native mutation reply remains held.
    #[derive(Clone, Copy)]
    pub(crate) enum GatewayObservation {
        Missing = 0,
        Original = 1,
        ForeignEpoch = 2,
        ForeignNative = 3,
        /// Changes only the full incarnation label on the observed original object.
        ForeignIncarnation = 4,
    }

    /// Readiness is published only after the sole managed mTLS client receives its own healthy reply.
    #[tokio::test]
    async fn provider_bootstrap_same_mtls_client_controls_readiness() {
        let tls = ProviderTlsFixture::new();
        let mut provider = tls.provider("default");
        let receiver = tls.receiver("provider-bootstrap", None).await;
        assert!(
            provider.provider_readiness().await.is_err(),
            "a public snapshot is not authenticated readiness"
        );
        assert!(receiver.calls.lock().unwrap().is_empty());
        assert!(
            provider
                .bind_managed_gateway(&tls.plan, "changed-workspace")
                .is_err()
        );
        // Later public-file rotation must not change this client's captured authority or selected leaf.
        let replacement = ProviderTlsFixture::new();
        replacement.write_public_material(tls.plan.gateway_auth_path());
        tls.connect(&mut provider, &receiver).await.unwrap();
        assert!(
            receiver.calls.lock().unwrap().is_empty(),
            "TLS bootstrap must not issue a lifecycle or identity RPC"
        );
        receiver.hold_readback();
        let mut delivery = Box::pin(provider.provider_readiness());
        timeout(Duration::from_secs(2), async {
            tokio::select! {
                result = &mut delivery => panic!("readiness must await the same-client healthy reply: {result:?}"),
                () = async {
                    while receiver.calls.lock().unwrap().is_empty() { tokio::task::yield_now().await; }
                } => {}
            }
        }).await.unwrap();
        assert!(
            timeout(Duration::from_millis(20), &mut delivery)
                .await
                .is_err(),
            "held health cannot publish readiness"
        );
        receiver.release_readback();
        let readiness = timeout(Duration::from_secs(2), &mut delivery)
            .await
            .unwrap()
            .unwrap();
        drop(delivery);
        assert_eq!(readiness.provider_gateway_ref(), tls.gateway_ref);
        assert_eq!(readiness.provider_workspace(), "default");
        assert_eq!(readiness.provider_mapping_version(), 1);
        assert_eq!(
            readiness.create_principal_ref(),
            tls.principal_ref,
            "principal must fingerprint the selected public leaf DER"
        );
        assert_eq!(
            receiver.peer_client_principal.lock().unwrap().as_deref(),
            Some(readiness.create_principal_ref()),
            "principal must name the leaf actually seen on this connection"
        );
        assert_eq!(
            serde_json::to_value(&readiness).unwrap(),
            serde_json::json!({
                "providerGatewayRef": tls.gateway_ref, "providerWorkspace": "default", "providerMappingVersion": 1, "createPrincipalRef": tls.principal_ref,
            }),
            "only the four bounded non-secret producer fields cross to A2"
        );
        assert_eq!(
            receiver
                .calls
                .lock()
                .unwrap()
                .iter()
                .map(|(method, _)| method.as_str())
                .collect::<Vec<_>>(),
            ["Health"]
        );
        assert!(
            provider
                .bind_managed_gateway(&tls.plan, "changed-workspace")
                .is_err()
        );
        assert!(provider.bind_provider_gateway("caller-relabel").is_err());
        // Installing a test SDK cannot inherit the managed constructor's authentication marker.
        let (sdk, plain) = create_gateway_fixture("create-right").await;
        provider.fixture_client(sdk);
        assert!(provider.provider_readiness().await.is_err());
        assert!(plain.calls.lock().unwrap().is_empty());
        plain.peer.abort();
        receiver.peer.abort();
    }

    /// Unmanaged scope, bad client authentication and non-stock health cannot produce first-admission facts.
    #[tokio::test]
    async fn provider_bootstrap_rejects_unmanaged_or_unhealthy_identity() {
        let tls = ProviderTlsFixture::new();
        let mut unbound = NanoHostOpenShellClient::new(
            tls.plan.gateway_endpoint(),
            tls.plan.gateway_auth_path().to_owned(),
        );
        assert!(
            unbound.bind_managed_gateway(&tls.plan, "default").is_err(),
            "namespace binding must precede public identity binding"
        );
        assert!(unbound.connect().await.is_err());
        unbound
            .bind_network_namespace(Arc::new(
                fs::File::open("/proc/self/ns/net").unwrap().into(),
            ))
            .unwrap();
        let another = ProviderTlsFixture::new();
        assert!(
            unbound
                .bind_managed_gateway(&another.plan, "default")
                .is_err(),
            "a trust-store CA or another installation is not this managed Gateway"
        );
        unbound
            .bind_provider_gateway("opaque-caller-label")
            .unwrap();
        assert!(
            unbound.bind_managed_gateway(&tls.plan, "default").is_err(),
            "a caller label cannot stand in for the installed authority"
        );
        assert!(unbound.provider_readiness().await.is_err());
        for case in [
            "provider-bootstrap-unhealthy",
            "provider-bootstrap-wrong-version",
            "provider-bootstrap",
        ] {
            let mut provider = tls.provider("default");
            let receiver = tls.receiver(case, None).await;
            tls.connect(&mut provider, &receiver).await.unwrap();
            let result = provider.provider_readiness().await;
            assert_eq!(
                result.is_ok(),
                case == "provider-bootstrap",
                "only the supported healthy same-client response qualifies readiness"
            );
            assert_eq!(
                receiver.peer_client_principal.lock().unwrap().as_deref(),
                Some(tls.principal_ref.as_str())
            );
            assert_eq!(
                receiver
                    .calls
                    .lock()
                    .unwrap()
                    .iter()
                    .map(|(method, _)| method.as_str())
                    .collect::<Vec<_>>(),
                ["Health"]
            );
            receiver.peer.abort();
        }
        let mut provider = tls.provider("default");
        let receiver = tls.receiver("provider-bootstrap", None).await;
        provider.fixture_dial_address = Some(receiver.address);
        let wrong_key = rcgen::KeyPair::generate().unwrap();
        assert!(
            provider
                .connect_with_private_key(wrong_key.serialize_pem().into_bytes())
                .await
                .is_err(),
            "a leaf without its authentication key cannot become readiness"
        );
        assert!(provider.provider_readiness().await.is_err());
        assert!(receiver.calls.lock().unwrap().is_empty());
        receiver.peer.abort();
    }

    /// Gateway identity follows the dedicated authority key, not its certificate spelling, epoch or workspace.
    #[test]
    fn provider_bootstrap_gateway_reference_follows_anchor_key() {
        let tls = ProviderTlsFixture::new();
        let snapshot = |ca: Vec<u8>, workspace: &str| {
            ProviderBootstrap::from_public_material(ca, tls.client.pem().into_bytes(), workspace)
        };
        let original = snapshot(tls.ca.pem().into_bytes(), "original-workspace").unwrap();
        let mut reissue_params = tls.ca_params.clone();
        reissue_params.serial_number = Some(2u64.into());
        let reissue = reissue_params.self_signed(&tls.ca_key).unwrap();
        assert_ne!(tls.ca.der(), reissue.der());
        let next = snapshot(reissue.pem().into_bytes(), "changed-default").unwrap();
        assert_eq!(
            original.readiness.provider_gateway_ref(),
            tls.gateway_ref,
            "Gateway reference must fingerprint the installed anchor SPKI"
        );
        assert_eq!(
            original.readiness.provider_gateway_ref(),
            next.readiness.provider_gateway_ref(),
            "Gateway identity must survive a same-key anchor reissue"
        );
        assert_ne!(
            original.readiness.provider_workspace(),
            next.readiness.provider_workspace()
        );
        assert_eq!(
            original.readiness.create_principal_ref(),
            next.readiness.create_principal_ref()
        );
        let rotated = ProviderTlsFixture::new();
        assert_ne!(
            original.readiness.provider_gateway_ref(),
            rotated.gateway_ref
        );
        assert!(
            snapshot(
                [tls.ca.pem(), rotated.ca.pem()].concat().into_bytes(),
                "default"
            )
            .is_err(),
            "a multi-authority trust store cannot establish one dedicated Gateway"
        );
        assert!(snapshot(b"not a certificate".to_vec(), "default").is_err());
        assert!(snapshot(tls.ca.pem().into_bytes(), "").is_err());
        assert!(
            ProviderBootstrap::from_public_material(
                tls.ca.pem().into_bytes(),
                Vec::new(),
                "default"
            )
            .is_err()
        );
    }

    /// Owns fresh in-memory signing keys and writes only public fixture certificates. The existing SDK/H2 peer remains the receiver; no identity RPC or private-key file is used.
    pub(crate) struct ProviderTlsFixture {
        root: PathBuf,
        plan: EpochPlan,
        ca: rcgen::Certificate,
        ca_params: rcgen::CertificateParams,
        ca_key: rcgen::KeyPair,
        client: rcgen::Certificate,
        client_key: rcgen::KeyPair,
        server: Arc<rustls::ServerConfig>,
        pub gateway_ref: String,
        pub principal_ref: String,
    }

    impl ProviderTlsFixture {
        /// Creates one dedicated test Gateway authority, server and required client identity in memory.
        pub(crate) fn new() -> Self {
            use rcgen::{
                BasicConstraints, CertificateParams, ExtendedKeyUsagePurpose, IsCa, Issuer,
                KeyPair, KeyUsagePurpose, PublicKeyData,
            };
            let ca_key = KeyPair::generate().unwrap();
            let mut ca_params = CertificateParams::default();
            ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
            ca_params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
            let ca = ca_params.self_signed(&ca_key).unwrap();
            let issuer = Issuer::from_params(&ca_params, &ca_key);
            let server_key = KeyPair::generate().unwrap();
            let mut server_params = CertificateParams::new(vec!["127.0.0.1".to_owned()]).unwrap();
            server_params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
            let server_cert = server_params.signed_by(&server_key, &issuer).unwrap();
            let client_key = KeyPair::generate().unwrap();
            let mut client_params = CertificateParams::default();
            client_params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ClientAuth];
            let client = client_params.signed_by(&client_key, &issuer).unwrap();
            let mut roots = rustls::RootCertStore::empty();
            roots.add(ca.der().clone()).unwrap();
            let crypto = Arc::new(rustls::crypto::ring::default_provider());
            let verifier = rustls::server::WebPkiClientVerifier::builder_with_provider(
                Arc::new(roots),
                crypto.clone(),
            )
            .build()
            .unwrap();
            let mut server = rustls::ServerConfig::builder_with_provider(crypto)
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_client_cert_verifier(verifier)
                .with_single_cert(
                    vec![server_cert.der().clone()],
                    rustls::pki_types::PrivateKeyDer::Pkcs8(server_key.serialize_der().into()),
                )
                .unwrap();
            server.alpn_protocols = vec![b"h2".to_vec()];
            let root = std::env::temp_dir().join(format!(
                "nanohost-provider-public-{}-{}",
                std::process::id(),
                uuid::Uuid::now_v7()
            ));
            fs::create_dir(&root).unwrap();
            let plan = EpochPlan::fresh(
                &root.join("state"),
                &root.join("run"),
                std::path::Path::new("/fixture-only/openshell"),
                &[],
            )
            .unwrap();
            let fixture = Self {
                gateway_ref: format!(
                    "sha256:{:x}",
                    Sha256::digest(ca_key.subject_public_key_info())
                ),
                principal_ref: format!("sha256:{:x}", Sha256::digest(client.der().as_ref())),
                root,
                plan,
                ca,
                ca_params,
                ca_key,
                client,
                client_key,
                server: Arc::new(server),
            };
            fixture.write_public_material(fixture.plan.gateway_auth_path());
            fixture.write_public_material(&fixture.lab_root().join("auth"));
            fixture
        }

        /// Writes public CA and leaf certificates only; private keys remain in this fixture's memory.
        fn write_public_material(&self, path: &std::path::Path) {
            fs::create_dir_all(path.join("client")).unwrap();
            fs::write(path.join("ca.crt"), self.ca.pem()).unwrap();
            fs::write(path.join("client/tls.crt"), self.client.pem()).unwrap();
        }

        /// Returns the fixture-owned public bundle used by the stock consumer's configuration owner.
        pub(crate) fn lab_root(&self) -> PathBuf {
            self.root.join("stock")
        }

        /// Calls the real plan-bound producer; only namespace TCP entry is outside this TLS witness.
        pub(crate) fn provider(&self, workspace: &str) -> NanoHostOpenShellClient {
            let mut provider = NanoHostOpenShellClient::new(
                self.plan.gateway_endpoint(),
                self.plan.gateway_auth_path().to_owned(),
            );
            provider
                .bind_network_namespace(Arc::new(
                    fs::File::open("/proc/self/ns/net").unwrap().into(),
                ))
                .unwrap();
            provider
                .bind_managed_gateway(&self.plan, workspace)
                .unwrap();
            provider
        }

        /// Starts the same receiver with mandatory client authentication and no extra SDK/channel.
        pub(crate) async fn receiver(
            &self,
            case: &'static str,
            original: Option<serde_json::Value>,
        ) -> CreateGatewayFixture {
            spawn_gateway_fixture(case, original, Some(self.server.clone())).await
        }

        /// Runs the production Tonic constructor with an ephemeral key; no key is persisted or logged.
        pub(crate) async fn connect(
            &self,
            provider: &mut NanoHostOpenShellClient,
            receiver: &CreateGatewayFixture,
        ) -> Result<(), EpochFault> {
            provider.fixture_dial_address = Some(receiver.address);
            provider
                .connect_with_private_key(self.client_key.serialize_pem().into_bytes())
                .await
        }
    }

    impl Drop for ProviderTlsFixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    /// Records only fixture-owned RPC methods and request bytes for exact-name cleanup checks.
    pub(crate) struct CreateGatewayFixture {
        pub peer: tokio::task::JoinHandle<()>,
        pub calls: GatewayCalls,
        pub address: std::net::SocketAddr,
        /// Fingerprint observed by the real required-client-auth TLS server; never certificate or key bytes.
        pub peer_client_principal: Arc<Mutex<Option<String>>>,
        delete_arrivals: Arc<std::sync::atomic::AtomicUsize>,
        observation: std::sync::Arc<std::sync::atomic::AtomicU8>,
        delete_reply: std::sync::Arc<tokio::sync::Notify>,
        readback: std::sync::Arc<(std::sync::atomic::AtomicBool, tokio::sync::Notify)>,
        exec_receipt: Arc<(Mutex<Vec<u8>>, tokio::sync::Notify)>,
    }

    impl CreateGatewayFixture {
        /// Releases the held terminal receipt of one interactive helper call: this stdout, Exit zero and a clean end.
        /// The fixture admits that call and then holds its receipt until this release or until the peer is aborted.
        pub(crate) fn release_exec_receipt(&self, stdout: &[u8]) {
            *self.exec_receipt.0.lock().unwrap() = stdout.to_vec();
            self.exec_receipt.1.notify_one();
        }

        /// Counts all Delete RPC arrivals, including requests the fixture rejects before recording their payload.
        pub(crate) fn delete_arrivals(&self) -> usize {
            self.delete_arrivals
                .load(std::sync::atomic::Ordering::SeqCst)
        }

        /// Releases the first accepted Delete response independently of object read-back.
        pub(crate) fn release_delete(&self) {
            self.delete_reply.notify_one();
        }

        /// Holds the next exact Get or bootstrap Health in the controlled Create or Delete case, independently of its deadline.
        pub(crate) fn hold_readback(&self) {
            self.readback
                .0
                .store(true, std::sync::atomic::Ordering::SeqCst);
        }

        /// Releases that exact Get; other Gets remain available as live-route controls.
        pub(crate) fn release_readback(&self) {
            self.readback.1.notify_one();
        }

        /// Advances only external object visibility, not the held mutation response.
        pub(crate) fn observe(&self, state: GatewayObservation) {
            self.observation
                .store(state as u8, std::sync::atomic::Ordering::SeqCst);
        }
    }

    /// Encodes one pinned SandboxResponse without introducing another protobuf dependency.
    fn sandbox_response(id: &str, name: &str, phase: u8) -> Vec<u8> {
        fn field(tag: u8, value: &[u8]) -> Vec<u8> {
            assert!(value.len() < 128);
            [vec![tag, value.len() as u8], value.to_vec()].concat()
        }
        // openshell.proto: response.sandbox=1; sandbox.metadata=1, status=3;
        // datamodel.proto: metadata.id=1, name=2; SandboxStatus.phase=6.
        let metadata = [field(0x0a, id.as_bytes()), field(0x12, name.as_bytes())].concat();
        field(
            0x0a,
            &[field(0x0a, &metadata), field(0x1a, &[0x30, phase])].concat(),
        )
    }

    /// Encodes a length-delimited protobuf field, including full typed reverse labels.
    fn fixture_proto_field(tag: u8, value: &[u8]) -> Vec<u8> {
        let mut encoded = vec![tag];
        let mut length = value.len();
        while length >= 128 {
            encoded.push((length as u8 & 0x7f) | 0x80);
            length >>= 7;
        }
        encoded.push(length as u8);
        encoded.extend_from_slice(value);
        encoded
    }

    /// Reads length-delimited fields from fixture-owned protobuf requests, without SDK mapping code.
    fn fixture_proto_values(mut input: &[u8], tag: u8) -> Vec<&[u8]> {
        let mut values = Vec::new();
        while !input.is_empty() {
            let actual = input[0];
            assert_eq!(
                actual & 7,
                2,
                "fixture request must use length-delimited fields"
            );
            input = &input[1..];
            let mut length = 0;
            let mut shift = 0;
            loop {
                let byte = input[0];
                input = &input[1..];
                length |= usize::from(byte & 0x7f) << shift;
                if byte & 0x80 == 0 {
                    break;
                }
                shift += 7;
            }
            let (value, rest) = input.split_at(length);
            if actual == tag {
                values.push(value);
            }
            input = rest;
        }
        values
    }

    /// Supplies authenticated native metadata at the existing external SDK fixture seam.
    fn incarnation_response(case: &str, original: Option<&serde_json::Value>) -> Vec<u8> {
        let epoch = if case == "incarnation-foreign-epoch" {
            "hepoch_019af584-1234-7abc-8123-456789abcdee"
        } else {
            original
                .and_then(|claim| claim["originHostEpochId"].as_str())
                .unwrap_or("hepoch_019af584-1234-7abc-8123-456789abcdef")
        };
        let native_id = if case == "incarnation-foreign-native" {
            "foreign-id"
        } else {
            original
                .and_then(|claim| claim["providerNativeId"].as_str())
                .unwrap_or("native-id")
        };
        let name = original
            .and_then(|claim| claim["providerAddress"].as_str())
            .unwrap_or("nh-keplbp5c6sa3ohuf");
        let workspace = original
            .and_then(|claim| claim["providerWorkspace"].as_str())
            .unwrap_or("original-workspace");
        let original_incarnation = original
            .and_then(|claim| claim["sandboxRuntimeId"].as_str())
            .unwrap_or("sbxi_019af584-1234-7abc-8123-456789abcdef");
        let incarnation = match (case, original_incarnation) {
            ("incarnation-foreign-incarnation", "sbxi_019af584-1234-7abc-8123-456789abcdee") => {
                "sbxi_019af584-1234-7abc-8123-456789abcdef"
            }
            ("incarnation-foreign-incarnation", _) => "sbxi_019af584-1234-7abc-8123-456789abcdee",
            _ => original_incarnation,
        };
        let label = |key: &str, value: &str| {
            fixture_proto_field(
                0x22,
                &[
                    fixture_proto_field(0x0a, key.as_bytes()),
                    fixture_proto_field(0x12, value.as_bytes()),
                ]
                .concat(),
            )
        };
        let metadata = [
            fixture_proto_field(0x0a, native_id.as_bytes()),
            fixture_proto_field(0x12, name.as_bytes()),
            label("openkit.dev/sbxi", incarnation),
            label("openkit.dev/hepoch", epoch),
            fixture_proto_field(0x3a, workspace.as_bytes()),
        ]
        .concat();
        fixture_proto_field(
            0x0a,
            &[
                fixture_proto_field(0x0a, &metadata),
                fixture_proto_field(0x1a, &[0x30, 2]),
            ]
            .concat(),
        )
    }

    /// Runs only the external gRPC peer; the production SDK and lifecycle mapping stay intact.
    pub(crate) async fn create_gateway_fixture(
        case: &'static str,
    ) -> (openshell_sdk::OpenShellClient, CreateGatewayFixture) {
        // Fixed incarnation vectors use the same explicit lookup scope as admitted claims.
        let original = case.starts_with("incarnation-").then(|| {
            serde_json::json!({
                "providerAddress": "nh-keplbp5c6sa3ohuf",
                "providerWorkspace": "original-workspace",
            })
        });
        gateway_fixture(case, original).await
    }

    /// Supplies the actual admitted Native claim projection to the existing external SDK peer.
    pub(crate) async fn incarnation_gateway_fixture(
        case: &'static str,
        original: &serde_json::Value,
    ) -> (openshell_sdk::OpenShellClient, CreateGatewayFixture) {
        gateway_fixture(case, Some(original.clone())).await
    }

    /// Keeps one real SDK transport fixture for fixed vectors and fresh Native claims.
    async fn gateway_fixture(
        case: &'static str,
        original: Option<serde_json::Value>,
    ) -> (openshell_sdk::OpenShellClient, CreateGatewayFixture) {
        let receiver = spawn_gateway_fixture(case, original, None).await;
        let channel = Endpoint::from_shared(format!("http://{}", receiver.address))
            .unwrap()
            .connect()
            .await
            .unwrap();
        (
            OpenShellClient::from_parts(channel, EdgeAuthInterceptor::noop()),
            receiver,
        )
    }

    /// Uses the existing forward byte-stream and outer projection owners to complete a real nested poll through this SDK receiver.
    async fn fixture_forward_carrier(
        mut body: h2::RecvStream,
        mut respond: h2::server::SendResponse<bytes::Bytes>,
        calls: GatewayCalls,
        original: serde_json::Value,
    ) {
        use openshell_sdk::raw::proto::{TcpForwardFrame, tcp_forward_frame};
        let mut buffered = Vec::new();
        let init_length = loop {
            let chunk = body.data().await.unwrap().unwrap();
            body.flow_control().release_capacity(chunk.len()).unwrap();
            buffered.extend_from_slice(&chunk);
            if buffered.len() >= 5 {
                let length = u32::from_be_bytes(buffered[1..5].try_into().unwrap()) as usize + 5;
                if buffered.len() >= length {
                    break length;
                }
            }
        };
        let init_bytes = buffered.drain(..init_length).collect::<Vec<_>>();
        let init = fixture_proto_values(&init_bytes[5..], 0x0a)[0];
        assert_eq!(
            fixture_proto_values(init, 0x0a),
            [original["providerAddress"].as_str().unwrap().as_bytes()],
            "Forward must retain the original name"
        );
        assert_eq!(
            fixture_proto_values(init, 0x1a),
            [original["providerWorkspace"].as_str().unwrap().as_bytes()],
            "Forward must retain the original explicit workspace"
        );
        calls
            .lock()
            .unwrap()
            .push(("ForwardTcp".into(), init_bytes));
        let mut response = respond
            .send_response(
                http::Response::builder()
                    .status(200)
                    .header("content-type", "application/grpc")
                    .body(())
                    .unwrap(),
                false,
            )
            .unwrap();
        let (inbound, incoming) = mpsc::channel(16);
        let (outbound, mut outgoing) = mpsc::channel::<TcpForwardFrame>(16);
        let stream = crate::sandbox_bridge::TcpForwardByteStream::new(incoming, outbound);
        let receive = async move {
            loop {
                while buffered.len() >= 5 {
                    let length =
                        u32::from_be_bytes(buffered[1..5].try_into().unwrap()) as usize + 5;
                    if buffered.len() < length {
                        break;
                    }
                    for data in fixture_proto_values(&buffered[5..length], 0x12) {
                        if inbound
                            .send(Ok(TcpForwardFrame {
                                payload: Some(tcp_forward_frame::Payload::Data(data.to_vec())),
                            }))
                            .await
                            .is_err()
                        {
                            return;
                        }
                    }
                    buffered.drain(..length);
                }
                let Some(Ok(chunk)) = body.data().await else {
                    return;
                };
                body.flow_control().release_capacity(chunk.len()).unwrap();
                buffered.extend_from_slice(&chunk);
            }
        };
        let send = async move {
            while let Some(frame) = outgoing.recv().await {
                let Some(tcp_forward_frame::Payload::Data(data)) = frame.payload else {
                    panic!("nested fixture sends DATA only")
                };
                let payload = fixture_proto_field(0x12, &data);
                let mut bytes = vec![0];
                bytes.extend_from_slice(&(payload.len() as u32).to_be_bytes());
                bytes.extend(payload);
                if response
                    .send_data(bytes::Bytes::from(bytes), false)
                    .is_err()
                {
                    return;
                }
            }
        };
        let poll = async move {
            let (mut sender, connection) = h2::client::handshake(stream).await.unwrap();
            let _driver = AbortOnDropJoin::new(tokio::spawn(connection));
            let request = http::Request::builder()
                .method("POST")
                .uri("http://sandbox-integration:80/worker-control/harness/poll")
                .body(())
                .unwrap();
            let (reply, mut body) = sender.send_request(request, false).unwrap();
            body.send_data(bytes::Bytes::from_static(br#"{"schemaVersion":2}"#), true)
                .unwrap();
            assert_eq!(reply.await.unwrap().status(), 204);
            std::future::pending::<()>().await;
        };
        tokio::join!(receive, send, poll);
    }

    /// Allows the same H2 receiver to consume plain or real mTLS fixture streams.
    trait FixtureGatewayIo: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send {}
    impl<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send> FixtureGatewayIo for T {}

    /// Starts the existing peer without manufacturing another SDK client for bootstrap tests.
    async fn spawn_gateway_fixture(
        case: &'static str,
        original: Option<serde_json::Value>,
        tls: Option<Arc<rustls::ServerConfig>>,
    ) -> CreateGatewayFixture {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let calls = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = calls.clone();
        let observation = std::sync::Arc::new(std::sync::atomic::AtomicU8::new(
            if case == "incarnation-delete-held" {
                GatewayObservation::Original as u8
            } else {
                GatewayObservation::Missing as u8
            },
        ));
        let visible = observation.clone();
        let delete_reply = std::sync::Arc::new(tokio::sync::Notify::new());
        let release_deletion = delete_reply.clone();
        let readback = std::sync::Arc::new((
            std::sync::atomic::AtomicBool::new(false),
            tokio::sync::Notify::new(),
        ));
        let held_readback = readback.clone();
        let peer_client_principal = Arc::new(Mutex::new(None));
        let selected_principal = peer_client_principal.clone();
        let delete_arrivals = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let arriving_deletes = delete_arrivals.clone();
        let exec_receipt = Arc::new((Mutex::new(Vec::new()), tokio::sync::Notify::new()));
        let held_exec_receipt = exec_receipt.clone();
        let peer = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let socket: Box<dyn FixtureGatewayIo> = if let Some(config) = tls {
                let Ok(stream) = tokio_rustls::TlsAcceptor::from(config).accept(socket).await
                else {
                    return;
                };
                let leaf = stream
                    .get_ref()
                    .1
                    .peer_certificates()
                    .and_then(|chain| chain.first())
                    .expect("managed fixture requires client authentication");
                *selected_principal.lock().unwrap() =
                    Some(format!("sha256:{:x}", Sha256::digest(leaf.as_ref())));
                Box::new(stream)
            } else {
                Box::new(socket)
            };
            let mut connection = h2::server::handshake(socket).await.unwrap();
            let mut handlers = tokio::task::JoinSet::new();
            let deleted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let physical_creates = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
            loop {
                tokio::select! {
                    completion = handlers.join_next(), if !handlers.is_empty() => {
                        completion.unwrap().expect("Gateway handler assertions");
                    }
                    stream = connection.accept() => {
                        let Some(stream) = stream else { break };
                        let (request, mut respond) = stream.expect("Gateway H2 stream");
                        let method = request.uri().path().rsplit('/').next().unwrap().to_string();
                        // A bad selector can fail payload validation, but it cannot hide an arriving Delete.
                        if method == "DeleteSandbox" {
                            arriving_deletes.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        }
                        let observed = observed.clone();
                        let deleted = deleted.clone();
                        let physical_creates = physical_creates.clone();
                        let original = original.clone();
                        let observation = visible.clone();
                        let delete_reply = release_deletion.clone();
                        let readback = held_readback.clone();
                        let exec_receipt = held_exec_receipt.clone();
                        handlers.spawn(async move {
                            let mut body = request.into_body();
                            if method == "ExecSandboxInteractive" {
                                // The client keeps its request stream open through settlement, so read only the Start frame.
                                let mut bytes = Vec::new();
                                while bytes.len() < 5 || bytes.len() < 5 + u32::from_be_bytes(bytes[1..5].try_into().unwrap()) as usize {
                                    let chunk = body.data().await.unwrap().unwrap();
                                    body.flow_control().release_capacity(chunk.len()).unwrap();
                                    bytes.extend_from_slice(&chunk);
                                }
                                let mut stream = respond.send_response(http::Response::builder().status(200)
                                    .header("content-type", "application/grpc").body(()).unwrap(), false).unwrap();
                                // Record the admitted call, then hold its terminal receipt.
                                observed.lock().unwrap().push((method, bytes));
                                exec_receipt.1.notified().await;
                                let stdout = exec_receipt.0.lock().unwrap().clone();
                                // Pinned ExecSandboxEvent.stdout(1).data(1), then ExecSandboxEvent.exit(3) with the default exit_code zero.
                                for payload in [fixture_proto_field(0x0a, &fixture_proto_field(0x0a, &stdout)), vec![0x1a, 0]] {
                                    let mut frame = vec![0];
                                    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
                                    frame.extend(payload);
                                    stream.send_data(bytes::Bytes::from(frame), false).unwrap();
                                }
                                let mut trailers = http::HeaderMap::new();
                                trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
                                stream.send_trailers(trailers).unwrap();
                                // The client ends its request stream only after it has settled the response.
                                while let Some(Ok(chunk)) = body.data().await {
                                    let _ = body.flow_control().release_capacity(chunk.len());
                                }
                                return;
                            }
                            if method == "ForwardTcp" && case.starts_with("incarnation-carry") {
                                fixture_forward_carrier(body, respond, observed, original.unwrap()).await;
                                return;
                            }
                            let mut bytes = Vec::new();
                            while let Some(chunk) = body.data().await {
                                let chunk = chunk.unwrap();
                                body.flow_control().release_capacity(chunk.len()).unwrap();
                                bytes.extend_from_slice(&chunk);
                            }
                            let incarnation = case.starts_with("incarnation-");
                            let rejected_inventory = case.starts_with("incarnation-rejected-inventory-");
                            let name = original.as_ref().and_then(|claim| claim["providerAddress"].as_str()).unwrap_or("nh-keplbp5c6sa3ohuf");
                            let workspace = original.as_ref().and_then(|claim| claim["providerWorkspace"].as_str()).unwrap_or("original-workspace");
                            let incarnation_id = original.as_ref().and_then(|claim| claim["sandboxRuntimeId"].as_str()).unwrap_or("sbxi_019af584-1234-7abc-8123-456789abcdef");
                            let epoch_id = original.as_ref().and_then(|claim| claim["originHostEpochId"].as_str()).unwrap_or("hepoch_019af584-1234-7abc-8123-456789abcdef");
                            let placement_response = |native_id: &str, wrong_name: Option<&str>, phase: u8| {
                                if original.is_none() {
                                    return sandbox_response(native_id, wrong_name.unwrap_or("sandbox-one"), phase);
                                }
                                let object_name = wrong_name.unwrap_or(name);
                                let label = |key: &str, value: &str| fixture_proto_field(0x22, &[
                                    fixture_proto_field(0x0a, key.as_bytes()),
                                    fixture_proto_field(0x12, value.as_bytes()),
                                ].concat());
                                let metadata = [
                                    fixture_proto_field(0x0a, native_id.as_bytes()),
                                    fixture_proto_field(0x12, object_name.as_bytes()),
                                    label("openkit.dev/sbxi", incarnation_id),
                                    label("openkit.dev/hepoch", epoch_id),
                                    fixture_proto_field(0x3a, workspace.as_bytes()),
                                ].concat();
                                fixture_proto_field(0x0a, &[
                                    fixture_proto_field(0x0a, &metadata),
                                    fixture_proto_field(0x1a, &[0x30, phase]),
                                ].concat())
                            };
                            if matches!(method.as_str(), "GetSandbox" | "DeleteSandbox" | "CreateSshSession") {
                                // Check the original native lookup key independently of the adapter.
                                let (name, workspace): (&[u8], &[u8]) = if original.is_some() {
                                    (name.as_bytes(), workspace.as_bytes())
                                } else {
                                    (b"sandbox-one", b"default")
                                };
                                let payload = [
                                    fixture_proto_field(0x0a, name),
                                    fixture_proto_field(if method == "CreateSshSession" { 0x1a } else { 0x12 }, &fixture_proto_field(0x0a, workspace)),
                                ].concat();
                                let mut expected = vec![0];
                                expected.extend_from_slice(&(payload.len() as u32).to_be_bytes());
                                expected.extend_from_slice(&payload);
                                assert_eq!(bytes, expected, "native cleanup must address the original name and workspace");
                            }
                            if incarnation && method == "CreateSandbox" {
                                let payload = &bytes[5..];
                                assert_eq!(fixture_proto_values(payload, 0x12), [name.as_bytes()]);
                                assert_eq!(fixture_proto_values(payload, 0x3a), [fixture_proto_field(0x0a, workspace.as_bytes()).as_slice()], "Create must use the original workspace, not the current default");
                                let labels = fixture_proto_values(payload, 0x1a);
                                assert_eq!(labels.len(), 2);
                                let labels: std::collections::HashMap<_, _> = labels.into_iter().map(|label| {
                                    let key = fixture_proto_values(label, 0x0a)[0];
                                    let value = fixture_proto_values(label, 0x12)[0];
                                    (key, value)
                                }).collect();
                                assert_eq!(labels.get(b"openkit.dev/sbxi".as_slice()).copied(), Some(incarnation_id.as_bytes()));
                                assert_eq!(labels.get(b"openkit.dev/hepoch".as_slice()).copied(), Some(epoch_id.as_bytes()));
                            }
                            if incarnation && method == "ListSandboxes" {
                                let mut payload = vec![0x08, 1];
                                if bytes.windows(9).any(|window| window == b"next-page") {
                                    payload.extend(fixture_proto_field(0x12, b"next-page"));
                                }
                                payload.extend(fixture_proto_field(0x22, &fixture_proto_field(0x0a, workspace.as_bytes())));
                                let mut expected = vec![0];
                                expected.extend_from_slice(&(payload.len() as u32).to_be_bytes());
                                expected.extend_from_slice(&payload);
                                assert_eq!(bytes, expected, "inventory must keep the original workspace on every page");
                            }
                            let next_page = bytes.windows(9).any(|window| window == b"next-page");
                            if case == "same-name-recreate" && method == "ExecSandbox" {
                                assert_eq!(fixture_proto_values(&bytes[5..], 0x0a), [b"sandbox-one".as_slice()]);
                                assert_eq!(fixture_proto_values(&bytes[5..], 0x62), [fixture_proto_field(0x0a, b"default").as_slice()]);
                                assert_eq!(fixture_proto_values(&bytes[5..], 0x12), [b"/usr/local/bin/openkit-worker-shim".as_slice()]);
                            }
                            if case.starts_with("incarnation-carry") && method == "ExecSandbox" {
                                assert_eq!(fixture_proto_values(&bytes[5..], 0x0a), [name.as_bytes()], "Start must use the original mapped name");
                                assert_eq!(fixture_proto_values(&bytes[5..], 0x62), [fixture_proto_field(0x0a, workspace.as_bytes()).as_slice()], "Start must use the original explicit workspace");
                            }
                            observed.lock().unwrap().push((method.clone(), bytes));
                            if case == "incarnation-carry-start-held" && method == "ExecSandbox" { std::future::pending::<()>().await; }
                            if (case == "same-name-recreate" || case.starts_with("incarnation-carry")) && method == "ExecSandbox"
                                && case != "incarnation-carry-start-unavailable" {
                                assert!(!deleted.load(std::sync::atomic::Ordering::SeqCst), "Start must target a present physical object");
                                let mut stream = respond.send_response(http::Response::builder().status(200)
                                    .header("content-type", "application/grpc").body(()).unwrap(), false).unwrap();
                                // Pinned ExecSandboxEvent.stdout(1).data(1); retain the live monitor stream.
                                let payload = fixture_proto_field(0x0a, &fixture_proto_field(0x0a, WORKER_ENTRY_MARKER));
                                let mut frame = vec![0];
                                frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
                                frame.extend(payload);
                                stream.send_data(bytes::Bytes::from(frame), false).unwrap();
                                std::future::pending::<()>().await;
                                drop(stream);
                                return;
                            }
                            let duplicate_delete = case == "incarnation-delete-held" && method == "DeleteSandbox"
                                && observed.lock().unwrap().iter().filter(|(method, _)| method == "DeleteSandbox").count() > 1;
                            if case == "incarnation-delete-held" && method == "DeleteSandbox" && !duplicate_delete {
                                delete_reply.notified().await;
                            }
                            let absent = deleted.load(std::sync::atomic::Ordering::SeqCst);
                            let controlled_readback = (method == "GetSandbox" && (case == "incarnation-create-deadline"
                                || (case == "incarnation-delete-held" && absent))) || method == "Health";
                            if controlled_readback && readback.0.swap(false, std::sync::atomic::Ordering::SeqCst) {
                                readback.1.notified().await;
                            }
                            let materialization = observation.load(std::sync::atomic::Ordering::SeqCst);
                            let response_case = if matches!(case, "incarnation-create-held" | "incarnation-delete-held") || rejected_inventory || case.starts_with("incarnation-carry") {
                                match materialization {
                                    2 => "incarnation-foreign-epoch",
                                    3 => "incarnation-foreign-native",
                                    value if value == GatewayObservation::ForeignIncarnation as u8 => "incarnation-foreign-incarnation",
                                    _ => case,
                                }
                            } else { case };
                            if (method == "CreateSandbox" && (case == "incarnation-create-held" || rejected_inventory))
                                || (method == "ExecSandbox" && case == "incarnation-shim-start-held")
                                || (method == "DeleteSandbox" && case == "delete-stalled")
                                || (method == "GetSandbox" && absent && case == "absence-stalled")
                                || (method == "GetSandbox" && !absent && case == "ready-stalled") {
                                std::future::pending::<()>().await;
                            }
                            let current_physical_id = if physical_creates.load(std::sync::atomic::Ordering::SeqCst) == 1 { "native-a" } else { "native-b" };
                            let (code, payload) = match method.as_str() {
                                "CreateSshSession" if case.starts_with("incarnation-carry") => ("0", [fixture_proto_field(0x0a, if case == "incarnation-carry-session-conflict" { b"foreign-native-id" } else { b"native-id" }), fixture_proto_field(0x12, b"fixture-forward-token")].concat()),
                                "RevokeSshSession" if case.starts_with("incarnation-carry") => ("0", Vec::new()),
                                "Health" => {
                                    let status = if case == "provider-bootstrap-unhealthy" { 3 } else { 1 };
                                    let version = if case == "provider-bootstrap-wrong-version" { "unsupported".to_owned() } else { openshell_release::version().unwrap() };
                                    ("0", [vec![0x08, status], fixture_proto_field(0x12, version.as_bytes())].concat())
                                },
                                "CreateSandbox" if case == "same-name-recreate" => {
                                    let count = physical_creates.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                                    assert!(count <= 2);
                                    deleted.store(false, std::sync::atomic::Ordering::SeqCst);
                                    ("0", sandbox_response(if count == 1 { "native-a" } else { "native-b" }, "sandbox-one", 2))
                                },
                                "GetSandbox" if case == "same-name-recreate" && absent => ("5", Vec::new()),
                                "GetSandbox" if case == "same-name-recreate" => ("0", sandbox_response(current_physical_id, "sandbox-one", 2)),
                                "DeleteSandbox" if case == "same-name-recreate" => {
                                    deleted.store(true, std::sync::atomic::Ordering::SeqCst);
                                    ("0", [vec![0x10, 1], fixture_proto_field(0x1a, current_physical_id.as_bytes())].concat())
                                },
                                "ListSandboxes" if rejected_inventory && materialization == GatewayObservation::Missing as u8 => {
                                    let foreign = next_page != case.ends_with("foreign-first");
                                    let mut payload = incarnation_response(if foreign { "incarnation-foreign-native" } else { "incarnation-owned" }, original.as_ref());
                                    if !next_page { payload.extend(fixture_proto_field(0x12, b"next-page")); }
                                    ("0", payload)
                                },
                                "ListSandboxes" if case == "incarnation-create-held" && materialization == 0 => ("0", Vec::new()),
                                "ListSandboxes" if incarnation && !next_page => ("0", fixture_proto_field(0x12, b"next-page")),
                                "ListSandboxes" if incarnation => ("0", incarnation_response(response_case, original.as_ref())),
                                "GetSandbox" if (case == "incarnation-create-held" && materialization == 0) || (case == "incarnation-delete-held" && materialization == GatewayObservation::Missing as u8) || (incarnation && absent) => ("5", Vec::new()),
                                "GetSandbox" if incarnation => ("0", incarnation_response(response_case, original.as_ref())),
                                "CreateSandbox" if incarnation => ("0", incarnation_response(response_case, original.as_ref())),
                                // Fail only the scoped Start stream so subsequent compensation, if any, remains observable.
                                "ExecSandbox" if matches!(case, "start-unavailable" | "incarnation-carry-start-unavailable") => ("14", Vec::new()),
                                "ListSandboxes" if case == "fresh-empty" => ("0", Vec::new()),
                                "ListSandboxes" if case == "fresh-present" => ("0", sandbox_response("native-id", "sandbox-one", 2)),
                                "CreateSandbox" => match case {
                                    "refused-create-invalid-argument" | "refused-create-observation-unavailable" => ("3", Vec::new()),
                                    "refused-create-failed-precondition" | "refused-create-foreign-occupant" => ("9", Vec::new()),
                                    "refused-create-resource-exhausted" => ("8", Vec::new()),
                                    "invalid-argument" | "invalid-argument-delete-not-found"
                                        | "delete-not-found-unproved" | "delete-unproved" | "absence-error"
                                        | "absence-unproved" | "delete-stalled" | "absence-stalled" => ("3", Vec::new()),
                                    "failed-precondition" => ("9", Vec::new()),
                                    "resource-exhausted" => ("8", Vec::new()),
                                    "unavailable" => ("14", Vec::new()),
                                    "deadline" => ("4", Vec::new()),
                                    "aborted" => ("10", Vec::new()),
                                    "already-exists" => ("6", Vec::new()),
                                    "invalid-response" => ("0", Vec::new()),
                                    "wrong-name" => ("0", placement_response("native-id", Some("other-name"), 1)),
                                    _ => ("0", placement_response("native-id", None, 1)),
                                },
                                "GetSandbox" if case == "refused-create-foreign-occupant" && !absent =>
                                    ("0", incarnation_response("incarnation-foreign-incarnation", original.as_ref())),
                                "GetSandbox" if case == "refused-create-observation-unavailable" => ("14", Vec::new()),
                                "GetSandbox" if case.starts_with("refused-create-") => ("5", Vec::new()),
                                "GetSandbox" if absent && matches!(case, "absence-error" | "delete-not-found-unproved") => ("14", Vec::new()),
                                "GetSandbox" if absent && case != "absence-unproved" => ("5", Vec::new()),
                                "GetSandbox" => match case {
                                    "observation-unproved" => ("14", Vec::new()),
                                    "wrong-id" => ("0", placement_response("other-id", None, 2)),
                                    "wrong-error-id" => ("0", placement_response("other-id", None, 3)),
                                    "wrong-pending-name" => ("0", placement_response("native-id", Some("other-name"), 1)),
                                    "timeout" => ("0", placement_response("native-id", None, 1)),
                                    "foreign-delete-completed" | "foreign-delete-accepted" | "start-unavailable" => ("0", placement_response("native-id", None, 2)),
                                    _ => ("0", placement_response("native-id", None, 3)),
                                },
                                "DeleteSandbox" if duplicate_delete => ("9", Vec::new()),
                                "DeleteSandbox" => {
                                    deleted.store(true, std::sync::atomic::Ordering::SeqCst);
                                    (match case {
                                        "delete-unproved" => "14",
                                        "invalid-argument-delete-not-found" | "delete-not-found-unproved" => "5",
                                        _ => "0",
                                    }, match case {
                                        "refused-create-foreign-occupant" | "foreign-delete-completed" | "incarnation-foreign-delete-completed" => b"\x10\x01\x1a\x08other-id".to_vec(),
                                        "foreign-delete-accepted" | "incarnation-foreign-delete-accepted" => b"\x10\x02\x1a\x08other-id".to_vec(),
                                        _ => b"\x10\x01\x1a\x09native-id".to_vec(),
                                    })
                                }
                                _ => panic!("unexpected Gateway method"),
                            };
                            if code != "0" {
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
        CreateGatewayFixture {
            peer,
            calls,
            address,
            peer_client_principal,
            delete_arrivals,
            observation,
            delete_reply,
            readback,
            exec_receipt,
        }
    }

    /// Borrows an original claim at the SDK boundary; this is not a durable reservation fixture.
    fn incarnation_rows(stopped: bool) -> [crate::openshell_address::IncarnationRow<'static>; 1] {
        [crate::openshell_address::IncarnationRow {
            scope: crate::openshell_address::ProviderScope {
                gateway: "original-gateway",
                workspace: "original-workspace",
                host_epoch: "hepoch_019af584-1234-7abc-8123-456789abcdef",
            },
            incarnation: "sbxi_019af584-1234-7abc-8123-456789abcdef",
            mapping_version: 1,
            create_intent: "original-create",
            native_id: stopped.then_some("native-id"),
            attachment_generation: 7,
            stopped,
        }]
    }

    /// Reuses the existing decoder vector shape; this is not a reservation or a canonical Native write.
    fn carry_original_record(tls: &ProviderTlsFixture) -> serde_json::Value {
        serde_json::json!({
            "schemaVersion":1, "sandboxRuntimeId":"sbxi_019af584-1234-7abc-8123-456789abcdef",
            "runtimeTargetId":"original-target", "originHostEpochId":"hepoch_019af584-1234-7abc-8123-456789abcdef",
            "storageRef":"wst_019af584-1111-7abc-8123-456789abcdef", "writerGeneration":7,
            "providerGatewayRef":tls.gateway_ref, "providerWorkspace":"original-workspace",
            "providerAddress":"nh-keplbp5c6sa3ohuf", "providerMappingVersion":1,
            "createAttemptId":"attempt_019af584-2222-7abc-8123-456789abcdef", "createOperationId":"original-create",
            "createPayloadDigest":format!("sha256:{}", "a".repeat(64)), "createPrincipalRef":tls.principal_ref,
            "createDeadline":"2026-11-16T14:30:00Z", "providerRequestUuid":null, "providerNativeId":"native-id", "releaseProofRef":null,
        })
    }

    /// The public Carry API checks the original then uses that namespace through Start, authorization and the live bridge.
    #[test]
    fn incarnation_carry_preserves_original_scope_and_native_identity() {
        on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    let tls = ProviderTlsFixture::new();
                    let record = carry_original_record(&tls);
                    let original =
                        crate::openshell_address::OriginalPlacement::from_record(&record).unwrap();
                    let receiver = tls
                        .receiver("incarnation-carry", Some(record.clone()))
                        .await;
                    let mut client = tls.provider("changed-current-workspace");
                    tls.connect(&mut client, &receiver).await.unwrap();
                    assert_eq!(
                        client
                            .provider_readiness()
                            .await
                            .unwrap()
                            .provider_workspace(),
                        "changed-current-workspace"
                    );
                    let bootstrap = || super::WorkerBootstrapRequest {
                        sandbox_id: "native-id".into(),
                        request_id: "current-open-not-create".into(),
                        sandbox_integration_binding_ref: "fixture-integration-binding".into(),
                        sandbox_binding_ref: "fixture-sandbox-binding".into(),
                    };
                    let (outer, core) = tokio::io::duplex(64 * 1024);
                    let core_peer = tokio::spawn(async move {
                        let mut connection = h2::server::handshake(core).await.unwrap();
                        let mut handlers = tokio::task::JoinSet::new();
                        while let Some(Ok((request, mut respond))) = connection.accept().await {
                            handlers.spawn(async move {
                                assert_eq!(request.uri().path(), "/worker-control/harness/poll");
                                assert_eq!(
                                    request.headers()["x-openkit-sandbox-binding"],
                                    "fixture-sandbox-binding"
                                );
                                let mut body = request.into_body();
                                let mut bytes = Vec::new();
                                while let Some(Ok(chunk)) = body.data().await {
                                    body.flow_control().release_capacity(chunk.len()).unwrap();
                                    bytes.extend_from_slice(&chunk);
                                }
                                assert_eq!(
                                    serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
                                    serde_json::json!({"schemaVersion":2})
                                );
                                respond
                                    .send_response(
                                        http::Response::builder().status(204).body(()).unwrap(),
                                        true,
                                    )
                                    .unwrap();
                            });
                        }
                        while let Some(done) = handlers.join_next().await {
                            done.unwrap();
                        }
                    });
                    let (sender, connection) = h2::client::handshake(outer).await.unwrap();
                    let outer_peer = tokio::spawn(connection);
                    let projection = crate::nanocore_session::OuterRouteProjection::new();
                    projection.bind("http://fixture-core", sender).await;
                    let carried = timeout(
                        Duration::from_secs(5),
                        client.carry_incarnation(&original, bootstrap(), projection.clone()),
                    )
                    .await
                    .unwrap_or_else(|_| {
                        panic!(
                            "checked Carry must complete; receiver methods: {:?}",
                            receiver
                                .calls
                                .lock()
                                .unwrap()
                                .iter()
                                .map(|(method, _)| method.clone())
                                .collect::<Vec<_>>()
                        )
                    })
                    .unwrap();
                    let Present::Carried { bridge, monitor } = carried else {
                        panic!("checked Carry must return a live carrier")
                    };
                    assert!(bridge.harness_ready() && monitor.is_live());
                    assert_eq!(
                        receiver
                            .calls
                            .lock()
                            .unwrap()
                            .iter()
                            .map(|(method, _)| method.as_str())
                            .collect::<Vec<_>>(),
                        [
                            "Health",
                            "GetSandbox",
                            "ExecSandbox",
                            "CreateSshSession",
                            "ForwardTcp"
                        ]
                    );
                    assert!(
                        matches!(
                            client
                                .carry_incarnation(&original, bootstrap(), projection.clone())
                                .await,
                            Err(LifecycleEffectError::Epoch(EpochFault::IdentityMismatch))
                        ),
                        "a repeated checked Carry cannot Start twice"
                    );
                    client.close_sandbox_bridge(bridge).await.unwrap();
                    drop(monitor);
                    assert!(
                        matches!(
                            client
                                .carry_incarnation(&original, bootstrap(), projection)
                                .await,
                            Err(LifecycleEffectError::Epoch(EpochFault::IdentityMismatch))
                        ),
                        "carrier close cannot reset physical Start admission"
                    );
                    assert_eq!(
                        receiver
                            .calls
                            .lock()
                            .unwrap()
                            .iter()
                            .filter(|(method, _)| method == "ExecSandbox")
                            .count(),
                        1
                    );
                    assert_eq!(
                        receiver
                            .calls
                            .lock()
                            .unwrap()
                            .iter()
                            .filter(|(method, _)| method == "ForwardTcp")
                            .count(),
                        1
                    );
                    receiver.peer.abort();
                    core_peer.abort();
                    outer_peer.abort();
                })
        });
    }

    /// Original native/epoch/Gateway identity is required before Start; a contradictory session receipt never opens ForwardTcp.
    #[test]
    fn incarnation_carry_refuses_foreign_or_missing_original_identity() {
        on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    let tls = ProviderTlsFixture::new();
                    for fault in [
                        "foreign-native",
                        "foreign-epoch",
                        "unbound",
                        "released",
                        "bootstrap-id",
                        "gateway",
                        "session-native",
                    ] {
                        let mut record = carry_original_record(&tls);
                        if fault == "unbound" {
                            record["providerNativeId"] = serde_json::Value::Null;
                        }
                        if fault == "released" {
                            record["releaseProofRef"] = "released-original".into();
                        }
                        if fault == "gateway" {
                            record["providerGatewayRef"] = "another-gateway".into();
                        }
                        let original =
                            crate::openshell_address::OriginalPlacement::from_record(&record)
                                .unwrap();
                        let case = if fault == "session-native" {
                            "incarnation-carry-session-conflict"
                        } else {
                            "incarnation-carry"
                        };
                        let receiver = tls.receiver(case, Some(record.clone())).await;
                        if fault == "foreign-native" {
                            receiver.observe(GatewayObservation::ForeignNative);
                        }
                        if fault == "foreign-epoch" {
                            receiver.observe(GatewayObservation::ForeignEpoch);
                        }
                        let mut client = tls.provider("changed-current-workspace");
                        tls.connect(&mut client, &receiver).await.unwrap();
                        let bootstrap = || super::WorkerBootstrapRequest {
                            sandbox_id: if fault == "bootstrap-id" {
                                "successor-native-id"
                            } else {
                                "native-id"
                            }
                            .into(),
                            request_id: "current-open-not-create".into(),
                            sandbox_integration_binding_ref: "fixture-integration-binding".into(),
                            sandbox_binding_ref: "fixture-sandbox-binding".into(),
                        };
                        assert!(
                            matches!(
                                client
                                    .carry_incarnation(
                                        &original,
                                        bootstrap(),
                                        crate::nanocore_session::OuterRouteProjection::new()
                                    )
                                    .await,
                                Err(LifecycleEffectError::Epoch(EpochFault::IdentityMismatch))
                            ),
                            "{fault} must refuse rather than adopt a current/default object"
                        );
                        let expected = match fault {
                            "foreign-native" | "foreign-epoch" => vec!["GetSandbox"],
                            "session-native" => {
                                vec!["GetSandbox", "ExecSandbox", "CreateSshSession"]
                            }
                            _ => vec![],
                        };
                        assert_eq!(
                            receiver
                                .calls
                                .lock()
                                .unwrap()
                                .iter()
                                .map(|(method, _)| method.clone())
                                .collect::<Vec<_>>(),
                            expected,
                            "{fault}: refused scope must not dispatch later stages"
                        );
                        if fault == "session-native" {
                            assert!(
                                client
                                    .carry_incarnation(
                                        &original,
                                        bootstrap(),
                                        crate::nanocore_session::OuterRouteProjection::new()
                                    )
                                    .await
                                    .is_err()
                            );
                            assert_eq!(
                                receiver
                                    .calls
                                    .lock()
                                    .unwrap()
                                    .iter()
                                    .filter(|(method, _)| method == "ExecSandbox")
                                    .count(),
                                1,
                                "failed bridge establishment cannot reset physical Start admission"
                            );
                        }
                        receiver.peer.abort();
                    }
                })
        });
    }

    /// Losing the public Carry caller while Start is held cannot create another Start or bridge.
    #[test]
    fn incarnation_carry_caller_loss_keeps_original_start_admission() {
        on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let tls = ProviderTlsFixture::new();
            let record = carry_original_record(&tls);
            let original = crate::openshell_address::OriginalPlacement::from_record(&record).unwrap();
            let receiver = tls.receiver("incarnation-carry-start-held", Some(record.clone())).await;
            let mut client = tls.provider("changed-current-workspace");
            tls.connect(&mut client, &receiver).await.unwrap();
            let bootstrap = || super::WorkerBootstrapRequest { sandbox_id:"native-id".into(), request_id:"current-open".into(), sandbox_integration_binding_ref:"fixture-integration-binding".into(), sandbox_binding_ref:"fixture-sandbox-binding".into() };
            let mut first = Box::pin(client.carry_incarnation(&original, bootstrap(), crate::nanocore_session::OuterRouteProjection::new()));
            timeout(Duration::from_secs(5), async {
                loop {
                    tokio::select! { result = &mut first => panic!("held Start must not complete: {:?}", result.err()), () = tokio::task::yield_now() => {} }
                    if receiver.calls.lock().unwrap().iter().any(|(method, _)| method == "ExecSandbox") { break; }
                }
            }).await.unwrap();
            drop(first);
            assert!(matches!(client.carry_incarnation(&original, bootstrap(), crate::nanocore_session::OuterRouteProjection::new()).await, Err(LifecycleEffectError::Epoch(EpochFault::IdentityMismatch))));
            assert_eq!(receiver.calls.lock().unwrap().iter().map(|(method, _)| method.clone()).collect::<Vec<_>>(), ["GetSandbox", "ExecSandbox", "GetSandbox"]);
            receiver.peer.abort();
        })
        });
    }

    /// The public recipient preserves null/nonzero UUIDs and rejects changed or invalid original UUIDs before contact.
    #[tokio::test]
    async fn incarnation_create_preserves_original_nullable_request_uuid() {
        for original_uuid in [None, Some("12345678-1234-4234-ABCD-123456789ABC")] {
            let (sdk, receiver) = create_gateway_fixture("incarnation-owned").await;
            let mut client = NanoHostOpenShellClient::new("original-route".into(), PathBuf::new());
            client.bind_provider_gateway("original-gateway").unwrap();
            client.fixture_client(sdk);
            let mut rows = incarnation_rows(false);
            let bound = crate::openshell_address::BoundAddress::from_rows(
                rows[0].scope,
                &mut rows,
                "sbxi_019af584-1234-7abc-8123-456789abcdef",
            )
            .unwrap();
            let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
            let create = |uuid: Option<&'static str>| {
                client.create_incarnation(
                    &bound,
                    "original-create",
                    openshell_sdk::SandboxSpec {
                        image: Some("fixture-image".into()),
                        ..Default::default()
                    },
                    SandboxPolicy::default(),
                    &[],
                    deadline,
                    uuid,
                )
            };
            assert_eq!(create(original_uuid).await.unwrap().id, "native-id");
            {
                let calls = receiver.calls.lock().unwrap();
                assert_eq!(
                    calls
                        .iter()
                        .map(|(method, _)| method.as_str())
                        .collect::<Vec<_>>(),
                    ["CreateSandbox", "GetSandbox"]
                );
                let seen = fixture_proto_values(&calls[0].1[5..], 0x42);
                assert_eq!(
                    seen,
                    original_uuid
                        .map(|uuid| vec![uuid.as_bytes()])
                        .unwrap_or_default(),
                    "the SDK must receive the exact original nullable UUID, not an operation-derived value"
                );
            }
            create(original_uuid).await.unwrap();
            let before = receiver.calls.lock().unwrap().len();
            let replacement = if original_uuid.is_some() {
                None
            } else {
                Some("12345678-1234-4234-abcd-123456789abc")
            };
            assert_eq!(
                create(replacement).await.map(|sandbox| sandbox.id),
                Err(LifecycleEffectError::Epoch(EpochFault::IdentityMismatch)),
                "redelivery cannot replace the first nullable UUID"
            );
            for invalid in [
                "",
                "00000000-0000-0000-0000-000000000000",
                "not-a-uuid",
                "1234567812344234abcd123456789abc",
            ] {
                assert_eq!(
                    create(Some(invalid)).await.map(|sandbox| sandbox.id),
                    Err(LifecycleEffectError::Epoch(EpochFault::IdentityMismatch))
                );
            }
            assert_eq!(
                receiver.calls.lock().unwrap().len(),
                before,
                "changed/invalid UUIDs must not reach Get or Create"
            );
            assert_eq!(
                receiver
                    .calls
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|(method, _)| method == "CreateSandbox")
                    .count(),
                1
            );
            receiver.peer.abort();
        }
    }

    /// Create must retain the original physical mapping, full labels, and actual workspace selector.
    #[test]
    fn incarnation_create_sends_original_scope_mapping_and_full_labels() {
        on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    let (sdk, receiver) = create_gateway_fixture("incarnation-owned").await;
                    let mut client = super::NanoHostOpenShellClient::new(
                        "original-route".into(),
                        PathBuf::new(),
                    );
                    client.bind_provider_gateway("original-gateway").unwrap();
                    client.fixture_client(sdk);
                    let mut rows = incarnation_rows(false);
                    let bound = crate::openshell_address::BoundAddress::from_rows(
                        rows[0].scope,
                        &mut rows,
                        "sbxi_019af584-1234-7abc-8123-456789abcdef",
                    )
                    .unwrap();
                    let result = client
                        .create_incarnation(
                            &bound,
                            "original-create",
                            openshell_sdk::SandboxSpec {
                                image: Some("fixture-image".into()),
                                ..Default::default()
                            },
                            SandboxPolicy::default(),
                            &[],
                            tokio::time::Instant::now() + Duration::from_secs(5),
                            None,
                        )
                        .await
                        .unwrap();
                    assert_eq!(result.id, "native-id");
                    assert_eq!(result.workspace, "original-workspace");
                    assert_eq!(result.name, "nh-keplbp5c6sa3ohuf");
                    {
                        let calls = receiver.calls.lock().unwrap();
                        assert_eq!(
                            calls
                                .iter()
                                .map(|(method, _)| method.as_str())
                                .collect::<Vec<_>>(),
                            ["CreateSandbox", "GetSandbox"]
                        );
                        let create = &calls[0].1[5..];
                        assert_eq!(
                            fixture_proto_values(create, 0x3a),
                            [fixture_proto_field(0x0a, b"original-workspace").as_slice()]
                        );
                    }
                    receiver.peer.abort();
                    let _ = receiver.peer.await;
                });
        });
    }

    /// A rejected complete inventory cannot latch a page's native ID and change the next exact read.
    #[test]
    fn incarnation_rejected_inventory_keeps_native_evidence_order_independent() {
        on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
                for case in ["incarnation-rejected-inventory-original-first", "incarnation-rejected-inventory-foreign-first"] {
                    let (sdk, receiver) = create_gateway_fixture(case).await;
                    let mut client = super::NanoHostOpenShellClient::new("fixture".into(), PathBuf::new());
                    client.bind_provider_gateway("original-gateway").unwrap();
                    client.fixture_client(sdk);
                    let mut rows = incarnation_rows(false);
                    let scope = rows[0].scope;
                    let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
                    let spec = || openshell_sdk::SandboxSpec { image: Some("fixture-image".into()), ..Default::default() };
                    {
                        let bound = crate::openshell_address::BoundAddress::from_rows(scope, &mut rows, "sbxi_019af584-1234-7abc-8123-456789abcdef").unwrap();
                        let mut first = Box::pin(client.create_incarnation(&bound, "original-create", spec(), SandboxPolicy::default(), &[], deadline, None));
                        timeout(Duration::from_secs(5), async {
                            loop {
                                tokio::select! { _ = &mut first => panic!("Create reply must remain held"), () = tokio::task::yield_now() => {} }
                                if !receiver.calls.lock().unwrap().is_empty() { break; }
                            }
                        }).await.unwrap();
                    }
                    assert_eq!(client.inventory_incarnations(scope, &rows, 1).await.map(|inventory| inventory.observed.len()), Err(crate::openshell_address::AddressError::Conflict));
                    assert_eq!(receiver.calls.lock().unwrap().iter().map(|(method, _)| method.as_str()).collect::<Vec<_>>(), ["CreateSandbox", "ListSandboxes", "ListSandboxes"], "both rejected pages must reach the real SDK before validation");
                    {
                        let bound = crate::openshell_address::BoundAddress::from_rows(scope, &mut rows, "sbxi_019af584-1234-7abc-8123-456789abcdef").unwrap();
                        let observed = client.inspect_incarnation(&bound).await;
                        assert_eq!(observed.map(|item| item.map(|sandbox| sandbox.id)), Ok(Some("native-id".into())), "{case}: rejected page order must not poison the subsequent original exact Get");
                        assert_eq!(client.create_incarnation(&bound, "original-create", spec(), SandboxPolicy::default(), &[], deadline, None).await.unwrap().id, "native-id");
                    }
                    receiver.observe(GatewayObservation::Original);
                    let valid = client.inventory_incarnations(scope, &rows, 1).await.unwrap();
                    assert_eq!(valid.observed.len(), 1, "complete valid inventory must still work on the same SDK route");
                    assert!(matches!(valid.absence, crate::environment_provider::AbsenceProof::EpochRenewalOnly));
                    assert_eq!(receiver.calls.lock().unwrap().iter().filter(|(method, _)| method == "ListSandboxes").count(), 4);
                    receiver.observe(GatewayObservation::ForeignNative);
                    assert_eq!(client.inventory_incarnations(scope, &rows, 1).await.map(|inventory| inventory.observed.len()), Err(crate::openshell_address::AddressError::Conflict), "complete inventory must still reject a replacement for already matched first-ID evidence on an unbound row");
                    receiver.observe(GatewayObservation::Original);
                    let bound = crate::openshell_address::BoundAddress::from_rows(scope, &mut rows, "sbxi_019af584-1234-7abc-8123-456789abcdef").unwrap();
                    assert_eq!(client.inspect_incarnation(&bound).await.unwrap().unwrap().id, "native-id");
                    assert_eq!(receiver.calls.lock().unwrap().iter().filter(|(method, _)| method == "CreateSandbox").count(), 1);
                    assert!(!receiver.calls.lock().unwrap().iter().any(|(method, _)| method == "DeleteSandbox"));
                    receiver.peer.abort(); let _ = receiver.peer.await;
                }
            });
        });
    }

    /// Two known unequal native IDs conflict locally, even when the original Gateway reports a miss.
    #[test]
    fn incarnation_create_known_native_id_conflict_precedes_gateway_contact() {
        on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
                let (sdk, receiver) = create_gateway_fixture("incarnation-create-held").await;
                let mut client = super::NanoHostOpenShellClient::new("fixture".into(), PathBuf::new());
                client.bind_provider_gateway("original-gateway").unwrap();
                client.fixture_client(sdk);
                let mut rows = incarnation_rows(false);
                let unbound = crate::openshell_address::BoundAddress::from_rows(rows[0].scope, &mut rows, "sbxi_019af584-1234-7abc-8123-456789abcdef").unwrap();
                let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
                let spec = || openshell_sdk::SandboxSpec { image: Some("fixture-image".into()), ..Default::default() };
                let mut first = Box::pin(client.create_incarnation(&unbound, "original-create", spec(), SandboxPolicy::default(), &[], deadline, None));
                timeout(Duration::from_secs(5), async {
                    loop {
                        tokio::select! { _ = &mut first => panic!("Create reply must remain held"), () = tokio::task::yield_now() => {} }
                        if !receiver.calls.lock().unwrap().is_empty() { break; }
                    }
                }).await.unwrap();
                drop(first);
                receiver.observe(GatewayObservation::Original);
                assert_eq!(client.inspect_incarnation(&unbound).await.unwrap().unwrap().id, "native-id", "the client must first remember matched SDK evidence, not a test-injected cache entry");
                let mut known_rows = incarnation_rows(false);
                known_rows[0].native_id = Some("native-id");
                let known = crate::openshell_address::BoundAddress::from_rows(known_rows[0].scope, &mut known_rows, "sbxi_019af584-1234-7abc-8123-456789abcdef").unwrap();
                assert_eq!(client.create_incarnation(&known, "original-create", spec(), SandboxPolicy::default(), &[], deadline, None).await.unwrap().id, "native-id");
                assert_eq!(client.create_incarnation(&unbound, "original-create", spec(), SandboxPolicy::default(), &[], deadline, None).await.unwrap().id, "native-id", "an unbound original view is not a known contradictory ID");
                receiver.observe(GatewayObservation::Missing);
                let before_miss = receiver.calls.lock().unwrap().len();
                assert!(matches!(client.create_incarnation(&known, "original-create", spec(), SandboxPolicy::default(), &[], deadline, None).await, Err(LifecycleEffectError::Epoch(EpochFault::CreateOutcomeUncertain(_)))));
                assert_eq!(receiver.calls.lock().unwrap().len(), before_miss + 1, "a non-conflicting miss must still perform its exact read");
                let mut foreign_rows = incarnation_rows(false);
                foreign_rows[0].native_id = Some("foreign-id");
                let foreign = crate::openshell_address::BoundAddress::from_rows(foreign_rows[0].scope, &mut foreign_rows, "sbxi_019af584-1234-7abc-8123-456789abcdef").unwrap();
                for visibility in [GatewayObservation::Missing, GatewayObservation::Original] {
                    receiver.observe(visibility);
                    let before = receiver.calls.lock().unwrap().len();
                    assert_eq!(client.create_incarnation(&foreign, "original-create", spec(), SandboxPolicy::default(), &[], deadline, None).await.map(|observed| observed.id), Err(LifecycleEffectError::Epoch(EpochFault::IdentityMismatch)), "two known unequal IDs must not be masked by a miss");
                    assert_eq!(receiver.calls.lock().unwrap().len(), before, "a known native-ID contradiction must refuse before any SDK contact");
                }
                assert_eq!(receiver.calls.lock().unwrap().iter().filter(|(method, _)| method == "CreateSandbox").count(), 1);
                receiver.peer.abort(); let _ = receiver.peer.await;
            });
        });
    }

    /// An expired first Create call cannot acquire a new dispatch window on redelivery.
    #[test]
    fn incarnation_preexpired_create_cannot_renew_on_redelivery() {
        check_preexpired_mutation_deadline(false);
    }

    /// An expired first Delete call cannot acquire a new dispatch window on redelivery.
    #[test]
    fn incarnation_preexpired_delete_cannot_renew_on_redelivery() {
        check_preexpired_mutation_deadline(true);
    }

    /// Checks the admitted SDK boundary with a separate in-time transport control for each mutation.
    fn check_preexpired_mutation_deadline(delete: bool) {
        on_create_fixture_stack(move || {
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
                for expired in [true, false] {
                    let (sdk, receiver) = create_gateway_fixture("incarnation-owned").await;
                    let mut client = super::NanoHostOpenShellClient::new("fixture".into(), PathBuf::new());
                    client.bind_provider_gateway("original-gateway").unwrap();
                    client.fixture_client(sdk);
                    let mut rows = incarnation_rows(delete);
                    let bound = crate::openshell_address::BoundAddress::from_rows(rows[0].scope, &mut rows, "sbxi_019af584-1234-7abc-8123-456789abcdef").unwrap();
                    let mutate = async |deadline| {
                        if delete {
                            client.delete_incarnation(&bound, "native-id", 7, deadline).await.map(|proof| {
                                assert_eq!(proof, crate::environment_provider::Absent::AwaitingPhysicalProof);
                            }).map_err(|error| assert_eq!(error, crate::openshell_address::AddressError::Unknown))
                        } else {
                            client.create_incarnation(&bound, "original-create", openshell_sdk::SandboxSpec { image: Some("fixture-image".into()), ..Default::default() }, SandboxPolicy::default(), &[], deadline, None).await.map(|observed| { assert_eq!(observed.id, "native-id"); }).map_err(|error| {
                                assert!(matches!(error, LifecycleEffectError::Epoch(EpochFault::CreateOutcomeUncertain(_))));
                            })
                        }
                    };
                    let now = tokio::time::Instant::now();
                    let result = mutate(if expired { now } else { now + Duration::from_secs(120) }).await;
                    if expired {
                        assert_eq!(result, Err(()));
                        assert!(receiver.calls.lock().unwrap().is_empty(), "a pre-expired first call must send no SDK RPC");
                        assert_eq!(mutate(tokio::time::Instant::now() + Duration::from_secs(120)).await, Err(()), "delete={delete}: a later deadline cannot reopen the first expired window");
                        assert!(receiver.calls.lock().unwrap().is_empty(), "expired redelivery must send neither mutation nor inspection");
                    } else {
                        assert_eq!(result, Ok(()), "the same SDK route and original tuple must work within their first window");
                        let methods: Vec<_> = receiver.calls.lock().unwrap().iter().map(|(method, _)| method.clone()).collect();
                        assert_eq!(methods, if delete { vec!["GetSandbox", "DeleteSandbox", "GetSandbox"] } else { vec!["CreateSandbox", "GetSandbox"] });
                    }
                    receiver.peer.abort(); let _ = receiver.peer.await;
                }
            });
        });
    }

    /// Initial Create readiness cannot be published after its accepted deadline.
    #[test]
    fn incarnation_create_deadline_initial_publication() {
        check_create_result_deadline(false);
    }

    /// Read-only redelivery cannot publish late readiness or renew the first deadline.
    #[test]
    fn incarnation_create_deadline_redelivery_publication() {
        check_create_result_deadline(true);
    }

    /// Parks only the subject future while the real SDK receives Ready and the original timer expires.
    fn check_create_result_deadline(redelivery: bool) {
        on_create_fixture_stack(move || {
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
                for late in [false, true] {
                    let (sdk, receiver) = create_gateway_fixture("incarnation-create-deadline").await;
                    let mut client = super::NanoHostOpenShellClient::new("fixture".into(), PathBuf::new());
                    client.bind_provider_gateway("original-gateway").unwrap();
                    client.fixture_client(sdk);
                    // This borrows the SDK-boundary claim vector, not a durable Native reservation.
                    let mut rows = incarnation_rows(false);
                    let bound = crate::openshell_address::BoundAddress::from_rows(rows[0].scope, &mut rows, "sbxi_019af584-1234-7abc-8123-456789abcdef").unwrap();
                    let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
                    let create = |limit| client.create_incarnation(&bound, "original-create", openshell_sdk::SandboxSpec { image: Some("fixture-image".into()), ..Default::default() }, SandboxPolicy::default(), &[], limit, None);
                    if redelivery { assert_eq!(create(deadline).await.unwrap().id, "native-id"); }
                    receiver.hold_readback();
                    // A duplicate's later requested limit must still be capped by the first admission.
                    let mut publication = Box::pin(create(if redelivery { deadline + Duration::from_secs(600) } else { deadline }));
                    timeout(Duration::from_secs(5), async {
                        loop {
                            tokio::select! {
                                _ = &mut publication => panic!("the exact Ready Get must remain held"),
                                () = tokio::task::yield_now() => {}
                            }
                            if receiver.calls.lock().unwrap().iter().filter(|(method, _)| method == "GetSandbox").count() == if redelivery { 2 } else { 1 } { break; }
                        }
                    }).await.unwrap();
                    assert!(tokio::time::Instant::now() < deadline);
                    tokio::time::pause();
                    tokio::time::advance(Duration::from_secs(if late { 121 } else { 1 })).await;
                    receiver.release_readback();
                    // Drain the same live H2 route without polling publication. Yield keeps paused time
                    // from auto-advancing while I/O arrives in the in-time control.
                    let mut live = Box::pin(client.inspect_incarnation(&bound));
                    let control = loop {
                        tokio::select! {
                            result = &mut live => break result.unwrap().unwrap(),
                            () = tokio::task::yield_now() => {}
                        }
                    };
                    assert_eq!(control.phase, SandboxPhase::Ready);
                    assert_eq!(tokio::time::Instant::now() >= deadline, late);
                    let result = publication.await.map(|observed| observed.id);
                    if late {
                        assert!(matches!(result, Err(LifecycleEffectError::Epoch(EpochFault::CreateOutcomeUncertain(_)))), "redelivery={redelivery}: late Ready must leave Create uncertain");
                    } else {
                        assert_eq!(result, Ok("native-id".into()), "redelivery={redelivery}: in-time Ready must settle Create");
                    }
                    let before_retry = receiver.calls.lock().unwrap().len();
                    tokio::time::advance(Duration::from_secs(121)).await;
                    assert!(matches!(create(tokio::time::Instant::now() + Duration::from_secs(120)).await, Err(LifecycleEffectError::Epoch(EpochFault::CreateOutcomeUncertain(_)))));
                    assert_eq!(receiver.calls.lock().unwrap().len(), before_retry, "Unknown must retain the original admission, not renew its deadline or resend Create");
                    let methods: Vec<_> = receiver.calls.lock().unwrap().iter().map(|(method, _)| method.clone()).collect();
                    let expected = if redelivery { vec!["CreateSandbox", "GetSandbox", "GetSandbox", "GetSandbox"] } else { vec!["CreateSandbox", "GetSandbox", "GetSandbox"] };
                    assert_eq!(methods, expected, "one original Create, exact Gets only, and no compensating Delete");
                    tokio::time::resume();
                    receiver.peer.abort(); let _ = receiver.peer.await;
                }
            });
        });
    }

    /// Generic Delete must prove absence in the workspace used for the mutation.
    #[test]
    fn generic_delete_rechecks_absence_in_original_workspace() {
        on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    let (sdk, receiver) =
                        create_gateway_fixture("incarnation-generic-delete").await;
                    let mut client =
                        super::NanoHostOpenShellClient::new("fixture".into(), PathBuf::new());
                    client.fixture_client(sdk);
                    let name = "nh-keplbp5c6sa3ohuf";
                    let timeout = Duration::from_secs(5);
                    assert_eq!(
                        client
                            .delete_sandbox("original-workspace", name, Some("native-id"), timeout)
                            .await,
                        Ok(())
                    );
                    {
                        let calls = receiver.calls.lock().unwrap();
                        let methods: Vec<_> =
                            calls.iter().map(|(method, _)| method.as_str()).collect();
                        assert_eq!(methods, ["DeleteSandbox", "GetSandbox"]);
                    }
                    assert_eq!(
                        client
                            .delete_sandbox("", name, Some("native-id"), timeout)
                            .await,
                        Err(EpochFault::DeleteOutcomeUncertain)
                    );
                    receiver.peer.abort();
                    let _ = receiver.peer.await;
                });
        });
    }

    /// A reused address is not physical identity; each SDK native ID gets exactly one Start.
    #[test]
    fn carrier_reused_name_starts_each_physical_sandbox_once() {
        on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
                let (sdk, receiver) = create_gateway_fixture("same-name-recreate").await;
                let mut client = super::NanoHostOpenShellClient::new("fixture".into(), PathBuf::new());
                client.fixture_client(sdk);
                let spec = || openshell_sdk::SandboxSpec { name: Some("sandbox-one".into()), image: Some("fixture-image".into()), ..Default::default() };
                let bootstrap = |id: &str, request: &str| super::WorkerBootstrapRequest {
                    sandbox_id: id.into(), request_id: request.into(),
                    sandbox_integration_binding_ref: "fixture-integration-binding".into(),
                    sandbox_binding_ref: "fixture-sandbox-binding".into(),
                };
                let first = client.create_sandbox(spec(), SandboxPolicy::default(), "first-create", &[]).await.unwrap();
                let first_monitor = client.exec_sandbox_worker_bootstrap(bootstrap(&first.id, "first-start"), &first.name, "default").await.unwrap();
                assert!(first_monitor.is_live());
                assert!(matches!(client.exec_sandbox_worker_bootstrap(bootstrap(&first.id, "duplicate-start"), &first.name, "default").await, Err(EpochFault::IdentityMismatch)));
                client.delete_sandbox("default", &first.name, Some(&first.id), Duration::from_secs(5)).await.unwrap();
                assert_eq!(receiver.calls.lock().unwrap().iter().map(|(method, _)| method.as_str()).collect::<Vec<_>>(), ["CreateSandbox", "GetSandbox", "ExecSandbox", "DeleteSandbox", "GetSandbox"], "Delete acknowledgement must be followed by the independent exact Get");
                first_monitor.discard_after_sandbox_deletion();
                let before_old = receiver.calls.lock().unwrap().len();
                assert!(matches!(client.exec_sandbox_worker_bootstrap(bootstrap(&first.id, "old-object-after-delete"), &first.name, "default").await, Err(EpochFault::IdentityMismatch)), "deletion or monitor cleanup cannot reset the old object's Start admission");
                assert_eq!(receiver.calls.lock().unwrap().len(), before_old);
                let second = client.create_sandbox(spec(), SandboxPolicy::default(), "second-create", &[]).await.unwrap();
                assert_eq!(second.name, first.name);
                assert_ne!(second.id, first.id);
                let second_monitor = client.exec_sandbox_worker_bootstrap(bootstrap(&second.id, "second-start"), &second.name, "default").await;
                assert!(second_monitor.is_ok(), "a new physical Sandbox must get its first Start even when its name is reused");
                let second_monitor = second_monitor.unwrap();
                assert!(second_monitor.is_live());
                assert!(matches!(client.exec_sandbox_worker_bootstrap(bootstrap(&second.id, "second-duplicate"), &second.name, "default").await, Err(EpochFault::IdentityMismatch)));
                let methods: Vec<_> = receiver.calls.lock().unwrap().iter().map(|(method, _)| method.clone()).collect();
                assert_eq!(methods, ["CreateSandbox", "GetSandbox", "ExecSandbox", "DeleteSandbox", "GetSandbox", "CreateSandbox", "GetSandbox", "ExecSandbox"]);
                drop(second_monitor);
                receiver.peer.abort(); let _ = receiver.peer.await;
            });
        });
    }

    /// A received but unconfirmed fixed Start is never a new Start grant on duplicate delivery.
    #[test]
    fn incarnation_duplicate_carrier_open_starts_shim_once_while_reply_is_held() {
        on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
                use crate::environment_provider::{EnvironmentProvider, KeepPresent, LifecycleEffectError};
                let (sdk, receiver) = create_gateway_fixture("incarnation-shim-start-held").await;
                let mut client = super::NanoHostOpenShellClient::new("original-route".into(), PathBuf::new());
                client.bind_provider_gateway("original-gateway").unwrap();
                client.fixture_client(sdk);
                let order = || KeepPresent::Carry((
                    "nh-keplbp5c6sa3ohuf".to_owned(),
                    super::WorkerBootstrapRequest {
                        sandbox_id: "sbxi_019af584-1234-7abc-8123-456789abcdef".into(),
                        request_id: "original-open".into(),
                        sandbox_integration_binding_ref: "fixture-integration-binding".into(),
                        sandbox_binding_ref: "fixture-sandbox-binding".into(),
                    },
                    crate::nanocore_session::OuterRouteProjection::new(),
                    "default".to_owned(),
                ));
                let mut first = Box::pin(client.keep_present("original-open", order()));
                timeout(Duration::from_secs(5), async {
                    loop {
                        tokio::select! {
                            _ = &mut first => panic!("the receiver must hold the first Start reply"),
                            () = tokio::task::yield_now() => {}
                        }
                        if !receiver.calls.lock().unwrap().is_empty() { break; }
                    }
                }).await.expect("first fixed Start must reach the actual SDK receiver");
                let mut duplicate = Box::pin(client.keep_present("original-open", order()));
                timeout(Duration::from_secs(5), async {
                    loop {
                        tokio::select! {
                            result = &mut duplicate => {
                                assert!(matches!(result, Err(LifecycleEffectError::Epoch(super::EpochFault::IdentityMismatch))));
                                break;
                            },
                            () = tokio::task::yield_now() => {}
                        }
                        assert_eq!(receiver.calls.lock().unwrap().iter().filter(|(method, _)| method == "ExecSandbox").count(), 1, "received-but-unconfirmed Start must not be sent twice");
                    }
                }).await.expect("duplicate Start must refuse without waiting for the original reply");
                drop(first);
                // Losing the caller's original future cannot turn unknown into new Start authority.
                assert!(matches!(client.keep_present("original-open", order()).await, Err(LifecycleEffectError::Epoch(super::EpochFault::IdentityMismatch))));
                {
                    let calls = receiver.calls.lock().unwrap();
                    assert_eq!(calls.iter().map(|(method, _)| method.as_str()).collect::<Vec<_>>(), ["ExecSandbox"]);
                    let command = fixture_proto_values(&calls[0].1[5..], 0x12);
                    assert_eq!(command, [b"/usr/local/bin/openkit-worker-shim".as_slice()]);
                }
                receiver.peer.abort();
                let _ = receiver.peer.await;
            });
        });
    }

    /// A connected default route is not authority to inspect an original Gateway claim.
    #[test]
    fn incarnation_unbound_gateway_refuses_original_claim_before_contact() {
        on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    use crate::openshell_address::{AddressError, BoundAddress};
                    let (sdk, fixture) = create_gateway_fixture("incarnation-owned").await;
                    let mut client = super::NanoHostOpenShellClient::new(
                        "changed-default-gateway".into(),
                        PathBuf::new(),
                    );
                    client.fixture_client(sdk);
                    let mut rows = incarnation_rows(true);
                    let bound = BoundAddress::from_rows(
                        rows[0].scope,
                        &mut rows,
                        "sbxi_019af584-1234-7abc-8123-456789abcdef",
                    )
                    .unwrap();
                    assert!(matches!(
                        client.inspect_incarnation(&bound).await,
                        Err(AddressError::Conflict)
                    ));
                    assert!(fixture.calls.lock().unwrap().is_empty());
                    fixture.peer.abort();
                    let _ = fixture.peer.await;
                });
        });
    }

    /// Every incarnation operation uses its bound original Gateway, never a changed default.
    #[test]
    fn incarnation_changed_gateway_refuses_all_operations_without_contact() {
        on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    use crate::openshell_address::{AddressError, BoundAddress};
                    let (default_sdk, default_receiver) =
                        create_gateway_fixture("incarnation-owned").await;
                    let (original_sdk, original_receiver) =
                        create_gateway_fixture("incarnation-owned").await;
                    let mut changed = super::NanoHostOpenShellClient::new(
                        "changed-default-route".into(),
                        PathBuf::new(),
                    );
                    changed
                        .bind_provider_gateway("changed-default-gateway")
                        .unwrap();
                    assert_eq!(
                        changed.bind_provider_gateway("original-gateway"),
                        Err(AddressError::Conflict)
                    );
                    changed.fixture_client(default_sdk);
                    assert_eq!(
                        changed.bind_provider_gateway("original-gateway"),
                        Err(AddressError::Conflict)
                    );
                    let mut original = super::NanoHostOpenShellClient::new(
                        "original-route".into(),
                        PathBuf::new(),
                    );
                    original.bind_provider_gateway("original-gateway").unwrap();
                    original.fixture_client(original_sdk);
                    let mut held = incarnation_rows(true);
                    let scope = held[0].scope;
                    let bound = BoundAddress::from_rows(
                        scope,
                        &mut held,
                        "sbxi_019af584-1234-7abc-8123-456789abcdef",
                    )
                    .unwrap();
                    assert!(matches!(
                        changed.inspect_incarnation(&bound).await,
                        Err(AddressError::Conflict)
                    ));
                    let inventory_rows = incarnation_rows(true);
                    assert!(matches!(
                        changed
                            .inventory_incarnations(scope, &inventory_rows, 1)
                            .await,
                        Err(AddressError::Conflict)
                    ));
                    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
                    assert_eq!(
                        changed
                            .delete_incarnation(&bound, "native-id", 7, deadline)
                            .await,
                        Err(AddressError::Conflict)
                    );
                    let mut pending = incarnation_rows(false);
                    let create = BoundAddress::from_rows(
                        scope,
                        &mut pending,
                        "sbxi_019af584-1234-7abc-8123-456789abcdef",
                    )
                    .unwrap();
                    assert!(matches!(
                        changed
                            .create_incarnation(
                                &create,
                                "original-create",
                                openshell_sdk::SandboxSpec {
                                    image: Some("fixture-image".into()),
                                    ..Default::default()
                                },
                                SandboxPolicy::default(),
                                &[],
                                deadline,
                                None
                            )
                            .await,
                        Err(LifecycleEffectError::Epoch(EpochFault::IdentityMismatch))
                    ));
                    assert!(default_receiver.calls.lock().unwrap().is_empty());
                    let observed = original.inspect_incarnation(&bound).await.unwrap().unwrap();
                    assert_eq!(observed.id, "native-id");
                    assert_eq!(
                        original_receiver
                            .calls
                            .lock()
                            .unwrap()
                            .iter()
                            .map(|(method, _)| method.as_str())
                            .collect::<Vec<_>>(),
                        ["GetSandbox"]
                    );
                    default_receiver.peer.abort();
                    original_receiver.peer.abort();
                    let _ = default_receiver.peer.await;
                    let _ = original_receiver.peer.await;
                });
        });
    }

    /// Exact cleanup must use the original scope and refuse foreign authenticated observations.
    #[test]
    fn incarnation_cleanup_uses_original_scope_and_refuses_foreign_lineage() {
        on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    use crate::environment_provider::Absent;
                    use crate::openshell_address::{AddressError, BoundAddress};
                    for case in [
                        "incarnation-owned",
                        "incarnation-foreign-epoch",
                        "incarnation-foreign-native",
                    ] {
                        let (sdk, fixture) = create_gateway_fixture(case).await;
                        let mut client =
                            super::NanoHostOpenShellClient::new("fixture".into(), PathBuf::new());
                        client.bind_provider_gateway("original-gateway").unwrap();
                        client.fixture_client(sdk);
                        let mut rows = incarnation_rows(true);
                        let bound = BoundAddress::from_rows(
                            rows[0].scope,
                            &mut rows,
                            "sbxi_019af584-1234-7abc-8123-456789abcdef",
                        )
                        .unwrap();
                        let result = client
                            .delete_incarnation(
                                &bound,
                                "native-id",
                                7,
                                tokio::time::Instant::now() + Duration::from_secs(5),
                            )
                            .await;
                        let methods: Vec<_> = fixture
                            .calls
                            .lock()
                            .unwrap()
                            .iter()
                            .map(|(method, _)| method.clone())
                            .collect();
                        if case == "incarnation-owned" {
                            assert_eq!(result, Ok(Absent::AwaitingPhysicalProof));
                            assert_eq!(methods, ["GetSandbox", "DeleteSandbox", "GetSandbox"]);
                        } else {
                            assert_eq!(result, Err(AddressError::Conflict), "{case}");
                            assert_eq!(
                                methods,
                                ["GetSandbox"],
                                "foreign lineage must never reach Delete"
                            );
                        }
                        fixture.peer.abort();
                        let _ = fixture.peer.await;
                    }
                });
        });
    }

    /// A stale original generation must not contact the live native receiver.
    #[test]
    fn incarnation_cleanup_rejects_stale_generation_before_provider_contact() {
        on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    use crate::environment_provider::Absent;
                    use crate::openshell_address::{AddressError, BoundAddress};
                    let (sdk, fixture) = create_gateway_fixture("incarnation-owned").await;
                    let mut client =
                        super::NanoHostOpenShellClient::new("fixture".into(), PathBuf::new());
                    client.bind_provider_gateway("original-gateway").unwrap();
                    client.fixture_client(sdk);
                    let mut rows = incarnation_rows(true);
                    let bound = BoundAddress::from_rows(
                        rows[0].scope,
                        &mut rows,
                        "sbxi_019af584-1234-7abc-8123-456789abcdef",
                    )
                    .unwrap();
                    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
                    assert_eq!(
                        client
                            .delete_incarnation(&bound, "native-id", 6, deadline)
                            .await,
                        Err(AddressError::Conflict)
                    );
                    assert!(fixture.calls.lock().unwrap().is_empty());
                    // The same receiver must accept the exact original generation, not always refuse.
                    assert_eq!(
                        client
                            .delete_incarnation(&bound, "native-id", 7, deadline)
                            .await,
                        Ok(Absent::AwaitingPhysicalProof)
                    );
                    assert_eq!(
                        fixture
                            .calls
                            .lock()
                            .unwrap()
                            .iter()
                            .filter(|(method, _)| method == "DeleteSandbox")
                            .count(),
                        1
                    );
                    fixture.peer.abort();
                    let _ = fixture.peer.await;
                });
        });
    }

    /// Complete inventory must inspect later pages and validate the original reverse labels.
    #[test]
    fn incarnation_inventory_validates_later_pages_in_original_workspace() {
        on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    use crate::environment_provider::AbsenceProof;
                    use crate::openshell_address::AddressError;
                    for case in ["incarnation-owned", "incarnation-foreign-epoch"] {
                        let (sdk, fixture) = create_gateway_fixture(case).await;
                        let mut client =
                            super::NanoHostOpenShellClient::new("fixture".into(), PathBuf::new());
                        client.bind_provider_gateway("original-gateway").unwrap();
                        client.fixture_client(sdk);
                        let rows = incarnation_rows(true);
                        let result = client.inventory_incarnations(rows[0].scope, &rows, 1).await;
                        if case == "incarnation-owned" {
                            let inventory = result.unwrap();
                            assert_eq!(inventory.absence, AbsenceProof::EpochRenewalOnly);
                            assert_eq!(inventory.observed.len(), 1);
                            assert_eq!(inventory.observed[0].id, "native-id");
                        } else {
                            assert!(matches!(result, Err(AddressError::Conflict)));
                        }
                        let methods: Vec<_> = fixture
                            .calls
                            .lock()
                            .unwrap()
                            .iter()
                            .map(|(method, _)| method.clone())
                            .collect();
                        assert_eq!(methods, ["ListSandboxes", "ListSandboxes"]);
                        fixture.peer.abort();
                        let _ = fixture.peer.await;
                    }
                });
        });
    }

    /// An unjoined accepted create can coexist with empty Get/List; neither proves absence.
    #[test]
    fn incarnation_empty_inventory_during_accepted_create_keeps_renewal_only() {
        on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
                use crate::environment_provider::AbsenceProof;
                use crate::openshell_address::BoundAddress;
                let (sdk, fixture) = create_gateway_fixture("incarnation-create-held").await;
                let mut client = super::NanoHostOpenShellClient::new("fixture".into(), PathBuf::new());
                client.bind_provider_gateway("original-gateway").unwrap();
                client.fixture_client(sdk);
                let mut rows = incarnation_rows(false);
                let scope = rows[0].scope;
                let bound = BoundAddress::from_rows(scope, &mut rows, "sbxi_019af584-1234-7abc-8123-456789abcdef").unwrap();
                let create = client.create_incarnation(&bound, "original-create", openshell_sdk::SandboxSpec {
                    image: Some("fixture-image".into()),
                    ..Default::default()
                }, SandboxPolicy::default(), &[], tokio::time::Instant::now() + Duration::from_secs(30), None);
                tokio::pin!(create);
                timeout(Duration::from_secs(5), async {
                    loop {
                        tokio::select! {
                            result = &mut create => panic!("create must remain accepted and unjoined: {result:?}"),
                            () = tokio::task::yield_now() => {}
                        }
                        if fixture.calls.lock().unwrap().iter().any(|(method, _)| method == "CreateSandbox") {
                            break;
                        }
                    }
                }).await.expect("the actual Create RPC must reach the held receiver");
                assert!(client.inspect_incarnation(&bound).await.unwrap().is_none());
                // The owner view is borrowed by BoundAddress, not re-created as release authority.
                let inventory_rows = incarnation_rows(false);
                let inventory = client.inventory_incarnations(scope, &inventory_rows, 1).await.unwrap();
                assert!(inventory.observed.is_empty());
                assert_eq!(inventory.absence, AbsenceProof::EpochRenewalOnly);
                let methods: Vec<_> = fixture.calls.lock().unwrap().iter().map(|(method, _)| method.clone()).collect();
                assert_eq!(methods, ["CreateSandbox", "GetSandbox", "ListSandboxes"]);
                fixture.peer.abort();
                let _ = fixture.peer.await;
            });
        });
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
            verified_volume: None,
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
            .split_once("\n#[cfg(test)]\nimpl NanoHostOpenShellClient {")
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
            .find("let worker = thread::spawn")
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
        assert_eq!(connector.matches("thread::spawn").count(), 1);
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
            .split_once("\n#[cfg(test)]\nimpl NanoHostOpenShellClient {")
            .expect("OpenShell client production section")
            .0;
        let bridge = source
            .split_once("pub async fn open_sandbox_bridge(")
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
        let hard_bound = bridge
            .find("BRIDGE_REESTABLISH_HARD_BOUND")
            .expect("existing bridge hard bound");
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
            .find("sleep(Duration::from_millis(")
            .map(|position| await_active + position)
            .expect("short bridge attempt backoff");
        let final_revoke = bridge
            .rfind(&revoke_rpc)
            .expect("deadline revokes the shared SSH token");
        let final_failure = bridge
            .rfind("return Err(EpochFault::MemberExited(None))")
            .expect("deadline fails bridge admission");
        assert!(
            create < fixed_target
                && fixed_target < hard_bound
                && hard_bound < attempt_loop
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
        assert_eq!(bridge.matches("tokio::spawn").count(), 1);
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
            .split_once("\n#[cfg(test)]\nimpl NanoHostOpenShellClient {")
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
                "KeepPresent::Carry((sandbox_name, worker_bootstrap, route_projection, workspace)) => {",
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
            .split_once("\n#[cfg(test)]\nimpl NanoHostOpenShellClient {")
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
}
