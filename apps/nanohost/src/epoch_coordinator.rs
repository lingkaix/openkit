//! Closed Docker Runtime Epoch process coordination.

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::CString;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::net::Ipv4Addr;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, OpenOptionsExt};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use openshell_sdk::raw::proto::SandboxPolicy;
use openshell_sdk::{SandboxRef, SandboxSpec};
use opentelemetry::trace::TraceContextExt;
use opentelemetry::{Context, KeyValue};
use sha2::{Digest, Sha256};
use tokio::runtime::Handle;
use tokio::task::AbortHandle;
use tokio::time::sleep;

use crate::environment_provider::EnvironmentProvider;
#[cfg(test)]
use crate::environment_provider::LifecycleEffectError;
use crate::epoch_evidence::{REBUILD_FENCE_STARTED_PATH, record_fence_started_at};
use crate::image_acquisition::{
    AcquisitionTrigger, BuildDefinition, BuildPlan, EMPTY_BUILD_CONTEXT_DIGEST,
    EMPTY_BUILD_CONTEXT_REF, ImageEffectEvidence, ImageEffectRequest, RegistryAcquisition,
    retained_parent_alias, verify_raw_import_names_before,
};
use crate::image_store::{ImageStore, StoreError};
use crate::nanocore_session::OuterRouteProjection;
#[cfg(test)]
use crate::openshell_client::LifecycleEffectKind;
use crate::openshell_client::{
    HarnessTaskHandles, IncarnationCreate, IncarnationCreateFailure, LifecycleEffectRequest,
    LifecycleEffectResult, NanoHostOpenShellClient, WorkerBootstrapMonitor, WorkerBootstrapRequest,
};
use crate::openshell_release;
use crate::persistent_volume::{PersistentVolumeStore, StorageAttachmentRequest, StorageMount};
use crate::sandbox_bridge::{
    EffectCarriage, FileEffectKind, FileEffectPresence, FileEffectRequest, OpenSandboxBridge,
    RetainedExportResult, read_import_staging, stage_export,
};

/// systemd slice containing NanoHost and every Runtime Epoch member.
pub const OPENKIT_NANOHOST_SLICE: &str = "openkit-nanohost.slice";

/// Fixed loopback port for the closed V1 epoch-local Gateway.
const GATEWAY_PORT: &str = "17670";

#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
compile_error!("NanoHost supports only linux/amd64 and linux/arm64 Supervisor images");

/// Maximum wait for each local socket, namespace or process prerequisite.
const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);

/// Fresh roots through complete readiness share the transport specification's hard bound.
pub const STARTUP_READINESS_HARD_LIMIT: Duration = Duration::from_secs(120);

/// Definite import failure after the exact Sandbox and its accepted effects are absent.
pub(crate) const REFERENCE_IMPORT_CLEANUP_PROVED_FAILURE: &str =
    "reference.import failed after proved Sandbox cleanup";

/// Enters one retained Linux network namespace.
unsafe fn setns_network(fd: i32) -> i32 {
    #[cfg(target_os = "linux")]
    {
        // SAFETY: the caller owns the retained descriptor and namespace type.
        unsafe { libc::setns(fd, libc::CLONE_NEWNET) }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = fd;
        -1
    }
}

/// Enters one retained Linux mount namespace.
unsafe fn setns_mount(fd: i32) -> i32 {
    #[cfg(target_os = "linux")]
    {
        // SAFETY: the caller owns the retained mount namespace descriptor.
        unsafe { libc::setns(fd, libc::CLONE_NEWNS) }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = fd;
        -1
    }
}

/// Creates one fresh Linux network namespace.
unsafe fn unshare_network() -> i32 {
    #[cfg(target_os = "linux")]
    {
        // SAFETY: the caller supplies the fixed supported namespace flag.
        unsafe { libc::unshare(libc::CLONE_NEWNET) }
    }
    #[cfg(not(target_os = "linux"))]
    {
        -1
    }
}

/// Reads one fresh 128-bit discriminator from the execution host's OS random device.
fn fresh_epoch_discriminator() -> io::Result<[u8; 16]> {
    let mut source = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_CLOEXEC | libc::O_NOFOLLOW)
        .open("/dev/urandom")?;
    if !source.metadata()?.file_type().is_char_device() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "epoch randomness source is not a character device",
        ));
    }
    let mut discriminator = [0_u8; 16];
    source.read_exact(&mut discriminator)?;
    Ok(discriminator)
}

/// Composes one bounded epoch name from a fresh random discriminator.
fn compose_epoch_name(discriminator: &[u8; 16]) -> String {
    let discriminator = discriminator
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    format!("epoch-{discriminator}")
}

/// Adds the RFC 9562 timestamp, version and variant to one fresh random discriminator.
fn epoch_uuid_v7(mut bytes: [u8; 16], now: SystemTime) -> io::Result<[u8; 16]> {
    let milliseconds = now
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_millis())
        .filter(|time| *time <= 0xffff_ffff_ffff)
        .ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidData, "Epoch timestamp out of range")
        })?;
    bytes[..6].copy_from_slice(&(milliseconds as u64).to_be_bytes()[2..]);
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(bytes)
}

/// Runtime backend accepted by NanoHost.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeBackend {
    /// Dedicated Docker daemon backed by the epoch's containerd process.
    Docker,
}

/// Parses the closed runtime-backend configuration.
///
/// # Errors
///
/// Returns an error for every backend other than `docker`.
pub fn configured_backend(value: &str) -> Result<RuntimeBackend, &'static str> {
    match value {
        "docker" => Ok(RuntimeBackend::Docker),
        _ => Err("unsupported runtime backend"),
    }
}

/// Parses the fixed epoch resolver source into one strict ordered IPv4 set.
///
/// # Errors
///
/// Returns an error unless the source contains one through three unique plain
/// unicast IPv4 `nameserver` literals and no malformed nameserver declaration.
pub fn resolve_epoch_nameservers(source: &str) -> Result<Vec<Ipv4Addr>, &'static str> {
    let mut nameservers = Vec::new();
    for line in source.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        let mut fields = line.split_ascii_whitespace();
        if fields.next() != Some("nameserver") {
            continue;
        }
        let address = fields
            .next()
            .and_then(|value| value.parse::<Ipv4Addr>().ok())
            .filter(|address| {
                !address.is_unspecified()
                    && !address.is_loopback()
                    && !address.is_multicast()
                    && !address.is_broadcast()
            })
            .ok_or("epoch resolver address rejected")?;
        if fields.next().is_some() || nameservers.contains(&address) {
            return Err("epoch resolver declaration rejected");
        }
        nameservers.push(address);
        if nameservers.len() > 3 {
            return Err("epoch resolver count rejected");
        }
    }
    if nameservers.is_empty() {
        return Err("epoch resolver set missing");
    }
    Ok(nameservers)
}

/// Projects the accepted resolver set as repeated fixed Docker DNS arguments.
pub fn dockerd_dns_arguments(nameservers: &[Ipv4Addr]) -> Vec<String> {
    nameservers
        .iter()
        .flat_map(|address| ["--dns".to_string(), address.to_string()])
        .collect()
}

/// Process role in dependency start order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EpochProcessRole {
    /// Epoch-private containerd.
    Containerd,
    /// Host-side userspace network helper for the private namespace.
    Slirp4netns,
    /// Epoch-private Docker daemon.
    Dockerd,
    /// Stock OpenShell Gateway.
    OpenShellGateway,
}

/// Network-namespace placement for one fixed Runtime Epoch member.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EpochNetworkNamespaceMode {
    /// Creates the fresh private namespace before the member executes.
    CreatePrivate,
    /// Remains in the NanoHost service's host namespace.
    Host,
    /// Joins the retained private namespace before the member executes.
    JoinPrivate,
}

/// Direct foreground process invocation for one Runtime Epoch member.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EpochMemberSpec {
    role: EpochProcessRole,
    program: PathBuf,
    args: Vec<String>,
    env: Vec<(String, String)>,
    network_namespace_mode: EpochNetworkNamespaceMode,
    inherited_descriptor_targets: Vec<i32>,
}

impl EpochMemberSpec {
    /// Returns the member's role.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn role(&self) -> EpochProcessRole {
        self.role
    }

    /// Returns the executable invoked directly, without a shell or helper.
    pub fn program(&self) -> &Path {
        &self.program
    }

    /// Returns the executable's direct argument vector.
    pub fn args(&self) -> &[String] {
        &self.args
    }

    /// Returns the environment entries projected only into this member process.
    pub fn env(&self) -> &[(String, String)] {
        &self.env
    }

    /// Returns this member's exact network-namespace placement.
    pub fn network_namespace_mode(&self) -> EpochNetworkNamespaceMode {
        self.network_namespace_mode
    }

    /// Returns the fixed child descriptor targets inherited by this member.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn inherited_descriptor_targets(&self) -> &[i32] {
        &self.inherited_descriptor_targets
    }

    /// Returns whether the process remains attached in the foreground.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn foreground(&self) -> bool {
        true
    }
}

/// Fresh, non-adopting filesystem and process plan for one Runtime Epoch.
#[derive(Debug, Clone)]
#[cfg_attr(not(test), allow(dead_code))]
pub struct EpochPlan {
    physical_epoch: String,
    epoch_root: PathBuf,
    run_root: PathBuf,
    containerd_socket: PathBuf,
    docker_socket: PathBuf,
    gateway_auth_path: PathBuf,
    gateway_config_path: PathBuf,
    gateway_config_contents: String,
    gateway_program: PathBuf,
    resolver_path: PathBuf,
    resolver_contents: String,
    members: Vec<EpochMemberSpec>,
}

impl EpochPlan {
    /// Builds a unique epoch-private plan beneath the supplied state and run roots.
    ///
    /// # Errors
    ///
    /// Returns an error if OS randomness cannot produce a fresh epoch name.
    pub fn fresh(
        state_root: &Path,
        run_root: &Path,
        gateway: &Path,
        nameservers: &[Ipv4Addr],
    ) -> io::Result<Self> {
        let discriminator = epoch_uuid_v7(fresh_epoch_discriminator()?, SystemTime::now())?;
        let epoch_name = compose_epoch_name(&discriminator);
        let hex = &epoch_name["epoch-".len()..];
        let physical_epoch = format!(
            "hepoch_{}-{}-{}-{}-{}",
            &hex[..8],
            &hex[8..12],
            &hex[12..16],
            &hex[16..20],
            &hex[20..]
        );
        let epoch_root = state_root.join(&epoch_name);
        let run_root = run_root.join(&epoch_name);
        let containerd_socket = run_root.join("containerd.sock");
        let docker_socket = run_root.join("docker.sock");
        let gateway_auth_path = epoch_root.join("gateway-auth");
        let gateway_config_path = epoch_root.join("gateway.toml");
        let gateway_database_path = epoch_root.join("gateway.db");
        let gateway_program = gateway.to_path_buf();
        let resolver_path = epoch_root.join("resolv.conf");
        let resolver_contents = nameservers
            .iter()
            .map(|address| format!("nameserver {address}\n"))
            .collect();
        let gateway_config_contents =
            gateway_config(&run_root.join("gateway-docker.sock"), &gateway_auth_path)?;
        let containerd_namespace = format!("openkit-{epoch_name}");
        let containerd_plugins_namespace = format!("openkit-plugins-{epoch_name}");
        let members = vec![
            EpochMemberSpec {
                role: EpochProcessRole::Containerd,
                program: PathBuf::from("/usr/bin/containerd"),
                args: vec![
                    "--address".into(),
                    path_arg(&containerd_socket),
                    "--root".into(),
                    path_arg(&epoch_root.join("containerd")),
                    "--state".into(),
                    path_arg(&run_root.join("containerd")),
                ],
                env: Vec::new(),
                network_namespace_mode: EpochNetworkNamespaceMode::CreatePrivate,
                inherited_descriptor_targets: Vec::new(),
            },
            EpochMemberSpec {
                role: EpochProcessRole::Slirp4netns,
                program: PathBuf::from("/usr/bin/slirp4netns"),
                args: vec![
                    "--configure".into(),
                    "--disable-host-loopback".into(),
                    "--disable-dns".into(),
                    "--enable-sandbox".into(),
                    "--enable-seccomp".into(),
                    "--ready-fd=3".into(),
                    "--netns-type=path".into(),
                    "/proc/self/fd/4".into(),
                    "tap0".into(),
                ],
                env: Vec::new(),
                network_namespace_mode: EpochNetworkNamespaceMode::Host,
                inherited_descriptor_targets: vec![3, 4],
            },
            EpochMemberSpec {
                role: EpochProcessRole::Dockerd,
                program: PathBuf::from("/usr/bin/dockerd"),
                args: {
                    let mut args = vec![
                        "--config-file".into(),
                        "/dev/null".into(),
                        "--host".into(),
                        format!("unix://{}", docker_socket.display()),
                        "--containerd".into(),
                        path_arg(&containerd_socket),
                        "--containerd-namespace".into(),
                        containerd_namespace,
                        "--containerd-plugins-namespace".into(),
                        containerd_plugins_namespace,
                        "--bridge".into(),
                        "none".into(),
                        "--feature".into(),
                        "containerd-snapshotter=true".into(),
                        "--data-root".into(),
                        path_arg(&epoch_root.join("docker")),
                        "--exec-root".into(),
                        path_arg(&run_root.join("docker")),
                        "--pidfile".into(),
                        path_arg(&run_root.join("dockerd.pid")),
                        "--cgroup-parent".into(),
                        OPENKIT_NANOHOST_SLICE.into(),
                    ];
                    args.extend(dockerd_dns_arguments(nameservers));
                    args
                },
                env: Vec::new(),
                network_namespace_mode: EpochNetworkNamespaceMode::JoinPrivate,
                inherited_descriptor_targets: Vec::new(),
            },
            EpochMemberSpec {
                role: EpochProcessRole::OpenShellGateway,
                program: gateway_program.clone(),
                args: vec![
                    "--config".into(),
                    path_arg(&gateway_config_path),
                    "--bind-address".into(),
                    "127.0.0.1".into(),
                    "--port".into(),
                    GATEWAY_PORT.into(),
                    "--db-url".into(),
                    format!("sqlite:{}", gateway_database_path.display()),
                ],
                env: vec![
                    ("HOME".into(), path_arg(&epoch_root.join("home"))),
                    (
                        "OPENSHELL_LOCAL_TLS_DIR".into(),
                        path_arg(&gateway_auth_path),
                    ),
                ],
                network_namespace_mode: EpochNetworkNamespaceMode::JoinPrivate,
                inherited_descriptor_targets: Vec::new(),
            },
        ];
        Ok(Self {
            physical_epoch,
            epoch_root,
            run_root,
            containerd_socket,
            docker_socket,
            gateway_auth_path,
            gateway_config_path,
            gateway_config_contents,
            gateway_program,
            resolver_path,
            resolver_contents,
            members,
        })
    }

    /// Returns the epoch-private durable state root.
    pub fn epoch_root(&self) -> &Path {
        &self.epoch_root
    }

    /// Returns the epoch-private runtime root.
    pub fn run_root(&self) -> &Path {
        &self.run_root
    }

    /// Returns the epoch-private containerd socket.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn containerd_socket(&self) -> &Path {
        &self.containerd_socket
    }

    /// Returns the epoch-private Docker socket.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn docker_socket(&self) -> &Path {
        &self.docker_socket
    }

    /// Returns the epoch-private Gateway authentication-material path.
    pub fn gateway_auth_path(&self) -> &Path {
        &self.gateway_auth_path
    }

    /// Returns the Gateway TOML projection for the supported OpenShell release.
    pub fn gateway_config_contents(&self) -> &str {
        &self.gateway_config_contents
    }

    /// Returns the epoch-private resolver projection path.
    fn resolver_path(&self) -> &Path {
        &self.resolver_path
    }

    /// Returns the resolver projection rendered from the accepted fixed set.
    fn resolver_contents(&self) -> &str {
        &self.resolver_contents
    }

    /// Returns the fixed epoch-local Gateway endpoint.
    pub fn gateway_endpoint(&self) -> String {
        format!("https://127.0.0.1:{GATEWAY_PORT}")
    }

    /// Returns the four members in dependency start order.
    pub fn members(&self) -> &[EpochMemberSpec] {
        &self.members
    }
}

/// Returns the identity allocated once for this physical Epoch.
pub(crate) fn physical_epoch_for_plan(plan: &EpochPlan) -> String {
    plan.physical_epoch.clone()
}

/// Closed certainty-loss points retained for an accepted sandbox create.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CreateCertaintyLossPoint {
    /// The Gateway create request did not produce a proved response.
    CreateRequestUnproved,
    /// The Gateway create response omitted a usable accepted identity.
    #[cfg(test)]
    CreateResponseInvalid,
    /// A typed Ready observation could not be obtained.
    ReadyObservationUnproved,
    /// The accepted Sandbox entered the terminal Error phase.
    ReadyErrorPhase,
    /// The accepted Sandbox did not become Ready before the fixed deadline.
    #[cfg(test)]
    ReadyTimeout,
}

impl CreateCertaintyLossPoint {
    /// Returns the exact private evidence literal for this certainty-loss point.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CreateRequestUnproved => "create-request-unproved",
            #[cfg(test)]
            Self::CreateResponseInvalid => "create-response-invalid",
            Self::ReadyObservationUnproved => "ready-observation-unproved",
            Self::ReadyErrorPhase => "ready-error-phase",
            #[cfg(test)]
            Self::ReadyTimeout => "ready-timeout",
        }
    }
}

/// Bounded private context for one uncertain sandbox create.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateUncertainty {
    certainty_loss: CreateCertaintyLossPoint,
    sandbox_lineage: String,
    attempt_lineage: String,
    elapsed_ms: u64,
}

impl CreateUncertainty {
    /// Captures only the specification-owned create invalidation fields.
    pub fn new(
        certainty_loss: CreateCertaintyLossPoint,
        sandbox_lineage: &str,
        attempt_lineage: &str,
        elapsed: Duration,
    ) -> Self {
        Self {
            certainty_loss,
            sandbox_lineage: sandbox_lineage.to_string(),
            attempt_lineage: attempt_lineage.to_string(),
            elapsed_ms: u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX),
        }
    }
}

/// Role or watched task that the member monitor names as the first failure.
///
/// The tokens are closed so the invalidation report and journal cannot carry
/// a path, process id, credential, or raw member output.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemberFailureSubject {
    /// Epoch-private containerd, start index 0.
    Containerd,
    /// Host-side slirp4netns helper, start index 1.
    Slirp4netns,
    /// Epoch-private dockerd, start index 2.
    Dockerd,
    /// Stock OpenShell Gateway, start index 3.
    OpenShellGateway,
    /// Bootstrap response task retained beside the bridge.
    HarnessResponse,
    /// Bridge route task retained beside the bootstrap response.
    HarnessRoute,
    /// The failing role or task could not be observed.
    Unknown,
}

impl MemberFailureSubject {
    /// Returns the closed journal and report spelling for this subject.
    const fn token(self) -> &'static str {
        match self {
            Self::Containerd => "containerd",
            Self::Slirp4netns => "slirp4netns",
            Self::Dockerd => "dockerd",
            Self::OpenShellGateway => "openshell-gateway",
            Self::HarnessResponse => "harness-response",
            Self::HarnessRoute => "harness-route",
            Self::Unknown => "unknown",
        }
    }
}

/// Why the member monitor stopped, without raw output or an invented status.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemberObservation {
    /// Proved child exit code in the closed range `0..=255`.
    ExitCode(u8),
    /// Proved terminating signal in the closed range `1..=64`.
    Signal(u8),
    /// A watched Harness task finished; its join result is not an exit status.
    Finished,
    /// Liveness could not be proved, so no exit status exists.
    ProofUnavailable(MemberProofKind),
}

/// Closed reason a member-failure proof did not produce an exit status.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemberProofKind {
    /// `try_wait` failed, or the status was outside the closed code and signal ranges.
    WaitError,
    /// The harness observation lock was poisoned.
    LockFailure,
    /// The monitor failure channel disconnected without a fault.
    MonitorDisconnected,
    /// Explicit close found no retained response and route task pair.
    #[cfg(test)]
    TasksAbsent,
}

impl MemberProofKind {
    /// Returns the closed `proof` token for this kind.
    const fn token(self) -> &'static str {
        match self {
            Self::WaitError => "wait-error",
            Self::LockFailure => "lock-failure",
            Self::MonitorDisconnected => "monitor-disconnected",
            #[cfg(test)]
            Self::TasksAbsent => "tasks-absent",
        }
    }
}

/// First observed member or Harness-task failure carried into the report and journal.
///
/// `failed_member` uses the same tokens separated by `;`. The journal appends
/// the same tokens separated by spaces. Neither form includes raw output,
/// exception text, process ids, paths, or a status that was not observed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemberFailure {
    subject: MemberFailureSubject,
    observation: MemberObservation,
}

/// Fixed start order used to name a child when the monitor only has process handles.
const MEMBER_ROLE_BY_START_INDEX: [MemberFailureSubject; 4] = [
    MemberFailureSubject::Containerd,
    MemberFailureSubject::Slirp4netns,
    MemberFailureSubject::Dockerd,
    MemberFailureSubject::OpenShellGateway,
];

impl MemberFailure {
    /// Records one already-classified subject and observation.
    pub(crate) const fn new(subject: MemberFailureSubject, observation: MemberObservation) -> Self {
        Self {
            subject,
            observation,
        }
    }

    /// Classifies one `try_wait` result for the child at this start-order index.
    ///
    /// `Ok(None)` means the child is still running. A missing role for the index
    /// stays `Unknown` rather than borrowing another member's name.
    fn from_child_wait(
        index: usize,
        waited: io::Result<Option<std::process::ExitStatus>>,
    ) -> Option<Self> {
        let subject = MEMBER_ROLE_BY_START_INDEX
            .get(index)
            .copied()
            .unwrap_or(MemberFailureSubject::Unknown);
        let observation = match waited {
            Ok(None) => return None,
            Ok(Some(status)) => observation_from_exit_status(status),
            Err(_) => MemberObservation::ProofUnavailable(MemberProofKind::WaitError),
        };
        Some(Self {
            subject,
            observation,
        })
    }

    /// Records only the failure class proved by the existing member observation.
    fn trace_failure(self) {
        let kind = match self.observation {
            MemberObservation::ExitCode(_) => "exit-code",
            MemberObservation::Signal(_) => "signal",
            MemberObservation::Finished => "finished",
            MemberObservation::ProofUnavailable(_) => "proof-unavailable",
        };
        let mut observation = crate::telemetry::Observation::start(
            "nanohost.member.failure",
            &Context::new(),
            vec![
                KeyValue::new("openkit.member", self.subject.token()),
                KeyValue::new("openkit.member.observation", kind),
            ],
            None,
        );
        observation.finish(false);
    }

    /// Returns the space-separated cause-line tokens for this observation.
    pub(crate) fn journal_tokens(self) -> String {
        let subject = self.subject.token();
        match self.observation {
            MemberObservation::ExitCode(code) => {
                format!("subject={subject} observation=exit-code code={code}")
            }
            MemberObservation::Signal(signal) => {
                format!("subject={subject} observation=signal signal={signal}")
            }
            MemberObservation::Finished => format!("subject={subject} observation=finished"),
            MemberObservation::ProofUnavailable(kind) => format!(
                "subject={subject} observation=proof-unavailable proof={}",
                kind.token()
            ),
        }
    }
}

/// Maps a proved exit onto the closed code or signal range.
///
/// A status outside those ranges is a wait proof failure, not a guessed code.
fn observation_from_exit_status(status: std::process::ExitStatus) -> MemberObservation {
    use std::os::unix::process::ExitStatusExt;
    if let Some(code) = status.code() {
        return match u8::try_from(code) {
            Ok(code) => MemberObservation::ExitCode(code),
            Err(_) => MemberObservation::ProofUnavailable(MemberProofKind::WaitError),
        };
    }
    if let Some(signal) = status.signal()
        && (1..=64).contains(&signal)
    {
        return MemberObservation::Signal(signal as u8);
    }
    MemberObservation::ProofUnavailable(MemberProofKind::WaitError)
}

/// Failure classes that invalidate the entire Runtime Epoch.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(test), allow(dead_code))]
pub enum EpochFault {
    /// At least one member failed during dependency-ordered startup.
    PartialStart,
    /// The outer NanoCore session of a ready epoch failed terminally.
    TerminalSession,
    /// A running epoch member exited or its liveness proof failed.
    ///
    /// `None` is an OpenShell or not-ready bridge failure whose member identity
    /// was not observed. `Some` is the monitor's first bounded observation.
    MemberExited(Option<MemberFailure>),
    /// Observed runtime identity does not match the active epoch.
    IdentityMismatch,
    /// Sandbox creation outcome cannot be proved.
    CreateOutcomeUncertain(CreateUncertainty),
    /// Sandbox deletion outcome cannot be proved.
    DeleteOutcomeUncertain,
}

/// Closed runtime-effect vocabulary accepted from the authoritative NanoCore session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(test), allow(dead_code))]
pub enum RuntimeEffectKind {
    /// Creates one already-authorized sandbox.
    CreateSandbox,
    /// Deletes one already-authorized sandbox.
    DeleteSandbox,
    /// Opens the fixed Sandbox Integration bridge.
    OpenBridge,
    /// Closes the current Sandbox Integration bridge.
    CloseBridge,
    /// Acquires one exact attempt image reference.
    AcquireImage,
    /// Builds one immutable bounded attempt image.
    BuildImage,
    /// Exports one bounded file reference.
    ExportFile,
    /// Imports one immutable bounded reference.
    ImportReference,
    /// Inspects one exact verified local image.
    InspectImage,
    /// Inspects one exact retained storage association.
    InspectStorage,
    /// Purges one exact fenced storage association.
    PurgeStorage,
    /// Collects one read-only workspace snapshot pair.
    CollectWorkspace,
}

#[cfg_attr(not(test), allow(dead_code))]
impl RuntimeEffectKind {
    /// Parses the exact effect names admitted by the NanoHost boundary.
    ///
    /// # Errors
    ///
    /// Returns an error for commands, proxies, bulk bytes, and every unknown effect.
    pub fn parse(value: &str) -> Result<Self, &'static str> {
        match value {
            "sandbox.create" => Ok(Self::CreateSandbox),
            "sandbox.delete" => Ok(Self::DeleteSandbox),
            "bridge.open" => Ok(Self::OpenBridge),
            "bridge.close" => Ok(Self::CloseBridge),
            "image.acquire" => Ok(Self::AcquireImage),
            "image.build" => Ok(Self::BuildImage),
            "file.export" => Ok(Self::ExportFile),
            "reference.import" => Ok(Self::ImportReference),
            "image.inspect" => Ok(Self::InspectImage),
            "storage.inspect" => Ok(Self::InspectStorage),
            "storage.purge" => Ok(Self::PurgeStorage),
            "workspace.collect" => Ok(Self::CollectWorkspace),
            _ => Err("runtime effect rejected"),
        }
    }
}

/// Required whole-process response to an epoch fault.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(test), allow(dead_code))]
pub enum EpochAction {
    /// Stop the whole NanoHost process and its epoch members.
    TerminateProcess,
}

impl EpochFault {
    /// Returns the fail-closed action for this fault.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn action(&self) -> EpochAction {
        EpochAction::TerminateProcess
    }
}

/// Preflights lifecycle effects against the exact retained single-Sandbox state.
///
/// A fresh-empty epoch can prove an old bridge and Sandbox already absent without
/// calling OpenShell. Live cleanup still proceeds through the ordinary owner,
/// while mismatched, partial, reordered, or auxiliary-bearing input fails closed.
/// A second create is rejected before OpenShell can produce an untracked Sandbox.
#[cfg(test)]
fn preflight_lifecycle_result(
    request: &LifecycleEffectRequest,
    current_sandbox_name: Option<&str>,
    bridge_present: bool,
    monitor_present: bool,
    auxiliary_input_present: bool,
) -> Result<Option<&'static str>, EpochFault> {
    if request.kind() == LifecycleEffectKind::CreateSandbox
        && (current_sandbox_name.is_some() || bridge_present || monitor_present)
    {
        return Err(EpochFault::IdentityMismatch);
    }
    let absent_result = match request.kind() {
        LifecycleEffectKind::CloseBridge => "closed",
        LifecycleEffectKind::DeleteSandbox => "deleted",
        _ => return Ok(None),
    };
    request
        .validate()
        .map_err(|_| EpochFault::IdentityMismatch)?;
    if auxiliary_input_present {
        return Err(EpochFault::IdentityMismatch);
    }
    let Some(current_sandbox_name) = current_sandbox_name else {
        return if bridge_present || monitor_present {
            Err(EpochFault::IdentityMismatch)
        } else {
            Ok(Some(absent_result))
        };
    };
    if current_sandbox_name != request.sandbox_id()
        || (request.kind() == LifecycleEffectKind::CloseBridge
            && (!bridge_present || !monitor_present))
        || (request.kind() == LifecycleEffectKind::DeleteSandbox && bridge_present)
    {
        return Err(EpochFault::IdentityMismatch);
    }
    Ok(None)
}

/// Absolute hard bound shared by archive-name verification and one cold image load.
pub const MID_EPOCH_IMPORT_TIMEOUT: Duration = Duration::from_secs(300);

/// Separate per-command bound for small image metadata replies and post-load inspection.
const IMAGE_METADATA_TIMEOUT: Duration = Duration::from_secs(45);

/// Attempt-local image import outcome.
#[cfg_attr(not(test), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttemptImportOutcome {
    /// The exact digest was already present in the current private backend.
    AlreadyPresent,
    /// Verified store content was imported and re-verified.
    Imported,
}

/// Fail-closed local image-import errors that do not invalidate a healthy epoch.
#[cfg_attr(not(test), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageImportError {
    /// Store content is missing, corrupt, or otherwise unusable.
    Store,
    /// The exact-image presence probe could not execute.
    Probe,
    /// The bounded stock Docker image load failed.
    Load,
    /// The exact post-load Docker inspection failed.
    Inspect,
    /// Post-import inspection did not return the exact requested digest.
    DigestMismatch,
}

impl From<StoreError> for ImageImportError {
    fn from(_: StoreError) -> Self {
        Self::Store
    }
}

/// Minimum private-backend image operations used by readiness and attempts.
#[cfg_attr(not(test), allow(dead_code))]
pub trait ImageBackend {
    /// Returns whether the exact digest is already installed.
    fn contains_digest(&mut self, digest: &str) -> Result<bool, ImageImportError>;

    /// Imports verified inert content within the caller's hard bound.
    fn import_verified(
        &mut self,
        digest: &str,
        content: File,
        timeout: Duration,
    ) -> Result<(), ImageImportError>;

    /// Returns the backend's exact installed image digest.
    fn inspect_digest(&mut self, digest: &str) -> Result<String, ImageImportError>;
}

/// Captures one small Docker metadata reply under the build and per-command bounds.
///
/// Output is nonblocking and capped, so an unavailable daemon or malformed reply
/// cannot hold the lifecycle owner indefinitely or allocate an unbounded buffer.
fn run_image_metadata_command(
    command: Command,
    deadline: Instant,
) -> Result<String, ImageImportError> {
    run_image_metadata_command_cancellable(command, deadline, None)
}

/// Captures one small Docker metadata reply, killing and reaping the child immediately on cancel or deadline (G8).
fn run_image_metadata_command_cancellable(
    mut command: Command,
    deadline: Instant,
    cancelled: Option<&AtomicBool>,
) -> Result<String, ImageImportError> {
    let deadline = deadline.min(Instant::now() + IMAGE_METADATA_TIMEOUT);
    if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) || Instant::now() >= deadline {
        return Err(ImageImportError::Inspect);
    }
    let (mut stdout, writer) = UnixStream::pair().map_err(|_| ImageImportError::Inspect)?;
    stdout
        .set_nonblocking(true)
        .map_err(|_| ImageImportError::Inspect)?;
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::from(OwnedFd::from(writer)))
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|_| ImageImportError::Inspect)?;
    drop(command);
    let result = (|| {
        let mut output = Vec::new();
        let mut buffer = [0_u8; 1024];
        let mut eof = false;
        loop {
            if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
                return Err(ImageImportError::Inspect);
            }
            loop {
                match stdout.read(&mut buffer) {
                    Ok(0) => {
                        eof = true;
                        break;
                    }
                    Ok(count) => {
                        if output.len() + count > 8192 {
                            return Err(ImageImportError::Inspect);
                        }
                        output.extend_from_slice(&buffer[..count]);
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => return Err(ImageImportError::Inspect),
                }
            }
            if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst))
                || Instant::now() >= deadline
            {
                return Err(ImageImportError::Inspect);
            }
            match child.try_wait() {
                Ok(Some(status)) if !status.success() => return Err(ImageImportError::Inspect),
                Ok(Some(_)) if eof => {
                    return String::from_utf8(output).map_err(|_| ImageImportError::Inspect);
                }
                Ok(_) => {}
                Err(_) => return Err(ImageImportError::Inspect),
            }
            thread::sleep(Duration::from_millis(5));
        }
    })();
    if result.is_err() {
        let _ = child.kill();
    }
    let _ = child.wait();
    result
}

/// Captures one Docker metadata/tag command under the propagated `ExecutionContext`, killing and reaping on abort (C7, A10).
/// If `mutated` is `Some`, flips it exclusively after `Command::spawn` returns `Ok(child)` (A9).
fn run_image_command_ctx(
    mut command: Command,
    ctx: &ExecutionContext,
    mutated: Option<&AtomicBool>,
) -> Result<String, ImageImportError> {
    if ctx.check_gate().is_err() {
        return Err(ImageImportError::Inspect);
    }
    let (mut stdout, writer) = UnixStream::pair().map_err(|_| ImageImportError::Inspect)?;
    stdout
        .set_nonblocking(true)
        .map_err(|_| ImageImportError::Inspect)?;
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::from(OwnedFd::from(writer)))
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|_| ImageImportError::Inspect)?;
    if let Some(flag) = mutated {
        flag.store(true, Ordering::SeqCst);
    }
    drop(command);
    let result = (|| {
        let mut output = Vec::new();
        let mut buffer = [0_u8; 1024];
        let mut eof = false;
        loop {
            if ctx.check_gate().is_err() {
                return Err(ImageImportError::Inspect);
            }
            loop {
                match stdout.read(&mut buffer) {
                    Ok(0) => {
                        eof = true;
                        break;
                    }
                    Ok(count) => {
                        if output.len() + count > 8192 {
                            return Err(ImageImportError::Inspect);
                        }
                        output.extend_from_slice(&buffer[..count]);
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => return Err(ImageImportError::Inspect),
                }
            }
            if ctx.check_gate().is_err() {
                return Err(ImageImportError::Inspect);
            }
            match child.try_wait() {
                Ok(Some(status)) if !status.success() => return Err(ImageImportError::Inspect),
                Ok(Some(_)) if eof => {
                    return String::from_utf8(output).map_err(|_| ImageImportError::Inspect);
                }
                Ok(_) => {}
                Err(_) => return Err(ImageImportError::Inspect),
            }
            thread::sleep(Duration::from_millis(5));
        }
    })();
    if result.is_err() {
        let _ = child.kill();
    }
    let _ = child.wait();
    result
}

/// Waits for one presence probe bounded by `ExecutionContext`, killing and reaping on cancel/deadline/epoch fault (C7, A10).
fn run_bounded_probe_ctx(
    mut command: Command,
    ctx: &ExecutionContext,
) -> Result<bool, ImageImportError> {
    if ctx.check_gate().is_err() {
        return Err(ImageImportError::Probe);
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|_| ImageImportError::Probe)?;
    loop {
        if ctx.check_gate().is_err() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(ImageImportError::Probe);
        }
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status.success()),
            Ok(None) => thread::sleep(Duration::from_millis(5)),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(ImageImportError::Probe);
            }
        }
    }
}

/// Waits for one presence probe, keeps its stderr in the service journal, and kills it at the deadline.
fn run_bounded_probe(command: Command, deadline: Instant) -> Result<bool, ImageImportError> {
    run_bounded_probe_cancellable(command, deadline, None)
}

/// Waits for one presence probe, actively killing and reaping the child on cancel or deadline (G8).
fn run_bounded_probe_cancellable(
    mut command: Command,
    deadline: Instant,
    cancelled: Option<&AtomicBool>,
) -> Result<bool, ImageImportError> {
    if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) || Instant::now() >= deadline {
        return Err(ImageImportError::Probe);
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|_| ImageImportError::Probe)?;
    loop {
        if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(ImageImportError::Probe);
        }
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status.success()),
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(ImageImportError::Probe);
            }
            Ok(None) => thread::sleep(Duration::from_millis(5)),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(ImageImportError::Probe);
            }
        }
    }
}

/// Direct Docker CLI projection bound to the epoch-private socket.
#[derive(Clone)]
pub struct DockerImageBackend {
    docker_socket: PathBuf,
    #[cfg(test)]
    program: PathBuf,
    #[cfg(test)]
    probe_budget: Duration,
}

impl DockerImageBackend {
    /// Creates one direct backend projection for the epoch-private daemon.
    pub fn new(docker_socket: PathBuf) -> Self {
        Self {
            docker_socket,
            #[cfg(test)]
            program: PathBuf::from("/usr/bin/docker"),
            #[cfg(test)]
            probe_budget: IMAGE_METADATA_TIMEOUT,
        }
    }

    /// Points presence probes at a fixture program and a short deadline.
    #[cfg(test)]
    fn with_probe_fixture(mut self, program: PathBuf, probe_budget: Duration) -> Self {
        self.program = program;
        self.probe_budget = probe_budget;
        self
    }

    /// Returns the exact epoch-private Docker socket used by image effects.
    pub fn docker_socket(&self) -> &Path {
        &self.docker_socket
    }

    /// Builds a direct Docker command bound only to the epoch-private daemon.
    fn command(&self) -> Command {
        #[cfg(test)]
        let mut command = Command::new(&self.program);
        #[cfg(not(test))]
        let mut command = Command::new("/usr/bin/docker");
        command.env(
            "DOCKER_HOST",
            format!("unix://{}", self.docker_socket.display()),
        );
        command
    }

    /// Reads independent physical absence on the one-slot private daemon.
    pub(crate) fn prove_empty_containers(&self, deadline: Instant) -> Result<(), EpochFault> {
        let mut command = self.command();
        command.args(["container", "ls", "--all", "--quiet"]);
        let output = run_image_metadata_command(command, deadline)
            .map_err(|_| EpochFault::DeleteOutcomeUncertain)?;
        if !output.trim().is_empty() {
            return Err(EpochFault::DeleteOutcomeUncertain);
        }
        Ok(())
    }

    /// Reads the selected manifest descriptor, never a configuration ID or mutable tag identity.
    fn inspect_manifest(
        &self,
        reference: &str,
        deadline: Instant,
    ) -> Result<String, ImageImportError> {
        self.inspect_manifest_cancellable(reference, deadline, None)
    }

    fn inspect_manifest_cancellable(
        &self,
        reference: &str,
        deadline: Instant,
        cancelled: Option<&AtomicBool>,
    ) -> Result<String, ImageImportError> {
        let mut command = self.command();
        command.args([
            "image",
            "inspect",
            "--format",
            "{{.Descriptor.digest}}",
            reference,
        ]);
        let output = run_image_metadata_command_cancellable(command, deadline, cancelled)?;
        let digest = output.trim();
        if !is_canonical_local_digest(digest) {
            return Err(ImageImportError::DigestMismatch);
        }
        Ok(digest.to_string())
    }

    fn inspect_manifest_ctx(
        &self,
        reference: &str,
        ctx: &ExecutionContext,
    ) -> Result<String, ImageImportError> {
        let mut command = self.command();
        command.args([
            "image",
            "inspect",
            "--format",
            "{{.Descriptor.digest}}",
            reference,
        ]);
        let output = run_image_command_ctx(command, ctx, None)?;
        let digest = output.trim();
        if !is_canonical_local_digest(digest) {
            return Err(ImageImportError::DigestMismatch);
        }
        Ok(digest.to_string())
    }

    fn retained_alias_digest_ctx(
        &self,
        alias: &str,
        ctx: &ExecutionContext,
    ) -> Result<Option<String>, ImageImportError> {
        let filter = format!("reference={alias}");
        let mut command = self.command();
        command.args([
            "image",
            "ls",
            "--filter",
            &filter,
            "--format",
            "{{.Repository}}:{{.Tag}}",
        ]);
        let output = run_image_command_ctx(command, ctx, None)?;
        if output.is_empty() {
            return Ok(None);
        }
        if output.trim() != alias {
            return Err(ImageImportError::Inspect);
        }
        self.inspect_manifest_ctx(alias, ctx).map(Some)
    }

    /// Binds verified retained content under `ExecutionContext`, flipping `mutated` only at the first
    /// Docker write (`image load` or `image tag` spawn) (C7, A9, A10).
    fn bind_retained_parent_ctx(
        &mut self,
        digest: &str,
        alias: &str,
        content: File,
        ctx: &ExecutionContext,
        mutated: &AtomicBool,
    ) -> Result<(), ImageImportError> {
        if !is_canonical_local_digest(digest)
            || alias
                != retained_parent_alias(digest).map_err(|_| ImageImportError::DigestMismatch)?
        {
            return Err(ImageImportError::DigestMismatch);
        }
        if let Some(actual) = self.retained_alias_digest_ctx(alias, ctx)? {
            return if actual == digest {
                Ok(())
            } else {
                Err(ImageImportError::DigestMismatch)
            };
        }
        self.import_verified_gated_ctx(content, ctx, Some(mutated))
            .map_err(|_| ImageImportError::Load)?;
        if self.inspect_manifest_ctx(digest, ctx)? != digest {
            return Err(ImageImportError::DigestMismatch);
        }
        match self.retained_alias_digest_ctx(alias, ctx)? {
            Some(actual) if actual == digest => return Ok(()),
            Some(_) => return Err(ImageImportError::DigestMismatch),
            None => {}
        }
        let mut command = self.command();
        command.args(["image", "tag", digest, alias]);
        run_image_command_ctx(command, ctx, Some(mutated))?;
        if self.retained_alias_digest_ctx(alias, ctx)?.as_deref() != Some(digest) {
            return Err(ImageImportError::DigestMismatch);
        }
        Ok(())
    }
}

/// Races one bounded async backend call against both an absolute `deadline` and optional `cancel` (G4, G8).
#[cfg(test)]
async fn race_cancel_deadline<F, T>(
    fut: F,
    deadline: Instant,
    cancel: Option<(&AtomicBool, &tokio::sync::Notify)>,
) -> Result<T, &'static str>
where
    F: std::future::Future<Output = T>,
{
    if cancel.is_some_and(|(flag, _)| flag.load(Ordering::SeqCst)) {
        return Err("cancelled");
    }
    if Instant::now() >= deadline {
        return Err("deadline exceeded");
    }
    let bound = crate::exec_ctx::ExecDeadline::from_std_deadline(deadline);
    if let Some((flag, notify)) = cancel {
        let notified = notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if flag.load(Ordering::SeqCst) {
            return Err("cancelled");
        }
        tokio::select! {
            biased;
            () = &mut notified => Err("cancelled"),
            _ = bound.wait_until_aborted() => Err("deadline exceeded"),
            value = fut => Ok(value),
        }
    } else {
        bound
            .run_cancellable(fut)
            .await
            .map_err(|_| "deadline exceeded")
    }
}

/// Aborts local archive validation promptly when cancellation is signalled before backend contact (G8).
struct CancellableReadSeek<'a, R> {
    inner: &'a mut R,
    cancelled: Option<&'a AtomicBool>,
}

impl<R: Read> Read for CancellableReadSeek<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self
            .cancelled
            .is_some_and(|flag| flag.load(Ordering::SeqCst))
        {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "cancelled"));
        }
        self.inner.read(buf)
    }
}

impl<R: Seek> Seek for CancellableReadSeek<'_, R> {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        if self
            .cancelled
            .is_some_and(|flag| flag.load(Ordering::SeqCst))
        {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "cancelled"));
        }
        self.inner.seek(pos)
    }
}

/// Aborts local archive validation promptly when `ExecutionContext` aborts before backend contact (C7, A10).
struct CancellableReadSeekExecCtx<'a, R> {
    inner: &'a mut R,
    ctx: &'a crate::exec_ctx::ExecCtx,
}

impl<R: Read> Read for CancellableReadSeekExecCtx<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.ctx.check().is_err() {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "aborted"));
        }
        self.inner.read(buf)
    }
}

impl<R: Seek> Seek for CancellableReadSeekExecCtx<'_, R> {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        if self.ctx.check().is_err() {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "aborted"));
        }
        self.inner.seek(pos)
    }
}

#[allow(dead_code)]
fn run_image_command_with_ctx(
    mut command: Command,
    ctx: &crate::exec_ctx::ExecCtx,
    mutated: Option<&AtomicBool>,
) -> Result<String, ImageImportError> {
    if ctx.check().is_err() {
        return Err(ImageImportError::Inspect);
    }
    let (mut stdout, writer) = UnixStream::pair().map_err(|_| ImageImportError::Inspect)?;
    stdout
        .set_nonblocking(true)
        .map_err(|_| ImageImportError::Inspect)?;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::from(OwnedFd::from(writer)))
        .stderr(Stdio::inherit())
        .process_group(0);
    let child = command.spawn().map_err(|_| ImageImportError::Inspect)?;
    if let Some(flag) = mutated {
        flag.store(true, Ordering::SeqCst);
    }
    drop(command);
    let mut registered = ctx
        .register_child(child, true)
        .map_err(|_| ImageImportError::Inspect)?;
    let mut output = Vec::new();
    let mut buffer = [0_u8; 1024];
    let mut eof = false;
    loop {
        if ctx.check().is_err() {
            let _ = registered.kill_and_reap();
            return Err(ImageImportError::Inspect);
        }
        loop {
            match stdout.read(&mut buffer) {
                Ok(0) => {
                    eof = true;
                    break;
                }
                Ok(count) => {
                    if output.len() + count > 8192 {
                        let _ = registered.kill_and_reap();
                        return Err(ImageImportError::Inspect);
                    }
                    output.extend_from_slice(&buffer[..count]);
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => {
                    let _ = registered.kill_and_reap();
                    return Err(ImageImportError::Inspect);
                }
            }
        }
        if eof {
            break;
        }
        thread::sleep(Duration::from_millis(5));
    }
    let status = registered
        .wait_blocking()
        .map_err(|_| ImageImportError::Inspect)?;
    if !status.success() {
        return Err(ImageImportError::Inspect);
    }
    String::from_utf8(output).map_err(|_| ImageImportError::Inspect)
}

#[allow(dead_code)]
fn run_bounded_probe_with_ctx(
    mut command: Command,
    ctx: &crate::exec_ctx::ExecCtx,
) -> Result<bool, ImageImportError> {
    if ctx.check().is_err() {
        return Err(ImageImportError::Probe);
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .process_group(0);
    let child = command.spawn().map_err(|_| ImageImportError::Probe)?;
    let registered = ctx
        .register_child(child, true)
        .map_err(|_| ImageImportError::Probe)?;
    let status = registered
        .wait_blocking()
        .map_err(|_| ImageImportError::Probe)?;
    Ok(status.success())
}

#[allow(dead_code)]
impl DockerImageBackend {
    pub(crate) fn contains_digest_with_ctx(
        &self,
        digest: &str,
        ctx: &crate::exec_ctx::ExecCtx,
    ) -> Result<bool, ImageImportError> {
        let mut command = self.command();
        command.args(["image", "inspect", digest]);
        run_bounded_probe_with_ctx(command, ctx)
    }

    pub(crate) fn inspect_manifest_with_ctx(
        &self,
        reference: &str,
        ctx: &crate::exec_ctx::ExecCtx,
    ) -> Result<String, ImageImportError> {
        let mut command = self.command();
        command.args([
            "image",
            "inspect",
            "--format",
            "{{.Descriptor.digest}}",
            reference,
        ]);
        let output = run_image_command_with_ctx(command, ctx, None)?;
        let digest = output.trim();
        if !is_canonical_local_digest(digest) {
            return Err(ImageImportError::DigestMismatch);
        }
        Ok(digest.to_owned())
    }

    pub(crate) fn inspect_digest_with_ctx(
        &self,
        digest: &str,
        ctx: &crate::exec_ctx::ExecCtx,
    ) -> Result<String, ImageImportError> {
        let actual = self.inspect_manifest_with_ctx(digest, ctx)?;
        if actual == digest {
            Ok(actual)
        } else {
            Err(ImageImportError::DigestMismatch)
        }
    }

    fn retained_alias_digest_with_ctx(
        &self,
        alias: &str,
        ctx: &crate::exec_ctx::ExecCtx,
    ) -> Result<Option<String>, ImageImportError> {
        let filter = format!("reference={alias}");
        let mut command = self.command();
        command.args([
            "image",
            "ls",
            "--filter",
            &filter,
            "--format",
            "{{.Repository}}:{{.Tag}}",
        ]);
        let output = run_image_command_with_ctx(command, ctx, None)?;
        if output.is_empty() {
            return Ok(None);
        }
        if output.trim() != alias {
            return Err(ImageImportError::Inspect);
        }
        self.inspect_manifest_with_ctx(alias, ctx).map(Some)
    }

    pub(crate) fn import_verified_gated_with_ctx(
        &self,
        mut content: File,
        ctx: &crate::exec_ctx::ExecCtx,
        backend_contacted: Option<&AtomicBool>,
    ) -> Result<(), crate::exec_ctx::ExecAbortReason> {
        ctx.check()?;
        {
            let mut reader = CancellableReadSeekExecCtx {
                inner: &mut content,
                ctx,
            };
            if verify_raw_import_names_before(&mut reader, ctx.deadline_at()).is_err() {
                return Err(ctx
                    .check()
                    .err()
                    .unwrap_or(crate::exec_ctx::ExecAbortReason::DeadlineExceeded));
            }
        }
        ctx.check()?;
        let mut command = self.command();
        command
            .args(["image", "load"])
            .stdin(Stdio::from(content))
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .process_group(0);
        let child = command
            .spawn()
            .map_err(|_| crate::exec_ctx::ExecAbortReason::DeadlineExceeded)?;
        if let Some(contacted) = backend_contacted {
            contacted.store(true, Ordering::SeqCst);
        }
        let registered = ctx.register_child(child, true)?;
        let status = registered.wait_blocking()?;
        if status.success() {
            Ok(())
        } else {
            Err(ctx
                .check()
                .err()
                .unwrap_or(crate::exec_ctx::ExecAbortReason::DeadlineExceeded))
        }
    }

    /// Binds verified retained parent content under `&ExecCtx` with whole-process-group kill/reap (D5).
    pub(crate) fn bind_retained_parent_with_ctx(
        &self,
        digest: &str,
        alias: &str,
        content: File,
        ctx: &crate::exec_ctx::ExecCtx,
        mutated: &AtomicBool,
    ) -> Result<(), ImageImportError> {
        if !is_canonical_local_digest(digest)
            || alias
                != retained_parent_alias(digest).map_err(|_| ImageImportError::DigestMismatch)?
        {
            return Err(ImageImportError::DigestMismatch);
        }
        if let Some(actual) = self.retained_alias_digest_with_ctx(alias, ctx)? {
            return if actual == digest {
                Ok(())
            } else {
                Err(ImageImportError::DigestMismatch)
            };
        }
        self.import_verified_gated_with_ctx(content, ctx, Some(mutated))
            .map_err(|_| ImageImportError::Load)?;
        if self.inspect_manifest_with_ctx(digest, ctx)? != digest {
            return Err(ImageImportError::DigestMismatch);
        }
        match self.retained_alias_digest_with_ctx(alias, ctx)? {
            Some(actual) if actual == digest => return Ok(()),
            Some(_) => return Err(ImageImportError::DigestMismatch),
            None => {}
        }
        let mut command = self.command();
        command.args(["image", "tag", digest, alias]);
        run_image_command_with_ctx(command, ctx, Some(mutated))?;
        if self.retained_alias_digest_with_ctx(alias, ctx)?.as_deref() != Some(digest) {
            return Err(ImageImportError::DigestMismatch);
        }
        Ok(())
    }

    /// Imports an already-verified archive from `store` under `&ExecCtx` with contact tracking (D5).
    pub(crate) fn import_attempt_image_with_ctx(
        &self,
        store: &ImageStore,
        digest: &str,
        ctx: &crate::exec_ctx::ExecCtx,
        backend_contacted: &AtomicBool,
    ) -> Result<
        crate::image_acquisition::ImageBackendImportOutcome,
        crate::image_acquisition::ImageBackendImportError,
    > {
        use crate::exec_ctx::ExecAbortReason;
        use crate::image_acquisition::{ImageBackendImportError, ImageBackendImportOutcome};

        let map_abort = |abort: ExecAbortReason| match abort {
            ExecAbortReason::Cancelled => ImageBackendImportError::CancelledBeforeContact,
            ExecAbortReason::DeadlineExceeded => ImageBackendImportError::DeadlineBeforeContact,
            ExecAbortReason::EpochFailed => ImageBackendImportError::EpochFailedBeforeContact,
        };
        ctx.check().map_err(map_abort)?;
        let content = store
            .read_verified_with_ctx(digest, ctx)
            .map_err(|_| match ctx.check() {
                Err(abort) => map_abort(abort),
                Ok(()) => ImageBackendImportError::FailedBeforeContact,
            })?;
        ctx.check().map_err(map_abort)?;
        match self.contains_digest_with_ctx(digest, ctx) {
            Ok(true) => {
                ctx.check().map_err(map_abort)?;
                if self
                    .inspect_digest_with_ctx(digest, ctx)
                    .map_err(|_| match ctx.check() {
                        Err(abort) => map_abort(abort),
                        Ok(()) => ImageBackendImportError::FailedBeforeContact,
                    })?
                    != digest
                {
                    return Err(ImageBackendImportError::FailedBeforeContact);
                }
                return Ok(ImageBackendImportOutcome::AlreadyPresent);
            }
            Ok(false) => {}
            Err(_) => {
                return Err(match ctx.check() {
                    Err(abort) => map_abort(abort),
                    Ok(()) => ImageBackendImportError::FailedBeforeContact,
                });
            }
        }
        if let Err(abort) =
            self.import_verified_gated_with_ctx(content, ctx, Some(backend_contacted))
        {
            return Err(if backend_contacted.load(Ordering::SeqCst) {
                ImageBackendImportError::ImportAfterContact
            } else {
                map_abort(abort)
            });
        }
        if ctx.check().is_err() {
            return Err(ImageBackendImportError::ImportAfterContact);
        }
        if self
            .inspect_digest_with_ctx(digest, ctx)
            .map_err(|_| ImageBackendImportError::ImportAfterContact)?
            != digest
        {
            return Err(ImageBackendImportError::ImportAfterContact);
        }
        Ok(ImageBackendImportOutcome::Imported)
    }
}

impl crate::image_acquisition::ImageBackendOps for DockerImageBackend {
    fn docker_socket(&self) -> &Path {
        DockerImageBackend::docker_socket(self)
    }

    fn import_attempt_image_with_ctx(
        &self,
        store: &ImageStore,
        digest: &str,
        ctx: &crate::exec_ctx::ExecCtx,
        backend_contacted: &AtomicBool,
    ) -> Result<
        crate::image_acquisition::ImageBackendImportOutcome,
        crate::image_acquisition::ImageBackendImportError,
    > {
        DockerImageBackend::import_attempt_image_with_ctx(
            self,
            store,
            digest,
            ctx,
            backend_contacted,
        )
    }

    fn bind_retained_parent_with_ctx(
        &self,
        digest: &str,
        alias: &str,
        content: File,
        ctx: &crate::exec_ctx::ExecCtx,
        mutated: &AtomicBool,
    ) -> Result<(), crate::image_acquisition::AcquisitionError> {
        DockerImageBackend::bind_retained_parent_with_ctx(self, digest, alias, content, ctx, mutated)
            .map_err(|_| crate::image_acquisition::AcquisitionError::InvalidOciResult)
    }
}

struct CancellableReadSeekCtx<'a, R> {
    inner: &'a mut R,
    ctx: &'a ExecutionContext,
}

impl<R: Read> Read for CancellableReadSeekCtx<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.ctx.check_gate().is_err() {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "aborted"));
        }
        self.inner.read(buf)
    }
}

impl<R: Seek> Seek for CancellableReadSeekCtx<'_, R> {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        if self.ctx.check_gate().is_err() {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "aborted"));
        }
        self.inner.seek(pos)
    }
}

/// Distinguishes pre-contact load refusals from post-spawn failures (G2, G3, C7).
enum GatedLoadError {
    CancelledBeforeContact,
    DeadlineBeforeContact,
    EpochFailedBeforeContact,
    FailedBeforeContact,
    FailedAfterContact,
}

impl DockerImageBackend {
    /// Probes exact image presence under the propagated `ExecutionContext` (C7, A10).
    fn contains_digest_ctx(
        &self,
        digest: &str,
        ctx: &ExecutionContext,
    ) -> Result<bool, ImageImportError> {
        let mut command = self.command();
        command.args(["image", "inspect", digest]);
        run_bounded_probe_ctx(command, ctx).map_err(|_| ImageImportError::Probe)
    }

    /// Re-verifies the installed manifest digest under the propagated `ExecutionContext` (C7, A10).
    fn inspect_digest_ctx(
        &self,
        digest: &str,
        ctx: &ExecutionContext,
    ) -> Result<String, ImageImportError> {
        let actual = self.inspect_manifest_ctx(digest, ctx)?;
        if actual == digest {
            Ok(actual)
        } else {
            Err(ImageImportError::DigestMismatch)
        }
    }

    /// Enforces `ImageLoadGate` under `ExecutionContext` right before `Command::spawn`, flips `backend_contacted`
    /// exclusively upon `Command::spawn` returning `Ok(child)`, and kills+reaps on cancel/deadline/epoch fault (C7, A3, A10).
    fn import_verified_gated_ctx(
        &self,
        mut content: File,
        ctx: &ExecutionContext,
        backend_contacted: Option<&AtomicBool>,
    ) -> Result<(), GatedLoadError> {
        let map_abort = |abort: GateAbort| match abort {
            GateAbort::Cancelled => GatedLoadError::CancelledBeforeContact,
            GateAbort::DeadlineExceeded => GatedLoadError::DeadlineBeforeContact,
            GateAbort::EpochFailed => GatedLoadError::EpochFailedBeforeContact,
        };
        ctx.check_gate().map_err(map_abort)?;
        {
            let mut reader = CancellableReadSeekCtx {
                inner: &mut content,
                ctx,
            };
            if verify_raw_import_names_before(&mut reader, ctx.deadline_at).is_err() {
                return Err(match ctx.check_gate() {
                    Err(abort) => map_abort(abort),
                    Ok(()) => GatedLoadError::FailedBeforeContact,
                });
            }
        }
        ctx.check_gate().map_err(map_abort)?;
        let mut child = self
            .command()
            .args(["image", "load"])
            .stdin(Stdio::from(content))
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|_| GatedLoadError::FailedBeforeContact)?;
        if let Some(contacted) = backend_contacted {
            contacted.store(true, Ordering::SeqCst);
        }
        if wait_for_child_success_ctx(&mut child, ctx) {
            Ok(())
        } else {
            Err(GatedLoadError::FailedAfterContact)
        }
    }
}

impl DockerImageBackend {
    /// Loads verified content without extending the caller's absolute deadline.
    fn import_verified_before(
        &self,
        content: File,
        deadline: Instant,
    ) -> Result<(), ImageImportError> {
        self.import_verified_gated(content, deadline, None, None)
            .map_err(|_| ImageImportError::Load)
    }

    /// Enforces `ImageLoadGate` after local archive validation, flips `backend_contacted`
    /// exclusively upon `Command::spawn` returning `Ok(child)`, and actively kills and reaps
    /// the spawned child on `CancelAttempt` or `deadline` (G2, G3, G4, G8, SUP-STAGE3-G8-B6-1213).
    fn import_verified_gated(
        &self,
        mut content: File,
        deadline: Instant,
        cancelled: Option<&AtomicBool>,
        backend_contacted: Option<&AtomicBool>,
    ) -> Result<(), GatedLoadError> {
        let deadline = deadline.min(Instant::now() + MID_EPOCH_IMPORT_TIMEOUT);
        if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            return Err(GatedLoadError::CancelledBeforeContact);
        }
        if Instant::now() >= deadline {
            return Err(GatedLoadError::DeadlineBeforeContact);
        }
        {
            let mut reader = CancellableReadSeek {
                inner: &mut content,
                cancelled,
            };
            if verify_raw_import_names_before(&mut reader, deadline).is_err() {
                return Err(if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
                    GatedLoadError::CancelledBeforeContact
                } else if Instant::now() >= deadline {
                    GatedLoadError::DeadlineBeforeContact
                } else {
                    GatedLoadError::FailedBeforeContact
                });
            }
        }
        // Single ImageLoadGate immediately before physical backend spawn (G2).
        if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            return Err(GatedLoadError::CancelledBeforeContact);
        }
        if Instant::now() >= deadline {
            return Err(GatedLoadError::DeadlineBeforeContact);
        }
        let mut child = self
            .command()
            .args(["image", "load"])
            .stdin(Stdio::from(content))
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|_| GatedLoadError::FailedBeforeContact)?;
        if let Some(contacted) = backend_contacted {
            contacted.store(true, Ordering::SeqCst);
        }
        let ok = match cancelled {
            Some(flag) => wait_for_child_success_cancellable(&mut child, deadline, flag),
            None => wait_for_child_success(&mut child, deadline),
        };
        if ok {
            Ok(())
        } else {
            Err(GatedLoadError::FailedAfterContact)
        }
    }
}

impl ImageBackend for DockerImageBackend {
    /// Probes exact image presence without retrieval.
    fn contains_digest(&mut self, digest: &str) -> Result<bool, ImageImportError> {
        #[cfg(test)]
        let budget = self.probe_budget;
        #[cfg(not(test))]
        let budget = IMAGE_METADATA_TIMEOUT;
        let mut command = self.command();
        command.args(["image", "inspect", digest]);
        run_bounded_probe(command, Instant::now() + budget).map_err(|_| ImageImportError::Probe)
    }

    /// Loads an OCI archive into the private daemon within the hard bound.
    fn import_verified(
        &mut self,
        _digest: &str,
        content: File,
        import_timeout: Duration,
    ) -> Result<(), ImageImportError> {
        self.import_verified_before(
            content,
            Instant::now() + import_timeout.min(MID_EPOCH_IMPORT_TIMEOUT),
        )
    }

    /// Re-verifies the installed manifest digest through the private daemon.
    fn inspect_digest(&mut self, digest: &str) -> Result<String, ImageImportError> {
        let actual = self.inspect_manifest(digest, Instant::now() + IMAGE_METADATA_TIMEOUT)?;
        if actual == digest {
            Ok(actual)
        } else {
            Err(ImageImportError::DigestMismatch)
        }
    }
}

/// Imports one already-authorized attempt digest without changing epoch identity.
///
/// # Errors
///
/// Returns an attempt-local failure for store failure, backend failure, timeout,
/// or post-import mismatch.
#[cfg_attr(not(test), allow(dead_code))]
pub fn import_attempt_image<B: ImageBackend>(
    store: &ImageStore,
    digest: &str,
    backend: &mut B,
) -> Result<AttemptImportOutcome, ImageImportError> {
    let content = store.read_verified(digest)?;
    if backend.contains_digest(digest)? {
        if backend.inspect_digest(digest)? != digest {
            return Err(ImageImportError::DigestMismatch);
        }
        return Ok(AttemptImportOutcome::AlreadyPresent);
    }
    backend.import_verified(digest, content, MID_EPOCH_IMPORT_TIMEOUT)?;
    if backend.inspect_digest(digest)? != digest {
        return Err(ImageImportError::DigestMismatch);
    }
    Ok(AttemptImportOutcome::Imported)
}

/// Classifies `image.acquire` errors by whether mutating backend contact (`import_verified`)
/// was ruled out (pre-contact `Failed`) or may have occurred (post-contact `Unknown`, OQ-4).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ImageAcquireError {
    Failed(&'static str),
    Unknown(&'static str),
}

impl ImageAcquireError {
    #[cfg(test)]
    pub(crate) const fn message(self) -> &'static str {
        match self {
            Self::Failed(reason) | Self::Unknown(reason) => reason,
        }
    }
}

enum TrackedImportError {
    CancelledBeforeContact,
    DeadlineBeforeContact,
    EpochFailedBeforeContact,
    FailedBeforeContact,
    ImportAfterContact,
}

fn import_attempt_image_tracked_ctx(
    store: &ImageStore,
    digest: &str,
    backend: &DockerImageBackend,
    ctx: &ExecutionContext,
    backend_contacted: &AtomicBool,
) -> Result<AttemptImportOutcome, TrackedImportError> {
    let map_abort = |abort: GateAbort| match abort {
        GateAbort::Cancelled => TrackedImportError::CancelledBeforeContact,
        GateAbort::DeadlineExceeded => TrackedImportError::DeadlineBeforeContact,
        GateAbort::EpochFailed => TrackedImportError::EpochFailedBeforeContact,
    };
    ctx.check_gate().map_err(map_abort)?;
    let content = store
        .read_verified(digest)
        .map_err(|_| TrackedImportError::FailedBeforeContact)?;
    ctx.check_gate().map_err(map_abort)?;
    match backend.contains_digest_ctx(digest, ctx) {
        Ok(true) => {
            ctx.check_gate().map_err(map_abort)?;
            if backend
                .inspect_digest_ctx(digest, ctx)
                .map_err(|_| match ctx.check_gate() {
                    Err(abort) => map_abort(abort),
                    Ok(()) => TrackedImportError::FailedBeforeContact,
                })?
                != digest
            {
                return Err(TrackedImportError::FailedBeforeContact);
            }
            return Ok(AttemptImportOutcome::AlreadyPresent);
        }
        Ok(false) => {}
        Err(_) => {
            return Err(match ctx.check_gate() {
                Err(abort) => map_abort(abort),
                Ok(()) => TrackedImportError::FailedBeforeContact,
            });
        }
    }
    match backend.import_verified_gated_ctx(content, ctx, Some(backend_contacted)) {
        Ok(()) => {}
        Err(GatedLoadError::CancelledBeforeContact) => {
            return Err(TrackedImportError::CancelledBeforeContact);
        }
        Err(GatedLoadError::DeadlineBeforeContact) => {
            return Err(TrackedImportError::DeadlineBeforeContact);
        }
        Err(GatedLoadError::EpochFailedBeforeContact) => {
            return Err(TrackedImportError::EpochFailedBeforeContact);
        }
        Err(GatedLoadError::FailedBeforeContact) => {
            return Err(TrackedImportError::FailedBeforeContact);
        }
        Err(GatedLoadError::FailedAfterContact) => {
            return Err(TrackedImportError::ImportAfterContact);
        }
    }
    if ctx.check_gate().is_err() {
        return Err(TrackedImportError::ImportAfterContact);
    }
    if backend
        .inspect_digest_ctx(digest, ctx)
        .map_err(|_| TrackedImportError::ImportAfterContact)?
        != digest
    {
        return Err(TrackedImportError::ImportAfterContact);
    }
    Ok(AttemptImportOutcome::Imported)
}

/// Cloneable, lock-free handle allowing off-loop object executors to run image acquire/build/inspect
/// without blocking `EpochCoordinator` or the session owner loop.
#[derive(Clone)]
pub(crate) struct ImageExecutorHandle {
    pub(crate) epoch_root: PathBuf,
    pub(crate) run_root: PathBuf,
    pub(crate) image_store: ImageStore,
    pub(crate) image_backend: DockerImageBackend,
    pub(crate) persistent_volumes: PersistentVolumeStore,
    #[cfg(test)]
    pub(crate) fixture_storage_layout: Option<crate::persistent_volume::ImageStorageLayout>,
}

impl ImageExecutorHandle {
    /// Runs `image.acquire` natively async for registry pulls and on `spawn_blocking` for Docker import.
    #[cfg(test)]
    pub(crate) async fn acquire_image_async(
        &self,
        request_id: &str,
        reference: &str,
    ) -> Result<String, &'static str> {
        let ctx = ExecutionContext {
            exec_id: 0,
            deadline_at: Instant::now()
                + Duration::from_millis(crate::object_contract::DEADLINE_IMAGE_ACQUIRE_MS),
            cancelled: Arc::new(AtomicBool::new(false)),
            notify: Arc::new(tokio::sync::Notify::new()),
            epoch_failed: MemberFailureSignal::new(),
        };
        self.acquire_image_cancellable_before(request_id, reference, &ctx)
            .await
            .map_err(ImageAcquireError::message)
    }

    /// Runs `image.acquire` bounded by one `ExecutionContext` with post-validation
    /// `ImageLoadGate` contact tracking (G2, G3, G4, G8, C7).
    pub(crate) async fn acquire_image_cancellable_before(
        &self,
        request_id: &str,
        reference: &str,
        ctx: &ExecutionContext,
    ) -> Result<String, ImageAcquireError> {
        let map_pre_abort = |abort: GateAbort| match abort {
            GateAbort::Cancelled => ImageAcquireError::Failed("image.acquire cancelled"),
            GateAbort::DeadlineExceeded => {
                ImageAcquireError::Failed("image.acquire deadline exceeded")
            }
            GateAbort::EpochFailed => ImageAcquireError::Failed("image.acquire epoch failed"),
        };
        ctx.check_gate().map_err(map_pre_abort)?;
        let request = ImageEffectRequest::reference(request_id, reference);
        request
            .validate()
            .map_err(|_| ImageAcquireError::Failed("image.acquire rejected"))?;
        let acquired_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| ImageAcquireError::Failed("image.acquire clock unavailable"))?
            .as_secs();
        let digest = if is_canonical_local_digest(reference) {
            reference.to_string()
        } else {
            let registries = BTreeSet::from(["docker.io".to_string(), "ghcr.io".to_string()]);
            let acquisition = RegistryAcquisition::validate(
                AcquisitionTrigger::AuthorizedAttempt,
                reference,
                &registries,
            )
            .map_err(|_| ImageAcquireError::Failed("image.acquire rejected"))?;
            let staging = self
                .epoch_root
                .join("acquisitions")
                .join(format!("{:x}", Sha256::digest(request_id.as_bytes())));
            let acquired = match ctx
                .run_cancellable(acquisition.acquire(&staging, &self.image_store, acquired_at))
                .await
            {
                Ok(res) => res,
                Err(abort) => {
                    let cleanup = staging.clone();
                    let _ = crate::attempt_runtime::spawn_epoch_blocking(
                        "image-staging-cleanup",
                        move || fs::remove_dir_all(cleanup),
                    )
                    .await;
                    return Err(map_pre_abort(abort));
                }
            };
            acquired.map_err(|error| {
                ImageAcquireError::Failed(error.report_effect_failure(&mut io::stderr().lock()))
            })?
        };
        // R7/T12/T22/T23 + G2/G3 + C7: `ImageLoadGate` enforces cancel/deadline/epoch after local
        // archive verification immediately before `Command::spawn` and joins any spawned load child.
        let store = self.image_store.clone();
        let backend = self.image_backend.clone();
        let digest_for_import = digest.clone();
        let ctx_for_import = ctx.clone();
        let backend_contacted = Arc::new(AtomicBool::new(false));
        let contacted_for_import = Arc::clone(&backend_contacted);
        let import_result = crate::attempt_runtime::spawn_epoch_blocking(
            "image-acquire-import",
            move || {
                import_attempt_image_tracked_ctx(
                    &store,
                    &digest_for_import,
                    &backend,
                    &ctx_for_import,
                    &contacted_for_import,
                )
            },
        )
        .await;
        let contacted = backend_contacted.load(Ordering::SeqCst);
        let import_outcome = match import_result {
            Ok(outcome) => outcome,
            Err(_) => {
                return Err(ImageAcquireError::Unknown(
                    "image.acquire import task panicked",
                ));
            }
        };
        if let Err(abort) = ctx.check_gate() {
            return Err(if contacted {
                ImageAcquireError::Unknown(match abort {
                    GateAbort::Cancelled => "image.acquire cancelled after backend contact",
                    GateAbort::DeadlineExceeded => {
                        "image.acquire deadline exceeded after backend contact"
                    }
                    GateAbort::EpochFailed => "image.acquire epoch failed after backend contact",
                })
            } else {
                map_pre_abort(abort)
            });
        }
        match import_outcome {
            Ok(_) => {}
            Err(TrackedImportError::CancelledBeforeContact) => {
                return Err(ImageAcquireError::Failed("image.acquire cancelled"));
            }
            Err(TrackedImportError::DeadlineBeforeContact) => {
                return Err(ImageAcquireError::Failed("image.acquire deadline exceeded"));
            }
            Err(TrackedImportError::EpochFailedBeforeContact) => {
                return Err(ImageAcquireError::Failed("image.acquire epoch failed"));
            }
            Err(TrackedImportError::FailedBeforeContact) => {
                return Err(ImageAcquireError::Failed("image.acquire import failed"));
            }
            Err(TrackedImportError::ImportAfterContact) => {
                return Err(if contacted {
                    ImageAcquireError::Unknown("image.acquire import failed after backend contact")
                } else {
                    ImageAcquireError::Failed("image.acquire import failed")
                });
            }
        }
        let evidence = ImageEffectEvidence::new(request.request_id(), &digest);
        evidence
            .validate_result_identity(request_id)
            .map_err(|_| ImageAcquireError::Failed("image.acquire result rejected"))?;
        Ok(evidence.resulting_digest().to_string())
    }

    /// Executes `image.build` + Docker import on a blocking worker thread bounded by `ExecutionContext`.
    /// Flips `mutated` ONLY at the first call that can write (retained-parent Docker load/tag or
    /// `docker buildx build` spawn), never before local dir creation or read-only probe (C7, A9, A10).
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn build_image_blocking(
        &self,
        request_id: &str,
        dockerfile_digest: &str,
        arguments_digest: &str,
        definition: BuildDefinition,
        ctx: &ExecutionContext,
        mutated: &AtomicBool,
    ) -> Result<String, &'static str> {
        if definition.context_ref != EMPTY_BUILD_CONTEXT_REF
            || definition.context_digest != EMPTY_BUILD_CONTEXT_DIGEST
        {
            return Err("image.build context rejected");
        }
        let actual_dockerfile_digest = format!(
            "sha256:{:x}",
            Sha256::digest(definition.dockerfile.as_bytes())
        );
        let canonical_arguments = definition
            .arguments
            .iter()
            .cloned()
            .collect::<BTreeMap<_, _>>();
        let actual_arguments_digest = format!(
            "sha256:{:x}",
            Sha256::digest(
                serde_json::to_vec(&canonical_arguments)
                    .map_err(|_| "image.build arguments rejected")?
            )
        );
        if dockerfile_digest != actual_dockerfile_digest
            || arguments_digest != actual_arguments_digest
        {
            return Err("image.build lineage rejected");
        }
        let request = ImageEffectRequest::build(
            request_id,
            &definition.context_digest,
            dockerfile_digest,
            arguments_digest,
        );
        request.validate().map_err(|_| "image.build rejected")?;
        let registries = BTreeSet::from(["docker.io".to_string(), "ghcr.io".to_string()]);
        let build_root = self
            .run_root
            .join("acquisitions")
            .join(format!("{:x}", Sha256::digest(request_id.as_bytes())));
        let plan = BuildPlan::validate(
            definition,
            &registries,
            self.image_backend.docker_socket(),
            &build_root,
        )
        .map_err(|_| "image.build rejected")?;
        let acquired_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| "image.build clock unavailable")?
            .as_secs();
        if let Err(abort) = ctx.check_gate() {
            return Err(match abort {
                GateAbort::Cancelled => "image.build cancelled",
                GateAbort::DeadlineExceeded => "image.build deadline exceeded",
                GateAbort::EpochFailed => "image.build epoch failed",
            });
        }
        let mut backend = self.image_backend.clone();
        let digest = plan
            .execute_and_admit_cancellable(
                &self.image_store,
                acquired_at,
                ctx,
                mutated,
                |digest, alias, content, cb_ctx, cb_mutated| {
                    backend
                        .bind_retained_parent_ctx(digest, alias, content, cb_ctx, cb_mutated)
                        .map_err(|_| crate::image_acquisition::AcquisitionError::Backend)
                },
            )
            .map_err(|_| match ctx.check_gate() {
                Err(GateAbort::Cancelled) => "image.build cancelled",
                Err(GateAbort::DeadlineExceeded) => "image.build deadline exceeded",
                Err(GateAbort::EpochFailed) => "image.build epoch failed",
                Ok(()) => "image.build failed",
            })?;
        import_attempt_image_tracked_ctx(&self.image_store, &digest, &backend, ctx, mutated)
            .map_err(|_| "image.build import failed")?;
        let evidence = ImageEffectEvidence::new(request_id, &digest);
        evidence
            .validate_result_identity(request_id)
            .map_err(|_| "image.build result rejected")?;
        Ok(evidence.resulting_digest().to_string())
    }

    /// Inspects one exact verified local image bounded by `ExecutionContext` (C7, A10).
    pub(crate) fn inspect_image_blocking(
        &self,
        digest: &str,
        ctx: &ExecutionContext,
    ) -> Result<serde_json::Value, &'static str> {
        ctx.check_gate().map_err(|abort| match abort {
            GateAbort::Cancelled => "image.inspect cancelled",
            GateAbort::DeadlineExceeded => "image.inspect deadline exceeded",
            GateAbort::EpochFailed => "image.inspect epoch failed",
        })?;
        #[cfg(test)]
        if let Some(layout) = &self.fixture_storage_layout {
            if layout.digest != digest {
                return Err("fixture image digest mismatch");
            }
            return Ok(layout.result_json());
        }
        self.persistent_volumes
            .inspect_image_before(digest, ctx)
            .map(|layout| layout.result_json())
    }
}

/// Returns whether an acquire reference is an exact local-only content digest.
fn is_canonical_local_digest(reference: &str) -> bool {
    reference.strip_prefix("sha256:").is_some_and(|hash| {
        hash.len() == 64
            && hash
                .bytes()
                .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    })
}

/// Requires a ready route and live retained response task for Harness readiness.
fn harness_bridge_is_live(
    bridge: Option<&OpenSandboxBridge>,
    bootstrap_monitor: Option<&WorkerBootstrapMonitor>,
) -> bool {
    bridge.is_some_and(OpenSandboxBridge::harness_ready)
        && bootstrap_monitor.is_some_and(WorkerBootstrapMonitor::is_live)
}

/// Original writer absence or a retiring epoch's complete renewal proof.
pub(crate) struct WriterAbsenceProof<'a>(Option<&'a str>);

impl<'a> WriterAbsenceProof<'a> {
    #[allow(dead_code)]
    pub(crate) fn for_sandbox(sandbox_name: &'a str) -> Self {
        Self(Some(sandbox_name))
    }

    pub(crate) fn covers(&self, sandbox_id: &str) -> bool {
        self.0.is_none_or(|original| original == sandbox_id)
    }

    pub(crate) fn is_renewal(&self) -> bool {
        self.0.is_none()
    }

    #[cfg(test)]
    pub(crate) fn fixture(original: Option<&'a str>) -> Self {
        Self(original)
    }
}

/// Owns all child processes in one fresh Runtime Epoch.
#[allow(dead_code)]
pub struct EpochCoordinator {
    monitor: EpochMemberMonitor,
    inspection_server: Option<crate::live_inspection::InspectionServer>,
    runtime: Handle,
    client: NanoHostOpenShellClient,
    image_store: ImageStore,
    image_backend: DockerImageBackend,
    persistent_volumes: PersistentVolumeStore,
    renewed_writer_proof: Option<WriterAbsenceProof<'static>>,
    #[cfg(test)]
    credential_carrier: Option<crate::credential_carrier::CredentialCarrier>,
    #[cfg(test)]
    static_provider_bindings: Vec<crate::openshell_provider_delivery::StaticProviderBinding>,
    physical_epoch: String,
    /// Ended local startup observation; never a readiness or delivery witness.
    startup_context: opentelemetry::trace::SpanContext,
    run_root: PathBuf,
    epoch_root: PathBuf,
    file_staging_root: PathBuf,
    #[cfg(test)]
    bridge: Option<OpenSandboxBridge>,
    route_projection: OuterRouteProjection,
    #[cfg(test)]
    current_sandbox: Option<SandboxRef>,
    /// Native resources owned by each exact admitted incarnation (r15, A2).
    // L4-DELETE: authoritative Sandbox facts moved to HostControl::sandbox_state (D1).
    live_sandboxes: BTreeMap<String, IncarnationResources>,
    /// Monotonic per-Epoch Host readiness sequence reported to Core on each connect/reconnect (H2).
    host_sequence: u64,
    docker_ingress: Option<crate::docker_ingress::DockerIngress>,
    source_projection: Option<crate::sandbox_stop::SourceProjection>,
    #[cfg(test)]
    fixture_incarnation_bindings: EpochIncarnationBindings,
    #[cfg(test)]
    fixture_stop_cgroup_root: Option<PathBuf>,
    #[cfg(test)]
    fixture_stop_daemon: Option<tokio::task::JoinHandle<()>>,
    #[cfg(test)]
    worker_bootstrap_monitor: Option<WorkerBootstrapMonitor>,
    #[cfg(test)]
    collection_scan_root: PathBuf,
    #[cfg(test)]
    collection_test_sandbox: Option<String>,
    /// Lets a fixture settle deletion for the named test sandbox without a gateway `SandboxRef`.
    #[cfg(test)]
    fixture_settle_named_sandbox: bool,
    /// Injects a storage-owner refusal before any native Sandbox effect.
    #[cfg(test)]
    pub(crate) fixture_storage_failure: Option<&'static str>,
    /// Substitutes immutable Docker image observations while retaining real attachment operations.
    #[cfg(test)]
    pub(crate) fixture_storage_layout: Option<crate::persistent_volume::ImageStorageLayout>,
}

/// Exact lifecycle bindings retained by the live Docker ingress until Epoch teardown.
/// The coordinator writes them. Stop observations borrow a snapshot of the original binding.
#[derive(Default)]
pub(crate) struct EpochIncarnationBindings {
    /// Per-incarnation admitted slots for concurrent live Sandboxes (r15, A2).
    admitted_slots: BTreeMap<String, SandboxIncarnation>,
    /// Configured physical slot capacity (0 or 1 defaults to 1).
    max_slots: usize,
    stopped: BTreeMap<String, SandboxIncarnation>,
}

/// Stop refusals before observation or at the terminal Epoch boundary.
#[cfg(test)]
#[derive(Debug)]
pub(crate) enum StopIncarnationError {
    /// The request cannot act on the admitted original.
    Refused,
    /// The original remains unproved and the Epoch must end without a Stop result.
    #[allow(dead_code)]
    Epoch(EpochFault),
}

/// One Epoch-local original reservation, held even when the provider reply is lost.
#[derive(Clone)]
pub(crate) struct SandboxIncarnation {
    pub(crate) object_id: String,
    pub(crate) id: String,
    pub(crate) original_request: String,
    pub(crate) attempt: String,
    pub(crate) storage: StorageAttachmentRequest,
    pub(crate) native_id: Option<String>,
    pub(crate) stop_deadline: Option<Instant>,
    /// Monotonic `exec_id` currently executing an off-lock lifecycle mutation on this incarnation (C7 CAS).
    pub(crate) owner_exec_id: Option<u64>,
    /// Monotonic `exec_id` currently executing an off-lock transfer mutation on this incarnation (C7 CAS).
    pub(crate) transfer_exec_id: Option<u64>,
}

#[derive(Default)]
pub(crate) struct IncarnationResources {
    pub(crate) sandbox: Option<SandboxRef>,
    pub(crate) bridge: Option<OpenSandboxBridge>,
    pub(crate) bootstrap: Option<WorkerBootstrapMonitor>,
    pub(crate) credentials: Option<crate::credential_carrier::CredentialCarrier>,
    pub(crate) credential_view: Option<crate::credential_carrier::CredentialMountView>,
    pub(crate) providers: Vec<crate::openshell_provider_delivery::StaticProviderBinding>,
}

#[cfg(test)]
const INCARNATION_STOP_ALLOWANCE: Duration = Duration::from_secs(90);

/// The Create either bound a ready resident or proved and cleaned up a rejection.
#[cfg(test)]
pub(crate) enum ReservedCreate {
    Ready,
    Rejected,
}

/// Wakes the outer session when the member monitor has decided to fence.
///
/// `commit_gate` orders fence publication, readiness consumption and unproved
/// Stop submission admission. Filesystem and network I/O stay outside the gate.
/// A readiness consumption that loses to a fence restores the marker.
#[derive(Clone)]
pub(crate) struct MemberFailureSignal {
    failed: Arc<AtomicBool>,
    epoch: Arc<AtomicU64>,
    notify: Arc<tokio::sync::Notify>,
    commit_gate: Arc<Mutex<()>>,
}

impl MemberFailureSignal {
    pub(crate) fn new() -> Self {
        Self {
            failed: Arc::new(AtomicBool::new(false)),
            epoch: Arc::new(AtomicU64::new(0)),
            notify: Arc::new(tokio::sync::Notify::new()),
            commit_gate: Arc::new(Mutex::new(())),
        }
    }

    fn fail(&self) {
        {
            let _gate = self
                .commit_gate
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            self.epoch.fetch_add(1, Ordering::Release);
            self.failed.store(true, Ordering::Release);
        }
        self.notify.notify_waiters();
    }

    pub(crate) fn is_failed(&self) -> bool {
        self.failed.load(Ordering::Acquire)
    }

    /// Reads the failure flag in the same order as a readiness consumption permit.
    ///
    /// The gate is released before the caller performs network I/O.
    pub(crate) fn observed_failed(&self) -> bool {
        let _gate = self
            .commit_gate
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        self.is_failed()
    }

    /// Permits marker removal only while the monitor has not published failure.
    ///
    /// The returned epoch is the value [`Self::finish_consumption`] must still
    /// observe. The gate is not held after this returns.
    pub(crate) fn begin_consumption(&self) -> Result<u64, ()> {
        let _gate = self
            .commit_gate
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if self.is_failed() {
            return Err(());
        }
        Ok(self.epoch.load(Ordering::Acquire))
    }

    /// Applies `commit` only when `epoch` is still the current healthy epoch.
    ///
    /// `commit` must not perform filesystem or network I/O. `Err(())` means the
    /// monitor published failure after the permit and `commit` did not run.
    pub(crate) fn finish_consumption<T>(
        &self,
        epoch: u64,
        commit: impl FnOnce() -> T,
    ) -> Result<T, ()> {
        let _gate = self
            .commit_gate
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if self.is_failed() || self.epoch.load(Ordering::Acquire) != epoch {
            return Err(());
        }
        Ok(commit())
    }

    /// Resolves when [`Self::fail`] has run, including a failure that won the race
    /// before this wait subscribed.
    pub(crate) async fn cancelled(&self) {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            if self.is_failed() {
                return;
            }
            notified.await;
        }
    }
}

/// Secret-bearing string scrubbed in-place on drop (C7, A7).
// L4-DELETE: replaced by SecretBuf in staging.rs (D8).
pub(crate) struct ZeroizingString(String);

impl ZeroizingString {
    pub(crate) fn new(value: String) -> Self {
        Self(value)
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }

    pub(crate) fn to_owned_secret(&self) -> String {
        self.0.clone()
    }
}

impl Drop for ZeroizingString {
    fn drop(&mut self) {
        // SAFETY: filling a UTF-8 buffer with ASCII NUL (0x00) preserves valid UTF-8.
        unsafe {
            self.0.as_bytes_mut().fill(0);
        }
        self.0.clear();
    }
}

/// Reason an execution aborted at or before an Effect-Start Permit (G1, G2, C7).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum GateAbort {
    Cancelled,
    DeadlineExceeded,
    EpochFailed,
}

/// Unified per-execution cancellation, absolute deadline, and Epoch-liveness context (C7, Boundary #4/#5).
#[derive(Clone)]
pub(crate) struct ExecutionContext {
    pub(crate) exec_id: u64,
    pub(crate) deadline_at: Instant,
    pub(crate) cancelled: Arc<AtomicBool>,
    pub(crate) notify: Arc<tokio::sync::Notify>,
    pub(crate) epoch_failed: MemberFailureSignal,
}

impl ExecutionContext {
    pub(crate) fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    pub(crate) fn is_epoch_failed(&self) -> bool {
        self.epoch_failed.is_failed()
    }

    pub(crate) fn remaining(&self) -> Duration {
        self.deadline_at.saturating_duration_since(Instant::now())
    }

    /// Synchronous contact-point check validating cancellation, absolute deadline, and Epoch liveness.
    pub(crate) fn check_gate(&self) -> Result<(), GateAbort> {
        if self.is_cancelled() {
            return Err(GateAbort::Cancelled);
        }
        if self.is_epoch_failed() {
            return Err(GateAbort::EpochFailed);
        }
        if Instant::now() >= self.deadline_at {
            return Err(GateAbort::DeadlineExceeded);
        }
        Ok(())
    }

    /// Races any async future against cancellation, Epoch failure, and `deadline_at` (G1, G4, A3, A7).
    pub(crate) async fn run_cancellable<F, T>(&self, fut: F) -> Result<T, GateAbort>
    where
        F: std::future::Future<Output = T>,
    {
        let notified = self.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        self.check_gate()?;
        let deadline_sleep =
            tokio::time::sleep_until(tokio::time::Instant::from_std(self.deadline_at));
        tokio::select! {
            biased;
            () = &mut notified => Err(self.check_gate().err().unwrap_or(GateAbort::Cancelled)),
            () = self.epoch_failed.cancelled() => Err(GateAbort::EpochFailed),
            () = deadline_sleep => Err(GateAbort::DeadlineExceeded),
            value = fut => Ok(value),
        }
    }

    /// Sleeps for at most `backoff` clamped down to `deadline_at`, interruptibly via `notify` and `epoch_failed`.
    pub(crate) async fn sleep_backoff(&self, backoff: Duration) -> Result<(), GateAbort> {
        self.check_gate()?;
        let rem = self.remaining();
        if rem.is_zero() {
            return Err(GateAbort::DeadlineExceeded);
        }
        let wait = backoff.min(rem);
        self.run_cancellable(tokio::time::sleep(wait)).await?;
        self.check_gate()
    }
}

/// Races any async operation against `ExecutionContext` (cancellation, Epoch failure, and deadline).
pub(crate) async fn race_execution_context<F, T>(
    fut: F,
    ctx: &ExecutionContext,
) -> Result<T, GateAbort>
where
    F: std::future::Future<Output = T>,
{
    ctx.run_cancellable(fut).await
}

/// Sole owner of Runtime Epoch member handles and whole-group fencing.
struct EpochMemberMonitor {
    mount_namespace: Option<Arc<OwnedFd>>,
    fence: mpsc::SyncSender<Option<EpochFault>>,
    member_failure: mpsc::Receiver<EpochFault>,
    worker: Option<JoinHandle<()>>,
    harness_tasks: Arc<Mutex<Option<HarnessTaskHandles>>>,
    inspection: Option<Arc<crate::live_inspection::InspectionState>>,
    member_failure_signal: MemberFailureSignal,
}

/// Child-handle aggregate whose normal drop always kills and reaps the group.
struct OwnedEpochChildren {
    children: Vec<Child>,
    private_namespaces: Option<PrivateNamespaceDescriptors>,
}

/// Retains the exact network and mount namespaces created by containerd.
struct PrivateNamespaceDescriptors {
    network: Arc<OwnedFd>,
    mount: Arc<OwnedFd>,
}

/// Opens a fixed virtual process entry relative to the retained incarnation, including its exe link.
fn open_process_entry(process: &File, entry: &std::ffi::CStr) -> Option<File> {
    // SAFETY: the directory remains owned, the entry is a fixed NUL-terminated name,
    // and a successful call transfers one new descriptor into File ownership.
    let fd = unsafe {
        libc::openat(
            process.as_raw_fd(),
            entry.as_ptr(),
            libc::O_RDONLY | libc::O_CLOEXEC,
        )
    };
    (fd >= 0).then(|| unsafe { File::from_raw_fd(fd) })
}

/// Reads only a bounded kernel cgroup membership projection, with no retained path text.
pub(crate) fn read_process_cgroup(process: &File) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    open_process_entry(process, c"cgroup")?
        .take(8193)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() <= 8192).then_some(bytes)
}

impl Drop for OwnedEpochChildren {
    /// Performs normal fail-stop teardown without creating invalidation evidence.
    fn drop(&mut self) {
        terminate_children(&mut self.children);
        self.private_namespaces.take();
    }
}

impl EpochMemberMonitor {
    /// Starts the one monitor that owns every member handle during long effects.
    #[cfg(test)]
    fn start(children: Vec<Child>) -> Self {
        Self::start_with_namespaces(
            children,
            None,
            PathBuf::from(REBUILD_FENCE_STARTED_PATH),
            None,
        )
    }

    /// Starts the monitor while retaining the proved private namespace descriptors.
    fn start_with_namespaces(
        children: Vec<Child>,
        private_namespaces: Option<PrivateNamespaceDescriptors>,
        fence_started_path: PathBuf,
        inspection: Option<Arc<crate::live_inspection::InspectionState>>,
    ) -> Self {
        let mount_namespace = private_namespaces
            .as_ref()
            .map(|namespaces| Arc::clone(&namespaces.mount));
        let (fence, fence_rx) = mpsc::sync_channel(1);
        let (failure_tx, member_failure) = mpsc::sync_channel(1);
        let harness_tasks = Arc::new(Mutex::new(None));
        let watched_tasks = Arc::clone(&harness_tasks);
        let observed_inspection = inspection.clone();
        let member_failure_signal = MemberFailureSignal::new();
        let worker_signal = member_failure_signal.clone();
        let worker = crate::attempt_runtime::spawn_epoch_thread("epoch-supervisor", move || {
            let mut children = OwnedEpochChildren {
                children,
                private_namespaces,
            };
            if let Some(fault) =
                Self::observe_members(&mut children.children, &fence_rx, &watched_tasks)
            {
                if let Some(inspection) = &observed_inspection {
                    inspection.close();
                }
                worker_signal.fail();
                fence_initiated(&mut children.children, &fault, &fence_started_path);
                let _ = failure_tx.send(fault);
            }
        })
        .expect("spawn epoch-supervisor thread");
        Self {
            mount_namespace,
            fence,
            member_failure,
            worker: Some(worker),
            harness_tasks,
            inspection,
            member_failure_signal,
        }
    }

    /// Runs the existing member observation loop independently of outer-session polling.
    ///
    /// The first watched-task failure wins over a child, and the first non-running
    /// child in start order wins over later children. A requested fence fault is
    /// returned unchanged.
    fn observe_members(
        children: &mut [Child],
        requests: &mpsc::Receiver<Option<EpochFault>>,
        harness_tasks: &Mutex<Option<HarnessTaskHandles>>,
    ) -> Option<EpochFault> {
        loop {
            if let Some(failure) = Self::watched_task_failure(harness_tasks) {
                failure.trace_failure();
                return Some(EpochFault::MemberExited(Some(failure)));
            }
            for (index, child) in children.iter_mut().enumerate() {
                if let Some(failure) = MemberFailure::from_child_wait(index, child.try_wait()) {
                    failure.trace_failure();
                    return Some(EpochFault::MemberExited(Some(failure)));
                }
            }
            match requests.recv_timeout(Duration::from_millis(50)) {
                Ok(Some(fault)) => return Some(fault),
                Ok(None) | Err(mpsc::RecvTimeoutError::Disconnected) => return None,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        }
    }

    /// Classifies a poisoned lock or the first finished watched task.
    ///
    /// Response is checked before route. An unwatched pair is not a failure.
    fn watched_task_failure(tasks: &Mutex<Option<HarnessTaskHandles>>) -> Option<MemberFailure> {
        match tasks.lock() {
            Err(_) => Some(MemberFailure::new(
                MemberFailureSubject::Unknown,
                MemberObservation::ProofUnavailable(MemberProofKind::LockFailure),
            )),
            Ok(tasks) => tasks.as_ref().and_then(finished_watched_task),
        }
    }

    /// Retains the exact response and route task proofs beside the existing child monitor.
    #[cfg(test)]
    fn watch_harness(&self, bootstrap: &WorkerBootstrapMonitor) -> Result<(), EpochFault> {
        let tasks = bootstrap
            .task_handles()
            .ok_or(EpochFault::IdentityMismatch)?;
        if let Some(failure) = finished_watched_task(&tasks) {
            return Err(EpochFault::MemberExited(Some(failure)));
        }
        match self.harness_tasks.lock() {
            Ok(mut slot) => {
                *slot = Some(tasks);
                Ok(())
            }
            Err(_) => Err(EpochFault::MemberExited(Some(MemberFailure::new(
                MemberFailureSubject::Unknown,
                MemberObservation::ProofUnavailable(MemberProofKind::LockFailure),
            )))),
        }
    }

    /// Establishes the explicit-close exemption before bridge ownership is removed.
    #[cfg(test)]
    fn begin_bridge_close(&self) -> Result<(), EpochFault> {
        let mut tasks = match self.harness_tasks.lock() {
            Ok(tasks) => tasks,
            Err(_) => {
                return Err(EpochFault::MemberExited(Some(MemberFailure::new(
                    MemberFailureSubject::Unknown,
                    MemberObservation::ProofUnavailable(MemberProofKind::LockFailure),
                ))));
            }
        };
        if tasks.is_none() {
            return Err(EpochFault::MemberExited(Some(MemberFailure::new(
                MemberFailureSubject::Unknown,
                MemberObservation::ProofUnavailable(MemberProofKind::TasksAbsent),
            ))));
        }
        if let Some(failure) = tasks.as_ref().and_then(finished_watched_task) {
            return Err(EpochFault::MemberExited(Some(failure)));
        }
        tasks.take();
        Ok(())
    }

    /// Waits asynchronously for the continuously observed member-failure event.
    async fn member_failure(&self) -> EpochFault {
        loop {
            match self.member_failure.try_recv() {
                Ok(fault) => return fault,
                Err(mpsc::TryRecvError::Disconnected) => {
                    return EpochFault::MemberExited(Some(MemberFailure::new(
                        MemberFailureSubject::Unknown,
                        MemberObservation::ProofUnavailable(MemberProofKind::MonitorDisconnected),
                    )));
                }
                Err(mpsc::TryRecvError::Empty) => sleep(Duration::from_millis(50)).await,
            }
        }
    }

    /// Non-blocking liveness check for pure in-memory coordinator critical sections (C6).
    /// Returns any monitor worker handle to join after releasing the coordinator lock.
    fn check_liveness_nonblocking(&mut self) -> Result<(), (EpochFault, Option<JoinHandle<()>>)> {
        let mut detached_worker = if self.member_failure_signal.is_failed() {
            self.worker.take()
        } else {
            None
        };
        let fault = match self.member_failure.try_recv() {
            Ok(fault) => Some(fault),
            Err(mpsc::TryRecvError::Disconnected) => {
                Some(EpochFault::MemberExited(Some(MemberFailure::new(
                    MemberFailureSubject::Unknown,
                    MemberObservation::ProofUnavailable(MemberProofKind::MonitorDisconnected),
                ))))
            }
            Err(mpsc::TryRecvError::Empty) => Self::watched_task_failure(&self.harness_tasks)
                .map(|failure| EpochFault::MemberExited(Some(failure))),
        };
        if let Some(fault) = fault {
            if let Some(worker) = self.request_fence_detached(fault.clone()) {
                detached_worker = Some(worker);
            }
            let reported = self.member_failure.try_recv().unwrap_or(fault);
            return Err((reported, detached_worker));
        }
        if let Some(worker) = detached_worker {
            return Err((EpochFault::MemberExited(None), Some(worker)));
        }
        Ok(())
    }

    /// Requests one export-before-fence without blocking inside the coordinator critical section (C6).
    fn request_fence_detached(&mut self, fault: EpochFault) -> Option<JoinHandle<()>> {
        if let Some(inspection) = &self.inspection {
            inspection.close();
        }
        let _ = self.fence.try_send(Some(fault));
        self.worker.take()
    }

    /// Joins the existing fence before a completed local effect can publish its result.
    fn check_liveness(&mut self) -> Result<(), EpochFault> {
        // The monitor publishes the fence before it can finish cleanup and send the fault.
        if self.member_failure_signal.is_failed()
            && let Some(worker) = self.worker.take()
        {
            let _ = worker.join();
        }
        let fault = match self.member_failure.try_recv() {
            Ok(fault) => Some(fault),
            Err(mpsc::TryRecvError::Disconnected) => {
                Some(EpochFault::MemberExited(Some(MemberFailure::new(
                    MemberFailureSubject::Unknown,
                    MemberObservation::ProofUnavailable(MemberProofKind::MonitorDisconnected),
                ))))
            }
            Err(mpsc::TryRecvError::Empty) => Self::watched_task_failure(&self.harness_tasks)
                .map(|failure| EpochFault::MemberExited(Some(failure))),
        };
        if let Some(fault) = fault {
            self.fence(fault.clone());
            return Err(self.member_failure.try_recv().unwrap_or(fault));
        }
        Ok(())
    }

    /// Requests one export-before-fence and waits for complete sibling reap.
    fn fence(&mut self, fault: EpochFault) {
        if let Some(inspection) = &self.inspection {
            inspection.close();
        }
        let _ = self.fence.send(Some(fault));
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }

    /// Requests the existing partial-start invalidation path before readiness.
    fn invalidate_startup(&mut self) {
        self.fence(EpochFault::PartialStart);
    }

    /// Fences an already-ready epoch after a terminal session failure; the fence logs the reason.
    ///
    /// The request itself carries no member, containment, or operation outcome.
    fn fence_terminal_session(&mut self) {
        self.fence(EpochFault::TerminalSession);
    }

    /// Stops and joins every epoch member before host-side attachments are released.
    fn stop(&mut self) {
        if let Some(inspection) = &self.inspection {
            inspection.close();
        }
        if self.worker.is_some() {
            let _ = self.fence.send(None);
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

impl Drop for EpochMemberMonitor {
    /// Performs normal whole-group termination exactly once.
    fn drop(&mut self) {
        if let Some(inspection) = &self.inspection {
            inspection.close();
        }
        if self.worker.is_some() {
            let _ = self.fence.send(None);
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

/// Bounds Gateway initialization and health without changing its failure category.
async fn await_gateway_health(
    startup_deadline: tokio::time::Instant,
    health: impl std::future::Future<Output = Result<(), EpochFault>>,
) -> Result<(), EpochFault> {
    crate::exec_ctx::ExecDeadline::from_std_deadline(startup_deadline.into_std())
        .run_cancellable(health)
        .await
        .unwrap_or(Err(EpochFault::PartialStart))
}

/// After the process-start predecessor fence, prove the successor empty before any work.
fn observe_fresh_writer_renewal(
    runtime: &Handle,
    client: &NanoHostOpenShellClient,
    docker: &DockerImageBackend,
    startup_deadline: tokio::time::Instant,
) -> Result<WriterAbsenceProof<'static>, EpochFault> {
    tokio::task::block_in_place(|| {
        runtime.block_on(await_gateway_health(startup_deadline, async {
            if !client.report_inventory().await?.observed.is_empty() {
                return Err(EpochFault::PartialStart);
            }
            Ok(())
        }))?;
        let left = startup_deadline.saturating_duration_since(tokio::time::Instant::now());
        docker.prove_empty_containers(Instant::now() + left.min(Duration::from_secs(2)))?;
        Ok(WriterAbsenceProof(None))
    })
}

/// Existing lifecycle state with optional delete-only, host-observed diagnostics.
#[cfg(test)]
pub struct LifecycleEffectOutput {
    /// Unchanged lifecycle result state.
    pub state: String,
    /// Available exact-container observations, never lifecycle authority.
    pub resource_summary: Option<serde_json::Value>,
}

/// Finishes or abandons collection before the SDK can remove its observation source.
///
/// Collection consumes at most one second of the existing operation deadline. Its
/// future and kill-on-drop child are dropped before deletion starts, including on
/// timeout. This uses the current coordinator allowance, not C1 parent carriage.
#[cfg(test)]
async fn sandbox_delete_with_observation(
    deletion: impl std::future::Future<Output = Result<LifecycleEffectResult, EpochFault>>,
    observation: impl std::future::Future<Output = Option<serde_json::Value>>,
    operation_deadline: tokio::time::Instant,
) -> (
    Result<LifecycleEffectResult, EpochFault>,
    Option<serde_json::Value>,
) {
    let summary = observe_sandbox_before_stop(observation, operation_deadline).await;
    (deletion.await, summary)
}

async fn observe_sandbox_before_stop(
    observation: impl std::future::Future<Output = Option<serde_json::Value>>,
    operation_deadline: tokio::time::Instant,
) -> Option<serde_json::Value> {
    let now = tokio::time::Instant::now();
    if now < operation_deadline {
        let collection_deadline = operation_deadline.min(now + Duration::from_secs(1));
        crate::exec_ctx::ExecDeadline::from_std_deadline(collection_deadline.into_std())
            .run_cancellable(observation)
            .await
            .ok()
            .flatten()
    } else {
        drop(observation);
        None
    }
}

impl EpochCoordinator {
    /// Creates restrictive fresh directories and starts every member in order.
    ///
    /// # Errors
    ///
    /// Returns [`EpochFault::PartialStart`] after stopping every child already
    /// started when setup or member start fails.
    pub fn start(
        plan: &EpochPlan,
        mut client: NanoHostOpenShellClient,
        image_store: &mut Option<ImageStore>,
        image_backend: &mut Option<DockerImageBackend>,
        persistent_volumes: &mut Option<PersistentVolumeStore>,
        startup_deadline: tokio::time::Instant,
    ) -> Result<Self, EpochFault> {
        let mut startup = crate::telemetry::Observation::start(
            "nanohost.epoch.start",
            &Context::new(),
            Vec::new(),
            None,
        );
        let _active = startup.context().attach();
        let physical_epoch = physical_epoch_for_plan(plan);
        let image_store = image_store.take().ok_or(EpochFault::PartialStart)?;
        let image_backend = image_backend.take().ok_or(EpochFault::PartialStart)?;
        let persistent_volumes = persistent_volumes.take().ok_or(EpochFault::PartialStart)?;
        let mut children = Vec::with_capacity(plan.members().len());
        let runtime = {
            let fence_failed_startup = |fault: EpochFault, children: &mut [Child]| {
                fence_initiated(children, &fault, Path::new(REBUILD_FENCE_STARTED_PATH));
            };
            if create_private_dir(plan.epoch_root()).is_err() {
                fence_failed_startup(EpochFault::PartialStart, &mut children);
                return Err(EpochFault::PartialStart);
            }
            if create_private_dir(plan.run_root()).is_err() {
                fence_failed_startup(EpochFault::PartialStart, &mut children);
                return Err(EpochFault::PartialStart);
            }
            let resolver_target = match fs::canonicalize("/etc/resolv.conf") {
                Ok(path) if path.is_file() => path,
                _ => {
                    fence_failed_startup(EpochFault::PartialStart, &mut children);
                    return Err(EpochFault::PartialStart);
                }
            };
            if !generate_gateway_auth(plan)
                || write_private_file(&plan.gateway_config_path, plan.gateway_config_contents())
                    .is_err()
                || write_private_file(plan.resolver_path(), plan.resolver_contents()).is_err()
            {
                fence_failed_startup(EpochFault::PartialStart, &mut children);
                return Err(EpochFault::PartialStart);
            }

            let runtime = Handle::current();

            if spawn_member(
                &mut children,
                &plan.members()[0],
                None,
                Some((plan.resolver_path(), &resolver_target)),
            )
            .is_err()
            {
                fence_failed_startup(EpochFault::PartialStart, &mut children);
                return Err(EpochFault::PartialStart);
            }
            let private_namespaces = match children
                .last_mut()
                .ok_or(EpochFault::PartialStart)
                .and_then(|child| {
                    retain_private_namespaces(child).map_err(|_| EpochFault::PartialStart)
                }) {
                Ok(descriptor) => descriptor,
                Err(fault) => {
                    fence_failed_startup(fault.clone(), &mut children);
                    return Err(fault);
                }
            };
            let containerd_ready = children
                .last_mut()
                .is_some_and(|child| wait_for_socket(child, plan.containerd_socket()));
            if !containerd_ready {
                fence_failed_startup(EpochFault::PartialStart, &mut children);
                return Err(EpochFault::PartialStart);
            }

            let slirp_ready = match spawn_member(
                &mut children,
                &plan.members()[1],
                Some(&private_namespaces),
                None,
            ) {
                Ok(Some(ready_reader)) => children.last_mut().is_some_and(|child| {
                    wait_for_slirp_ready(
                        child,
                        ready_reader,
                        Arc::clone(&private_namespaces.network),
                    )
                }),
                Ok(None) | Err(_) => false,
            };
            let containerd_running = children
                .first_mut()
                .is_some_and(|child| matches!(child.try_wait(), Ok(None)));
            if !slirp_ready || !containerd_running {
                fence_failed_startup(EpochFault::PartialStart, &mut children);
                return Err(EpochFault::PartialStart);
            }

            if spawn_member(
                &mut children,
                &plan.members()[2],
                Some(&private_namespaces),
                None,
            )
            .is_err()
            {
                fence_failed_startup(EpochFault::PartialStart, &mut children);
                return Err(EpochFault::PartialStart);
            }
            let dockerd_ready = children.last_mut().is_some_and(|child| {
                wait_for_member_namespaces(child, &private_namespaces)
                    && wait_for_socket(child, plan.docker_socket())
            });
            let containerd_running = children
                .first_mut()
                .is_some_and(|child| matches!(child.try_wait(), Ok(None)));
            if !dockerd_ready || !containerd_running {
                fence_failed_startup(EpochFault::PartialStart, &mut children);
                return Err(EpochFault::PartialStart);
            }
            let source_projection = match crate::sandbox_stop::SourceProjection::start(
                Arc::clone(&private_namespaces.mount),
                plan.run_root().join("sources"),
            ) {
                Ok(projection) => projection,
                Err(_) => {
                    fence_failed_startup(EpochFault::PartialStart, &mut children);
                    return Err(EpochFault::PartialStart);
                }
            };
            let docker_ingress = match crate::docker_ingress::DockerIngress::start(
                &plan.run_root().join("gateway-docker.sock"),
                plan.docker_socket(),
            ) {
                Ok(ingress) => ingress,
                Err(_) => {
                    fence_failed_startup(EpochFault::PartialStart, &mut children);
                    return Err(EpochFault::PartialStart);
                }
            };

            if spawn_member(
                &mut children,
                &plan.members()[3],
                Some(&private_namespaces),
                None,
            )
            .is_err()
                || !children
                    .last_mut()
                    .is_some_and(|child| wait_for_member_namespaces(child, &private_namespaces))
                || !children
                    .first_mut()
                    .is_some_and(|child| matches!(child.try_wait(), Ok(None)))
            {
                fence_failed_startup(EpochFault::PartialStart, &mut children);
                return Err(EpochFault::PartialStart);
            }
            if client
                .bind_network_namespace(Arc::clone(&private_namespaces.network))
                .is_err()
            {
                fence_failed_startup(EpochFault::PartialStart, &mut children);
                return Err(EpochFault::PartialStart);
            }

            let health = tokio::task::block_in_place(|| {
                runtime.block_on(async {
                    await_gateway_health(startup_deadline, async {
                        loop {
                            let readiness = match client.connect().await {
                                Ok(()) => client.health().await,
                                Err(fault) => Err(fault),
                            };
                            match readiness {
                                Ok(()) => break Ok(()),
                                Err(EpochFault::IdentityMismatch) => {
                                    break Err(EpochFault::IdentityMismatch);
                                }
                                Err(EpochFault::PartialStart | EpochFault::MemberExited(_)) => {
                                    sleep(Duration::from_millis(50)).await;
                                }
                                Err(fault) => break Err(fault),
                            }
                        }
                    })
                    .await
                })
            });
            let members_running = children
                .iter_mut()
                .all(|child| matches!(child.try_wait(), Ok(None)));
            if health.is_err() || !members_running || docker_ingress.finish_startup().is_err() {
                let fault = health.err().unwrap_or(EpochFault::PartialStart);
                fence_failed_startup(fault.clone(), &mut children);
                return Err(fault);
            }
            (
                runtime,
                private_namespaces,
                docker_ingress,
                source_projection,
            )
        };

        let (runtime, private_namespaces, docker_ingress, source_projection) = runtime;
        let renewed_writer_proof =
            match observe_fresh_writer_renewal(&runtime, &client, &image_backend, startup_deadline)
            {
                Ok(proof) => proof,
                Err(_) => {
                    fence_initiated(
                        &mut children,
                        &EpochFault::PartialStart,
                        Path::new(REBUILD_FENCE_STARTED_PATH),
                    );
                    return Err(EpochFault::PartialStart);
                }
            };
        // The handle comes from the owned Gateway child after its health proof.
        let inspection = children.last().and_then(|gateway| {
            crate::live_inspection::InspectionState::new(physical_epoch.clone(), gateway.id()).ok()
        });
        let inspection_server = inspection.as_ref().and_then(|state| {
            crate::live_inspection::InspectionServer::start(Arc::clone(state)).ok()
        });

        let startup_context = startup.context().span().span_context().clone();
        // Local Gateway health ends startup; later Core acknowledgement owns readiness.
        startup.finish(true);
        Ok(Self {
            monitor: EpochMemberMonitor::start_with_namespaces(
                children,
                Some(private_namespaces),
                PathBuf::from(REBUILD_FENCE_STARTED_PATH),
                inspection,
            ),
            inspection_server,
            runtime,
            client,
            image_store,
            image_backend,
            persistent_volumes,
            renewed_writer_proof: Some(renewed_writer_proof),
            #[cfg(test)]
            credential_carrier: None,
            #[cfg(test)]
            static_provider_bindings: Vec::new(),
            physical_epoch,
            startup_context,
            run_root: plan.run_root().to_path_buf(),
            epoch_root: plan.epoch_root().to_path_buf(),
            file_staging_root: plan.epoch_root().join("file-transfer"),
            #[cfg(test)]
            bridge: None,
            route_projection: OuterRouteProjection::new(),
            #[cfg(test)]
            current_sandbox: None,
            live_sandboxes: BTreeMap::new(),
            host_sequence: 0,
            docker_ingress: Some(docker_ingress),
            source_projection: Some(source_projection),
            #[cfg(test)]
            fixture_incarnation_bindings: EpochIncarnationBindings::default(),
            #[cfg(test)]
            fixture_stop_cgroup_root: None,
            #[cfg(test)]
            fixture_stop_daemon: None,
            #[cfg(test)]
            worker_bootstrap_monitor: None,
            #[cfg(test)]
            collection_scan_root: PathBuf::from(crate::workspace_collect::WORKSPACE_SCAN_ROOT),
            #[cfg(test)]
            collection_test_sandbox: None,
            #[cfg(test)]
            fixture_settle_named_sandbox: false,
            #[cfg(test)]
            fixture_storage_failure: None,
            #[cfg(test)]
            fixture_storage_layout: None,
        })
    }

    /// Configures physical Sandbox slot capacity for multi-Sandbox hosting on this Epoch (r15, A2).
    pub(crate) fn set_max_slots(&mut self, slots: usize) {
        if let Some(bindings) = self.incarnation_bindings_mut() {
            bindings.max_slots = slots.max(1);
        }
    }

    /// Test-only readiness entry matching legacy witness fixtures while running all I/O off-lock (C7, A11).
    #[cfg(test)]
    pub(crate) async fn capture_readiness_inventory(
        coordinator: &tokio::sync::Mutex<Self>,
        receipt_store: &tokio::sync::Mutex<crate::receipt_store::ReceiptStore>,
    ) -> Result<(), &'static str> {
        let docker_socket = {
            let coord_guard = coordinator.lock().await;
            if coord_guard.docker_ingress.is_none() || coord_guard.fixture_stop_daemon.is_some() {
                return Ok(());
            }
            coord_guard.image_backend.docker_socket().to_path_buf()
        };
        {
            let store_guard = receipt_store.lock().await;
            store_guard
                .check_identity()
                .map_err(|_| "Sandbox readiness receipt store unavailable")?;
        }
        let _containers =
            crate::sandbox_stop::observe_readiness_containers(&docker_socket).await?;
        let has_projection = {
            let coord_guard = coordinator.lock().await;
            coord_guard.source_projection.is_some()
        };
        if !has_projection {
            return Err("Sandbox readiness mount owner unavailable");
        }
        Err("Sandbox readiness mount owner unavailable")
    }
}

/// Snapshot inputs captured purely in memory before off-loop readiness observation (O1, D11).
pub(crate) struct ReadinessCheckInput {
    docker_socket: PathBuf,
    slot_count: usize,
    known: BTreeMap<String, (SandboxIncarnation, Option<crate::credential_carrier::CredentialMountView>)>,
    projection: crate::sandbox_stop::SourceProjection,
    persistent_volumes: PersistentVolumeStore,
}

/// Verified off-loop readiness result ready for pure in-memory commit on the owner loop (O1).
pub(crate) struct ReadinessCheckOutput {
    slot_count: usize,
    live_mounts: BTreeSet<String>,
    confirmed_ids: Vec<String>,
    has_containers_or_mounts: bool,
}

/// Immutable per-Epoch backend handles cloned into all L4a/L4b workers (zero shared mutexes, D2).
#[derive(Clone)]
pub(crate) struct WorkerEnv {
    pub physical_epoch: String,
    pub client: NanoHostOpenShellClient,
    pub image_store: ImageStore,
    pub image_backend: Arc<DockerImageBackend>,
    pub persistent_volumes: PersistentVolumeStore,
    pub docker_socket: PathBuf,
    pub epoch_root: PathBuf,
    pub run_root: PathBuf,
    pub file_staging_root: PathBuf,
    pub collection_scan_root: PathBuf,
    pub startup_context: opentelemetry::trace::SpanContext,
}

impl EpochCoordinator {
    /// Captures immutable per-Epoch worker handles for Image, Storage, and Transfer workers (D2).
    pub(crate) fn worker_env(&self) -> WorkerEnv {
        WorkerEnv {
            physical_epoch: self.physical_epoch.clone(),
            client: self.client.clone(),
            image_store: self.image_store.clone(),
            image_backend: Arc::new(self.image_backend.clone()),
            persistent_volumes: self.persistent_volumes.clone(),
            docker_socket: self.image_backend.docker_socket().to_path_buf(),
            epoch_root: self.epoch_root.clone(),
            run_root: self.run_root.clone(),
            file_staging_root: self.file_staging_root.clone(),
            collection_scan_root: self.collection_scan_root().to_path_buf(),
            startup_context: self.startup_context.clone(),
        }
    }

    /// Builds immutable per-Epoch worker handles for `sandbox_worker` (zero shared mutexes, zero `EpochCoordinator` ref).
    #[allow(dead_code)]
    pub(crate) fn sandbox_worker_deps(
        &self,
        receipts: crate::receipt_store::SharedReceiptStore,
        owner: crate::sandbox_worker::OwnerControlBridge,
    ) -> crate::sandbox_worker::SandboxWorkerDeps {
        crate::sandbox_worker::SandboxWorkerDeps {
            physical_epoch: self.physical_epoch.clone(),
            client: self.client.clone(),
            persistent_volumes: self.persistent_volumes.clone(),
            docker_socket: self.image_backend.docker_socket().to_path_buf(),
            run_root: self.run_root.clone(),
            mount_namespace: self.monitor.mount_namespace.clone(),
            docker_ingress: self
                .docker_ingress
                .as_ref()
                .map(crate::docker_ingress::DockerIngress::handle),
            source_projection: self.source_projection.clone(),
            route_projection: self.route_projection.clone(),
            receipts,
            owner,
            startup_context: self.startup_context.clone(),
            #[cfg(test)]
            fixture_stop_cgroup_root: self.fixture_stop_cgroup_root.clone(),
            #[cfg(test)]
            fixture_storage_layout: self.fixture_storage_layout.clone(),
            #[cfg(test)]
            fixture_storage_failure: self.fixture_storage_failure,
            #[cfg(test)]
            has_s0_docker: self.docker_ingress.is_some() && self.fixture_stop_daemon.is_none(),
        }
    }

    /// Captures pure in-memory inputs for readiness census; returns `Ok(None)` for test fixtures
    /// without a real Docker ingress mount owner (O1).
    pub(crate) fn prepare_readiness_check(&self) -> Result<Option<ReadinessCheckInput>, &'static str> {
        #[cfg(test)]
        if self.docker_ingress.is_none() || self.fixture_stop_daemon.is_some() {
            return Ok(None);
        }
        let docker_socket = self.image_backend.docker_socket().to_path_buf();
        let bindings = self
            .incarnation_bindings()
            .ok_or("Sandbox readiness ledger unavailable")?;
        let slot_count = bindings.max_slots.max(1);
        let known: BTreeMap<
            String,
            (
                SandboxIncarnation,
                Option<crate::credential_carrier::CredentialMountView>,
            ),
        > = bindings
            .admitted_slots
            .values()
            .map(|entry| {
                let credential_view = self
                    .live_sandboxes
                    .get(&entry.id)
                    .and_then(|resources| resources.credential_view.clone());
                crate::openshell_address::sandbox_name(&entry.id)
                    .map(|name| (name, (entry.clone(), credential_view)))
                    .map_err(|_| "Sandbox readiness ledger identity invalid")
            })
            .collect::<Result<_, _>>()?;
        let projection = self
            .source_projection
            .clone()
            .ok_or("Sandbox readiness mount owner unavailable")?;
        let persistent_volumes = self.persistent_volumes.clone();
        Ok(Some(ReadinessCheckInput {
            docker_socket,
            slot_count,
            known,
            projection,
            persistent_volumes,
        }))
    }

    /// Captures pure in-memory readiness inputs from `HostControl` plus the Epoch's mount owner (O1, D1).
    pub(crate) fn prepare_readiness_check_with_control(
        &self,
        control: &crate::host_control::HostControl,
    ) -> Result<Option<ReadinessCheckInput>, &'static str> {
        let Some(mut input) = self.prepare_readiness_check()? else {
            return Ok(None);
        };
        for snap in control.readiness_known_sandboxes() {
            if input.known.contains_key(&snap.sandbox_name) {
                continue;
            }
            let inc = SandboxIncarnation {
                object_id: snap.object_id,
                id: snap.incarnation_id,
                original_request: snap.original_request,
                attempt: String::new(),
                storage: crate::persistent_volume::StorageAttachmentRequest {
                    storage_ref: snap.storage.storage_ref,
                    scope_digest: snap.storage.scope_digest,
                    attachment_generation: snap.storage.attachment_generation,
                    layout_digest: snap.storage.layout_digest,
                    targets: Vec::new(),
                },
                native_id: snap.native_id,
                stop_deadline: snap.stop_in_progress.then(Instant::now),
                owner_exec_id: None,
                transfer_exec_id: None,
            };
            input
                .known
                .insert(snap.sandbox_name, (inc, snap.credential_view));
        }
        Ok(Some(input))
    }

    /// Runs off-loop readiness checks against `SharedReceiptStore` without `ReceiptWriterHandle` (O1, D6).
    pub(crate) async fn execute_readiness_check_shared(
        input: ReadinessCheckInput,
        receipts: crate::receipt_store::SharedReceiptStore,
    ) -> Result<ReadinessCheckOutput, (&'static str, Vec<(String, String)>)> {
        let receipts_id = receipts.clone();
        crate::attempt_runtime::spawn_epoch_blocking("readiness-receipt-identity", move || {
            receipts_id.check_identity()
        })
        .await
        .map_err(|_| ("Sandbox readiness receipt store unavailable", Vec::new()))?
        .map_err(|_| ("Sandbox readiness receipt store unavailable", Vec::new()))?;
        let containers = crate::sandbox_stop::observe_readiness_containers(&input.docker_socket)
            .await
            .map_err(|reason| (reason, Vec::new()))?;
        let slot_count = input.slot_count;
        let known = input.known;
        let projection = input.projection;
        let persistent_volumes = input.persistent_volumes;
        let computed = crate::attempt_runtime::spawn_epoch_blocking("readiness-probe", move || {
            let (root, mounted) = projection
                .readiness_mounts()
                .map_err(|reason| (reason, Vec::new()))?;
            if mounted.iter().any(|path| {
                path.strip_prefix(&root)
                    .ok()
                    .and_then(|relative| relative.components().next())
                    .and_then(|name| name.as_os_str().to_str())
                    .is_none_or(|name| !known.contains_key(name))
            }) {
                return Err(("Sandbox readiness cannot attribute a mounted source", Vec::new()));
            }
            let untracked: Vec<(String, String)> = containers
                .iter()
                .filter(|item| !known.contains_key(&item.name))
                .map(|item| (item.name.clone(), item.native_id.clone()))
                .collect();
            if !untracked.is_empty() {
                return Err(("Sandbox readiness cannot attribute a container", untracked));
            }
            let mut workloads = BTreeMap::new();
            let mut suspect = BTreeSet::new();
            for item in &containers {
                let (entry, _) = known
                    .get(&item.name)
                    .ok_or(("Sandbox readiness cannot attribute a container", Vec::new()))?;
                if entry.native_id.as_deref() != Some(item.native_id.as_str()) {
                    suspect.insert(&entry.id);
                    continue;
                }
                let home = root.join(&item.name);
                let mounts = item
                    .mounts
                    .as_array()
                    .ok_or(("Sandbox readiness mount inventory invalid", Vec::new()))?;
                if mounts.iter().any(|row| {
                    row["Source"].as_str().is_none_or(|source| {
                        let path = Path::new(source);
                        path.starts_with(&root) && !path.starts_with(&home)
                    })
                }) {
                    return Err((
                        "Sandbox readiness mount source has no original owner",
                        Vec::new(),
                    ));
                }
                if item.workload && workloads.insert(&entry.id, item).is_some() {
                    suspect.insert(&entry.id);
                }
            }
            let mut candidates = Vec::new();
            let mut live_mounts = BTreeSet::new();
            for (name, (entry, credential_view)) in &known {
                if suspect.contains(&entry.id) {
                    continue;
                }
                let Some(item) = workloads.get(&entry.id) else {
                    continue;
                };
                let home = root.join(name);
                let rows = item
                    .mounts
                    .as_array()
                    .ok_or(("Sandbox readiness mount inventory invalid", Vec::new()))?;
                let volume = persistent_volumes.inspect(
                    &entry.storage.storage_ref,
                    entry.storage.attachment_generation,
                );
                let ledger_matches = volume["state"] == "attached"
                    && volume["attachment"]["sandboxId"].as_str() == Some(name.as_str())
                    && volume["scopeDigest"].as_str() == Some(entry.storage.scope_digest.as_str())
                    && volume["layoutDigest"].as_str() == Some(entry.storage.layout_digest.as_str());
                let mut volumes = 0;
                for (index, target) in entry.storage.targets.iter().enumerate() {
                    let source = home.join(index.to_string());
                    let retained = volume["targets"].as_array().is_some_and(|targets| {
                        targets.iter().any(|row| {
                            row["target"].as_str() == Some(target.target.as_str())
                                && row["volumeRef"].as_str() == Some(target.volume_ref.as_str())
                                && row["initialized"] == true
                        })
                    });
                    if retained
                        && mounted.contains(&source)
                        && rows
                            .iter()
                            .filter(|row| {
                                row["Destination"].as_str() == Some(target.target.as_str())
                                    && row["Type"] == "bind"
                                    && row["RW"] == true
                                    && row["Source"].as_str().map(Path::new)
                                        == Some(source.as_path())
                            })
                            .count()
                            == 1
                    {
                        volumes += 1;
                    }
                }
                if ledger_matches && volumes > 0 {
                    live_mounts.insert(entry.storage.storage_ref.clone());
                }
                let (carrier_mounts_len, carrier_mounts_ok) = match credential_view {
                    Some(view) => (view.len(), view.verify_mounts(&item.mounts).is_ok()),
                    None => (0, true),
                };
                let expected_mounts = entry.storage.targets.len() + carrier_mounts_len;
                let reported_mounts = rows
                    .iter()
                    .filter_map(|row| row["Source"].as_str())
                    .map(Path::new)
                    .filter(|source| source.starts_with(&home))
                    .collect::<BTreeSet<_>>();
                let actual_mounts = mounted
                    .iter()
                    .filter(|source| source.starts_with(&home))
                    .map(PathBuf::as_path)
                    .collect::<BTreeSet<_>>();
                if item.ready
                    && ledger_matches
                    && entry.stop_deadline.is_none()
                    && volumes == entry.storage.targets.len()
                    && actual_mounts.len() == expected_mounts
                    && actual_mounts == reported_mounts
                    && carrier_mounts_ok
                {
                    candidates.push(crate::receipt_store::LiveCreateCandidate {
                        id: entry.id.clone(),
                        original_request: entry.original_request.clone(),
                        attempt: entry.attempt.clone(),
                        storage: entry.storage.clone(),
                    });
                }
            }
            Ok((
                live_mounts,
                candidates,
                !containers.is_empty() || !mounted.is_empty(),
            ))
        })
        .await
        .map_err(|_| ("Sandbox readiness mount owner unavailable", Vec::new()))??;
        let (live_mounts, candidates, has_containers_or_mounts) = computed;
        let confirmed_ids: Vec<String> = if candidates.is_empty() {
            Vec::new()
        } else {
            let receipts_confirm = receipts.clone();
            crate::attempt_runtime::spawn_epoch_blocking("readiness-confirm-creates", move || {
                receipts_confirm.confirm_live_creates(&candidates)
            })
            .await
            .map_err(|_| ("Sandbox readiness receipt store unavailable", Vec::new()))?
            .map_err(|_| ("Sandbox readiness receipt store unavailable", Vec::new()))?
        };
        Ok(ReadinessCheckOutput {
            slot_count,
            live_mounts,
            confirmed_ids,
            has_containers_or_mounts,
        })
    }

    /// Runs all readiness receipt, container, and mount checks completely off-lock so the owner
    /// loop can await this future inside `tokio::select!` without suspending ticks or exits (O1).
    /// On untracked labeled containers, returns `(reason, untracked)` so `HostControl` emits T25 (D11).
    pub(crate) async fn execute_readiness_check_off_loop(
        input: ReadinessCheckInput,
        receipt_writer: crate::receipt_store::ReceiptWriterHandle,
    ) -> Result<ReadinessCheckOutput, (&'static str, Vec<(String, String)>)> {
        receipt_writer
            .check_identity()
            .await
            .map_err(|_| ("Sandbox readiness receipt store unavailable", Vec::new()))?;
        let containers = crate::sandbox_stop::observe_readiness_containers(&input.docker_socket)
            .await
            .map_err(|reason| (reason, Vec::new()))?;
        let slot_count = input.slot_count;
        let known = input.known;
        let projection = input.projection;
        let persistent_volumes = input.persistent_volumes;
        let computed = crate::attempt_runtime::spawn_epoch_blocking("readiness-probe", move || {
            let (root, mounted) = projection
                .readiness_mounts()
                .map_err(|reason| (reason, Vec::new()))?;
            if mounted.iter().any(|path| {
                path.strip_prefix(&root)
                    .ok()
                    .and_then(|relative| relative.components().next())
                    .and_then(|name| name.as_os_str().to_str())
                    .is_none_or(|name| !known.contains_key(name))
            }) {
                return Err(("Sandbox readiness cannot attribute a mounted source", Vec::new()));
            }
            let untracked: Vec<(String, String)> = containers
                .iter()
                .filter(|item| !known.contains_key(&item.name))
                .map(|item| (item.name.clone(), item.native_id.clone()))
                .collect();
            if !untracked.is_empty() {
                return Err(("Sandbox readiness cannot attribute a container", untracked));
            }
            let mut workloads = BTreeMap::new();
            let mut suspect = BTreeSet::new();
            for item in &containers {
                let (entry, _) = known
                    .get(&item.name)
                    .ok_or(("Sandbox readiness cannot attribute a container", Vec::new()))?;
                if entry.native_id.as_deref() != Some(item.native_id.as_str()) {
                    suspect.insert(&entry.id);
                    continue;
                }
                let home = root.join(&item.name);
                let mounts = item
                    .mounts
                    .as_array()
                    .ok_or(("Sandbox readiness mount inventory invalid", Vec::new()))?;
                if mounts.iter().any(|row| {
                    row["Source"].as_str().is_none_or(|source| {
                        let path = Path::new(source);
                        path.starts_with(&root) && !path.starts_with(&home)
                    })
                }) {
                    return Err((
                        "Sandbox readiness mount source has no original owner",
                        Vec::new(),
                    ));
                }
                if item.workload && workloads.insert(&entry.id, item).is_some() {
                    suspect.insert(&entry.id);
                }
            }
            let mut candidates = Vec::new();
            let mut live_mounts = BTreeSet::new();
            for (name, (entry, credential_view)) in &known {
                if suspect.contains(&entry.id) {
                    continue;
                }
                let Some(item) = workloads.get(&entry.id) else {
                    continue;
                };
                let home = root.join(name);
                let rows = item
                    .mounts
                    .as_array()
                    .ok_or(("Sandbox readiness mount inventory invalid", Vec::new()))?;
                let volume = persistent_volumes.inspect(
                    &entry.storage.storage_ref,
                    entry.storage.attachment_generation,
                );
                let ledger_matches = volume["state"] == "attached"
                    && volume["attachment"]["sandboxId"].as_str() == Some(name.as_str())
                    && volume["scopeDigest"].as_str() == Some(entry.storage.scope_digest.as_str())
                    && volume["layoutDigest"].as_str() == Some(entry.storage.layout_digest.as_str());
                let mut volumes = 0;
                for (index, target) in entry.storage.targets.iter().enumerate() {
                    let source = home.join(index.to_string());
                    let retained = volume["targets"].as_array().is_some_and(|targets| {
                        targets.iter().any(|row| {
                            row["target"].as_str() == Some(target.target.as_str())
                                && row["volumeRef"].as_str() == Some(target.volume_ref.as_str())
                                && row["initialized"] == true
                        })
                    });
                    if retained
                        && mounted.contains(&source)
                        && rows
                            .iter()
                            .filter(|row| {
                                row["Destination"].as_str() == Some(target.target.as_str())
                                    && row["Type"] == "bind"
                                    && row["RW"] == true
                                    && row["Source"].as_str().map(Path::new)
                                        == Some(source.as_path())
                            })
                            .count()
                            == 1
                    {
                        volumes += 1;
                    }
                }
                if ledger_matches && volumes > 0 {
                    live_mounts.insert(entry.storage.storage_ref.clone());
                }
                let (carrier_mounts_len, carrier_mounts_ok) = match credential_view {
                    Some(view) => (view.len(), view.verify_mounts(&item.mounts).is_ok()),
                    None => (0, true),
                };
                let expected_mounts = entry.storage.targets.len() + carrier_mounts_len;
                let reported_mounts = rows
                    .iter()
                    .filter_map(|row| row["Source"].as_str())
                    .map(Path::new)
                    .filter(|source| source.starts_with(&home))
                    .collect::<BTreeSet<_>>();
                let actual_mounts = mounted
                    .iter()
                    .filter(|source| source.starts_with(&home))
                    .map(PathBuf::as_path)
                    .collect::<BTreeSet<_>>();
                // Omit an unverified survivor, not its reservation. Core quarantines the original.
                if item.ready
                    && ledger_matches
                    && entry.stop_deadline.is_none()
                    && volumes == entry.storage.targets.len()
                    && actual_mounts.len() == expected_mounts
                    && actual_mounts == reported_mounts
                    && carrier_mounts_ok
                {
                    candidates.push(crate::receipt_store::LiveCreateCandidate {
                        id: entry.id.clone(),
                        original_request: entry.original_request.clone(),
                        attempt: entry.attempt.clone(),
                        storage: entry.storage.clone(),
                    });
                }
            }
            Ok((
                live_mounts,
                candidates,
                !containers.is_empty() || !mounted.is_empty(),
            ))
        })
        .await
        .map_err(|_| ("Sandbox readiness mount owner unavailable", Vec::new()))??;
        let (live_mounts, candidates, has_containers_or_mounts) = computed;
        let confirmed_ids: Vec<String> = if candidates.is_empty() {
            Vec::new()
        } else {
            receipt_writer
                .confirm_live_creates(candidates)
                .await
                .map_err(|reason| (reason, Vec::new()))?
        };
        Ok(ReadinessCheckOutput {
            slot_count,
            live_mounts,
            confirmed_ids,
            has_containers_or_mounts,
        })
    }

    /// Commits a verified off-loop readiness snapshot purely in memory on the owner loop (O1).
    pub(crate) fn commit_readiness_check(
        &mut self,
        output: ReadinessCheckOutput,
    ) -> Result<(), &'static str> {
        let bindings = self
            .incarnation_bindings()
            .ok_or("Sandbox readiness ledger unavailable")?;
        let live_sandboxes: Vec<String> = output
            .confirmed_ids
            .into_iter()
            .filter(|id| {
                bindings
                    .admitted_slots
                    .values()
                    .any(|entry| entry.id == *id && entry.stop_deadline.is_none())
            })
            .collect();
        if live_sandboxes.is_empty()
            && output.live_mounts.is_empty()
            && output.has_containers_or_mounts
        {
            return Err("Sandbox readiness cannot prove an empty Epoch");
        }
        self.host_sequence = self
            .host_sequence
            .checked_add(1)
            .filter(|sequence| *sequence <= 9_007_199_254_740_991)
            .ok_or("Sandbox readiness sequence exhausted")?;
        let host_sequence = self.host_sequence;
        self.inspection_state()
            .ok_or("Sandbox readiness observation unavailable")?
            .record_readiness_inventory(crate::live_inspection::ReadinessInventory {
                host_sequence,
                slot_count: output.slot_count,
                live_sandboxes,
                live_mounts: output.live_mounts.into_iter().collect(),
            })
    }

    /// Pure non-blocking inspection returning `(object_id, incarnation_id)` for any live Sandbox
    /// whose standing bridge or bootstrap monitor has exited unexpectedly (D11 T16 emitter).
    #[allow(dead_code)]
    pub(crate) fn poll_standing_health_losses(&self) -> Vec<(String, String)> {
        let Some(bindings) = self.incarnation_bindings() else {
            return Vec::new();
        };
        let mut losses = Vec::new();
        for (incarnation_id, inc) in &bindings.admitted_slots {
            if inc.stop_deadline.is_some() {
                continue;
            }
            if let Some(row) = self.live_sandboxes.get(incarnation_id)
                && (row.bridge.is_some() || row.bootstrap.is_some())
                && !harness_bridge_is_live(row.bridge.as_ref(), row.bootstrap.as_ref())
            {
                losses.push((inc.object_id.clone(), incarnation_id.clone()));
            }
        }
        losses
    }

    /// Reads ledger, daemon and kernel facts before allowing an H2 readiness publication.
    /// Zero filesystem, Docker, carrier-mutex, or receipt I/O runs while holding `coordinator` (C7, A11).
    // L4-DELETE: replaced by O1 non-blocking prepare/execute/commit readiness check on owner loop.
    #[allow(dead_code)]
    pub(crate) async fn capture_readiness_inventory_with_handles(
        coordinator: &tokio::sync::Mutex<Self>,
        state_rx: &mut tokio::sync::mpsc::UnboundedReceiver<HostStateRequest>,
        receipt_writer: &crate::receipt_store::ReceiptWriterHandle,
    ) -> Result<(), &'static str> {
        let Some(input) = coordinator.lock().await.prepare_readiness_check()? else {
            return Ok(());
        };
        let fut = Self::execute_readiness_check_off_loop(input, receipt_writer.clone());
        tokio::pin!(fut);
        let output = loop {
            tokio::select! {
                biased;
                Some(req) = state_rx.recv() => {
                    coordinator.lock().await.handle_state_request(req);
                }
                res = &mut fut => break res.map_err(|(reason, _)| reason)?,
            }
        };
        coordinator.lock().await.commit_readiness_check(output)
    }

    /// Returns only the ended startup context for one optional later-effect link.
    #[allow(dead_code)]
    pub(crate) fn startup_context(&self) -> &opentelemetry::trace::SpanContext {
        &self.startup_context
    }

    /// Returns the private physical-incarnation witness retained by this coordinator.
    pub fn physical_epoch(&self) -> &str {
        &self.physical_epoch
    }

    /// Shares only the ephemeral operator observation with native connection carriage.
    pub(crate) fn inspection_state(&self) -> Option<Arc<crate::live_inspection::InspectionState>> {
        self.monitor.inspection.clone()
    }

    /// Settles predecessor writers once, after the successor completes readiness.
    pub(crate) fn release_renewed_writers(&mut self) -> Result<(), &'static str> {
        if let Some(proof) = &self.renewed_writer_proof {
            if self.monitor.member_failure_signal.is_failed() {
                return Err("epoch writer renewal readiness unproved");
            }
            self.persistent_volumes.release_writer(proof)?;
            self.renewed_writer_proof = None;
        }
        Ok(())
    }

    /// Returns the epoch-retained outer route projection for successor rebinding.
    pub fn outer_route_projection(&self) -> OuterRouteProjection {
        self.route_projection.clone()
    }

    fn incarnation_bindings(&self) -> Option<&EpochIncarnationBindings> {
        match &self.docker_ingress {
            Some(ingress) => Some(&ingress.incarnation_bindings),
            #[cfg(test)]
            None => Some(&self.fixture_incarnation_bindings),
            #[cfg(not(test))]
            None => None,
        }
    }

    fn incarnation_bindings_mut(&mut self) -> Option<&mut EpochIncarnationBindings> {
        match &mut self.docker_ingress {
            Some(ingress) => Some(&mut ingress.incarnation_bindings),
            #[cfg(test)]
            None => Some(&mut self.fixture_incarnation_bindings),
            #[cfg(not(test))]
            None => None,
        }
    }

    pub(crate) fn incarnation_id_for_name(&self, name: &str) -> Option<&str> {
        self.incarnation_bindings()?.admitted_slots.values().find_map(|entry| {
            (crate::openshell_address::sandbox_name(&entry.id).as_deref() == Ok(name))
                .then_some(entry.id.as_str())
        })
    }

    /// Reserves the original incarnation before the first attachment or provider effect.
    #[cfg(test)]
    pub(crate) fn reserve_incarnation(
        &mut self,
        id: &str,
        request: &LifecycleEffectRequest,
        storage: &StorageAttachmentRequest,
    ) -> Result<(), crate::openshell_address::AddressError> {
        self.reserve_incarnation_with_owner(id, id, request, storage, None)
    }

    fn reserve_incarnation_with_owner(
        &mut self,
        object_id: &str,
        id: &str,
        request: &LifecycleEffectRequest,
        storage: &StorageAttachmentRequest,
        owner_exec_id: Option<u64>,
    ) -> Result<(), crate::openshell_address::AddressError> {
        use crate::openshell_address::{AddressError, BoundAddress, IncarnationRow};

        let bindings = self.incarnation_bindings().ok_or(AddressError::Unknown)?;
        let capacity = bindings.max_slots.max(1);
        if bindings.admitted_slots.len() >= capacity
            || bindings.admitted_slots.contains_key(id)
            || bindings.stopped.contains_key(id)
        {
            return Err(AddressError::Conflict);
        }
        let scope = self.incarnation_scope();
        let mut rows: Vec<_> = bindings.admitted_slots.values().chain(bindings.stopped.values())
            .map(|entry| self.incarnation_row(entry)).collect();
        rows.push(IncarnationRow {
            scope,
            incarnation: id,
            mapping_version: 1,
            create_intent: request.request_id(),
            native_id: None,
            attachment_generation: storage.attachment_generation,
            stopped: false,
        });
        let address = BoundAddress::from_rows(scope, &mut rows, id)?;
        if address.name() != request.sandbox_id() {
            return Err(AddressError::Conflict);
        }
        let incarnation = SandboxIncarnation {
            object_id: object_id.to_owned(),
            id: id.to_owned(),
            original_request: request.request_id().to_owned(),
            attempt: request.attempt_lineage().to_owned(),
            storage: storage.clone(),
            native_id: None,
            stop_deadline: None,
            owner_exec_id,
            transfer_exec_id: None,
        };
        let bindings = self
            .incarnation_bindings_mut()
            .ok_or(AddressError::Unknown)?;
        bindings.admitted_slots.insert(id.to_owned(), incarnation);
        self.live_sandboxes.insert(id.to_owned(), IncarnationResources::default());
        Ok(())
    }

    /// Unwinds only the original admission after a definite no-Sandbox result.
    #[cfg(test)]
    pub(crate) fn retire_unmaterialized_incarnation(&mut self, request: &LifecycleEffectRequest) {
        let matching_id = self.incarnation_bindings().and_then(|bindings| {
            bindings
                .admitted_slots
                .iter()
                .find(|(_, inc)| {
                    inc.original_request == request.request_id()
                        && inc.attempt == request.attempt_lineage()
                        && inc.native_id.is_none()
                        && inc.stop_deadline.is_none()
                })
                .map(|(k, _)| k.clone())
        });
        let Some(id) = matching_id else { return };
        if self.live_sandboxes.get(&id).is_none_or(|row| {
            row.sandbox.is_none()
                && row.credentials.is_none()
                && row.bridge.is_none()
                && row.bootstrap.is_none()
                && row.providers.is_empty()
        }) {
            if let Some(bindings) = self.incarnation_bindings_mut() {
                bindings.admitted_slots.remove(&id);
            }
            self.live_sandboxes.remove(&id);
        }
    }

    /// Returns the provider scope owned by this coordinator and its private SDK connection.
    fn incarnation_scope(&self) -> crate::openshell_address::ProviderScope<'_> {
        crate::openshell_address::ProviderScope {
            gateway: self.client.endpoint(),
            workspace: crate::openshell_address::GATEWAY_WORKSPACE,
            host_epoch: &self.physical_epoch,
        }
    }

    /// Reads the reserved row fields used by the canonical provider adapter.
    fn incarnation_row<'a>(
        &'a self,
        incarnation: &'a SandboxIncarnation,
    ) -> crate::openshell_address::IncarnationRow<'a> {
        crate::openshell_address::IncarnationRow {
            scope: self.incarnation_scope(),
            incarnation: &incarnation.id,
            mapping_version: 1,
            create_intent: &incarnation.original_request,
            native_id: incarnation.native_id.as_deref(),
            attachment_generation: incarnation.storage.attachment_generation,
            stopped: incarnation.stop_deadline.is_some(),
        }
    }

    /// A scoped Create failure must not end an independent original on the same Epoch.
    pub(crate) fn has_create_sibling(&self, incarnation_id: &str) -> bool {
        self.incarnation_bindings().is_some_and(|bindings| {
            bindings.admitted_slots.keys().any(|candidate| candidate != incarnation_id)
        })
    }

    /// Creates the exact original once and binds its verified native object identity.
    #[cfg(test)]
    pub(crate) fn create_reserved_incarnation(
        &mut self,
        request: &LifecycleEffectRequest,
        spec: SandboxSpec,
        policy: SandboxPolicy,
        mounts: &[StorageMount],
    ) -> Result<ReservedCreate, &'static str> {
        self.create_reserved_incarnation_before(
            request,
            spec,
            policy,
            mounts,
            Instant::now() + Duration::from_secs(120),
            None,
        )
    }

    /// Creates the exact original once bounded by `deadline` and optional `cancel` (G4, G8).
    #[cfg(test)]
    pub(crate) fn create_reserved_incarnation_before(
        &mut self,
        request: &LifecycleEffectRequest,
        spec: SandboxSpec,
        policy: SandboxPolicy,
        mounts: &[StorageMount],
        deadline: Instant,
        cancel: Option<(&AtomicBool, &tokio::sync::Notify)>,
    ) -> Result<ReservedCreate, &'static str> {
        use crate::openshell_address::BoundAddress;

        let id = self.incarnation_id_for_name(request.sandbox_id())
            .ok_or("sandbox Create has no original reservation")?.to_owned();
        let incarnation = self.incarnation_bindings()
            .and_then(|bindings| bindings.admitted_slots.get(&id))
            .ok_or("sandbox Create has no original reservation")?;
        if incarnation.original_request != request.request_id()
            || incarnation.attempt != request.attempt_lineage()
            || incarnation.native_id.is_some() || incarnation.stop_deadline.is_some()
        {
            return Err("sandbox Create original reservation conflicts");
        }
        let projection = self
            .source_projection
            .as_ref()
            .map(|projection| projection.prepare(request.sandbox_id(), mounts))
            .transpose()?;
        if let Some(ingress) = &self.docker_ingress {
            ingress.admit(request.sandbox_id())?;
        }
        if let Some(path) = &projection
            && let Some(row) = self.live_sandboxes.get_mut(&id)
            && let Some(carrier) = row.credentials.as_mut()
            && let Some(first) = mounts.iter().position(|mount| mount.credential.is_some())
        {
            carrier.record_projection(path.clone(), first);
            row.credential_view = Some(carrier.mount_view());
        }
        if cancel.is_some_and(|(flag, _)| flag.load(Ordering::SeqCst)) || Instant::now() >= deadline
        {
            return Err("sandbox Create deadline exceeded");
        }
        let started = Instant::now();
        let create_deadline = deadline.min(Instant::now() + Duration::from_secs(120));
        let result = {
            let incarnation = self.incarnation_bindings()
                .and_then(|bindings| bindings.admitted_slots.get(&id))
                .ok_or("sandbox Create lost its original reservation")?;
            let scope = self.incarnation_scope();
            let mut rows = [self.incarnation_row(incarnation)];
            let address = BoundAddress::from_rows(scope, &mut rows, &incarnation.id)
                .map_err(|_| "sandbox Create original address conflicts")?;
            tokio::task::block_in_place(|| {
                self.runtime.block_on(race_cancel_deadline(
                    self.client.create_projected_incarnation(
                        &address,
                        request.request_id(),
                        spec,
                        policy,
                        (mounts, projection.as_deref()),
                        tokio::time::Instant::from_std(create_deadline),
                    ),
                    create_deadline,
                    cancel,
                ))
            })
            .map_err(|_| "sandbox Create interrupted after contact")?
        };
        let sandbox = match result {
            Ok(IncarnationCreate::Ready(sandbox)) => sandbox,
            Ok(IncarnationCreate::Rejected(resident)) => {
                let original = self
                    .incarnation_bindings_mut()
                    .and_then(|bindings| bindings.admitted_slots.get_mut(&id))
                    .ok_or("sandbox Create lost its original reservation")?;
                let absent = resident.is_none();
                original.native_id = resident.map(|sandbox| sandbox.id);
                let id = original.id.clone();
                let epoch = self.physical_epoch.clone();
                let stopped = self
                    .stop_selected_incarnation(
                        &id,
                        &epoch,
                        request.sandbox_id(),
                        absent,
                        deadline,
                        cancel,
                    )
                    .map_err(|_| "sandbox Create rejected cleanup identity conflicts")?;
                if stopped.state != "deleted" {
                    return Err("sandbox Create rejected cleanup unproved");
                }
                return Ok(ReservedCreate::Rejected);
            }
            Err(failure) => {
                let (loss, reason) = match failure {
                    IncarnationCreateFailure::ObservationUnproved(reason) => {
                        (CreateCertaintyLossPoint::CreateRequestUnproved, reason)
                    }
                    IncarnationCreateFailure::Unproved(_, loss) => {
                        (loss, "sandbox Create provider result unproved")
                    }
                };
                if self.has_create_sibling(&id) {
                    // Hold the uncertain writer without withdrawing an independent route.
                    if let Some(ingress) = &self.docker_ingress {
                        let _ = ingress.close(request.sandbox_id());
                    }
                } else {
                    let _ = self.settle::<()>(Err(EpochFault::CreateOutcomeUncertain(
                        CreateUncertainty::new(
                            loss,
                            request.sandbox_id(),
                            request.request_id(),
                            started.elapsed(),
                        ),
                    )));
                }
                return Err(reason);
            }
        };
        self.incarnation_bindings_mut()
            .and_then(|bindings| bindings.admitted_slots.get_mut(&id))
            .ok_or("sandbox Create lost its original reservation")?
            .native_id = Some(sandbox.id.clone());
        let credential_mismatch = self.live_sandboxes.get(&id)
            .and_then(|row| row.credentials.as_ref()).is_some_and(|carrier| {
            tokio::task::block_in_place(|| {
                self.runtime
                    .block_on(crate::resource_summary::observe_credential_mounts(
                        self.image_backend.docker_socket(),
                        &sandbox.id,
                        &sandbox.name,
                    ))
            })
            .ok_or("credential mount proof unavailable")
            .and_then(|rows| carrier.verify_mounts(&rows))
            .is_err()
        });
        #[cfg(test)]
        { self.current_sandbox = Some(sandbox.clone()); }
        self.live_sandboxes.get_mut(&id)
            .ok_or("sandbox Create lost its original resources")?.sandbox = Some(sandbox);
        if credential_mismatch {
            return Err("sandbox Create credential mounts unproved");
        }
        Ok(ReservedCreate::Ready)
    }

    /// Selects the exact admitted row before reading its provider's live native identity.
    #[cfg(test)]
    pub(crate) fn prove_incarnation(
        &self,
        id: &str,
        generation: Option<u64>,
    ) -> Result<&SandboxRef, crate::openshell_address::AddressError> {
        self.prove_incarnation_before(
            id,
            generation,
            Instant::now() + Duration::from_secs(5),
            None,
        )
    }

    /// Selects the exact admitted row and inspects its provider bounded by `deadline` and `cancel` (G4, G8).
    #[cfg(test)]
    pub(crate) fn prove_incarnation_before(
        &self,
        id: &str,
        generation: Option<u64>,
        deadline: Instant,
        cancel: Option<(&AtomicBool, &tokio::sync::Notify)>,
    ) -> Result<&SandboxRef, crate::openshell_address::AddressError> {
        use crate::openshell_address::{AddressError, BoundAddress};

        if cancel.is_some_and(|(flag, _)| flag.load(Ordering::SeqCst)) || Instant::now() >= deadline
        {
            return Err(AddressError::Unknown);
        }
        let bindings = self.incarnation_bindings().ok_or(AddressError::Unknown)?;
        let incarnation = bindings
            .admitted_slots
            .get(id)
            .ok_or(AddressError::Conflict)?;
        let observed = self.live_sandboxes.get(id).and_then(|row| row.sandbox.as_ref());
        #[cfg(test)]
        let observed = observed.or(self.current_sandbox.as_ref().filter(|sandbox| {
            crate::openshell_address::sandbox_name(id).as_deref() == Ok(sandbox.name.as_str())
        }));
        let sandbox = observed.ok_or(AddressError::Conflict)?;
        if incarnation.id != id
            || incarnation.stop_deadline.is_some()
            || generation.is_some_and(|value| value != incarnation.storage.attachment_generation)
            || incarnation.native_id.as_deref() != Some(&sandbox.id)
        {
            return Err(AddressError::Conflict);
        }
        let scope = self.incarnation_scope();
        let mut rows = [self.incarnation_row(incarnation)];
        let address = BoundAddress::from_rows(scope, &mut rows, id)?;
        let effective = deadline.min(Instant::now() + Duration::from_secs(5));
        let observed = tokio::task::block_in_place(|| {
            self.runtime.block_on(async {
                race_cancel_deadline(
                    self.client.inspect_incarnation(&address),
                    effective,
                    cancel,
                )
                .await
                .map_err(|_| AddressError::Unknown)?
            })
        })?;
        let observed = observed.ok_or(AddressError::Unknown)?;
        if observed.phase != openshell_sdk::SandboxPhase::Ready || observed.name != sandbox.name {
            return Err(AddressError::Conflict);
        }
        Ok(sandbox)
    }

    /// Selects the original once and closes admission before observing physical absence.
    #[cfg(test)]
    pub(crate) fn stop_incarnation(
        &mut self,
        id: &str,
        origin: &str,
        name: &str,
    ) -> Result<LifecycleEffectOutput, StopIncarnationError> {
        self.stop_incarnation_before(
            id,
            origin,
            name,
            Instant::now() + INCARNATION_STOP_ALLOWANCE,
            None,
        )
    }

    /// Selects the original once and runs Stop/re-proof strictly within `stop_deadline` and `cancel` (G4, G8).
    #[cfg(test)]
    pub(crate) fn stop_incarnation_before(
        &mut self,
        id: &str,
        origin: &str,
        name: &str,
        stop_deadline: Instant,
        cancel: Option<(&AtomicBool, &tokio::sync::Notify)>,
    ) -> Result<LifecycleEffectOutput, StopIncarnationError> {
        self.stop_selected_incarnation(id, origin, name, false, stop_deadline, cancel)
    }

    /// Projects the original storage tuple for an admitted incarnation before stop (r07, G5).
    pub(crate) fn admitted_storage(
        &self,
        id: &str,
        origin: &str,
    ) -> Option<&StorageAttachmentRequest> {
        if origin != self.physical_epoch {
            return None;
        }
        let bindings = self.incarnation_bindings()?;
        bindings
            .admitted_slots
            .get(id)
            .map(|entry| &entry.storage)
    }

    /// Projects the original storage tuple after the exact Stop returned a detach readback.
    pub(crate) fn stopped_storage(
        &self,
        id: &str,
        origin: &str,
    ) -> Option<&StorageAttachmentRequest> {
        if origin != self.physical_epoch {
            return None;
        }
        self.incarnation_bindings()?
            .stopped
            .get(id)
            .map(|entry| &entry.storage)
    }

    #[cfg(test)]
    fn stop_selected_incarnation(
        &mut self,
        id: &str,
        origin: &str,
        name: &str,
        rejected_create_absent: bool,
        stop_deadline: Instant,
        cancel: Option<(&AtomicBool, &tokio::sync::Notify)>,
    ) -> Result<LifecycleEffectOutput, StopIncarnationError> {
        use crate::openshell_address::sandbox_name;

        let pending = |coordinator: &mut Self| {
            coordinator
                .check_member_liveness()
                .map_err(StopIncarnationError::Epoch)?;
            Ok(LifecycleEffectOutput {
                state: "stop-pending".to_owned(),
                resource_summary: None,
            })
        };

        self.check_member_liveness()
            .map_err(StopIncarnationError::Epoch)?;
        if origin != self.physical_epoch || sandbox_name(id).as_deref() != Ok(name) {
            return Err(StopIncarnationError::Refused);
        }
        let bindings = self
            .incarnation_bindings()
            .ok_or(StopIncarnationError::Refused)?;
        if let Some(stopped) = bindings.stopped.get(id) {
            // A historical retry is inspection only, even if a successor now occupies the slot.
            return match self.prove_stopped_incarnation(stopped, name, stop_deadline, cancel) {
                Ok(()) => Ok(LifecycleEffectOutput {
                    state: "deleted".to_owned(),
                    resource_summary: None,
                }),
                Err(stage) if stopped.native_id.is_none() => {
                    eprintln!("nanohost rejected Create stop re-proof pending: {stage}");
                    let shared_host_dead = self
                        .docker_ingress
                        .as_ref()
                        .is_none_or(|ingress| !ingress.is_live())
                        || self
                            .source_projection
                            .as_ref()
                            .is_none_or(|sources| sources.require_closed_gate().is_err());
                    if shared_host_dead {
                        Err(self.fence_unproved_stop())
                    } else {
                        pending(self)
                    }
                }
                Err(_) => pending(self),
            };
        }
        let bindings = self
            .incarnation_bindings_mut()
            .ok_or(StopIncarnationError::Refused)?;
        let original = bindings
            .admitted_slots
            .get_mut(id)
            .ok_or(StopIncarnationError::Refused)?;
        let effective_deadline = original
            .stop_deadline
            .map_or(stop_deadline, |existing| existing.min(stop_deadline));
        original.stop_deadline = Some(effective_deadline);
        let original = original.clone();
        let resource_summary =
            match self.stop_original(&original, name, rejected_create_absent, cancel) {
            Ok(summary) => summary,
            Err(stage) => {
                eprintln!("nanohost Sandbox stop pending: {stage}");
                let shared_host_dead = self
                    .docker_ingress
                    .as_ref()
                    .is_none_or(|ingress| !ingress.is_live())
                    || self
                        .source_projection
                        .as_ref()
                        .is_none_or(|sources| sources.require_closed_gate().is_err());
                if shared_host_dead {
                    // Shared runtime member or gate failed: whole-Host Epoch fault.
                    return Err(self.fence_unproved_stop());
                }
                // Keep only this instance's Docker ingress closed; Host keeps its Epoch (r02, S10).
                if let Some(ingress) = self.docker_ingress.as_ref() {
                    let _ = ingress.close(name);
                }
                return pending(self);
            }
        };
        let bindings = self
            .incarnation_bindings_mut()
            .ok_or(StopIncarnationError::Refused)?;
        bindings.admitted_slots.remove(id);
        bindings.stopped.insert(id.to_owned(), original);
        self.live_sandboxes.remove(id);
        #[cfg(test)]
        if self.current_sandbox.as_ref().is_some_and(|sandbox| sandbox.name == name) {
            self.current_sandbox = None;
        }
        Ok(LifecycleEffectOutput {
            state: "deleted".to_owned(),
            resource_summary,
        })
    }

    /// Enters the Delete failure owner without constructing a Stop result.
    #[cfg(test)]
    fn fence_unproved_stop(&mut self) -> StopIncarnationError {
        let fault = EpochFault::DeleteOutcomeUncertain;
        let _ = self.settle::<()>(Err(fault.clone()));
        StopIncarnationError::Epoch(fault)
    }

    #[cfg(test)]
    fn stop_original(
        &mut self,
        original: &SandboxIncarnation,
        name: &str,
        rejected_create_absent: bool,
        cancel: Option<(&AtomicBool, &tokio::sync::Notify)>,
    ) -> Result<Option<serde_json::Value>, std::borrow::Cow<'static, str>> {
        let deadline = original
            .stop_deadline
            .ok_or("original Sandbox stop allowance unavailable")?;
        if cancel.is_some_and(|(flag, _)| flag.load(Ordering::SeqCst))
            || Instant::now() >= deadline
        {
            return Err("original Sandbox stop allowance ended".into());
        }
        let ingress = self
            .docker_ingress
            .as_ref()
            .ok_or("Docker admission unavailable")?;
        let sources = self.source_projection.as_ref();
        #[cfg(not(test))]
        if sources.is_none() {
            return Err("Sandbox source projections unavailable".into());
        }
        #[cfg(test)]
        if sources.is_none() && self.fixture_stop_cgroup_root.is_none() {
            return Err("Sandbox source projections unavailable".into());
        }
        // Closing is the first native cut and is monotonic across retries.
        let admitted = tokio::task::block_in_place(|| {
            let mut joined = ingress.close(name)?;
            while joined.is_none()
                && Instant::now() < deadline
                && !cancel.is_some_and(|(flag, _)| flag.load(Ordering::SeqCst))
            {
                let wait = Duration::from_millis(20)
                    .min(deadline.saturating_duration_since(Instant::now()));
                if wait.is_zero() {
                    break;
                }
                std::thread::sleep(wait);
                joined = ingress.close(name)?;
            }
            joined.ok_or("original Docker mutations remain unproved")
        })?;
        let native = original.native_id.as_deref();
        if native.is_none() && (!rejected_create_absent || !admitted.is_empty()) {
            return Err("original native Sandbox identity unavailable".into());
        }
        let resources = self.live_sandboxes.get_mut(&original.id);
        // The route owns the token. Local shutdown does not touch any sibling or the Gateway.
        if let Some(resources) = resources {
            resources.bridge.take();
        }
        let containers = tokio::task::block_in_place(|| {
            self.runtime.block_on(async {
                race_cancel_deadline(
                    crate::sandbox_stop::StopContainers::observe(
                        self.image_backend.docker_socket(),
                        name,
                        native,
                        admitted,
                        #[cfg(test)]
                        self.fixture_stop_cgroup_root.as_deref(),
                    ),
                    deadline,
                    cancel,
                )
                .await
                .map_err(|_| "original Sandbox stop allowance ended")?
            })
        })?;
        let resource_summary = native.and_then(|native| {
            if cancel.is_some_and(|(flag, _)| flag.load(Ordering::SeqCst)) {
                return None;
            }
            tokio::task::block_in_place(|| {
                self.runtime.block_on(async {
                    race_cancel_deadline(
                        observe_sandbox_before_stop(
                            crate::resource_summary::observe_before_delete(
                                self.image_backend.docker_socket(),
                                native,
                                name,
                            ),
                            deadline.into(),
                        ),
                        deadline,
                        cancel,
                    )
                    .await
                    .ok()
                    .flatten()
                })
            })
        });
        containers.freeze(deadline)?;
        if let Some(sources) = sources {
            sources.withdraw(name)?;
        }
        let mut resources = self.live_sandboxes.get_mut(&original.id);
        if let Some(carrier) = resources.as_mut().and_then(|row| row.credentials.as_mut()) {
            carrier.withdraw_sources()?;
        }
        containers.kill_join(deadline)?;
        if let Some(resources) = resources {
            if let Some(monitor) = resources.bootstrap.take() {
                monitor.discard_after_sandbox_deletion();
            }
            if let Some(carrier) = &mut resources.credentials {
                carrier.remove_after_absence()?;
                resources.credentials = None;
                resources.credential_view = None;
            }
        }
        if let Some(sources) = sources {
            sources.require_absent(name)?;
            sources.require_carrier_absent(&self.run_root, name)?;
        }
        tokio::task::block_in_place(|| {
            self.runtime.block_on(async {
                race_cancel_deadline(containers.remove_and_prove(deadline), deadline, cancel)
                    .await
                    .map_err(|_| "original Sandbox stop allowance ended")?
            })
        })?;
        if Instant::now() >= deadline {
            return Err("original Sandbox stop allowance ended".into());
        }
        self.persistent_volumes.detach_stopped_writer(name, &original.storage)?;
        // Provider names are bound to the original incarnation as well.
        if let Some(row) = self.live_sandboxes.get_mut(&original.id) && !row.providers.is_empty() {
            tokio::task::block_in_place(|| self.runtime.block_on(async {
                race_cancel_deadline(
                    self.client.remove_static_providers(&row.providers),
                    deadline,
                    cancel,
                )
                .await
                .map_err(|_| "Sandbox Provider cleanup unproved")?
                .map_err(|_| "Sandbox Provider cleanup unproved")
            }))?;
            row.providers.clear();
        }
        if Instant::now() >= deadline {
            return Err("original Sandbox stop allowance ended".into());
        }
        Ok(resource_summary)
    }

    #[cfg(test)]
    fn prove_stopped_incarnation(
        &self,
        original: &SandboxIncarnation,
        name: &str,
        stop_deadline: Instant,
        cancel: Option<(&AtomicBool, &tokio::sync::Notify)>,
    ) -> Result<(), &'static str> {
        use crate::openshell_address::BoundAddress;

        if cancel.is_some_and(|(flag, _)| flag.load(Ordering::SeqCst))
            || Instant::now() >= stop_deadline
        {
            return Err("original Sandbox stop re-proof allowance ended");
        }
        let admitted = self
            .docker_ingress
            .as_ref()
            .ok_or("Docker admission unavailable")?
            .closed_mutations(name)?
            .ok_or("original Docker mutations remain unproved")?;
        let sources = self.source_projection.as_ref();
        #[cfg(not(test))]
        if sources.is_none() {
            return Err("Sandbox source projections unavailable");
        }
        #[cfg(test)]
        if sources.is_none() && self.fixture_stop_cgroup_root.is_none() {
            return Err("Sandbox source projections unavailable");
        }
        if let Some(sources) = sources {
            sources.require_absent(name)?;
            sources.require_carrier_absent(&self.run_root, name)?;
        }
        let native = original.native_id.as_deref();
        tokio::task::block_in_place(|| {
            self.runtime.block_on(async {
                race_cancel_deadline(
                    async {
                        if native.is_none() {
                            // The stopped owner can lack a native ID only after a proved Create rejection.
                            if !admitted.is_empty() {
                                return Err("rejected Create has retained Docker mutations");
                            }
                            let scope = self.incarnation_scope();
                            let mut rows = [self.incarnation_row(original)];
                            let address = BoundAddress::from_rows(scope, &mut rows, &original.id)
                                .map_err(|_| "rejected Create stop address conflicts")?;
                            if self
                                .client
                                .observe_create_rejection_scope(&address)
                                .await?
                                .is_some()
                            {
                                return Err("rejected Create is present in Gateway inventory");
                            }
                        }
                        crate::sandbox_stop::StopContainers::observe(
                            self.image_backend.docker_socket(),
                            name,
                            native,
                            admitted,
                            #[cfg(test)]
                            self.fixture_stop_cgroup_root.as_deref(),
                        )
                        .await?
                        .prove_absent()
                        .await
                    },
                    stop_deadline,
                    cancel,
                )
                .await
                .map_err(|_| "original Sandbox stop re-proof allowance ended")?
            })
        })?;
        self.persistent_volumes
            .require_stopped_writer_detached(name, &original.storage)
    }

    /// Returns the exact current ready Sandbox name for static bridge composition.
    #[cfg(test)]
    pub fn current_sandbox_name(&self) -> Result<&str, EpochFault> {
        if let Some(sandbox) = &self.current_sandbox {
            return Ok(&sandbox.name);
        }
        #[cfg(test)]
        if let Some(name) = &self.collection_test_sandbox {
            return Ok(name);
        }
        Err(EpochFault::IdentityMismatch)
    }

    /// Returns the fixed private store root; fixtures substitute only its placement.
    pub(crate) fn collection_scan_root(&self) -> &Path {
        #[cfg(test)]
        {
            &self.collection_scan_root
        }
        #[cfg(not(test))]
        {
            Path::new(crate::workspace_collect::WORKSPACE_SCAN_ROOT)
        }
    }

    /// Builds admitted metadata and a ready identity projection without a deployed Sandbox.
    #[cfg(test)]
    pub(crate) fn collection_fixture(root: &Path) -> (Self, PathBuf) {
        Self::collection_fixture_for(root, "sandbox-one")
    }

    /// Seeds the exact writer name used by the scripted provider.
    #[cfg(test)]
    pub(crate) fn collection_fixture_for(root: &Path, sandbox: &str) -> (Self, PathBuf) {
        let persistent_volumes = crate::persistent_volume::tests::test_store(&root.join("volumes"));
        let (_, volume) = crate::persistent_volume::tests::stored_association(
            &persistent_volumes,
            "storage-one",
            sandbox,
            1,
        );
        let worktree = volume.join("worktrees/slotA");
        fs::create_dir_all(&worktree).unwrap();
        let (fence, _) = mpsc::sync_channel(1);
        let (_, member_failure) = mpsc::sync_channel(1);
        (
            Self {
                monitor: EpochMemberMonitor {
                    mount_namespace: None,
                    fence,
                    member_failure,
                    worker: None,
                    harness_tasks: Arc::new(Mutex::new(None)),
                    inspection: None,
                    member_failure_signal: MemberFailureSignal::new(),
                },
                inspection_server: None,
                runtime: Handle::current(),
                client: NanoHostOpenShellClient::new(
                    "http://127.0.0.1:1".into(),
                    root.join("missing-auth"),
                ),
                image_store: ImageStore::open(root.join("images"), root.join("epoch"), &[])
                    .unwrap(),
                image_backend: DockerImageBackend::new(root.join("missing-docker")),
                persistent_volumes,
                renewed_writer_proof: None,
                credential_carrier: None,
                static_provider_bindings: Vec::new(),
                physical_epoch: "hepoch_019af584-0000-7abc-8123-456789abcdef".into(),
                startup_context: opentelemetry::trace::SpanContext::empty_context(),
                run_root: root.join("epoch"),
                epoch_root: root.to_path_buf(),
                file_staging_root: root.join("file-transfer"),
                bridge: None,
                route_projection: OuterRouteProjection::new(),
                current_sandbox: None,
                live_sandboxes: BTreeMap::new(),
                host_sequence: 0,
                docker_ingress: None,
                source_projection: None,
                fixture_incarnation_bindings: EpochIncarnationBindings::default(),
                fixture_stop_cgroup_root: None,
                fixture_stop_daemon: None,
                worker_bootstrap_monitor: None,
                collection_scan_root: root.join("scans"),
                collection_test_sandbox: Some(sandbox.into()),
                fixture_settle_named_sandbox: false,
                fixture_storage_failure: None,
                #[cfg(test)]
                fixture_storage_layout: None,
            },
            worktree,
        )
    }

    /// Seeds an original writer and lets collection reprove its native identity on every use.
    #[cfg(test)]
    pub(crate) async fn admitted_collection_fixture(root: &Path) -> (Self, PathBuf) {
        use crate::persistent_volume::{StorageTargetBinding, tests::stored_layout};

        let id = Self::COLLECTION_FIXTURE_ID;
        let name = Self::COLLECTION_FIXTURE_NAME;
        assert_eq!(
            crate::openshell_address::sandbox_name(id).as_deref(),
            Ok(name)
        );
        let (mut coordinator, worktree) = Self::collection_fixture_for(root, name);
        let request_id = "ab".repeat(32);
        coordinator
            .reserve_incarnation(
                id,
                &LifecycleEffectRequest::new(
                    &request_id,
                    "collection-fixture",
                    name,
                    LifecycleEffectKind::CreateSandbox,
                ),
                &StorageAttachmentRequest {
                    storage_ref: "storage-one".into(),
                    scope_digest: format!("sha256:{}", "b".repeat(64)),
                    attachment_generation: 1,
                    layout_digest: stored_layout().layout_digest(),
                    targets: vec![StorageTargetBinding {
                        target: "/workspace".into(),
                        volume_ref: "storage-one-volume".into(),
                    }],
                },
            )
            .unwrap();
        let (client, _) = crate::openshell_client::tests::create_gateway_fixture_for(
            "ready-collection",
            name,
            Some((id, "hepoch_019af584-0000-7abc-8123-456789abcdef")),
        )
        .await;
        let sandbox = client.workspace("default").get_sandbox(name).await.unwrap();
        coordinator.fixture_gateway(client);
        coordinator.fixture_incarnation_bindings.admitted_slots.get_mut(id).unwrap()
            .native_id = Some(sandbox.id.clone());
        // Legacy fixtures below mutate current_sandbox to exercise the observation guard.
        coordinator.collection_test_sandbox = None;
        coordinator.current_sandbox = Some(sandbox);
        (coordinator, worktree)
    }

    #[cfg(test)]
    pub(crate) const COLLECTION_FIXTURE_ID: &str = "sbxi_00000000-0000-7000-8000-000000000001";

    #[cfg(test)]
    pub(crate) const COLLECTION_FIXTURE_NAME: &str = "nh-asjzlhxwhcrey2dr";

    /// Keep the original writer when the empty daemon takes over the fixture ledger.
    #[cfg(all(test, target_os = "linux"))]
    pub(crate) fn fixture_sibling_stop(
        &mut self,
        root: &Path,
    ) -> Arc<std::sync::atomic::AtomicUsize> {
        let reads = self.fixture_empty_stop_daemon(root);
        let ingress = self.docker_ingress.as_mut().unwrap();
        ingress.incarnation_bindings = std::mem::take(&mut self.fixture_incarnation_bindings);
        ingress.admit(Self::COLLECTION_FIXTURE_NAME).unwrap();
        reads
    }

    /// Connects the real stop and projection owners to the S0 lab's private daemon.
    #[cfg(test)]
    pub(crate) fn fixture_s0_docker(
        &mut self,
        socket: &Path,
        gate: crate::docker_ingress::DockerIngress,
        cgroup_root: &Path,
        daemon_namespace: Option<(u32, PathBuf)>,
    ) -> PathBuf {
        let namespace_path = if let Some((pid, run_root)) = daemon_namespace {
            self.run_root = run_root;
            format!("/proc/{pid}/ns/mnt")
        } else {
            "/proc/self/ns/mnt".to_owned()
        };
        let mount_namespace = Arc::new(
            std::fs::File::open(namespace_path)
                .expect("S0 private mount namespace")
                .into(),
        );
        fs::create_dir_all(&self.run_root).expect("S0 private Epoch runtime root");
        let sources = self.run_root.join("sources");
        self.source_projection = Some(
            crate::sandbox_stop::SourceProjection::start(mount_namespace, sources.clone())
                .expect("S0 stock read-only source parent"),
        );
        self.docker_ingress = Some(gate);
        self.image_backend = DockerImageBackend::new(socket.to_owned());
        self.persistent_volumes = PersistentVolumeStore::open_fixed(socket.to_owned())
            .expect("S0 private retained Volume root");
        self.fixture_stop_cgroup_root = Some(cgroup_root.to_owned());
        sources
    }

    #[cfg(test)]
    pub(crate) fn has_s0_docker(&self) -> bool {
        self.fixture_stop_cgroup_root.is_some() && self.source_projection.is_some()
    }

    /// Substitutes the image backend command in an isolated fixture.
    #[cfg(test)]
    pub(crate) fn fixture_image_probe(&mut self, program: PathBuf) {
        self.image_backend.program = program;
    }

    /// Substitutes only the Gateway endpoint; all create and cleanup owners remain real.
    #[cfg(test)]
    pub(crate) fn fixture_gateway(&mut self, client: openshell_sdk::OpenShellClient) {
        self.client.fixture_client(client);
    }

    /// Serves an empty private daemon census for the unmounted receipt fixture.
    #[cfg(test)]
    pub(crate) fn fixture_empty_stop_daemon(
        &mut self,
        root: &Path,
    ) -> Arc<std::sync::atomic::AtomicUsize> {
        let daemon_socket = root.join("d.sock");
        let cgroups = root.join("cgroups");
        fs::create_dir(&cgroups).unwrap();
        let daemon = tokio::net::UnixListener::bind(&daemon_socket).unwrap();
        let ingress =
            crate::docker_ingress::DockerIngress::start(&root.join("g.sock"), &daemon_socket)
                .expect("fixture private Docker ingress");
        ingress.finish_startup().unwrap();
        self.docker_ingress = Some(ingress);
        self.image_backend = DockerImageBackend::new(daemon_socket);
        self.fixture_stop_cgroup_root = Some(cgroups);
        let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observed = Arc::clone(&reads);
        self.fixture_stop_daemon = Some(crate::attempt_runtime::spawn_epoch_standing_task(
            "fixture-stop-daemon",
            async move {
            while let Ok((socket, _)) = daemon.accept().await {
                let service =
                    hyper::service::service_fn(|request: http::Request<hyper::body::Incoming>| {
                        let body: &[u8] = match (request.method(), request.uri().path()) {
                            (&http::Method::HEAD, "/_ping") => b"",
                            (&http::Method::GET, path) if path.ends_with("/containers/json") => {
                                observed.fetch_add(1, Ordering::Relaxed);
                                b"[]"
                            }
                            (method, path) => {
                                panic!("unexpected fixture Docker request: {method} {path}")
                            }
                        };
                        async move {
                            Ok::<_, std::convert::Infallible>(
                                http::Response::builder()
                                    .header("api-version", "1.44")
                                    .body(http_body_util::Full::new(bytes::Bytes::from_static(
                                        body,
                                    )))
                                    .unwrap(),
                            )
                        }
                    });
                let _ = hyper::server::conn::http1::Builder::new()
                    .keep_alive(false)
                    .serve_connection(hyper_util::rt::TokioIo::new(socket), service)
                    .await;
            }
        }));
        reads
    }

    /// Stops the fixture at the real provider's admitted Create reply, before readiness.
    #[cfg(test)]
    pub(crate) async fn fixture_begin_pending_s0_create(
        &mut self,
        request: &LifecycleEffectRequest,
        spec: SandboxSpec,
        policy: SandboxPolicy,
        mounts: &[StorageMount],
    ) {
        use crate::openshell_address::BoundAddress;
        let name = request.sandbox_id();
        let sources = self.source_projection.as_ref().expect("S0 source owner");
        let projection = sources.prepare(name, mounts).expect("S0 original sources");
        self.docker_ingress
            .as_ref()
            .expect("S0 Docker admission")
            .admit(name)
            .expect("S0 original Docker gate");
        let id = self.incarnation_id_for_name(name).expect("S0 Create reservation").to_owned();
        let native = {
            let original = self.incarnation_bindings()
                .and_then(|bindings| bindings.admitted_slots.get(&id))
                .expect("S0 Create reservation");
            let scope = self.incarnation_scope();
            let mut rows = [self.incarnation_row(original)];
            let bound = BoundAddress::from_rows(scope, &mut rows, &original.id).unwrap();
            self.client
                .fixture_dispatch_pending_create(
                    &bound,
                    request.request_id(),
                    spec,
                    policy,
                    mounts,
                    &projection,
                )
                .await
                .expect("stock Create is admitted before the Docker hold releases")
        };
        self.incarnation_bindings_mut()
            .and_then(|bindings| bindings.admitted_slots.get_mut(&id))
            .expect("S0 Create reservation")
            .native_id = Some(native);
    }

    /// Transfers only the unchanged physical Epoch owners to an empty simulated stop worker.
    #[cfg(test)]
    pub(crate) fn fixture_move_s0_epoch_to(&mut self, replacement: &mut Self) {
        replacement.docker_ingress = self.docker_ingress.take();
        replacement.live_sandboxes = std::mem::take(&mut self.live_sandboxes);
        replacement.source_projection = self.source_projection.take();
        replacement.fixture_stop_cgroup_root = self.fixture_stop_cgroup_root.take();
        replacement.run_root = self.run_root.clone();
        replacement.physical_epoch = self.physical_epoch.clone();
        std::mem::swap(
            &mut replacement.persistent_volumes,
            &mut self.persistent_volumes,
        );
        std::mem::swap(&mut replacement.image_backend, &mut self.image_backend);
    }

    /// Counts calls at the real stock Gateway client boundary in S0.
    #[cfg(test)]
    pub(crate) fn fixture_track_create_dispatch(
        &mut self,
    ) -> tokio::sync::mpsc::UnboundedReceiver<String> {
        self.client.fixture_track_create_dispatch()
    }

    /// Uses the production invalidation monitor with only fixture-owned report and marker paths.
    #[cfg(test)]
    pub(crate) fn fixture_invalidation_reports(&mut self, root: &Path) {
        self.fixture_invalidation_reports_with_members(root, root.join("fence-started"), Vec::new())
    }

    /// Transfers real S0 child handles to the shipping Epoch monitor.
    #[cfg(test)]
    pub(crate) fn fixture_invalidation_reports_with_members(
        &mut self,
        _root: &Path,
        fence_marker: PathBuf,
        members: Vec<Child>,
    ) {
        self.monitor = EpochMemberMonitor::start_with_namespaces(
            members,
            None,
            fence_marker,
            self.monitor.inspection.clone(),
        );
    }

    /// Installs an InspectionState so a transport-only fixture can report live Sandboxes across reconnect.
    #[cfg(test)]
    pub(crate) fn fixture_attach_inspection_state(
        &mut self,
        state: Arc<crate::live_inspection::InspectionState>,
    ) {
        self.monitor.inspection = Some(state);
    }

    /// Installs the accepted Harness bridge and its matching liveness monitor for App replacement.
    #[cfg(test)]
    pub(crate) fn fixture_accept_harness_bridge(
        &mut self,
        bridge: OpenSandboxBridge,
        bootstrap: WorkerBootstrapMonitor,
    ) -> Result<(), EpochFault> {
        self.monitor.watch_harness(&bootstrap)?;
        self.bridge = Some(bridge);
        self.worker_bootstrap_monitor = Some(bootstrap);
        Ok(())
    }

    /// Injects a fault through the real monitor's report-before-fence path.
    #[cfg(test)]
    pub(crate) fn fixture_invalidation_requester(&self) -> mpsc::SyncSender<Option<EpochFault>> {
        self.monitor.fence.clone()
    }

    /// Resolves the retained Volume and exact writer generation before accepting collection.
    #[cfg(test)]
    fn require_collection_incarnation(
        &self,
        command: &crate::workspace_collect::CollectCommand,
    ) -> Result<(), &'static str> {
        let id = self.incarnation_id_for_name(&command.sandbox_id)
            .ok_or("collection Sandbox unproved")?;
        let incarnation = self.incarnation_bindings()
            .and_then(|bindings| bindings.admitted_slots.get(id))
            .ok_or("collection Sandbox unproved")?;
        if command.storage_ref != incarnation.storage.storage_ref
            || command.scope_digest != incarnation.storage.scope_digest
            || !self
                .prove_incarnation(&incarnation.id, Some(command.attachment_generation))
                .is_ok_and(|sandbox| sandbox.name == command.sandbox_id)
        {
            return Err("collection Sandbox binding conflicts");
        }
        Ok(())
    }

    /// Proves live-epoch identity before the storage owner opens worker-controlled children.
    #[cfg(test)]
    pub fn resolve_collection(
        &self,
        command: &crate::workspace_collect::CollectCommand,
    ) -> Result<crate::persistent_volume::CollectionWorktree, &'static str> {
        self.require_collection_incarnation(command)?;
        self.persistent_volumes.resolve_collection(command)
    }

    /// Borrows only this live Sandbox's raw-frame Provider deny-list for native capture.
    /// Missing evidence refuses collection; these values never enter a command projection.
    #[cfg(test)]
    pub(crate) fn provider_capture_check_values(
        &self,
        command: &crate::workspace_collect::CollectCommand,
    ) -> Result<Vec<String>, &'static str> {
        let id = self.incarnation_id_for_name(&command.sandbox_id);
        let bindings = id.and_then(|id| self.live_sandboxes.get(id))
            .filter(|row| row.sandbox.is_some()).map(|row| &row.providers);
        #[cfg(test)]
        let bindings = bindings.or_else(|| {
            self.current_sandbox_name().is_ok_and(|name| name == command.sandbox_id.as_str())
                .then_some(&self.static_provider_bindings)
        });
        let bindings = bindings.ok_or("Provider check Sandbox unproved")?;
        let mut values = Vec::new();
        for binding in bindings {
            if binding.comparison_values.is_empty() {
                return Err("Provider check material unavailable");
            }
            values.extend(binding.comparison_values.iter().cloned());
        }
        Ok(values)
    }

    /// Returns a cloneable, lock-free handle for off-loop image object executors.
    #[allow(dead_code)]
    pub(crate) fn image_executor_handle(&self) -> ImageExecutorHandle {
        ImageExecutorHandle {
            epoch_root: self.epoch_root.clone(),
            run_root: self.run_root.clone(),
            image_store: self.image_store.clone(),
            image_backend: self.image_backend.clone(),
            persistent_volumes: self.persistent_volumes.clone(),
            #[cfg(test)]
            fixture_storage_layout: self.fixture_storage_layout.clone(),
        }
    }

    /// A definite no-Sandbox observation names the failed Create, never a sibling.
    pub(crate) fn has_no_live_sandbox(&self, sandbox_id: &str) -> bool {
        self.incarnation_id_for_name(sandbox_id).is_none_or(|id| {
            self.live_sandboxes.get(id).is_none_or(|row| row.sandbox.is_none())
        })
    }

    /// Verifies the selected image and prepares one exact retained attachment.
    #[cfg(test)]
    pub fn prepare_storage(
        &mut self,
        sandbox_id: &str,
        image_digest: &str,
        request: &StorageAttachmentRequest,
    ) -> Result<Vec<StorageMount>, &'static str> {
        #[cfg(test)]
        if let Some(error) = self.fixture_storage_failure {
            return Err(error);
        }
        #[cfg(test)]
        if let Some(layout) = &self.fixture_storage_layout {
            let mut mounts = self
                .persistent_volumes
                .attach(sandbox_id, request, layout)?;
            if self.has_s0_docker() {
                return Ok(mounts);
            }
            // The fake Gateway has no filesystem. Project only its mount sources
            // beneath the fixed native root; keep actual attachment bytes in TMPDIR.
            for mount in &mut mounts {
                mount.source = Path::new(crate::persistent_volume::PERSISTENT_VOLUME_ROOT)
                    .join("create-fixture")
                    .join(
                        mount
                            .source
                            .file_name()
                            .ok_or("fixture volume name unavailable")?,
                    );
            }
            return Ok(mounts);
        }
        let layout = self.persistent_volumes.inspect_image(image_digest)?;
        self.persistent_volumes.attach(sandbox_id, request, &layout)
    }

    /// Removal follows exact native absence. A failure enters the existing Epoch fence.
    #[cfg(test)]
    fn remove_credentials_after_absence(&mut self) -> Result<(), EpochFault> {
        if !self.static_provider_bindings.is_empty() {
            let result = tokio::task::block_in_place(|| {
                self.runtime.block_on(async {
                    crate::exec_ctx::ExecDeadline::from_std_deadline(
                        Instant::now() + Duration::from_secs(90),
                    )
                    .run_cancellable(
                        self.client
                            .remove_static_providers(&self.static_provider_bindings),
                    )
                    .await
                    .map_err(|_| EpochFault::DeleteOutcomeUncertain)?
                })
            });
            self.settle(result)?;
            self.static_provider_bindings.clear();
        }
        if let Some(carrier) = &mut self.credential_carrier {
            let result = carrier
                .remove_after_absence()
                .map_err(|_| EpochFault::IdentityMismatch);
            self.settle(result)?;
            self.credential_carrier = None;
        }
        Ok(())
    }

    /// Inspects one exact association without creating or mounting it.
    #[cfg(test)]
    pub fn inspect_storage(
        &self,
        storage_ref: &str,
        attachment_generation: u64,
    ) -> serde_json::Value {
        self.persistent_volumes
            .inspect(storage_ref, attachment_generation)
    }

    /// The original shim starts once. Reconnection reuses the live route projection.
    pub(crate) fn can_start_incarnation_bridge(&self, id: &str) -> bool {
        self.live_sandboxes.get(id).is_some_and(|row| {
            row.sandbox.is_some() && row.bridge.is_none() && row.bootstrap.is_none()
        })
    }

    pub(crate) fn has_live_incarnation_bridge(&self, id: &str) -> bool {
        self.live_sandboxes.get(id).is_some_and(|row| {
            harness_bridge_is_live(row.bridge.as_ref(), row.bootstrap.as_ref())
        })
    }

    /// Reports only whether a bridge exists for poll routing, not authority for an operation.
    #[cfg(test)]
    pub fn has_live_bridge(&self) -> bool {
        #[cfg(test)]
        if harness_bridge_is_live(self.bridge.as_ref(), self.worker_bootstrap_monitor.as_ref()) {
            return true;
        }
        self.live_sandboxes.keys().any(|id| self.has_live_incarnation_bridge(id))
    }

    /// Settles one definite native Sandbox deletion before releasing retained state.
    ///
    /// Exact Sandbox absence is the fallback fence when the optional Harness-lifetime
    /// monitor cannot prove its own clean completion.
    #[cfg(test)]
    fn settle_definite_sandbox_deletion(&mut self, name: &str) -> Result<(), EpochFault> {
        let exact_current_sandbox = self
            .current_sandbox
            .as_ref()
            .is_some_and(|sandbox| sandbox.name.as_str() == name)
            || self.fixture_named_sandbox_is_current(name);
        if !exact_current_sandbox {
            return self.settle(Err(EpochFault::IdentityMismatch));
        }
        if let Some(exec_monitor) = self.worker_bootstrap_monitor.take() {
            exec_monitor.discard_after_sandbox_deletion();
        }
        self.complete_sandbox_cleanup(name)?;
        self.current_sandbox = None;
        Ok(())
    }

    /// Keep credentials and the retained writer held until the private daemon is empty.
    #[cfg(test)]
    fn complete_sandbox_cleanup(&mut self, name: &str) -> Result<(), EpochFault> {
        let physical = self
            .image_backend
            .prove_empty_containers(Instant::now() + Duration::from_secs(2));
        self.settle(physical)?;
        self.remove_credentials_after_absence()?;
        let released = self
            .persistent_volumes
            .release_writer(&WriterAbsenceProof(Some(name)));
        self.settle(released.map_err(|_| EpochFault::IdentityMismatch))
    }

    #[cfg(test)]
    fn fixture_named_sandbox_is_current(&self, name: &str) -> bool {
        self.fixture_settle_named_sandbox && self.collection_test_sandbox.as_deref() == Some(name)
    }

    /// Exempts expected task completion before deleting the exact current Sandbox.
    ///
    /// File-effect cleanup can delete a Sandbox with its bridge still live. Reuse
    /// explicit-close admission under the task lock, but retain the bootstrap
    /// monitor until native deletion proves absence.
    #[cfg(test)]
    fn begin_sandbox_deletion(&mut self, name: &str) -> Result<(), EpochFault> {
        if !self
            .current_sandbox_name()
            .is_ok_and(|current| current == name)
        {
            return self.settle(Err(EpochFault::IdentityMismatch));
        }
        if self.bridge.is_some() {
            let close = self.monitor.begin_bridge_close();
            self.settle(close)?;
            self.bridge = None;
        }
        Ok(())
    }

    /// Deletes a sandbox and invalidates the epoch unless absence is proved.
    ///
    /// # Errors
    ///
    /// Returns the fail-stop lifecycle fault after terminating all members.
    #[cfg(test)]
    pub fn delete_sandbox(
        &mut self,
        name: &str,
        deletion_timeout: Duration,
    ) -> Result<(), EpochFault> {
        // Canonical residents require qualified stop. Gateway-only deletion cannot release them.
        if self
            .incarnation_bindings()
            .is_none_or(|bindings| !bindings.admitted_slots.is_empty())
        {
            return Err(EpochFault::DeleteOutcomeUncertain);
        }
        self.begin_sandbox_deletion(name)?;
        let Some(sandbox) = self
            .current_sandbox
            .as_ref()
            .filter(|sandbox| sandbox.name == name)
        else {
            return self.settle(Err(EpochFault::IdentityMismatch));
        };
        let result = tokio::task::block_in_place(|| {
            self.runtime.block_on(self.client.delete_sandbox(
                name,
                Some(&sandbox.id),
                deletion_timeout,
            ))
        });
        self.settle(result)?;
        self.settle_definite_sandbox_deletion(name)
    }

    /// Calls the existing lifecycle owner and retains only the one live bridge.
    ///
    /// # Errors
    ///
    /// Returns request-local failed creation only after native absence, credential cleanup and attachment release.
    /// Uncertainty or identity mismatch keeps the existing monitor fence over every member.
    #[cfg(test)]
    pub fn execute_lifecycle_effect(
        &mut self,
        request: &LifecycleEffectRequest,
        create_spec: Option<SandboxSpec>,
        create_policy: Option<SandboxPolicy>,
        storage_mounts: Vec<StorageMount>,
        worker_bootstrap: Option<WorkerBootstrapRequest>,
    ) -> Result<LifecycleEffectOutput, LifecycleEffectError> {
        // For OpenBridge the client composes the fixed Harness bootstrap before
        // `open_sandbox_bridge`, then proves the exact private-poll readiness latch.
        if request.kind() == LifecycleEffectKind::OpenBridge
            && (self.bridge.is_some() || self.worker_bootstrap_monitor.is_some())
        {
            return Err(EpochFault::IdentityMismatch.into());
        }
        let create = match (create_spec, create_policy) {
            (Some(spec), Some(policy)) => Some((spec, policy, storage_mounts)),
            (None, None) if storage_mounts.is_empty() => None,
            _ => return Err(EpochFault::IdentityMismatch.into()),
        };
        if let Some(result) = preflight_lifecycle_result(
            request,
            self.current_sandbox
                .as_ref()
                .map(|sandbox| sandbox.name.as_str()),
            self.bridge.is_some(),
            self.worker_bootstrap_monitor.is_some(),
            create.is_some() || worker_bootstrap.is_some(),
        )? {
            return Ok(LifecycleEffectOutput {
                state: result.to_string(),
                resource_summary: None,
            });
        }
        // OpenBridge orders fixed Start before `open_sandbox_bridge` and retains
        // the live Harness monitor.
        let bridge = if request.kind() == LifecycleEffectKind::CloseBridge {
            let close = self.monitor.begin_bridge_close();
            self.settle(close)?;
            self.bridge.take()
        } else {
            None
        };
        let route_projection = (request.kind() == LifecycleEffectKind::OpenBridge)
            .then(|| self.route_projection.clone());
        let worker_bootstrap = if request.kind() == LifecycleEffectKind::OpenBridge {
            let sandbox = self
                .current_sandbox
                .as_ref()
                .ok_or(EpochFault::IdentityMismatch)?;
            if sandbox.name.as_str() != request.sandbox_id() {
                return Err(EpochFault::IdentityMismatch.into());
            }
            let mut worker_bootstrap = worker_bootstrap.ok_or(EpochFault::IdentityMismatch)?;
            worker_bootstrap.sandbox_id = sandbox.id.clone();
            Some(worker_bootstrap)
        } else {
            worker_bootstrap
        };
        let lifecycle_timeout = Duration::from_secs(120);
        let (result, resource_summary) = tokio::task::block_in_place(|| {
            self.runtime.block_on(async {
                let operation_deadline = tokio::time::Instant::now() + lifecycle_timeout;
                let client = &self.client;
                let dispatch = |deletion_target| async move {
                    client
                        .execute_lifecycle_effect(
                            request,
                            create,
                            bridge,
                            worker_bootstrap,
                            route_projection,
                            deletion_target,
                        )
                        .await
                };
                if request.kind() == LifecycleEffectKind::DeleteSandbox {
                    let sandbox = self
                        .current_sandbox
                        .as_ref()
                        .ok_or(EpochFault::IdentityMismatch);
                    match sandbox {
                        Ok(sandbox) => {
                            sandbox_delete_with_observation(
                                async {
                                    let remaining = operation_deadline
                                        .saturating_duration_since(tokio::time::Instant::now());
                                    dispatch(Some((sandbox.id.as_str(), remaining))).await
                                },
                                crate::resource_summary::observe_before_delete(
                                    self.image_backend.docker_socket(),
                                    &sandbox.id,
                                    &sandbox.name,
                                ),
                                operation_deadline,
                            )
                            .await
                        }
                        Err(fault) => (Err(fault), None),
                    }
                } else {
                    (dispatch(None).await, None)
                }
            })
        });
        let result = self.settle(result)?;
        let state = match result {
            LifecycleEffectResult::SandboxCreateFailed => {
                // Native absence alone cannot release credential sources or retained writers.
                self.complete_sandbox_cleanup(request.sandbox_id())?;
                return Err(LifecycleEffectError::CreateCleanupProved);
            }
            LifecycleEffectResult::SandboxCreated(sandbox) => {
                let sandbox = *sandbox;
                if self.current_sandbox.replace(sandbox.clone()).is_some() {
                    return self
                        .settle(Err(EpochFault::IdentityMismatch))
                        .map_err(Into::into);
                }
                if let Some(carrier) = &self.credential_carrier
                    && tokio::task::block_in_place(|| {
                        self.runtime
                            .block_on(crate::resource_summary::observe_credential_mounts(
                                self.image_backend.docker_socket(),
                                &sandbox.id,
                                &sandbox.name,
                            ))
                    })
                    .ok_or("credential mount proof unavailable")
                    .and_then(|rows| carrier.verify_mounts(&rows))
                    .is_err()
                {
                    self.delete_sandbox(&sandbox.name, Duration::from_secs(120))?;
                    return Err(EpochFault::IdentityMismatch.into());
                }
                sandbox.name
            }
            LifecycleEffectResult::SandboxDeleteObserved => {
                self.settle_definite_sandbox_deletion(request.sandbox_id())?;
                "deleted".to_string()
            }
            LifecycleEffectResult::BridgeOpened {
                bridge,
                exec_monitor,
            } => {
                if self.bridge.replace(bridge).is_some() {
                    return self
                        .settle(Err(EpochFault::IdentityMismatch))
                        .map_err(Into::into);
                }
                if self
                    .worker_bootstrap_monitor
                    .replace(exec_monitor)
                    .is_some()
                {
                    return self
                        .settle(Err(EpochFault::IdentityMismatch))
                        .map_err(Into::into);
                }
                let watched = self.monitor.watch_harness(
                    self.worker_bootstrap_monitor
                        .as_ref()
                        .expect("retained response monitor"),
                );
                self.settle(watched)?;
                let harness_ready = self
                    .bridge
                    .as_ref()
                    .is_some_and(OpenSandboxBridge::harness_ready);
                if !harness_ready {
                    return self
                        .settle(Err(EpochFault::MemberExited(None)))
                        .map_err(Into::into);
                }
                "open".to_string()
            }
            LifecycleEffectResult::BridgeClosed => "closed".to_string(),
        };
        Ok(LifecycleEffectOutput {
            state,
            resource_summary,
        })
    }

    /// Legacy synchronous test shim kept only for untouched `#[cfg(test)]` image-acquisition tests (V-5).
    #[cfg(test)]
    pub fn acquire_image(
        &mut self,
        request_id: &str,
        reference: &str,
    ) -> Result<ImageEffectEvidence, &'static str> {
        let handle = self.image_executor_handle();
        let digest = tokio::task::block_in_place(|| {
            self.runtime
                .block_on(handle.acquire_image_async(request_id, reference))
        })?;
        let evidence = ImageEffectEvidence::new(request_id, &digest);
        evidence
            .validate_result_identity(request_id)
            .map_err(|_| "image.acquire result rejected")?;
        Ok(evidence)
    }

    /// Applies the normal stop owner only to the bound resident the file operation reached.
    #[cfg(test)]
    fn stop_after_file_failure(&mut self, sandbox: &SandboxRef) -> bool {
        let Some(original) = self.incarnation_id_for_name(&sandbox.name)
            .and_then(|id| self.incarnation_bindings()?.admitted_slots.get(id))
            .filter(|original| original.native_id.as_deref() == Some(sandbox.id.as_str()))
        else {
            return false;
        };
        let incarnation = original.id.clone();
        let origin = self.physical_epoch.clone();
        self.stop_incarnation(&incarnation, &origin, &sandbox.name)
            .is_ok_and(|proof| proof.state == "deleted")
    }

    /// Classifies import failure only after the exact Sandbox cleanup has settled.
    #[cfg(test)]
    fn cleanup_failed_reference_import(&mut self, sandbox: &SandboxRef) -> &'static str {
        if self.stop_after_file_failure(sandbox) {
            REFERENCE_IMPORT_CLEANUP_PROVED_FAILURE
        } else {
            "reference.import failed or unknown"
        }
    }

    // Consumes sealed private material in off-lock `ImportPlan::prepare_static_provider_off_lock` (C6).
    /// Consumes sealed private material via `ImportPlan` off-lock; this test helper imports references.
    ///
    /// # Errors
    ///
    /// Returns a bounded failure after exact sandbox cleanup; an unproved delete
    /// fences the epoch through the existing lifecycle owner.
    #[cfg(test)]
    #[allow(dead_code)]
    pub fn import_reference(
        &mut self,
        sandbox: &SandboxRef,
        request_id: &str,
        slot: &str,
        relative_path: &Path,
        entry: &crate::sandbox_bridge::ImportEntry,
    ) -> Result<EffectCarriage, &'static str> {
        if matches!(slot, "runtime-credential" | "runtime-credential-replace") {
            return self
                .import_credential(sandbox, request_id, slot, relative_path, entry)
                .map_err(|_| self.cleanup_failed_reference_import(sandbox));
        }
        let (sha256, byte_length, kind) = match entry {
            crate::sandbox_bridge::ImportEntry::File { executable, file } => (
                file.digest(),
                file.length(),
                FileEffectKind::ImportReference {
                    executable: *executable,
                },
            ),
            crate::sandbox_bridge::ImportEntry::Directory => {
                ("", 0, FileEffectKind::ImportDirectory)
            }
        };
        let request = FileEffectRequest {
            artifact_submission: false,
            request_id: request_id.to_string(),
            sandbox_id: sandbox.name.clone(),
            slot: slot.to_string(),
            relative_path: relative_path.to_path_buf(),
            sha256: sha256.to_string(),
            byte_length,
            kind,
            presence: FileEffectPresence::Required,
        };
        request
            .validate()
            .map_err(|_| "reference.import request rejected")?;
        let mut source = match entry {
            crate::sandbox_bridge::ImportEntry::File { file, .. } => {
                match read_import_staging(file, &request) {
                    Ok(source) => Some(source),
                    Err(_) => {
                        return Err(self.cleanup_failed_reference_import(sandbox));
                    }
                }
            }
            crate::sandbox_bridge::ImportEntry::Directory => None,
        };
        let mut empty_source = std::io::empty();
        let source: &mut dyn std::io::Read = match source.as_mut() {
            Some(source) => source,
            None => &mut empty_source,
        };
        let command = match request.helper_command() {
            Ok(command) => command,
            Err(_) => {
                return Err(self.cleanup_failed_reference_import(sandbox));
            }
        };
        let expected = if kind == FileEffectKind::ImportDirectory {
            String::new()
        } else {
            format!("{} {}\n", request.sha256, request.byte_length)
        };
        let mut acknowledgement = Vec::new();
        let result = tokio::task::block_in_place(|| {
            self.runtime.block_on(self.client.exec_sandbox_interactive(
                &sandbox.name,
                &command,
                source,
                byte_length as usize,
                &mut acknowledgement,
                expected.len(),
            ))
        });
        match result {
            Ok(result) if result.exit_status == 0 && acknowledgement == expected.as_bytes() => {
                let carriage = EffectCarriage::reference(
                    &request.request_id,
                    &format!(
                        "sandbox://{}/{}/{}",
                        self.incarnation_id_for_name(&sandbox.name).ok_or("import subject unproved")?,
                        request.slot,
                        request.relative_path.display()
                    ),
                    request.byte_length,
                );
                carriage.map_err(|_| self.cleanup_failed_reference_import(sandbox))
            }
            Ok(_) => {
                eprintln!("stage=reference-import outcome=stdout-acknowledgement");
                Err(self.cleanup_failed_reference_import(sandbox))
            }
            Err(_) => Err(self.cleanup_failed_reference_import(sandbox)),
        }
    }

    /// Imports only to an admitted memory inode, then proves the installed mount view.
    #[cfg(test)]
    fn import_credential(
        &mut self,
        sandbox: &SandboxRef,
        request_id: &str,
        slot: &str,
        relative_path: &Path,
        entry: &crate::sandbox_bridge::ImportEntry,
    ) -> Result<EffectCarriage, &'static str> {
        let crate::sandbox_bridge::ImportEntry::File {
            executable: false,
            file,
        } = entry
        else {
            return Err("credential import requires a non-executable file");
        };
        let id = self.incarnation_id_for_name(&sandbox.name).map(str::to_owned)
            .ok_or("credential incarnation unavailable")?;
        let mount = {
            let row = self
                .live_sandboxes
                .get_mut(&id)
                .ok_or("credential binding unavailable")?;
            let carrier = row
                .credentials
                .as_mut()
                .ok_or("credential binding unavailable")?;
            let mount = if slot == "runtime-credential-replace" {
                let components = relative_path
                    .iter()
                    .map(|value| {
                        value
                            .to_str()
                            .ok_or("credential replacement identity invalid")
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                if components.len() != 3
                    || components.iter().any(|value| {
                        value.len() != 64
                            || !value
                                .bytes()
                                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
                    })
                {
                    return Err("credential replacement identity invalid");
                }
                carrier.replace(
                    &sandbox.name,
                    Path::new(components[0]),
                    components[1],
                    components[2],
                    file,
                )?
            } else {
                carrier.import(&sandbox.name, relative_path, file)?
            };
            row.credential_view = Some(carrier.mount_view());
            mount
        };
        let rows = tokio::task::block_in_place(|| {
            self.runtime
                .block_on(crate::resource_summary::observe_credential_mounts(
                    self.image_backend.docker_socket(),
                    &sandbox.id,
                    &sandbox.name,
                ))
        })
        .ok_or("credential mount proof unavailable")?;
        self.live_sandboxes
            .get(&id)
            .and_then(|row| row.credentials.as_ref())
            .ok_or("credential binding unavailable")?
            .verify_mounts(&rows)?;
        let command = vec![
            "/usr/local/bin/openkit-file-effect".to_string(),
            "credential.verify".to_string(),
            "--path".to_string(),
            mount.target().to_string(),
            "--length".to_string(),
            file.length().to_string(),
        ];
        let mut source = file
            .reader()
            .map_err(|_| "credential import integrity unavailable")?;
        let expected = b"OPENKIT_CREDENTIAL_MOUNT_V1\n";
        let mut acknowledgement = Vec::new();
        let result = tokio::task::block_in_place(|| {
            self.runtime.block_on(self.client.exec_sandbox_interactive(
                &sandbox.name,
                &command,
                &mut source,
                file.length() as usize,
                &mut acknowledgement,
                expected.len(),
            ))
        })
        .map_err(|_| "credential mount view unavailable")?;
        if result.exit_status != 0 || acknowledgement != expected {
            return Err("credential mount view unavailable");
        }
        // Receipt sink proof carries no secret fingerprint or destination.
        EffectCarriage::reference(
            request_id,
            &format!(
                "sandbox://{}/{}/{}",
                self.incarnation_id_for_name(&sandbox.name).ok_or("import subject unproved")?,
                slot,
                relative_path.display()
            ),
            file.length(),
        )
        .map_err(|_| "credential receipt proof unavailable")
    }

    /// Exports one regular file after accepted final status while the Harness may remain live.
    ///
    /// # Errors
    ///
    /// Returns a bounded failure after removing reachable staging and requesting
    /// exact sandbox cleanup; an unproved delete fences the epoch.
    #[cfg(test)]
    #[allow(dead_code)]
    pub fn export_file(
        &mut self,
        request: &FileEffectRequest,
        terminal_barrier_proved: bool,
        final_status: bool,
    ) -> Result<Option<RetainedExportResult>, &'static str> {
        let sandbox = self.incarnation_id_for_name(&request.sandbox_id)
            .and_then(|id| self.live_sandboxes.get(id))
            .and_then(|row| row.sandbox.clone())
            .ok_or("file.export current sandbox unavailable")?;
        if sandbox.name.as_str() != request.sandbox_id.as_str() {
            return Err("file.export current sandbox mismatch");
        }
        if request.kind != FileEffectKind::ExportFile
            || (!request.artifact_submission && (!terminal_barrier_proved || !final_status))
        {
            return Err("file.export terminal barrier missing");
        }
        request
            .validate()
            .map_err(|_| "file.export request rejected")?;
        let command = request.helper_command()?;
        let mut stage = crate::file_transfer::FileStage::create(
            &self.file_staging_root,
            request.byte_length,
            0,
        )
        .map_err(|_| "file.export capacity unavailable")?;
        let mut empty = std::io::empty();
        let result = tokio::task::block_in_place(|| {
            self.runtime.block_on(self.client.exec_sandbox_interactive(
                &sandbox.name,
                &command,
                &mut empty,
                0,
                &mut stage,
                request.byte_length as usize,
            ))
        });
        match result {
            Ok(result) if result.exit_status == 0 => {
                let retained = stage_export(request, stage, terminal_barrier_proved);
                if retained.is_err() {
                    self.stop_after_file_failure(&sandbox);
                }
                // Retain this exact disk source for successor delivery; never re-export a changed Worker file.
                retained.map(Some)
            }
            Ok(result)
                if result.exit_status == 2
                    && result.stdout_bytes == 0
                    && request.presence == FileEffectPresence::Optional =>
            {
                Ok(None)
            }
            Ok(result)
                if request.artifact_submission
                    && result.exit_status == 3
                    && result.stdout_bytes == 0 =>
            {
                Err("artifact_file_not_regular")
            }
            Ok(_) | Err(_) => {
                self.stop_after_file_failure(&sandbox);
                Err("file.export failed or unknown")
            }
        }
    }

    /// Selects disk-backed private carriage beneath this Epoch's existing state root.
    #[allow(dead_code)]
    pub fn file_staging_root(&self) -> &Path {
        &self.file_staging_root
    }

    /// Waits for the monitor's terminal member event while effects remain callable.
    pub async fn member_failure(&self) -> EpochFault {
        self.monitor.member_failure().await
    }

    /// Completes the existing fence before publishing an effect result from a dead Harness.
    ///
    /// # Errors
    ///
    /// Returns the winning member fault after export-before-fence and sibling reap.
    pub fn check_member_liveness(&mut self) -> Result<(), EpochFault> {
        self.monitor.check_liveness()
    }

    /// Waits for the monitor's terminal shared-Host member event without faulting on one instance.
    pub async fn wait(&self) -> EpochFault {
        self.member_failure().await
    }

    /// Shares the monitor's fence decision so connect and admission can observe it
    /// without borrowing the coordinator for the whole session.
    pub(crate) fn member_failure_signal(&self) -> MemberFailureSignal {
        self.monitor.member_failure_signal.clone()
    }

    /// Exports one partial-start invalidation and fences the locally healthy but non-admitted epoch.
    pub fn invalidate_startup(&mut self) {
        self.monitor.invalidate_startup();
    }

    /// Exports one `terminal-session-failure` report and fences an already-ready epoch.
    pub fn invalidate_terminal_session(&mut self) {
        self.monitor.fence_terminal_session();
    }

    /// Settles a typed lifecycle result or terminates the invalid epoch.
    #[cfg(test)]
    fn settle<T>(&mut self, result: Result<T, EpochFault>) -> Result<T, EpochFault> {
        if let Err(fault) = result {
            match &fault {
                EpochFault::IdentityMismatch
                | EpochFault::CreateOutcomeUncertain(_)
                | EpochFault::DeleteOutcomeUncertain
                | EpochFault::PartialStart
                | EpochFault::TerminalSession
                | EpochFault::MemberExited(_) => {
                    self.monitor.fence(fault.clone());
                }
            }
            return Err(fault);
        }
        result
    }
}

impl Drop for EpochCoordinator {
    /// Stops the epoch. Writer settlement belongs to an absence proof.
    fn drop(&mut self) {
        self.inspection_server.take();
        self.monitor.stop();
        #[cfg(test)]
        if let Some(daemon) = &self.fixture_stop_daemon {
            daemon.abort();
        }
    }
}

/// Full 6-tuple identity witness validated on every `apply_host_mutation` call (C7, Boundary #2, A12).
// L4-DELETE: replaced by HostControl AttemptKey + PublicationProposal (D1, D4, D7).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct HostIdentity {
    pub(crate) object_id: String,
    pub(crate) incarnation_id: String,
    pub(crate) attachment_generation: u64,
    pub(crate) exec_id: u64,
    pub(crate) expected_native_id: Option<String>,
    pub(crate) expected_transfer_exec_id: Option<u64>,
}

/// Failure from `EpochCoordinator::apply_host_mutation` (C7, Boundary #2, A12).
// L4-DELETE: replaced by HostControl PublicationRefusal + ControlEvent::InvalidateEpoch (D1, D7).
pub(crate) enum HostApplyError {
    /// Identity witness or precondition did not match; NO state mutated, NO fence, NO ingress close.
    Mismatch(&'static str),
    /// Epoch member fault observed after identity matched; caller joins detached monitor worker off-lock.
    EpochFault(Option<JoinHandle<()>>),
}

/// Closed set of Host state mutations applied exclusively through `EpochCoordinator::apply_host_mutation` (C7, Boundary #2).
// L4-DELETE: replaced by HostControl PublicationProposal + AttemptReturns (D1, D2, D7).
pub(crate) enum HostMutation {
    CreateRetireUnmaterialized {
        request: LifecycleEffectRequest,
    },
    CreateBindReady {
        sandbox: SandboxRef,
        carrier: Option<crate::credential_carrier::CredentialCarrier>,
    },
    CreateRejectedBeginStop {
        name: String,
        resident_id: Option<String>,
        carrier: Option<crate::credential_carrier::CredentialCarrier>,
        stop_deadline: Instant,
    },
    CreateUncertain {
        request: LifecycleEffectRequest,
        carrier: Option<crate::credential_carrier::CredentialCarrier>,
        loss: CreateCertaintyLossPoint,
        elapsed: Duration,
    },
    BridgeCommitOpened {
        bridge: OpenSandboxBridge,
        exec_monitor: WorkerBootstrapMonitor,
    },
    BridgeTakeForClose,
    ReleaseLifecycleClaim,
    StopReproveDeleted,
    StopReprovePending {
        shared_host_dead: bool,
    },
    StopOriginalDeleted {
        name: String,
    },
    StopOriginalPending {
        resources: IncarnationResources,
        shared_host_dead: bool,
    },
    CommitStaticProviderEvidence {
        binding: crate::openshell_provider_delivery::StaticProviderBinding,
        material: ZeroizingString,
    },
    CredentialTakeForImport,
    CredentialReturnAfterImport {
        carrier: crate::credential_carrier::CredentialCarrier,
    },
    ReleaseTransferClaim,
}

/// By-value outcome returned by `EpochCoordinator::apply_host_mutation` (C7, Boundary #2).
// L4-DELETE: replaced by HostControl PublicationDecision + AttemptLoans (D1, D2, D7).
pub(crate) enum HostApplyOutcome {
    Unit,
    StopPlan(Box<StopOriginalPlan>),
    Bridge(OpenSandboxBridge),
    Storage(StorageAttachmentRequest),
    StaticProviderCommitted {
        binding: crate::openshell_provider_delivery::StaticProviderBinding,
        prior: Vec<crate::openshell_provider_delivery::StaticProviderBinding>,
    },
    CredentialCarrier(crate::credential_carrier::CredentialCarrier),
    FenceWorker(Option<JoinHandle<()>>),
}

/// Request from an off-loop executor to the sole `EpochCoordinator` owner (C7, Boundary #1).
// L4-DELETE: replaced by HostControl AttemptGrant + publish/exited (D1, D2).
pub(crate) enum HostStateRequest {
    PersistentVolumesHandle {
        ctx: ExecutionContext,
        reply: tokio::sync::oneshot::Sender<PersistentVolumeStore>,
    },
    IncarnationIdForName {
        name: String,
        reply: tokio::sync::oneshot::Sender<Option<String>>,
    },
    HasNoLiveSandbox {
        sandbox_name: String,
        reply: tokio::sync::oneshot::Sender<bool>,
    },
    LookupStopStorage {
        incarnation_id: String,
        physical_epoch: String,
        ctx: ExecutionContext,
        reply: tokio::sync::oneshot::Sender<Option<StorageAttachmentRequest>>,
    },
    BeginCreatePlan {
        object_id: String,
        incarnation_id: String,
        expected_epoch: String,
        request: LifecycleEffectRequest,
        storage: StorageAttachmentRequest,
        ctx: ExecutionContext,
        reply: tokio::sync::oneshot::Sender<Result<Box<CreatePlan>, &'static str>>,
    },
    BeginBridgeOpenPlan {
        incarnation_id: String,
        generation: u64,
        ctx: ExecutionContext,
        reply: tokio::sync::oneshot::Sender<Result<BridgeOpenDecision, &'static str>>,
    },
    BeginBridgeClosePlan {
        incarnation_id: String,
        generation: u64,
        ctx: ExecutionContext,
        reply: tokio::sync::oneshot::Sender<Option<Box<BridgeClosePlan>>>,
    },
    BeginStopPlan {
        incarnation_id: String,
        origin: String,
        name: String,
        stop_deadline: Instant,
        ctx: ExecutionContext,
        reply: tokio::sync::oneshot::Sender<StopPlan>,
    },
    PlanTransferImport {
        incarnation_id: String,
        generation: u64,
        ctx: ExecutionContext,
        reply: tokio::sync::oneshot::Sender<Result<Box<ImportPlan>, &'static str>>,
    },
    PlanTransferExport {
        incarnation_id: String,
        ctx: ExecutionContext,
        reply: tokio::sync::oneshot::Sender<Result<Box<ExportPlan>, &'static str>>,
    },
    PlanTransferCollect {
        sandbox_name: String,
        storage_ref: String,
        scope_digest: String,
        attachment_generation: u64,
        ctx: ExecutionContext,
        reply: tokio::sync::oneshot::Sender<Result<Box<CollectPlan>, &'static str>>,
    },
    ApplyMutation {
        expected: HostIdentity,
        mutation: HostMutation,
        reply: tokio::sync::oneshot::Sender<Result<HostApplyOutcome, HostApplyError>>,
    },
    TakeBridgeForClose {
        expected: HostIdentity,
        ctx: ExecutionContext,
        reply: tokio::sync::oneshot::Sender<Result<HostApplyOutcome, HostApplyError>>,
    },
}

/// Lock-free channel handle to the sole `EpochCoordinator` state writer (C7, Boundary #1).
// L4-DELETE: replaced by HostControl pure owner + AttemptRuntime (D1, D2, D3).
#[derive(Clone)]
pub(crate) struct HostStateHandle {
    tx: tokio::sync::mpsc::UnboundedSender<HostStateRequest>,
}

impl HostStateHandle {
    /// Creates a production `(handle, receiver)` pair served directly on the owner loop in `main.rs`.
    #[allow(dead_code)]
    pub(crate) fn channel() -> (Self, tokio::sync::mpsc::UnboundedReceiver<HostStateRequest>) {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        (Self { tx }, rx)
    }

    /// Test-only adapter bridging legacy witness fixtures that construct `Arc<Mutex<EpochCoordinator>>`.
    #[cfg(test)]
    pub(crate) fn spawn_test_adapter_with_meta(
        coordinator: Arc<tokio::sync::Mutex<EpochCoordinator>>,
    ) -> (
        Self,
        opentelemetry::trace::SpanContext,
        MemberFailureSignal,
    ) {
        let (startup_context, epoch_failed) = coordinator
            .try_lock()
            .map(|guard| {
                (
                    guard.startup_context().clone(),
                    guard.member_failure_signal(),
                )
            })
            .unwrap_or_else(|_| {
                (
                    opentelemetry::trace::SpanContext::empty_context(),
                    MemberFailureSignal::new(),
                )
            });
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<HostStateRequest>();
        tokio::spawn(async move {
            while let Some(req) = rx.recv().await {
                let mut guard = coordinator.lock().await;
                guard.handle_state_request(req);
            }
        });
        (Self { tx }, startup_context, epoch_failed)
    }

    pub(crate) async fn persistent_volumes_handle(
        &self,
        ctx: &ExecutionContext,
    ) -> Result<PersistentVolumeStore, GateAbort> {
        ctx.check_gate()?;
        let (reply, rx) = tokio::sync::oneshot::channel();
        self.tx
            .send(HostStateRequest::PersistentVolumesHandle {
                ctx: ctx.clone(),
                reply,
            })
            .map_err(|_| GateAbort::EpochFailed)?;
        ctx.run_cancellable(rx)
            .await?
            .map_err(|_| ctx.check_gate().err().unwrap_or(GateAbort::EpochFailed))
    }

    pub(crate) async fn incarnation_id_for_name(&self, name: String) -> Option<String> {
        let (reply, rx) = tokio::sync::oneshot::channel();
        self.tx
            .send(HostStateRequest::IncarnationIdForName { name, reply })
            .ok()?;
        rx.await.ok().flatten()
    }

    pub(crate) async fn has_no_live_sandbox(&self, sandbox_name: String) -> bool {
        let (reply, rx) = tokio::sync::oneshot::channel();
        if self
            .tx
            .send(HostStateRequest::HasNoLiveSandbox {
                sandbox_name,
                reply,
            })
            .is_err()
        {
            return false;
        }
        rx.await.unwrap_or(false)
    }

    pub(crate) async fn lookup_stop_storage(
        &self,
        incarnation_id: String,
        physical_epoch: String,
        ctx: &ExecutionContext,
    ) -> Result<Option<StorageAttachmentRequest>, GateAbort> {
        ctx.check_gate()?;
        let (reply, rx) = tokio::sync::oneshot::channel();
        self.tx
            .send(HostStateRequest::LookupStopStorage {
                incarnation_id,
                physical_epoch,
                ctx: ctx.clone(),
                reply,
            })
            .map_err(|_| GateAbort::EpochFailed)?;
        ctx.run_cancellable(rx)
            .await?
            .map_err(|_| ctx.check_gate().err().unwrap_or(GateAbort::EpochFailed))
    }

    pub(crate) async fn begin_create_plan(
        &self,
        object_id: String,
        incarnation_id: String,
        expected_epoch: String,
        request: LifecycleEffectRequest,
        storage: StorageAttachmentRequest,
        ctx: &ExecutionContext,
    ) -> Result<Result<Box<CreatePlan>, &'static str>, GateAbort> {
        ctx.check_gate()?;
        let (reply, rx) = tokio::sync::oneshot::channel();
        self.tx
            .send(HostStateRequest::BeginCreatePlan {
                object_id,
                incarnation_id,
                expected_epoch,
                request,
                storage,
                ctx: ctx.clone(),
                reply,
            })
            .map_err(|_| GateAbort::EpochFailed)?;
        ctx.run_cancellable(rx)
            .await?
            .map_err(|_| ctx.check_gate().err().unwrap_or(GateAbort::EpochFailed))
    }

    pub(crate) async fn begin_bridge_open_plan(
        &self,
        incarnation_id: String,
        generation: u64,
        ctx: &ExecutionContext,
    ) -> Result<Result<BridgeOpenDecision, &'static str>, GateAbort> {
        ctx.check_gate()?;
        let (reply, rx) = tokio::sync::oneshot::channel();
        self.tx
            .send(HostStateRequest::BeginBridgeOpenPlan {
                incarnation_id,
                generation,
                ctx: ctx.clone(),
                reply,
            })
            .map_err(|_| GateAbort::EpochFailed)?;
        ctx.run_cancellable(rx)
            .await?
            .map_err(|_| ctx.check_gate().err().unwrap_or(GateAbort::EpochFailed))
    }

    pub(crate) async fn begin_bridge_close_plan(
        &self,
        incarnation_id: String,
        generation: u64,
        ctx: &ExecutionContext,
    ) -> Result<Option<Box<BridgeClosePlan>>, GateAbort> {
        ctx.check_gate()?;
        let (reply, rx) = tokio::sync::oneshot::channel();
        self.tx
            .send(HostStateRequest::BeginBridgeClosePlan {
                incarnation_id,
                generation,
                ctx: ctx.clone(),
                reply,
            })
            .map_err(|_| GateAbort::EpochFailed)?;
        ctx.run_cancellable(rx)
            .await?
            .map_err(|_| ctx.check_gate().err().unwrap_or(GateAbort::EpochFailed))
    }

    pub(crate) async fn begin_stop_plan(
        &self,
        incarnation_id: String,
        origin: String,
        name: String,
        stop_deadline: Instant,
        ctx: &ExecutionContext,
    ) -> Result<StopPlan, GateAbort> {
        ctx.check_gate()?;
        let (reply, rx) = tokio::sync::oneshot::channel();
        self.tx
            .send(HostStateRequest::BeginStopPlan {
                incarnation_id,
                origin,
                name,
                stop_deadline,
                ctx: ctx.clone(),
                reply,
            })
            .map_err(|_| GateAbort::EpochFailed)?;
        ctx.run_cancellable(rx)
            .await?
            .map_err(|_| ctx.check_gate().err().unwrap_or(GateAbort::EpochFailed))
    }

    pub(crate) async fn plan_transfer_import(
        &self,
        incarnation_id: String,
        generation: u64,
        ctx: &ExecutionContext,
    ) -> Result<Result<Box<ImportPlan>, &'static str>, GateAbort> {
        ctx.check_gate()?;
        let (reply, rx) = tokio::sync::oneshot::channel();
        self.tx
            .send(HostStateRequest::PlanTransferImport {
                incarnation_id,
                generation,
                ctx: ctx.clone(),
                reply,
            })
            .map_err(|_| GateAbort::EpochFailed)?;
        ctx.run_cancellable(rx)
            .await?
            .map_err(|_| ctx.check_gate().err().unwrap_or(GateAbort::EpochFailed))
    }

    pub(crate) async fn plan_transfer_export(
        &self,
        incarnation_id: String,
        ctx: &ExecutionContext,
    ) -> Result<Result<Box<ExportPlan>, &'static str>, GateAbort> {
        ctx.check_gate()?;
        let (reply, rx) = tokio::sync::oneshot::channel();
        self.tx
            .send(HostStateRequest::PlanTransferExport {
                incarnation_id,
                ctx: ctx.clone(),
                reply,
            })
            .map_err(|_| GateAbort::EpochFailed)?;
        ctx.run_cancellable(rx)
            .await?
            .map_err(|_| ctx.check_gate().err().unwrap_or(GateAbort::EpochFailed))
    }

    pub(crate) async fn plan_transfer_collect(
        &self,
        sandbox_name: String,
        storage_ref: String,
        scope_digest: String,
        attachment_generation: u64,
        ctx: &ExecutionContext,
    ) -> Result<Result<Box<CollectPlan>, &'static str>, GateAbort> {
        ctx.check_gate()?;
        let (reply, rx) = tokio::sync::oneshot::channel();
        self.tx
            .send(HostStateRequest::PlanTransferCollect {
                sandbox_name,
                storage_ref,
                scope_digest,
                attachment_generation,
                ctx: ctx.clone(),
                reply,
            })
            .map_err(|_| GateAbort::EpochFailed)?;
        ctx.run_cancellable(rx)
            .await?
            .map_err(|_| ctx.check_gate().err().unwrap_or(GateAbort::EpochFailed))
    }

    /// Submits one post-plan mutation to the sole writer through `apply_host_mutation` (C7, Boundary #2).
    pub(crate) async fn apply_host_mutation(
        &self,
        expected: HostIdentity,
        mutation: HostMutation,
    ) -> Result<HostApplyOutcome, HostApplyError> {
        let (reply, rx) = tokio::sync::oneshot::channel();
        if self
            .tx
            .send(HostStateRequest::ApplyMutation {
                expected,
                mutation,
                reply,
            })
            .is_err()
        {
            return Err(HostApplyError::EpochFault(None));
        }
        rx.await.unwrap_or(Err(HostApplyError::EpochFault(None)))
    }

    /// Takes a live bridge handle for close only while `ctx` has not been cancelled/timed-out/fenced (C7, A3).
    pub(crate) async fn take_bridge_for_close(
        &self,
        expected: HostIdentity,
        ctx: &ExecutionContext,
    ) -> Result<Result<HostApplyOutcome, HostApplyError>, GateAbort> {
        ctx.check_gate()?;
        let (reply, rx) = tokio::sync::oneshot::channel();
        self.tx
            .send(HostStateRequest::TakeBridgeForClose {
                expected,
                ctx: ctx.clone(),
                reply,
            })
            .map_err(|_| GateAbort::EpochFailed)?;
        ctx.run_cancellable(rx)
            .await?
            .map_err(|_| ctx.check_gate().err().unwrap_or(GateAbort::EpochFailed))
    }
}

/// Joins a detached monitor worker handle after releasing the coordinator critical section (C6).
pub(crate) fn join_detached_worker(worker: Option<JoinHandle<()>>) {
    if let Some(worker) = worker {
        let _ = worker.join();
    }
}

fn incarnation_scope_for<'a>(
    client: &'a NanoHostOpenShellClient,
    physical_epoch: &'a str,
) -> crate::openshell_address::ProviderScope<'a> {
    crate::openshell_address::ProviderScope {
        gateway: client.endpoint(),
        workspace: crate::openshell_address::GATEWAY_WORKSPACE,
        host_epoch: physical_epoch,
    }
}

fn incarnation_row_for<'a>(
    scope: crate::openshell_address::ProviderScope<'a>,
    incarnation: &'a SandboxIncarnation,
) -> crate::openshell_address::IncarnationRow<'a> {
    crate::openshell_address::IncarnationRow {
        scope,
        incarnation: &incarnation.id,
        mapping_version: 1,
        create_intent: &incarnation.original_request,
        native_id: incarnation.native_id.as_deref(),
        attachment_generation: incarnation.storage.attachment_generation,
        stopped: incarnation.stop_deadline.is_some(),
    }
}

/// Owned snapshot for proving an admitted incarnation against the Gateway off-lock (C7).
#[derive(Clone)]
pub(crate) struct ProvePlan {
    pub(crate) identity: HostIdentity,
    #[cfg(test)]
    pub(crate) cas: HostIdentity,
    pub(crate) sandbox: SandboxRef,
    pub(crate) client: NanoHostOpenShellClient,
    pub(crate) runtime: Handle,
    pub(crate) physical_epoch: String,
    pub(crate) docker_socket: PathBuf,
    pub(crate) incarnation: SandboxIncarnation,
}

impl ProvePlan {
    /// Inspects the admitted incarnation natively async under `ExecutionContext` (C7, A7, A10).
    /// No `spawn_blocking` queue stall and no independent 5s timeout cap.
    pub(crate) async fn prove_before_async(
        &self,
        ctx: &ExecutionContext,
    ) -> Result<SandboxRef, crate::openshell_address::AddressError> {
        use crate::openshell_address::{AddressError, BoundAddress};

        if ctx.check_gate().is_err() {
            return Err(AddressError::Unknown);
        }
        let scope = incarnation_scope_for(&self.client, &self.physical_epoch);
        let mut rows = [incarnation_row_for(scope, &self.incarnation)];
        let address = BoundAddress::from_rows(scope, &mut rows, &self.incarnation.id)?;
        let observed = race_execution_context(self.client.inspect_incarnation(&address), ctx)
            .await
            .map_err(|_| AddressError::Unknown)??;
        let observed = observed.ok_or(AddressError::Unknown)?;
        if observed.phase != openshell_sdk::SandboxPhase::Ready
            || observed.name != self.sandbox.name
        {
            return Err(AddressError::Conflict);
        }
        Ok(self.sandbox.clone())
    }

    /// Blocking-pool wrapper for `prove_before_async` that checks `ExecutionContext` immediately
    /// upon worker entry so a withdrawn queued proof never contacts the Gateway (C7, A7).
    pub(crate) fn prove_before(
        &self,
        ctx: &ExecutionContext,
    ) -> Result<SandboxRef, crate::openshell_address::AddressError> {
        use crate::openshell_address::AddressError;
        if ctx.check_gate().is_err() {
            return Err(AddressError::Unknown);
        }
        self.runtime.block_on(self.prove_before_async(ctx))
    }
}

/// Owned snapshot for executing Sandbox Create off-lock (C7).
pub(crate) struct CreatePlan {
    pub(crate) identity: HostIdentity,
    #[cfg(test)]
    pub(crate) cas: HostIdentity,
    pub(crate) name: String,
    pub(crate) request: LifecycleEffectRequest,
    pub(crate) storage: StorageAttachmentRequest,
    pub(crate) incarnation: SandboxIncarnation,
    pub(crate) client: NanoHostOpenShellClient,
    pub(crate) runtime: Handle,
    pub(crate) persistent_volumes: PersistentVolumeStore,
    pub(crate) docker_socket: PathBuf,
    pub(crate) run_root: PathBuf,
    pub(crate) physical_epoch: String,
    pub(crate) mount_namespace: Option<Arc<OwnedFd>>,
    pub(crate) source_projection: Option<crate::sandbox_stop::SourceProjection>,
    pub(crate) docker_ingress: Option<crate::docker_ingress::DockerIngressHandle>,
    #[cfg(test)]
    pub(crate) has_s0_docker: bool,
    #[cfg(test)]
    pub(crate) fixture_storage_failure: Option<&'static str>,
    #[cfg(test)]
    pub(crate) fixture_storage_layout: Option<crate::persistent_volume::ImageStorageLayout>,
}

/// Outcome of the off-lock Gateway Create call, returned by value for `apply_host_mutation` (C7).
pub(crate) enum CreateOffLockOutcome {
    Ready {
        sandbox: SandboxRef,
        credential_mismatch: bool,
    },
    Rejected {
        resident_id: Option<String>,
        absent: bool,
    },
    Uncertain {
        loss: CreateCertaintyLossPoint,
        reason: &'static str,
        elapsed: Duration,
    },
    PreContactErr(&'static str),
}

impl CreatePlan {
    /// Verifies the image and prepares one retained attachment bounded by `ExecutionContext`.
    /// Flips `started` at the contact-point permit immediately before storage mutation (C7, A3, A10).
    pub(crate) fn prepare_storage(
        &mut self,
        image_digest: &str,
        ctx: &ExecutionContext,
        started: &AtomicBool,
    ) -> Result<Vec<StorageMount>, &'static str> {
        ctx.check_gate()
            .map_err(|_| "sandbox Create aborted before storage attach")?;
        #[cfg(test)]
        if let Some(error) = self.fixture_storage_failure {
            return Err(error);
        }
        let permit = || {
            ctx.check_gate()
                .map_err(|_| "sandbox Create aborted before storage attach")?;
            started.store(true, Ordering::SeqCst);
            Ok(())
        };
        #[cfg(test)]
        if let Some(layout) = &self.fixture_storage_layout {
            let mut mounts = self
                .persistent_volumes
                .attach_before(&self.name, &self.storage, layout, ctx, permit)?;
            if self.has_s0_docker {
                return Ok(mounts);
            }
            for mount in &mut mounts {
                mount.source = Path::new(crate::persistent_volume::PERSISTENT_VOLUME_ROOT)
                    .join("create-fixture")
                    .join(
                        mount
                            .source
                            .file_name()
                            .ok_or("fixture volume name unavailable")?,
                    );
            }
            return Ok(mounts);
        }
        let layout = self
            .persistent_volumes
            .inspect_image_before(image_digest, ctx)?;
        self.persistent_volumes
            .attach_before(&self.name, &self.storage, &layout, ctx, permit)
    }

    /// Prepares transient credential sources off-lock bounded by `ExecutionContext` and returns the
    /// owned `CredentialCarrier` by value (zero mutex, C7, A10, A11).
    pub(crate) fn prepare_credentials(
        &self,
        image_digest: &str,
        bindings: Vec<crate::credential_carrier::CredentialBinding>,
        mounts: &mut Vec<StorageMount>,
        ctx: &ExecutionContext,
    ) -> Result<Option<crate::credential_carrier::CredentialCarrier>, &'static str> {
        if bindings.is_empty() {
            return Ok(None);
        }
        ctx.check_gate()
            .map_err(|_| "sandbox Create aborted before credential prepare")?;
        let layout = self
            .persistent_volumes
            .inspect_image_before(image_digest, ctx)?;
        ctx.check_gate()
            .map_err(|_| "sandbox Create aborted before credential prepare")?;
        let points = self.persistent_volumes.prepare_credential_targets(
            mounts,
            &bindings,
            layout.uid,
            layout.gid,
        )?;
        let namespace = self
            .mount_namespace
            .clone()
            .ok_or("credential backend mount domain unavailable")?;
        ctx.check_gate()
            .map_err(|_| "sandbox Create aborted before credential prepare")?;
        let carrier = crate::credential_carrier::CredentialCarrier::create_in_namespace(
            namespace,
            &self.run_root,
            &self.name,
            bindings,
            layout.uid,
            layout.gid,
            points,
        )?;
        mounts.extend(carrier.mounts());
        Ok(Some(carrier))
    }

    /// Removes an unsubmitted writer off-lock when preparation failed before Gateway contact.
    pub(crate) fn release_unsubmitted_storage(&mut self) -> Result<(), &'static str> {
        self.persistent_volumes
            .release_unsubmitted_writer(&WriterAbsenceProof(Some(&self.name)), &self.storage)
    }

    /// Inspects the target volume association off-lock.
    pub(crate) fn inspect_storage(&self) -> serde_json::Value {
        self.persistent_volumes
            .inspect(&self.storage.storage_ref, self.storage.attachment_generation)
    }

    /// Runs source projection, Docker ingress admission, Gateway Create, and credential mount proof off-lock
    /// strictly under `ExecutionContext` (zero independent 120s timeout, contact-point permits, C7, A3, A10).
    pub(crate) fn execute_create_off_lock(
        &self,
        spec: SandboxSpec,
        policy: SandboxPolicy,
        mounts: &[StorageMount],
        carrier: &mut Option<crate::credential_carrier::CredentialCarrier>,
        ctx: &ExecutionContext,
        started: &AtomicBool,
    ) -> CreateOffLockOutcome {
        use crate::openshell_address::BoundAddress;

        if ctx.check_gate().is_err() {
            return CreateOffLockOutcome::PreContactErr("sandbox Create aborted before contact");
        }
        let projection = match self
            .source_projection
            .as_ref()
            .map(|projection| projection.prepare(&self.name, mounts))
            .transpose()
        {
            Ok(projection) => projection,
            Err(reason) => return CreateOffLockOutcome::PreContactErr(reason),
        };
        if ctx.check_gate().is_err() {
            return CreateOffLockOutcome::PreContactErr("sandbox Create aborted before contact");
        }
        if let Some(ingress) = &self.docker_ingress
            && let Err(reason) = ingress.admit(&self.name)
        {
            return CreateOffLockOutcome::PreContactErr(reason);
        }
        if let Some(path) = &projection
            && let Some(carrier) = carrier.as_mut()
            && let Some(first) = mounts.iter().position(|mount| mount.credential.is_some())
        {
            carrier.record_projection(path.clone(), first);
        }
        if ctx.check_gate().is_err() {
            return CreateOffLockOutcome::PreContactErr("sandbox Create deadline exceeded");
        }
        let started_at = Instant::now();
        let scope = incarnation_scope_for(&self.client, &self.physical_epoch);
        let mut rows = [incarnation_row_for(scope, &self.incarnation)];
        let Ok(address) = BoundAddress::from_rows(scope, &mut rows, &self.incarnation.id) else {
            return CreateOffLockOutcome::PreContactErr("sandbox Create original address conflicts");
        };
        // Contact-point permit immediately before Gateway Create RPC (A3).
        if ctx.check_gate().is_err() {
            return CreateOffLockOutcome::PreContactErr("sandbox Create aborted before contact");
        }
        started.store(true, Ordering::SeqCst);
        let raced = tokio::task::block_in_place(|| {
            self.runtime.block_on(race_execution_context(
                self.client.create_projected_incarnation(
                    &address,
                    self.request.request_id(),
                    spec,
                    policy,
                    (mounts, projection.as_deref()),
                    tokio::time::Instant::from_std(ctx.deadline_at),
                ),
                ctx,
            ))
        });
        let result = match raced {
            Ok(result) => result,
            Err(_) => {
                return CreateOffLockOutcome::Uncertain {
                    loss: CreateCertaintyLossPoint::CreateRequestUnproved,
                    reason: "sandbox Create interrupted after contact",
                    elapsed: started_at.elapsed(),
                };
            }
        };
        match result {
            Ok(IncarnationCreate::Ready(sandbox)) => {
                let credential_mismatch = carrier.as_ref().is_some_and(|carrier| {
                    tokio::task::block_in_place(|| {
                        self.runtime.block_on(race_execution_context(
                            crate::resource_summary::observe_credential_mounts(
                                &self.docker_socket,
                                &sandbox.id,
                                &sandbox.name,
                            ),
                            ctx,
                        ))
                    })
                    .ok()
                    .flatten()
                    .ok_or("credential mount proof unavailable")
                    .and_then(|rows| carrier.verify_mounts(&rows))
                    .is_err()
                });
                CreateOffLockOutcome::Ready {
                    sandbox,
                    credential_mismatch,
                }
            }
            Ok(IncarnationCreate::Rejected(resident)) => CreateOffLockOutcome::Rejected {
                absent: resident.is_none(),
                resident_id: resident.map(|sandbox| sandbox.id),
            },
            Err(failure) => {
                let (loss, reason) = match failure {
                    IncarnationCreateFailure::ObservationUnproved(reason) => {
                        (CreateCertaintyLossPoint::CreateRequestUnproved, reason)
                    }
                    IncarnationCreateFailure::Unproved(_, loss) => {
                        (loss, "sandbox Create provider result unproved")
                    }
                };
                CreateOffLockOutcome::Uncertain {
                    loss,
                    reason,
                    elapsed: started_at.elapsed(),
                }
            }
        }
    }
}

/// Owned snapshot for opening a Sandbox Worker Shim bridge off-lock (C7).
pub(crate) struct BridgeOpenPlan {
    pub(crate) prove: ProvePlan,
    pub(crate) route_projection: OuterRouteProjection,
}

/// Result of planning a Sandbox bridge open inside the owner loop.
pub(crate) enum BridgeOpenDecision {
    AlreadyOpen,
    NotReady,
    Execute(Box<BridgeOpenPlan>),
}

impl BridgeOpenPlan {
    /// Proves the incarnation and executes `OpenBridge` natively async under `ExecutionContext` (C7, A3, A10).
    pub(crate) async fn execute_incarnation_bridge(
        &self,
        request: &LifecycleEffectRequest,
        mut bootstrap: WorkerBootstrapRequest,
        ctx: &ExecutionContext,
    ) -> Result<Option<(OpenSandboxBridge, WorkerBootstrapMonitor)>, &'static str> {
        let Ok(sandbox) = self.prove.prove_before_async(ctx).await else {
            return Ok(None);
        };
        if ctx.check_gate().is_err() {
            return Err("bridge open aborted");
        }
        bootstrap.sandbox_id.clone_from(&sandbox.id);
        let routes = Some(self.route_projection.clone());
        let outcome = race_execution_context(
            self.prove.client.execute_lifecycle_effect(
                request,
                #[cfg(test)]
                None,
                None,
                Some(bootstrap),
                routes,
                #[cfg(test)]
                None,
            ),
            ctx,
        )
        .await
        .map_err(|_| "bridge result unavailable")?
        .map_err(|_| "bridge result unavailable")?;
        match outcome {
            LifecycleEffectResult::BridgeOpened {
                bridge,
                exec_monitor,
            } => {
                if !harness_bridge_is_live(Some(&bridge), Some(&exec_monitor)) {
                    return Err("bridge result unavailable");
                }
                Ok(Some((bridge, exec_monitor)))
            }
            _ => Err("bridge result conflicts with its original"),
        }
    }
}

/// Owned snapshot for closing a Sandbox Worker Shim bridge off-lock (C7).
pub(crate) struct BridgeClosePlan {
    pub(crate) prove: ProvePlan,
}

impl BridgeClosePlan {
    /// Closes one taken bridge handle against the Gateway natively async under `ExecutionContext` (C7, A10).
    pub(crate) async fn execute_close_off_lock(
        &self,
        request: &LifecycleEffectRequest,
        bridge: OpenSandboxBridge,
        ctx: &ExecutionContext,
    ) {
        if ctx.check_gate().is_err() {
            return;
        }
        let _ = race_execution_context(
            self.prove.client.execute_lifecycle_effect(
                request,
                #[cfg(test)]
                None,
                Some(bridge),
                None,
                None,
                #[cfg(test)]
                None,
            ),
            ctx,
        )
        .await;
    }
}

/// Owned snapshot for re-proving an already-stopped incarnation off-lock (C7).
pub(crate) struct StopReprovePlan {
    pub(crate) identity: HostIdentity,
    pub(crate) original: SandboxIncarnation,
    pub(crate) name: String,
    pub(crate) client: NanoHostOpenShellClient,
    pub(crate) runtime: Handle,
    pub(crate) persistent_volumes: PersistentVolumeStore,
    pub(crate) docker_socket: PathBuf,
    pub(crate) run_root: PathBuf,
    pub(crate) physical_epoch: String,
    pub(crate) docker_ingress: Option<crate::docker_ingress::DockerIngressHandle>,
    pub(crate) source_projection: Option<crate::sandbox_stop::SourceProjection>,
    #[cfg(test)]
    pub(crate) fixture_stop_cgroup_root: Option<PathBuf>,
}

/// Outcome of off-lock stopped-incarnation re-proof (C7).
pub(crate) enum StopReproveOutcome {
    Deleted,
    Pending { shared_host_dead: bool },
}

impl StopReprovePlan {
    /// Executes physical absence re-proof without holding `EpochCoordinator`, strictly bounded by `ExecutionContext`.
    pub(crate) fn execute(&self, ctx: &ExecutionContext) -> StopReproveOutcome {
        use crate::openshell_address::BoundAddress;

        let reprove = (|| -> Result<(), &'static str> {
            ctx.check_gate()
                .map_err(|_| "original Sandbox stop re-proof allowance ended")?;
            let admitted = self
                .docker_ingress
                .as_ref()
                .ok_or("Docker admission unavailable")?
                .closed_mutations(&self.name)?
                .ok_or("original Docker mutations remain unproved")?;
            let sources = self.source_projection.as_ref();
            #[cfg(not(test))]
            if sources.is_none() {
                return Err("Sandbox source projections unavailable");
            }
            #[cfg(test)]
            if sources.is_none() && self.fixture_stop_cgroup_root.is_none() {
                return Err("Sandbox source projections unavailable");
            }
            ctx.check_gate()
                .map_err(|_| "original Sandbox stop re-proof allowance ended")?;
            if let Some(sources) = sources {
                sources.require_absent(&self.name)?;
                sources.require_carrier_absent(&self.run_root, &self.name)?;
            }
            ctx.check_gate()
                .map_err(|_| "original Sandbox stop re-proof allowance ended")?;
            let native = self.original.native_id.as_deref();
            tokio::task::block_in_place(|| {
                self.runtime.block_on(async {
                    race_execution_context(
                        async {
                            if native.is_none() {
                                if !admitted.is_empty() {
                                    return Err("rejected Create has retained Docker mutations");
                                }
                                let scope =
                                    incarnation_scope_for(&self.client, &self.physical_epoch);
                                let mut rows = [incarnation_row_for(scope, &self.original)];
                                let address =
                                    BoundAddress::from_rows(scope, &mut rows, &self.original.id)
                                        .map_err(|_| "rejected Create stop address conflicts")?;
                                if self
                                    .client
                                    .observe_create_rejection_scope(&address)
                                    .await?
                                    .is_some()
                                {
                                    return Err("rejected Create is present in Gateway inventory");
                                }
                            }
                            crate::sandbox_stop::StopContainers::observe(
                                &self.docker_socket,
                                &self.name,
                                native,
                                admitted,
                                #[cfg(test)]
                                self.fixture_stop_cgroup_root.as_deref(),
                            )
                            .await?
                            .prove_absent()
                            .await
                        },
                        ctx,
                    )
                    .await
                    .map_err(|_| "original Sandbox stop re-proof allowance ended")?
                })
            })?;
            ctx.check_gate()
                .map_err(|_| "original Sandbox stop re-proof allowance ended")?;
            self.persistent_volumes
                .require_stopped_writer_detached(&self.name, &self.original.storage)
        })();
        match reprove {
            Ok(()) => StopReproveOutcome::Deleted,
            Err(stage) if self.original.native_id.is_none() => {
                eprintln!("nanohost rejected Create stop re-proof pending: {stage}");
                let shared_host_dead = self
                    .docker_ingress
                    .as_ref()
                    .is_none_or(|ingress| !ingress.is_live())
                    || self
                        .source_projection
                        .as_ref()
                        .is_none_or(|sources| sources.require_closed_gate().is_err());
                StopReproveOutcome::Pending { shared_host_dead }
            }
            Err(_) => StopReproveOutcome::Pending {
                shared_host_dead: false,
            },
        }
    }
}

/// Owned snapshot for stopping an active admitted incarnation off-lock (C7).
pub(crate) struct StopOriginalPlan {
    pub(crate) identity: HostIdentity,
    #[cfg(test)]
    pub(crate) cas: HostIdentity,
    pub(crate) original: SandboxIncarnation,
    pub(crate) name: String,
    pub(crate) resources: IncarnationResources,
    pub(crate) client: NanoHostOpenShellClient,
    pub(crate) runtime: Handle,
    pub(crate) persistent_volumes: PersistentVolumeStore,
    pub(crate) docker_socket: PathBuf,
    pub(crate) run_root: PathBuf,
    pub(crate) docker_ingress: Option<crate::docker_ingress::DockerIngressHandle>,
    pub(crate) source_projection: Option<crate::sandbox_stop::SourceProjection>,
    #[cfg(test)]
    pub(crate) fixture_stop_cgroup_root: Option<PathBuf>,
}

/// Outcome of off-lock physical Stop execution (C7).
pub(crate) enum StopOriginalOutcome {
    Deleted {
        resource_summary: Option<serde_json::Value>,
    },
    Pending {
        shared_host_dead: bool,
    },
}

impl StopOriginalPlan {
    /// Executes physical container freeze/kill/remove, source withdrawal, volume detach, and provider cleanup
    /// off-lock, taking a fresh `ExecutionContext` gate permit before every mutating step (C7, A3, A10).
    pub(crate) fn execute(
        &mut self,
        rejected_create_absent: bool,
        ctx: &ExecutionContext,
    ) -> StopOriginalOutcome {
        let stop_res = (|| -> Result<Option<serde_json::Value>, std::borrow::Cow<'static, str>> {
            let stop_deadline = self
                .original
                .stop_deadline
                .ok_or("original Sandbox stop allowance unavailable")?;
            let mut stop_ctx = ctx.clone();
            stop_ctx.deadline_at = stop_ctx.deadline_at.min(stop_deadline);
            stop_ctx
                .check_gate()
                .map_err(|_| "original Sandbox stop allowance ended")?;
            let ingress = self
                .docker_ingress
                .as_ref()
                .ok_or("Docker admission unavailable")?;
            let sources = self.source_projection.as_ref();
            #[cfg(not(test))]
            if sources.is_none() {
                return Err("Sandbox source projections unavailable".into());
            }
            #[cfg(test)]
            if sources.is_none() && self.fixture_stop_cgroup_root.is_none() {
                return Err("Sandbox source projections unavailable".into());
            }
            let admitted = tokio::task::block_in_place(|| {
                stop_ctx
                    .check_gate()
                    .map_err(|_| "original Sandbox stop allowance ended")?;
                let mut joined = ingress.close(&self.name)?;
                while joined.is_none() && stop_ctx.check_gate().is_ok() {
                    let wait = Duration::from_millis(20).min(stop_ctx.remaining());
                    if wait.is_zero() {
                        break;
                    }
                    std::thread::sleep(wait);
                    if stop_ctx.check_gate().is_err() {
                        break;
                    }
                    joined = ingress.close(&self.name)?;
                }
                joined.ok_or("original Docker mutations remain unproved")
            })?;
            let native = self.original.native_id.as_deref();
            if native.is_none() && (!rejected_create_absent || !admitted.is_empty()) {
                return Err("original native Sandbox identity unavailable".into());
            }
            self.resources.bridge.take();
            stop_ctx
                .check_gate()
                .map_err(|_| "original Sandbox stop allowance ended")?;
            let containers = tokio::task::block_in_place(|| {
                self.runtime.block_on(async {
                    race_execution_context(
                        crate::sandbox_stop::StopContainers::observe(
                            &self.docker_socket,
                            &self.name,
                            native,
                            admitted,
                            #[cfg(test)]
                            self.fixture_stop_cgroup_root.as_deref(),
                        ),
                        &stop_ctx,
                    )
                    .await
                    .map_err(|_| "original Sandbox stop allowance ended")?
                })
            })?;
            // Never swallow a cancel/deadline/epoch abort during pre-delete observation and proceed to freeze (A3).
            stop_ctx
                .check_gate()
                .map_err(|_| "original Sandbox stop allowance ended")?;
            let resource_summary = match native {
                Some(native) => tokio::task::block_in_place(|| {
                    self.runtime.block_on(async {
                        race_execution_context(
                            observe_sandbox_before_stop(
                                crate::resource_summary::observe_before_delete(
                                    &self.docker_socket,
                                    native,
                                    &self.name,
                                ),
                                stop_ctx.deadline_at.into(),
                            ),
                            &stop_ctx,
                        )
                        .await
                    })
                })
                .map_err(|_| "original Sandbox stop allowance ended")?,
                None => None,
            };
            // Fresh contact-point permit before cgroup freeze (A3).
            stop_ctx
                .check_gate()
                .map_err(|_| "original Sandbox stop allowance ended")?;
            containers.freeze_before(&stop_ctx)?;
            stop_ctx
                .check_gate()
                .map_err(|_| "original Sandbox stop allowance ended")?;
            if let Some(sources) = sources {
                sources.withdraw(&self.name)?;
            }
            if let Some(carrier) = self.resources.credentials.as_mut() {
                carrier.withdraw_sources()?;
            }
            // Fresh contact-point permit before cgroup kill (A3).
            stop_ctx
                .check_gate()
                .map_err(|_| "original Sandbox stop allowance ended")?;
            containers.kill_join_before(&stop_ctx)?;
            if let Some(monitor) = self.resources.bootstrap.take() {
                monitor.discard_after_sandbox_deletion();
            }
            stop_ctx
                .check_gate()
                .map_err(|_| "original Sandbox stop allowance ended")?;
            if let Some(carrier) = self.resources.credentials.as_mut() {
                carrier.remove_after_absence()?;
                self.resources.credentials = None;
                self.resources.credential_view = None;
            }
            if let Some(sources) = sources {
                sources.require_absent(&self.name)?;
                sources.require_carrier_absent(&self.run_root, &self.name)?;
            }
            stop_ctx
                .check_gate()
                .map_err(|_| "original Sandbox stop allowance ended")?;
            tokio::task::block_in_place(|| {
                self.runtime.block_on(async {
                    race_execution_context(
                        containers.remove_and_prove(stop_ctx.deadline_at),
                        &stop_ctx,
                    )
                    .await
                    .map_err(|_| "original Sandbox stop allowance ended")?
                })
            })?;
            stop_ctx
                .check_gate()
                .map_err(|_| "original Sandbox stop allowance ended")?;
            self.persistent_volumes
                .detach_stopped_writer(&self.name, &self.original.storage)?;
            if !self.resources.providers.is_empty() {
                stop_ctx
                    .check_gate()
                    .map_err(|_| "original Sandbox stop allowance ended")?;
                tokio::task::block_in_place(|| {
                    self.runtime.block_on(async {
                        race_execution_context(
                            self.client.remove_static_providers(&self.resources.providers),
                            &stop_ctx,
                        )
                        .await
                        .map_err(|_| "Sandbox Provider cleanup unproved")?
                        .map_err(|_| "Sandbox Provider cleanup unproved")
                    })
                })?;
                self.resources.providers.clear();
            }
            stop_ctx
                .check_gate()
                .map_err(|_| "original Sandbox stop allowance ended")?;
            Ok(resource_summary)
        })();
        match stop_res {
            Ok(resource_summary) => StopOriginalOutcome::Deleted { resource_summary },
            Err(stage) => {
                eprintln!("nanohost Sandbox stop pending: {stage}");
                let shared_host_dead = self
                    .docker_ingress
                    .as_ref()
                    .is_none_or(|ingress| !ingress.is_live())
                    || self
                        .source_projection
                        .as_ref()
                        .is_none_or(|sources| sources.require_closed_gate().is_err());
                if !shared_host_dead
                    && let Some(ingress) = self.docker_ingress.as_ref()
                {
                    let _ = ingress.close(&self.name);
                }
                StopOriginalOutcome::Pending { shared_host_dead }
            }
        }
    }
}

/// Dispatch result from planning one physical Stop iteration inside the owner loop (C7).
pub(crate) enum StopPlan {
    Reprove(Box<StopReprovePlan>),
    Original(Box<StopOriginalPlan>),
    Unmaterialized,
    Refused,
    EpochFault(Option<JoinHandle<()>>),
}

/// Owned snapshot for executing `transfer.import` off-lock (C7).
pub(crate) struct ImportPlan {
    pub(crate) prove: ProvePlan,
}

/// Outcome of off-lock `transfer.import` execution (C7).
pub(crate) enum ImportOffLockOutcome {
    Succeeded(serde_json::Value),
    /// Non-cancel error that requires exact Sandbox cleanup before classifying failure.
    FailedNeedsCleanup,
    /// Interrupted/timed-out or native-unproved error without cleanup conversion.
    Unproved(&'static str),
}

impl ImportPlan {
    /// Prepares static-provider binding and validates/reads the sealed body into a `ZeroizingString`
    /// BEFORE any contact-point permit or `providers` mutation (C7, A7).
    pub(crate) fn prepare_static_provider_off_lock(
        &self,
        request_id: &str,
        relative_path: &Path,
        entry: &crate::sandbox_bridge::ImportEntry,
        metadata: &serde_json::Value,
        ctx: &ExecutionContext,
    ) -> Result<
        (
            crate::openshell_provider_delivery::StaticProviderBinding,
            ZeroizingString,
            u64,
        ),
        &'static str,
    > {
        ctx.check_gate()
            .map_err(|_| "reference.import Provider aborted before contact")?;
        let binding = crate::openshell_provider_delivery::prepare_static_binding(metadata)
            .map_err(|_| "reference.import Provider intent invalid")?;
        if metadata.get("expectedReceiptId").is_some() {
            return Err("reference.import Provider replacement unavailable");
        }
        let file = match entry {
            crate::sandbox_bridge::ImportEntry::File {
                executable: false,
                file,
            } if file.length() > 0 && file.length() <= 1024 * 1024 => file,
            _ => return Err("reference.import Provider carriage invalid"),
        };
        let request = FileEffectRequest {
            artifact_submission: false,
            request_id: request_id.into(),
            sandbox_id: self.prove.sandbox.name.clone(),
            slot: "runtime-credential".into(),
            relative_path: relative_path.to_path_buf(),
            sha256: file.digest().into(),
            byte_length: file.length(),
            kind: FileEffectKind::ImportReference { executable: false },
            presence: FileEffectPresence::Required,
        };
        request
            .validate()
            .map_err(|_| "reference.import Provider address invalid")?;
        let mut source = read_import_staging(file, &request)
            .map_err(|_| "reference.import Provider sealed body invalid")?;
        let mut bytes = vec![0_u8; file.length() as usize];
        std::io::Read::read_exact(&mut source, &mut bytes)
            .map_err(|_| "reference.import Provider body incomplete")?;
        let material = match String::from_utf8(bytes) {
            Ok(text) => ZeroizingString::new(text),
            Err(err) => {
                let mut raw = err.into_bytes();
                raw.fill(0);
                return Err("reference.import Provider material encoding invalid");
            }
        };
        Ok((binding, material, file.length()))
    }

    /// Activates one static provider off-lock under `ExecutionContext` (no independent 90s timeout, C7, A10).
    pub(crate) fn activate_static_provider_off_lock(
        &self,
        relative_path: &Path,
        byte_length: u64,
        prior: &[crate::openshell_provider_delivery::StaticProviderBinding],
        binding: &crate::openshell_provider_delivery::StaticProviderBinding,
        material: ZeroizingString,
        ctx: &ExecutionContext,
    ) -> ImportOffLockOutcome {
        use crate::openshell_provider::ProviderRefusal;
        if ctx.check_gate().is_err() {
            return ImportOffLockOutcome::Unproved("reference.import failed or unknown");
        }
        let secret = material.to_owned_secret();
        drop(material);
        let result = tokio::task::block_in_place(|| {
            self.prove.runtime.block_on(race_execution_context(
                self.prove
                    .client
                    .activate_static_provider(&self.prove.sandbox, prior, binding, secret),
                ctx,
            ))
        })
        .unwrap_or(Err(ProviderRefusal::NativeUnproved));
        match result {
            Ok(proof) => ImportOffLockOutcome::Succeeded(serde_json::json!({
                "byteLength": byte_length,
                "reference": format!(
                    "sandbox://{}/runtime-credential/{}",
                    self.prove.incarnation.id,
                    relative_path.display()
                ),
                "providerProtection": proof,
            })),
            Err(ProviderRefusal::NativeUnproved) => {
                ImportOffLockOutcome::Unproved("reference.import failed or unknown")
            }
            Err(_) => ImportOffLockOutcome::FailedNeedsCleanup,
        }
    }

    /// Imports one verified regular file or directory off-lock under `ExecutionContext` (C7, A3, A10).
    pub(crate) fn import_file_or_dir_off_lock(
        &self,
        request_id: &str,
        slot: &str,
        relative_path: &Path,
        entry: &crate::sandbox_bridge::ImportEntry,
        ctx: &ExecutionContext,
        started: &AtomicBool,
    ) -> ImportOffLockOutcome {
        let (sha256, byte_length, kind) = match entry {
            crate::sandbox_bridge::ImportEntry::File { executable, file } => (
                file.digest(),
                file.length(),
                FileEffectKind::ImportReference {
                    executable: *executable,
                },
            ),
            crate::sandbox_bridge::ImportEntry::Directory => {
                ("", 0, FileEffectKind::ImportDirectory)
            }
        };
        let request = FileEffectRequest {
            artifact_submission: false,
            request_id: request_id.to_string(),
            sandbox_id: self.prove.sandbox.name.clone(),
            slot: slot.to_string(),
            relative_path: relative_path.to_path_buf(),
            sha256: sha256.to_string(),
            byte_length,
            kind,
            presence: FileEffectPresence::Required,
        };
        if request.validate().is_err() {
            return ImportOffLockOutcome::Unproved("reference.import request rejected");
        }
        if ctx.check_gate().is_err() {
            return ImportOffLockOutcome::Unproved("reference.import aborted before contact");
        }
        let mut source = match entry {
            crate::sandbox_bridge::ImportEntry::File { file, .. } => {
                match read_import_staging(file, &request) {
                    Ok(source) => Some(source),
                    Err(_) => return ImportOffLockOutcome::FailedNeedsCleanup,
                }
            }
            crate::sandbox_bridge::ImportEntry::Directory => None,
        };
        let mut empty_source = std::io::empty();
        let source: &mut dyn std::io::Read = match source.as_mut() {
            Some(source) => source,
            None => &mut empty_source,
        };
        let Ok(command) = request.helper_command() else {
            return ImportOffLockOutcome::FailedNeedsCleanup;
        };
        let expected = if kind == FileEffectKind::ImportDirectory {
            String::new()
        } else {
            format!("{} {}\n", request.sha256, request.byte_length)
        };
        // Contact-point permit immediately before mutating exec_sandbox_interactive RPC (A3).
        if ctx.check_gate().is_err() {
            return ImportOffLockOutcome::Unproved("reference.import aborted before contact");
        }
        started.store(true, Ordering::SeqCst);
        let mut acknowledgement = Vec::new();
        let result = tokio::task::block_in_place(|| {
            self.prove.runtime.block_on(race_execution_context(
                self.prove.client.exec_sandbox_interactive(
                    &self.prove.sandbox.name,
                    &command,
                    source,
                    byte_length as usize,
                    &mut acknowledgement,
                    expected.len(),
                ),
                ctx,
            ))
        });
        match result {
            Ok(Ok(result))
                if result.exit_status == 0 && acknowledgement == expected.as_bytes() =>
            {
                let carriage = EffectCarriage::reference(
                    &request.request_id,
                    &format!(
                        "sandbox://{}/{}/{}",
                        self.prove.incarnation.id,
                        request.slot,
                        request.relative_path.display()
                    ),
                    request.byte_length,
                );
                match carriage {
                    Ok(carriage) => match carriage.complete() {
                        Ok(reference) => ImportOffLockOutcome::Succeeded(serde_json::json!({
                            "byteLength": carriage.byte_length(),
                            "reference": reference,
                        })),
                        Err(reason) => ImportOffLockOutcome::Unproved(reason),
                    },
                    Err(_) => ImportOffLockOutcome::FailedNeedsCleanup,
                }
            }
            Ok(Ok(_)) => {
                eprintln!("stage=reference-import outcome=stdout-acknowledgement");
                ImportOffLockOutcome::FailedNeedsCleanup
            }
            Ok(Err(_)) => ImportOffLockOutcome::FailedNeedsCleanup,
            Err(_) => ImportOffLockOutcome::Unproved("reference.import failed or unknown"),
        }
    }

    /// Imports one runtime credential into an owned `CredentialCarrier` off-lock under `ExecutionContext` (C7, A3, A10, A11).
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn import_credential_off_lock(
        &self,
        carrier: &mut crate::credential_carrier::CredentialCarrier,
        request_id: &str,
        slot: &str,
        relative_path: &Path,
        entry: &crate::sandbox_bridge::ImportEntry,
        ctx: &ExecutionContext,
        started: &AtomicBool,
    ) -> Result<serde_json::Value, ImportOffLockOutcome> {
        let crate::sandbox_bridge::ImportEntry::File {
            executable: false,
            file,
        } = entry
        else {
            return Err(ImportOffLockOutcome::FailedNeedsCleanup);
        };
        // Contact-point permit immediately before mutating memory inode (A3).
        if ctx.check_gate().is_err() {
            return Err(ImportOffLockOutcome::Unproved(
                "reference.import aborted before contact",
            ));
        }
        started.store(true, Ordering::SeqCst);
        let mount = if slot == "runtime-credential-replace" {
            let components = relative_path
                .iter()
                .map(|value| {
                    value
                        .to_str()
                        .ok_or(ImportOffLockOutcome::FailedNeedsCleanup)
                })
                .collect::<Result<Vec<_>, _>>()?;
            if components.len() != 3
                || components.iter().any(|value| {
                    value.len() != 64
                        || !value
                            .bytes()
                            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
                })
            {
                return Err(ImportOffLockOutcome::FailedNeedsCleanup);
            }
            carrier
                .replace(
                    &self.prove.sandbox.name,
                    Path::new(components[0]),
                    components[1],
                    components[2],
                    file,
                )
                .map_err(|_| ImportOffLockOutcome::FailedNeedsCleanup)?
        } else {
            carrier
                .import(&self.prove.sandbox.name, relative_path, file)
                .map_err(|_| ImportOffLockOutcome::FailedNeedsCleanup)?
        };
        let rows = tokio::task::block_in_place(|| {
            self.prove.runtime.block_on(race_execution_context(
                crate::resource_summary::observe_credential_mounts(
                    &self.prove.docker_socket,
                    &self.prove.sandbox.id,
                    &self.prove.sandbox.name,
                ),
                ctx,
            ))
        })
        .map_err(|_| ImportOffLockOutcome::Unproved("reference.import failed or unknown"))?
        .ok_or(ImportOffLockOutcome::FailedNeedsCleanup)?;
        carrier
            .verify_mounts(&rows)
            .map_err(|_| ImportOffLockOutcome::FailedNeedsCleanup)?;
        let command = vec![
            "/usr/local/bin/openkit-file-effect".to_string(),
            "credential.verify".to_string(),
            "--path".to_string(),
            mount.target().to_string(),
            "--length".to_string(),
            file.length().to_string(),
        ];
        let mut source = file
            .reader()
            .map_err(|_| ImportOffLockOutcome::FailedNeedsCleanup)?;
        let expected = b"OPENKIT_CREDENTIAL_MOUNT_V1\n";
        let mut acknowledgement = Vec::new();
        let result = tokio::task::block_in_place(|| {
            self.prove.runtime.block_on(race_execution_context(
                self.prove.client.exec_sandbox_interactive(
                    &self.prove.sandbox.name,
                    &command,
                    &mut source,
                    file.length() as usize,
                    &mut acknowledgement,
                    expected.len(),
                ),
                ctx,
            ))
        })
        .map_err(|_| ImportOffLockOutcome::Unproved("reference.import failed or unknown"))?
        .map_err(|_| ImportOffLockOutcome::FailedNeedsCleanup)?;
        if result.exit_status != 0 || acknowledgement != expected {
            return Err(ImportOffLockOutcome::FailedNeedsCleanup);
        }
        let carriage = EffectCarriage::reference(
            request_id,
            &format!(
                "sandbox://{}/{}/{}",
                self.prove.incarnation.id,
                slot,
                relative_path.display()
            ),
            file.length(),
        )
        .map_err(|_| ImportOffLockOutcome::FailedNeedsCleanup)?;
        let reference = carriage
            .complete()
            .map_err(ImportOffLockOutcome::Unproved)?;
        Ok(serde_json::json!({
            "byteLength": carriage.byte_length(),
            "reference": reference,
            "credentialProtection": {
                "ephemeral": true,
                "outsideRetainedStorage": true,
                "excludedFromCapture": true,
                "excludedFromExport": true
            }
        }))
    }
}

/// Owned snapshot for executing `transfer.export` off-lock (C7).
pub(crate) struct ExportPlan {
    pub(crate) prove: ProvePlan,
    pub(crate) file_staging_root: PathBuf,
}

/// Outcome of off-lock `transfer.export` execution (C7).
pub(crate) enum ExportOffLockOutcome {
    Retained(RetainedExportResult),
    Absent,
    NotRegular,
    NeedsCleanup(&'static str),
    Aborted,
}

impl ExportPlan {
    /// Exports one regular file from the proved Sandbox without holding `EpochCoordinator` (C7, A10).
    pub(crate) fn export_file(
        &self,
        request: &FileEffectRequest,
        terminal_barrier_proved: bool,
        final_status: bool,
        ctx: &ExecutionContext,
    ) -> Result<ExportOffLockOutcome, &'static str> {
        if self.prove.sandbox.name.as_str() != request.sandbox_id.as_str() {
            return Err("file.export current sandbox mismatch");
        }
        if request.kind != FileEffectKind::ExportFile
            || (!request.artifact_submission && (!terminal_barrier_proved || !final_status))
        {
            return Err("file.export terminal barrier missing");
        }
        request
            .validate()
            .map_err(|_| "file.export request rejected")?;
        if ctx.check_gate().is_err() {
            return Ok(ExportOffLockOutcome::Aborted);
        }
        let command = request.helper_command()?;
        let mut stage = crate::file_transfer::FileStage::create(
            &self.file_staging_root,
            request.byte_length,
            0,
        )
        .map_err(|_| "file.export capacity unavailable")?;
        if ctx.check_gate().is_err() {
            return Ok(ExportOffLockOutcome::Aborted);
        }
        let mut empty = std::io::empty();
        let result = tokio::task::block_in_place(|| {
            self.prove.runtime.block_on(race_execution_context(
                self.prove.client.exec_sandbox_interactive(
                    &self.prove.sandbox.name,
                    &command,
                    &mut empty,
                    0,
                    &mut stage,
                    request.byte_length as usize,
                ),
                ctx,
            ))
        });
        match result {
            Ok(Ok(result)) if result.exit_status == 0 => {
                match stage_export(request, stage, terminal_barrier_proved) {
                    Ok(retained) => Ok(ExportOffLockOutcome::Retained(retained)),
                    Err(error) => Ok(ExportOffLockOutcome::NeedsCleanup(error)),
                }
            }
            Ok(Ok(result))
                if result.exit_status == 2
                    && result.stdout_bytes == 0
                    && request.presence == FileEffectPresence::Optional =>
            {
                Ok(ExportOffLockOutcome::Absent)
            }
            Ok(Ok(result))
                if request.artifact_submission
                    && result.exit_status == 3
                    && result.stdout_bytes == 0 =>
            {
                Ok(ExportOffLockOutcome::NotRegular)
            }
            Ok(Ok(_)) | Ok(Err(_)) => Ok(ExportOffLockOutcome::NeedsCleanup(
                "file.export failed or unknown",
            )),
            Err(_) => Ok(ExportOffLockOutcome::Aborted),
        }
    }
}

/// Owned snapshot for executing `transfer.collect` off-lock (C7).
pub(crate) struct CollectPlan {
    pub(crate) prove: ProvePlan,
    pub(crate) persistent_volumes: PersistentVolumeStore,
    pub(crate) collection_scan_root: PathBuf,
    pub(crate) native_provider_values: Vec<String>,
}

impl EpochCoordinator {
    /// Returns a cloneable, lock-free handle to persistent volume storage.
    pub(crate) fn persistent_volumes_handle(&self) -> PersistentVolumeStore {
        self.persistent_volumes.clone()
    }

    /// Processes one legacy off-loop executor request on the owner loop while keeping
    /// `HostControl` authoritative for Sandbox facts, provider material, and Epoch health (D1).
    // L4-DELETE: deleted once L4 ports object_executors.rs off HostStateRequest.
    #[allow(dead_code)]
    pub(crate) fn handle_state_request_with_control(
        &mut self,
        req: HostStateRequest,
        control: &mut crate::host_control::HostControl,
        now: Instant,
    ) {
        match req {
            HostStateRequest::ApplyMutation {
                expected,
                mutation,
                reply,
            } => {
                // Capture authority metadata before forwarding into legacy apply_host_mutation.
                let provider_copy = match &mutation {
                    HostMutation::CommitStaticProviderEvidence { binding, material } => Some((
                        expected.incarnation_id.clone(),
                        binding.clone(),
                        crate::staging::SecretBuf::from_string(material.to_owned_secret()),
                    )),
                    _ => None,
                };
                let is_create_bind = matches!(mutation, HostMutation::CreateBindReady { .. });
                let is_stop_deleted = matches!(
                    mutation,
                    HostMutation::StopOriginalDeleted { .. } | HostMutation::StopReproveDeleted
                );
                let res = self.apply_host_mutation(&expected, mutation);
                match &res {
                    Ok(_) => {
                        if is_create_bind
                            && let Some(inc) = self
                                .incarnation_bindings()
                                .and_then(|b| b.admitted_slots.get(&expected.incarnation_id))
                        {
                            let row = self.live_sandboxes.get(&expected.incarnation_id);
                            let facts = crate::host_control::SandboxFacts {
                                incarnation_id: inc.id.clone(),
                                sandbox_id: inc.object_id.clone(),
                                sandbox_binding_ref: String::new(),
                                sandbox_integration_binding_ref: String::new(),
                                origin_physical_epoch: self.physical_epoch.clone(),
                                native_id: inc.native_id.clone(),
                                storage: crate::host_control::SandboxStorageTuple {
                                    storage_ref: inc.storage.storage_ref.clone(),
                                    attachment_generation: inc.storage.attachment_generation,
                                    scope_digest: inc.storage.scope_digest.clone(),
                                    layout_digest: inc.storage.layout_digest.clone(),
                                },
                                credential_view: row.and_then(|r| r.credential_view.clone()),
                                bridge_open: row.is_some_and(|r| r.bridge.is_some()),
                                static_provider_names: row
                                    .map(|r| {
                                        r.providers
                                            .iter()
                                            .map(|p| p.provider_name.clone())
                                            .collect()
                                    })
                                    .unwrap_or_default(),
                                standing_services: Vec::new(),
                                cleanup_facts: None,
                            };
                            control.record_legacy_sandbox_facts(inc.id.clone(), facts);
                        }
                        if let Some((sbx_id, binding, secret)) = provider_copy {
                            control.record_legacy_provider_material(sbx_id, binding, secret);
                        }
                        if is_stop_deleted {
                            control.retire_legacy_sandbox_facts(&expected.incarnation_id);
                        }
                    }
                    Err(HostApplyError::EpochFault(_)) => {
                        if let Some((_, _, secret)) = provider_copy {
                            secret.zero_now();
                        }
                        let _ = control.step(
                            crate::host_control::ControlEvent::InvalidateEpoch {
                                reason: "coordinator_epoch_fault".to_owned(),
                            },
                            now,
                        );
                    }
                    Err(HostApplyError::Mismatch(_)) => {
                        if let Some((_, _, secret)) = provider_copy {
                            secret.zero_now();
                        }
                    }
                }
                let _ = reply.send(res);
            }
            other => self.handle_state_request(other),
        }
    }

    /// Processes one off-loop executor request synchronously in pure memory on the sole owner loop (C7, Boundary #1).
    // L4-DELETE: replaced by HostControl::step / HostControl::publish on the owner loop (D1).
    pub(crate) fn handle_state_request(&mut self, req: HostStateRequest) {
        match req {
            HostStateRequest::PersistentVolumesHandle { ctx, reply } => {
                if !reply.is_closed() && ctx.check_gate().is_ok() {
                    let _ = reply.send(self.persistent_volumes_handle());
                }
            }
            HostStateRequest::IncarnationIdForName { name, reply } => {
                let _ = reply.send(self.incarnation_id_for_name(&name).map(str::to_owned));
            }
            HostStateRequest::HasNoLiveSandbox {
                sandbox_name,
                reply,
            } => {
                let _ = reply.send(self.has_no_live_sandbox(&sandbox_name));
            }
            HostStateRequest::LookupStopStorage {
                incarnation_id,
                physical_epoch,
                ctx,
                reply,
            } => {
                if !reply.is_closed() && ctx.check_gate().is_ok() {
                    let storage = self
                        .stopped_storage(&incarnation_id, &physical_epoch)
                        .or_else(|| self.admitted_storage(&incarnation_id, &physical_epoch))
                        .cloned();
                    let _ = reply.send(storage);
                }
            }
            HostStateRequest::BeginCreatePlan {
                object_id,
                incarnation_id,
                expected_epoch,
                request,
                storage,
                ctx,
                reply,
            } => {
                if !reply.is_closed() && ctx.check_gate().is_ok() {
                    let plan = self
                        .begin_create_plan_for_object(
                            &object_id,
                            &incarnation_id,
                            &expected_epoch,
                            &request,
                            &storage,
                            ctx.exec_id,
                        )
                        .map(Box::new);
                    let _ = reply.send(plan);
                }
            }
            HostStateRequest::BeginBridgeOpenPlan {
                incarnation_id,
                generation,
                ctx,
                reply,
            } => {
                if !reply.is_closed() && ctx.check_gate().is_ok() {
                    let decision =
                        self.begin_bridge_open_plan(&incarnation_id, generation, ctx.exec_id);
                    let _ = reply.send(decision);
                }
            }
            HostStateRequest::BeginBridgeClosePlan {
                incarnation_id,
                generation,
                ctx,
                reply,
            } => {
                if !reply.is_closed() && ctx.check_gate().is_ok() {
                    let plan = self
                        .begin_bridge_close_plan(&incarnation_id, generation, ctx.exec_id)
                        .map(Box::new);
                    let _ = reply.send(plan);
                }
            }
            HostStateRequest::BeginStopPlan {
                incarnation_id,
                origin,
                name,
                stop_deadline,
                ctx,
                reply,
            } => {
                if !reply.is_closed() && ctx.check_gate().is_ok() {
                    let plan = self.begin_stop_plan(
                        &incarnation_id,
                        &origin,
                        &name,
                        stop_deadline,
                        ctx.exec_id,
                    );
                    let _ = reply.send(plan);
                }
            }
            HostStateRequest::PlanTransferImport {
                incarnation_id,
                generation,
                ctx,
                reply,
            } => {
                if !reply.is_closed() && ctx.check_gate().is_ok() {
                    let plan = self
                        .plan_transfer_import(&incarnation_id, generation, ctx.exec_id)
                        .map(Box::new);
                    let _ = reply.send(plan);
                }
            }
            HostStateRequest::PlanTransferExport {
                incarnation_id,
                ctx,
                reply,
            } => {
                if !reply.is_closed() && ctx.check_gate().is_ok() {
                    let plan = self
                        .plan_transfer_export(&incarnation_id, ctx.exec_id)
                        .map(Box::new);
                    let _ = reply.send(plan);
                }
            }
            HostStateRequest::PlanTransferCollect {
                sandbox_name,
                storage_ref,
                scope_digest,
                attachment_generation,
                ctx,
                reply,
            } => {
                if !reply.is_closed() && ctx.check_gate().is_ok() {
                    let plan = self
                        .plan_transfer_collect(
                            &sandbox_name,
                            &storage_ref,
                            &scope_digest,
                            attachment_generation,
                            ctx.exec_id,
                        )
                        .map(Box::new);
                    let _ = reply.send(plan);
                }
            }
            HostStateRequest::ApplyMutation {
                expected,
                mutation,
                reply,
            } => {
                let res = self.apply_host_mutation(&expected, mutation);
                let _ = reply.send(res);
            }
            HostStateRequest::TakeBridgeForClose {
                expected,
                ctx,
                reply,
            } => {
                if !reply.is_closed() && ctx.check_gate().is_ok() {
                    let res =
                        self.apply_host_mutation(&expected, HostMutation::BridgeTakeForClose);
                    let _ = reply.send(res);
                }
            }
        }
    }

    /// Single atomic CAS commit point for all Host state mutations (C7, Boundary #2, A12).
    ///
    /// Validates the full 6-tuple `HostIdentity` `(object_id, incarnation_id, attachment_generation,
    /// exec_id, expected_native_id, expected_transfer_exec_id)` AND all row preconditions BEFORE
    /// changing any state, closing any ingress, or requesting any Epoch fence.
    // L4-DELETE: replaced by HostControl::publish + HostControl::exited (D1, D7).
    pub(crate) fn apply_host_mutation(
        &mut self,
        expected: &HostIdentity,
        mutation: HostMutation,
    ) -> Result<HostApplyOutcome, HostApplyError> {
        let matches_6tuple = |inc: &SandboxIncarnation, require_transfer_owner: bool| -> bool {
            let exec_ok = if require_transfer_owner {
                inc.transfer_exec_id == Some(expected.exec_id)
            } else {
                inc.owner_exec_id == Some(expected.exec_id)
            };
            inc.object_id == expected.object_id
                && inc.id == expected.incarnation_id
                && inc.storage.attachment_generation == expected.attachment_generation
                && inc.native_id == expected.expected_native_id
                && inc.transfer_exec_id == expected.expected_transfer_exec_id
                && exec_ok
        };

        match mutation {
            HostMutation::CreateRetireUnmaterialized { request } => {
                let valid = self.incarnation_bindings().is_some_and(|bindings| {
                    bindings
                        .admitted_slots
                        .get(&expected.incarnation_id)
                        .is_some_and(|inc| {
                            matches_6tuple(inc, false)
                                && inc.original_request == request.request_id()
                                && inc.attempt == request.attempt_lineage()
                                && inc.native_id.is_none()
                                && inc.stop_deadline.is_none()
                        })
                });
                if !valid {
                    return Err(HostApplyError::Mismatch("create retire identity mismatch"));
                }
                let empty_resources =
                    self.live_sandboxes
                        .get(&expected.incarnation_id)
                        .is_none_or(|row| {
                            row.sandbox.is_none()
                                && row.credentials.is_none()
                                && row.bridge.is_none()
                                && row.bootstrap.is_none()
                                && row.providers.is_empty()
                        });
                if !empty_resources {
                    return Err(HostApplyError::Mismatch(
                        "create retire resources non-empty",
                    ));
                }
                if let Some(bindings) = self.incarnation_bindings_mut() {
                    bindings.admitted_slots.remove(&expected.incarnation_id);
                }
                self.live_sandboxes.remove(&expected.incarnation_id);
                Ok(HostApplyOutcome::Unit)
            }
            HostMutation::CreateBindReady { sandbox, carrier } => {
                // Validate ALL preconditions BEFORE mutating either `admitted_slots` or `live_sandboxes` (A12).
                let valid_slot = self.incarnation_bindings().is_some_and(|bindings| {
                    bindings
                        .admitted_slots
                        .get(&expected.incarnation_id)
                        .is_some_and(|inc| {
                            matches_6tuple(inc, false) && inc.stop_deadline.is_none()
                        })
                });
                if !valid_slot {
                    return Err(HostApplyError::Mismatch("sandbox Create CAS mismatch"));
                }
                if !self.live_sandboxes.contains_key(&expected.incarnation_id) {
                    return Err(HostApplyError::Mismatch(
                        "sandbox Create lost its original resources",
                    ));
                }
                let bindings = self
                    .incarnation_bindings_mut()
                    .ok_or(HostApplyError::Mismatch("sandbox Create lost its original reservation"))?;
                let inc = bindings
                    .admitted_slots
                    .get_mut(&expected.incarnation_id)
                    .ok_or(HostApplyError::Mismatch("sandbox Create CAS mismatch"))?;
                inc.native_id = Some(sandbox.id.clone());
                inc.owner_exec_id = None;
                #[cfg(test)]
                {
                    self.current_sandbox = Some(sandbox.clone());
                }
                let row = self
                    .live_sandboxes
                    .get_mut(&expected.incarnation_id)
                    .expect("validated live_sandboxes row");
                row.sandbox = Some(sandbox);
                if let Some(carrier) = carrier {
                    row.credential_view = Some(carrier.mount_view());
                    row.credentials = Some(carrier);
                }
                Ok(HostApplyOutcome::Unit)
            }
            HostMutation::CreateRejectedBeginStop {
                name,
                resident_id,
                carrier,
                stop_deadline,
            } => {
                let valid = self.incarnation_bindings().is_some_and(|bindings| {
                    bindings
                        .admitted_slots
                        .get(&expected.incarnation_id)
                        .is_some_and(|inc| {
                            matches_6tuple(inc, false) && inc.stop_deadline.is_none()
                        })
                });
                if !valid {
                    return Err(HostApplyError::Mismatch("sandbox Create CAS mismatch"));
                }
                let original = {
                    let bindings = self
                        .incarnation_bindings_mut()
                        .ok_or(HostApplyError::Mismatch("sandbox Create CAS mismatch"))?;
                    let inc = bindings
                        .admitted_slots
                        .get_mut(&expected.incarnation_id)
                        .ok_or(HostApplyError::Mismatch("sandbox Create CAS mismatch"))?;
                    inc.native_id = resident_id.clone();
                    inc.stop_deadline = Some(stop_deadline);
                    inc.clone()
                };
                let mut resources = self
                    .live_sandboxes
                    .remove(&expected.incarnation_id)
                    .unwrap_or_default();
                if let Some(carrier) = carrier {
                    resources.credential_view = Some(carrier.mount_view());
                    resources.credentials = Some(carrier);
                }
                let next_identity = HostIdentity {
                    object_id: original.object_id.clone(),
                    incarnation_id: expected.incarnation_id.clone(),
                    attachment_generation: expected.attachment_generation,
                    exec_id: expected.exec_id,
                    expected_native_id: resident_id,
                    expected_transfer_exec_id: original.transfer_exec_id,
                };
                Ok(HostApplyOutcome::StopPlan(Box::new(StopOriginalPlan {
                    #[cfg(test)]
                    cas: next_identity.clone(),
                    identity: next_identity,
                    original,
                    name,
                    resources,
                    client: self.client.clone(),
                    runtime: self.runtime.clone(),
                    persistent_volumes: self.persistent_volumes.clone(),
                    docker_socket: self.image_backend.docker_socket().to_path_buf(),
                    run_root: self.run_root.clone(),
                    docker_ingress: self.docker_ingress.as_ref().map(|ingress| ingress.handle()),
                    source_projection: self.source_projection.clone(),
                    #[cfg(test)]
                    fixture_stop_cgroup_root: self.fixture_stop_cgroup_root.clone(),
                })))
            }
            HostMutation::CreateUncertain {
                request,
                carrier,
                loss,
                elapsed,
            } => {
                // Full 6-tuple check BEFORE any mutation, ingress close, or Epoch fence (A12).
                let valid = self.incarnation_bindings().is_some_and(|bindings| {
                    bindings
                        .admitted_slots
                        .get(&expected.incarnation_id)
                        .is_some_and(|inc| matches_6tuple(inc, false))
                });
                if !valid {
                    return Err(HostApplyError::Mismatch(
                        "sandbox Create uncertain identity mismatch",
                    ));
                }
                if let Some(bindings) = self.incarnation_bindings_mut()
                    && let Some(inc) = bindings.admitted_slots.get_mut(&expected.incarnation_id)
                {
                    inc.owner_exec_id = None;
                }
                if let Some(carrier) = carrier
                    && let Some(row) = self.live_sandboxes.get_mut(&expected.incarnation_id)
                {
                    row.credential_view = Some(carrier.mount_view());
                    row.credentials = Some(carrier);
                }
                let worker = if self.has_create_sibling(&expected.incarnation_id) {
                    if let Some(ingress) = &self.docker_ingress {
                        let _ = ingress.close(request.sandbox_id());
                    }
                    None
                } else {
                    self.monitor
                        .request_fence_detached(EpochFault::CreateOutcomeUncertain(
                            CreateUncertainty::new(
                                loss,
                                request.sandbox_id(),
                                request.request_id(),
                                elapsed,
                            ),
                        ))
                };
                Ok(HostApplyOutcome::FenceWorker(worker))
            }
            HostMutation::BridgeCommitOpened {
                bridge,
                exec_monitor,
            } => {
                let valid_slot = self.incarnation_bindings().is_some_and(|bindings| {
                    bindings
                        .admitted_slots
                        .get(&expected.incarnation_id)
                        .is_some_and(|inc| {
                            matches_6tuple(inc, false) && inc.stop_deadline.is_none()
                        })
                });
                if !valid_slot {
                    return Err(HostApplyError::Mismatch("bridge open CAS mismatch"));
                }
                let valid_row = self
                    .live_sandboxes
                    .get(&expected.incarnation_id)
                    .is_some_and(|row| row.bridge.is_none() && row.bootstrap.is_none());
                if !valid_row {
                    return Err(HostApplyError::Mismatch(
                        "bridge original already owns its bootstrap",
                    ));
                }
                let row = self
                    .live_sandboxes
                    .get_mut(&expected.incarnation_id)
                    .expect("validated live_sandboxes row");
                row.bridge = Some(bridge);
                row.bootstrap = Some(exec_monitor);
                if let Some(bindings) = self.incarnation_bindings_mut()
                    && let Some(inc) = bindings.admitted_slots.get_mut(&expected.incarnation_id)
                {
                    inc.owner_exec_id = None;
                }
                Ok(HostApplyOutcome::Unit)
            }
            HostMutation::BridgeTakeForClose => {
                let valid_slot = self.incarnation_bindings().is_some_and(|bindings| {
                    bindings
                        .admitted_slots
                        .get(&expected.incarnation_id)
                        .is_some_and(|inc| matches_6tuple(inc, false))
                });
                if !valid_slot {
                    return Err(HostApplyError::Mismatch("bridge close CAS mismatch"));
                }
                let bridge = self
                    .live_sandboxes
                    .get_mut(&expected.incarnation_id)
                    .and_then(|row| row.bridge.take())
                    .ok_or(HostApplyError::Mismatch("bridge unavailable"))?;
                Ok(HostApplyOutcome::Bridge(bridge))
            }
            HostMutation::ReleaseLifecycleClaim => {
                let mut released = false;
                if let Some(bindings) = self.incarnation_bindings_mut() {
                    if let Some(inc) = bindings.admitted_slots.get_mut(&expected.incarnation_id)
                        && matches_6tuple(inc, false)
                    {
                        inc.owner_exec_id = None;
                        released = true;
                    } else if let Some(stopped) = bindings.stopped.get_mut(&expected.incarnation_id)
                        && matches_6tuple(stopped, false)
                    {
                        stopped.owner_exec_id = None;
                        released = true;
                    }
                }
                if !released {
                    return Err(HostApplyError::Mismatch("lifecycle claim release mismatch"));
                }
                Ok(HostApplyOutcome::Unit)
            }
            HostMutation::StopReproveDeleted => {
                let valid = self.incarnation_bindings().is_some_and(|bindings| {
                    bindings
                        .stopped
                        .get(&expected.incarnation_id)
                        .is_some_and(|stopped| matches_6tuple(stopped, false))
                });
                if !valid {
                    return Err(HostApplyError::Mismatch("sandbox Stop CAS mismatch"));
                }
                let bindings = self
                    .incarnation_bindings_mut()
                    .ok_or(HostApplyError::Mismatch("sandbox Stop CAS mismatch"))?;
                let stopped = bindings
                    .stopped
                    .get_mut(&expected.incarnation_id)
                    .ok_or(HostApplyError::Mismatch("sandbox Stop CAS mismatch"))?;
                stopped.owner_exec_id = None;
                Ok(HostApplyOutcome::Storage(stopped.storage.clone()))
            }
            HostMutation::StopReprovePending { shared_host_dead } => {
                // Validate 6-tuple BEFORE requesting any fence (A12).
                let valid = self.incarnation_bindings().is_some_and(|bindings| {
                    bindings
                        .stopped
                        .get(&expected.incarnation_id)
                        .is_some_and(|stopped| matches_6tuple(stopped, false))
                });
                if !valid {
                    return Err(HostApplyError::Mismatch(
                        "sandbox Stop reprove pending CAS mismatch",
                    ));
                }
                if let Some(bindings) = self.incarnation_bindings_mut()
                    && let Some(stopped) = bindings.stopped.get_mut(&expected.incarnation_id)
                {
                    stopped.owner_exec_id = None;
                }
                if shared_host_dead {
                    return Err(HostApplyError::EpochFault(
                        self.monitor
                            .request_fence_detached(EpochFault::DeleteOutcomeUncertain),
                    ));
                }
                self.monitor
                    .check_liveness_nonblocking()
                    .map_err(|(_fault, worker)| HostApplyError::EpochFault(worker))?;
                Ok(HostApplyOutcome::Unit)
            }
            HostMutation::StopOriginalDeleted { name } => {
                let valid = self.incarnation_bindings().is_some_and(|bindings| {
                    bindings
                        .admitted_slots
                        .get(&expected.incarnation_id)
                        .is_some_and(|inc| {
                            matches_6tuple(inc, false) && inc.stop_deadline.is_some()
                        })
                });
                if !valid {
                    return Err(HostApplyError::Mismatch("sandbox Stop CAS mismatch"));
                }
                let bindings = self
                    .incarnation_bindings_mut()
                    .ok_or(HostApplyError::Mismatch("sandbox Stop CAS mismatch"))?;
                let mut original = bindings
                    .admitted_slots
                    .remove(&expected.incarnation_id)
                    .ok_or(HostApplyError::Mismatch("sandbox Stop CAS mismatch"))?;
                original.owner_exec_id = None;
                let storage = original.storage.clone();
                bindings
                    .stopped
                    .insert(expected.incarnation_id.clone(), original);
                self.live_sandboxes.remove(&expected.incarnation_id);
                #[cfg(test)]
                if self
                    .current_sandbox
                    .as_ref()
                    .is_some_and(|sandbox| sandbox.name == name)
                {
                    self.current_sandbox = None;
                }
                #[cfg(not(test))]
                let _ = name;
                Ok(HostApplyOutcome::Storage(storage))
            }
            HostMutation::StopOriginalPending {
                resources,
                shared_host_dead,
            } => {
                // Validate full 6-tuple BEFORE restoring resources or requesting any fence (A12).
                let valid = self.incarnation_bindings().is_some_and(|bindings| {
                    bindings
                        .admitted_slots
                        .get(&expected.incarnation_id)
                        .is_some_and(|inc| {
                            matches_6tuple(inc, false) && inc.stop_deadline.is_some()
                        })
                });
                if !valid {
                    return Err(HostApplyError::Mismatch(
                        "sandbox Stop pending CAS mismatch",
                    ));
                }
                if let Some(bindings) = self.incarnation_bindings_mut()
                    && let Some(inc) = bindings.admitted_slots.get_mut(&expected.incarnation_id)
                {
                    inc.owner_exec_id = None;
                }
                self.live_sandboxes
                    .insert(expected.incarnation_id.clone(), resources);
                if shared_host_dead {
                    return Err(HostApplyError::EpochFault(
                        self.monitor
                            .request_fence_detached(EpochFault::DeleteOutcomeUncertain),
                    ));
                }
                self.monitor
                    .check_liveness_nonblocking()
                    .map_err(|(_fault, worker)| HostApplyError::EpochFault(worker))?;
                Ok(HostApplyOutcome::Unit)
            }
            HostMutation::CommitStaticProviderEvidence {
                mut binding,
                material,
            } => {
                let valid_slot = self.incarnation_bindings().is_some_and(|bindings| {
                    bindings
                        .admitted_slots
                        .get(&expected.incarnation_id)
                        .is_some_and(|inc| {
                            matches_6tuple(inc, true)
                                && inc.stop_deadline.is_none()
                                && inc.owner_exec_id.is_none()
                        })
                });
                if !valid_slot {
                    return Err(HostApplyError::Mismatch(
                        "reference.import Provider CAS mismatch",
                    ));
                }
                let existing_providers = match self.live_sandboxes.get(&expected.incarnation_id) {
                    Some(row) => &row.providers,
                    #[cfg(test)]
                    None => &self.static_provider_bindings,
                    #[cfg(not(test))]
                    None => {
                        return Err(HostApplyError::Mismatch(
                            "reference.import Provider incarnation unavailable",
                        ));
                    }
                };
                let prior = existing_providers.clone();
                if let Some(existing) = prior
                    .iter()
                    .find(|value| value.provider_name == binding.provider_name)
                {
                    binding
                        .comparison_values
                        .clone_from(&existing.comparison_values);
                }
                if !binding
                    .comparison_values
                    .iter()
                    .any(|v| v == material.as_str())
                {
                    if binding.comparison_values.len() >= 8 {
                        return Err(HostApplyError::Mismatch(
                            "reference.import Provider comparison bound exceeded",
                        ));
                    }
                    binding.comparison_values.push(material.to_owned_secret());
                }
                let providers = match self.live_sandboxes.get_mut(&expected.incarnation_id) {
                    Some(row) => &mut row.providers,
                    #[cfg(test)]
                    None => &mut self.static_provider_bindings,
                    #[cfg(not(test))]
                    None => unreachable!("validated live_sandboxes row"),
                };
                if let Some(existing) = providers
                    .iter_mut()
                    .find(|value| value.provider_name == binding.provider_name)
                {
                    *existing = binding.clone();
                } else {
                    providers.push(binding.clone());
                }
                Ok(HostApplyOutcome::StaticProviderCommitted { binding, prior })
            }
            HostMutation::CredentialTakeForImport => {
                let valid_slot = self.incarnation_bindings().is_some_and(|bindings| {
                    bindings
                        .admitted_slots
                        .get(&expected.incarnation_id)
                        .is_some_and(|inc| {
                            matches_6tuple(inc, true)
                                && inc.stop_deadline.is_none()
                                && inc.owner_exec_id.is_none()
                        })
                });
                if !valid_slot {
                    return Err(HostApplyError::Mismatch(
                        "credential import CAS mismatch",
                    ));
                }
                let carrier = self
                    .live_sandboxes
                    .get_mut(&expected.incarnation_id)
                    .and_then(|row| row.credentials.take())
                    .ok_or(HostApplyError::Mismatch("credential binding unavailable"))?;
                Ok(HostApplyOutcome::CredentialCarrier(carrier))
            }
            HostMutation::CredentialReturnAfterImport { carrier } => {
                let valid_slot = self.incarnation_bindings().is_some_and(|bindings| {
                    bindings
                        .admitted_slots
                        .get(&expected.incarnation_id)
                        .is_some_and(|inc| matches_6tuple(inc, true))
                });
                if !valid_slot {
                    return Err(HostApplyError::Mismatch(
                        "credential return CAS mismatch",
                    ));
                }
                let row = self
                    .live_sandboxes
                    .get_mut(&expected.incarnation_id)
                    .ok_or(HostApplyError::Mismatch("credential binding unavailable"))?;
                row.credential_view = Some(carrier.mount_view());
                row.credentials = Some(carrier);
                Ok(HostApplyOutcome::Unit)
            }
            HostMutation::ReleaseTransferClaim => {
                let valid = self.incarnation_bindings().is_some_and(|bindings| {
                    bindings
                        .admitted_slots
                        .get(&expected.incarnation_id)
                        .is_some_and(|inc| matches_6tuple(inc, true))
                });
                if !valid {
                    return Err(HostApplyError::Mismatch(
                        "transfer claim release CAS mismatch",
                    ));
                }
                if let Some(bindings) = self.incarnation_bindings_mut()
                    && let Some(inc) = bindings.admitted_slots.get_mut(&expected.incarnation_id)
                {
                    inc.transfer_exec_id = None;
                }
                Ok(HostApplyOutcome::Unit)
            }
        }
    }

    /// Test-only adapter forwarding into `apply_host_mutation` for legacy witness fixtures (C7, A12).
    // L4-DELETE: replaced by HostControl::publish (D7).
    #[cfg(test)]
    pub(crate) fn commit_create_ready(
        &mut self,
        cas: &HostIdentity,
        sandbox: SandboxRef,
        carrier: Option<crate::credential_carrier::CredentialCarrier>,
    ) -> Result<(), &'static str> {
        match self.apply_host_mutation(cas, HostMutation::CreateBindReady { sandbox, carrier }) {
            Ok(HostApplyOutcome::Unit) => Ok(()),
            Err(HostApplyError::Mismatch(reason)) => Err(reason),
            _ => Err("sandbox Create CAS mismatch"),
        }
    }

    /// Test-only adapter forwarding into `apply_host_mutation` for legacy witness fixtures (C7, A12).
    // L4-DELETE: replaced by HostControl::publish (D7).
    #[cfg(test)]
    pub(crate) fn commit_static_provider_evidence(
        &mut self,
        cas: &HostIdentity,
        binding: &mut crate::openshell_provider_delivery::StaticProviderBinding,
        material: &str,
    ) -> Result<Vec<crate::openshell_provider_delivery::StaticProviderBinding>, &'static str> {
        match self.apply_host_mutation(
            cas,
            HostMutation::CommitStaticProviderEvidence {
                binding: binding.clone(),
                material: ZeroizingString::new(material.to_owned()),
            },
        ) {
            Ok(HostApplyOutcome::StaticProviderCommitted {
                binding: committed,
                prior,
            }) => {
                *binding = committed;
                Ok(prior)
            }
            Err(HostApplyError::Mismatch(reason)) => Err(reason),
            _ => Err("reference.import Provider CAS mismatch"),
        }
    }

    /// Test-only adapter forwarding into `apply_host_mutation` for legacy witness fixtures (C7, A12).
    // L4-DELETE: replaced by HostControl::exited (D2, D7).
    #[cfg(test)]
    pub(crate) fn commit_stop_original_pending(
        &mut self,
        cas: &HostIdentity,
        resources: IncarnationResources,
        shared_host_dead: bool,
    ) -> Result<(), Option<JoinHandle<()>>> {
        match self.apply_host_mutation(
            cas,
            HostMutation::StopOriginalPending {
                resources,
                shared_host_dead,
            },
        ) {
            Ok(HostApplyOutcome::Unit) => Ok(()),
            Err(HostApplyError::EpochFault(worker)) => Err(worker),
            Err(HostApplyError::Mismatch(_)) => Ok(()),
            _ => Ok(()),
        }
    }

    /// Pure in-memory read-only snapshot for proving an admitted incarnation off-lock (C7).
    fn plan_prove_incarnation_readonly(
        &self,
        id: &str,
        generation: Option<u64>,
        exec_id: u64,
        require_unclaimed: bool,
    ) -> Result<ProvePlan, crate::openshell_address::AddressError> {
        use crate::openshell_address::AddressError;

        let bindings = self.incarnation_bindings().ok_or(AddressError::Unknown)?;
        let incarnation = bindings
            .admitted_slots
            .get(id)
            .ok_or(AddressError::Conflict)?;
        let observed = self
            .live_sandboxes
            .get(id)
            .and_then(|row| row.sandbox.as_ref());
        #[cfg(test)]
        let observed = observed.or(self.current_sandbox.as_ref().filter(|sandbox| {
            crate::openshell_address::sandbox_name(id).as_deref() == Ok(sandbox.name.as_str())
        }));
        let sandbox = observed.ok_or(AddressError::Conflict)?;
        if incarnation.id != id
            || incarnation.stop_deadline.is_some()
            || generation.is_some_and(|value| value != incarnation.storage.attachment_generation)
            || incarnation.native_id.as_deref() != Some(&sandbox.id)
            || (require_unclaimed
                && incarnation.owner_exec_id.is_some()
                && incarnation.owner_exec_id != Some(exec_id))
        {
            return Err(AddressError::Conflict);
        }
        let identity = HostIdentity {
            object_id: incarnation.object_id.clone(),
            incarnation_id: incarnation.id.clone(),
            attachment_generation: incarnation.storage.attachment_generation,
            exec_id,
            expected_native_id: incarnation.native_id.clone(),
            expected_transfer_exec_id: incarnation.transfer_exec_id,
        };
        Ok(ProvePlan {
            #[cfg(test)]
            cas: identity.clone(),
            identity,
            sandbox: sandbox.clone(),
            client: self.client.clone(),
            runtime: self.runtime.clone(),
            physical_epoch: self.physical_epoch.clone(),
            docker_socket: self.image_backend.docker_socket().to_path_buf(),
            incarnation: incarnation.clone(),
        })
    }

    /// Test-only prove plan that also claims `transfer_exec_id` so subsequent provider commits check the full 6-tuple (C7, A12).
    #[cfg(test)]
    pub(crate) fn plan_prove_incarnation(
        &mut self,
        id: &str,
        generation: Option<u64>,
        exec_id: u64,
        require_unclaimed: bool,
    ) -> Result<ProvePlan, crate::openshell_address::AddressError> {
        use crate::openshell_address::AddressError;
        let mut plan =
            self.plan_prove_incarnation_readonly(id, generation, exec_id, require_unclaimed)?;
        let bindings = self
            .incarnation_bindings_mut()
            .ok_or(AddressError::Unknown)?;
        let inc = bindings
            .admitted_slots
            .get_mut(id)
            .ok_or(AddressError::Conflict)?;
        if inc.transfer_exec_id.is_some() && inc.transfer_exec_id != Some(exec_id) {
            return Err(AddressError::Conflict);
        }
        inc.transfer_exec_id = Some(exec_id);
        plan.identity.expected_transfer_exec_id = Some(exec_id);
        plan.cas.expected_transfer_exec_id = Some(exec_id);
        plan.incarnation.transfer_exec_id = Some(exec_id);
        Ok(plan)
    }

    /// Test-only 5-arg wrapper delegating to `begin_create_plan_for_object`.
    // L4-DELETE: replaced by HostControl AttemptGrant (D1, D2).
    #[cfg(test)]
    pub(crate) fn begin_create_plan(
        &mut self,
        id: &str,
        expected_epoch: &str,
        request: &LifecycleEffectRequest,
        storage: &StorageAttachmentRequest,
        exec_id: u64,
    ) -> Result<CreatePlan, &'static str> {
        self.begin_create_plan_for_object(id, id, expected_epoch, request, storage, exec_id)
    }

    /// Pure in-memory reservation and snapshot for off-lock Sandbox Create (C7).
    // L4-DELETE: replaced by HostControl AttemptGrant (D1, D2).
    pub(crate) fn begin_create_plan_for_object(
        &mut self,
        object_id: &str,
        id: &str,
        expected_epoch: &str,
        request: &LifecycleEffectRequest,
        storage: &StorageAttachmentRequest,
        exec_id: u64,
    ) -> Result<CreatePlan, &'static str> {
        if expected_epoch != self.physical_epoch {
            return Err("sandbox Create scope invalid");
        }
        self.reserve_incarnation_with_owner(object_id, id, request, storage, Some(exec_id))
            .map_err(|_| "sandbox Create reservation refused")?;
        let incarnation = self
            .incarnation_bindings()
            .and_then(|bindings| bindings.admitted_slots.get(id))
            .cloned()
            .ok_or("sandbox Create lost its original reservation")?;
        let identity = HostIdentity {
            object_id: incarnation.object_id.clone(),
            incarnation_id: id.to_owned(),
            attachment_generation: storage.attachment_generation,
            exec_id,
            expected_native_id: None,
            expected_transfer_exec_id: None,
        };
        Ok(CreatePlan {
            #[cfg(test)]
            cas: identity.clone(),
            identity,
            name: request.sandbox_id().to_owned(),
            request: request.clone(),
            storage: storage.clone(),
            incarnation,
            client: self.client.clone(),
            runtime: self.runtime.clone(),
            persistent_volumes: self.persistent_volumes.clone(),
            docker_socket: self.image_backend.docker_socket().to_path_buf(),
            run_root: self.run_root.clone(),
            physical_epoch: self.physical_epoch.clone(),
            mount_namespace: self.monitor.mount_namespace.clone(),
            source_projection: self.source_projection.clone(),
            docker_ingress: self.docker_ingress.as_ref().map(|ingress| ingress.handle()),
            #[cfg(test)]
            has_s0_docker: self.has_s0_docker(),
            #[cfg(test)]
            fixture_storage_failure: self.fixture_storage_failure,
            #[cfg(test)]
            fixture_storage_layout: self.fixture_storage_layout.clone(),
        })
    }

    /// Pure in-memory plan for opening a Sandbox Worker Shim bridge off-lock (C7).
    // L4-DELETE: replaced by HostControl AttemptGrant + adopt_standing (D1, D3).
    pub(crate) fn begin_bridge_open_plan(
        &mut self,
        id: &str,
        generation: u64,
        exec_id: u64,
    ) -> Result<BridgeOpenDecision, &'static str> {
        if self.has_live_incarnation_bridge(id) {
            return Ok(BridgeOpenDecision::AlreadyOpen);
        }
        if !self.can_start_incarnation_bridge(id) {
            return Ok(BridgeOpenDecision::NotReady);
        }
        let prove = match self.plan_prove_incarnation_readonly(id, Some(generation), exec_id, true) {
            Ok(prove) => prove,
            Err(_) => return Ok(BridgeOpenDecision::NotReady),
        };
        if let Some(bindings) = self.incarnation_bindings_mut()
            && let Some(inc) = bindings.admitted_slots.get_mut(id)
        {
            inc.owner_exec_id = Some(exec_id);
        } else {
            return Ok(BridgeOpenDecision::NotReady);
        }
        Ok(BridgeOpenDecision::Execute(Box::new(BridgeOpenPlan {
            prove,
            route_projection: self.route_projection.clone(),
        })))
    }

    /// Pure in-memory plan for closing a live Sandbox bridge off-lock (C7).
    // L4-DELETE: replaced by HostControl AttemptLoans (D1, D2).
    pub(crate) fn begin_bridge_close_plan(
        &mut self,
        id: &str,
        generation: u64,
        exec_id: u64,
    ) -> Option<BridgeClosePlan> {
        if !self.has_live_incarnation_bridge(id) {
            return None;
        }
        let prove = self
            .plan_prove_incarnation_readonly(id, Some(generation), exec_id, true)
            .ok()?;
        if let Some(bindings) = self.incarnation_bindings_mut()
            && let Some(inc) = bindings.admitted_slots.get_mut(id)
        {
            inc.owner_exec_id = Some(exec_id);
            Some(BridgeClosePlan { prove })
        } else {
            None
        }
    }

    /// Pure in-memory plan for one physical Stop iteration off-lock (C7).
    /// Claims `owner_exec_id` on BOTH admitted AND stopped rows so every commit checks the full 6-tuple (A12).
    // L4-DELETE: replaced by HostControl AttemptGrant + AttemptLoans (D1, D2).
    pub(crate) fn begin_stop_plan(
        &mut self,
        id: &str,
        origin: &str,
        name: &str,
        stop_deadline: Instant,
        exec_id: u64,
    ) -> StopPlan {
        use crate::openshell_address::sandbox_name;

        if let Err((_fault, worker)) = self.monitor.check_liveness_nonblocking() {
            return StopPlan::EpochFault(worker);
        }
        if origin != self.physical_epoch || sandbox_name(id).as_deref() != Ok(name) {
            return StopPlan::Refused;
        }
        let is_stopped = self
            .incarnation_bindings()
            .is_some_and(|bindings| bindings.stopped.contains_key(id));
        if is_stopped {
            let stopped = {
                let Some(bindings) = self.incarnation_bindings_mut() else {
                    return StopPlan::Refused;
                };
                let Some(stopped) = bindings.stopped.get_mut(id) else {
                    return StopPlan::Refused;
                };
                if stopped.owner_exec_id.is_some() && stopped.owner_exec_id != Some(exec_id) {
                    return StopPlan::Refused;
                }
                stopped.owner_exec_id = Some(exec_id);
                stopped.clone()
            };
            let identity = HostIdentity {
                object_id: stopped.object_id.clone(),
                incarnation_id: stopped.id.clone(),
                attachment_generation: stopped.storage.attachment_generation,
                exec_id,
                expected_native_id: stopped.native_id.clone(),
                expected_transfer_exec_id: stopped.transfer_exec_id,
            };
            return StopPlan::Reprove(Box::new(StopReprovePlan {
                identity,
                original: stopped,
                name: name.to_owned(),
                client: self.client.clone(),
                runtime: self.runtime.clone(),
                persistent_volumes: self.persistent_volumes.clone(),
                docker_socket: self.image_backend.docker_socket().to_path_buf(),
                run_root: self.run_root.clone(),
                physical_epoch: self.physical_epoch.clone(),
                docker_ingress: self.docker_ingress.as_ref().map(|ingress| ingress.handle()),
                source_projection: self.source_projection.clone(),
                #[cfg(test)]
                fixture_stop_cgroup_root: self.fixture_stop_cgroup_root.clone(),
            }));
        }
        let admitted_exists = self
            .incarnation_bindings()
            .is_some_and(|bindings| bindings.admitted_slots.contains_key(id));
        if !admitted_exists {
            return if self.has_no_live_sandbox(name) {
                StopPlan::Unmaterialized
            } else {
                StopPlan::Refused
            };
        }
        let original = {
            let Some(bindings) = self.incarnation_bindings_mut() else {
                return StopPlan::Refused;
            };
            let Some(inc) = bindings.admitted_slots.get_mut(id) else {
                return StopPlan::Refused;
            };
            if (inc.owner_exec_id.is_some() && inc.owner_exec_id != Some(exec_id))
                || inc.transfer_exec_id.is_some()
            {
                return StopPlan::Refused;
            }
            let effective_deadline = inc
                .stop_deadline
                .map_or(stop_deadline, |existing| existing.min(stop_deadline));
            inc.stop_deadline = Some(effective_deadline);
            inc.owner_exec_id = Some(exec_id);
            inc.clone()
        };
        let resources = self.live_sandboxes.remove(id).unwrap_or_default();
        let identity = HostIdentity {
            object_id: original.object_id.clone(),
            incarnation_id: original.id.clone(),
            attachment_generation: original.storage.attachment_generation,
            exec_id,
            expected_native_id: original.native_id.clone(),
            expected_transfer_exec_id: original.transfer_exec_id,
        };
        StopPlan::Original(Box::new(StopOriginalPlan {
            #[cfg(test)]
            cas: identity.clone(),
            identity,
            original,
            name: name.to_owned(),
            resources,
            client: self.client.clone(),
            runtime: self.runtime.clone(),
            persistent_volumes: self.persistent_volumes.clone(),
            docker_socket: self.image_backend.docker_socket().to_path_buf(),
            run_root: self.run_root.clone(),
            docker_ingress: self.docker_ingress.as_ref().map(|ingress| ingress.handle()),
            source_projection: self.source_projection.clone(),
            #[cfg(test)]
            fixture_stop_cgroup_root: self.fixture_stop_cgroup_root.clone(),
        }))
    }

    /// Pure in-memory plan for off-lock `transfer.import` claiming `transfer_exec_id` (C7, A12).
    // L4-DELETE: replaced by HostControl AttemptGrant + AttemptLoans (D1, D2).
    pub(crate) fn plan_transfer_import(
        &mut self,
        id: &str,
        generation: u64,
        exec_id: u64,
    ) -> Result<ImportPlan, &'static str> {
        let mut prove = self
            .plan_prove_incarnation_readonly(id, Some(generation), exec_id, true)
            .map_err(|_| "reference.import attachment binding refused")?;
        let bindings = self
            .incarnation_bindings_mut()
            .ok_or("reference.import attachment binding refused")?;
        let inc = bindings
            .admitted_slots
            .get_mut(id)
            .ok_or("reference.import attachment binding refused")?;
        if inc.transfer_exec_id.is_some() && inc.transfer_exec_id != Some(exec_id) {
            return Err("reference.import attachment binding refused");
        }
        inc.transfer_exec_id = Some(exec_id);
        prove.identity.expected_transfer_exec_id = Some(exec_id);
        #[cfg(test)]
        {
            prove.cas.expected_transfer_exec_id = Some(exec_id);
        }
        prove.incarnation.transfer_exec_id = Some(exec_id);
        Ok(ImportPlan { prove })
    }

    /// Pure in-memory plan for off-lock `transfer.export` (C7).
    // L4-DELETE: replaced by HostControl AttemptGrant (D1, D2).
    pub(crate) fn plan_transfer_export(
        &self,
        id: &str,
        exec_id: u64,
    ) -> Result<ExportPlan, &'static str> {
        let prove = self
            .plan_prove_incarnation_readonly(id, None, exec_id, true)
            .map_err(|_| "binding_conflict")?;
        Ok(ExportPlan {
            prove,
            file_staging_root: self.file_staging_root.clone(),
        })
    }

    /// Pure in-memory plan for off-lock `transfer.collect` (C7).
    // L4-DELETE: replaced by HostControl AttemptGrant (D1, D2).
    pub(crate) fn plan_transfer_collect(
        &self,
        sandbox_name: &str,
        storage_ref: &str,
        scope_digest: &str,
        attachment_generation: u64,
        exec_id: u64,
    ) -> Result<CollectPlan, &'static str> {
        let id = self
            .incarnation_id_for_name(sandbox_name)
            .ok_or("collection Sandbox unproved")?;
        let incarnation = self
            .incarnation_bindings()
            .and_then(|bindings| bindings.admitted_slots.get(id))
            .ok_or("collection Sandbox unproved")?;
        if storage_ref != incarnation.storage.storage_ref
            || scope_digest != incarnation.storage.scope_digest
        {
            return Err("collection Sandbox binding conflicts");
        }
        let prove = self
            .plan_prove_incarnation_readonly(id, Some(attachment_generation), exec_id, true)
            .map_err(|_| "collection Sandbox binding conflicts")?;
        if prove.sandbox.name != sandbox_name {
            return Err("collection Sandbox binding conflicts");
        }
        let bindings = self
            .live_sandboxes
            .get(id)
            .filter(|row| row.sandbox.is_some())
            .map(|row| &row.providers);
        #[cfg(test)]
        let bindings = bindings.or_else(|| {
            self.current_sandbox_name()
                .is_ok_and(|name| name == sandbox_name)
                .then_some(&self.static_provider_bindings)
        });
        let bindings = bindings.ok_or("Provider check Sandbox unproved")?;
        let mut native_provider_values = Vec::new();
        for binding in bindings {
            if binding.comparison_values.is_empty() {
                return Err("Provider check material unavailable");
            }
            native_provider_values.extend(binding.comparison_values.iter().cloned());
        }
        Ok(CollectPlan {
            prove,
            persistent_volumes: self.persistent_volumes.clone(),
            collection_scan_root: self.collection_scan_root().to_path_buf(),
            native_provider_values,
        })
    }
}

/// Fences the owned children, records the fence start, then logs one invalidation line.
///
/// The kill comes first and the log line is detached, so that no disk or log write can delay containment. A lost
/// marker only makes the next process start its rebuild measurement at its own start.
fn fence_initiated(children: &mut [Child], fault: &EpochFault, fence_started_path: &Path) {
    let fence_started = SystemTime::now();
    terminate_children(children);
    let _ = record_fence_started_at(fence_started_path, fence_started);
    let fields = invalidation_report_fields(fault)
        .into_iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join(" ");
    log_detached(format!(
        "nanohost epoch invalidated trigger={} {fields}",
        invalidation_trigger(fault)
    ));
}

/// Writes one diagnostic line on a detached thread, so a blocked stderr never
/// delays a fence or the fault return that follows it. A failed spawn drops the line.
fn log_detached(line: String) {
    let _ = thread::Builder::new().spawn(move || eprintln!("{line}"));
}

/// Names the epoch fault in the invalidation log line.
fn invalidation_trigger(fault: &EpochFault) -> &'static str {
    match fault {
        EpochFault::PartialStart => "partial-start",
        EpochFault::TerminalSession => "terminal-session-failure",
        EpochFault::MemberExited(_) => "member-exit",
        EpochFault::IdentityMismatch => "member-identity-change",
        EpochFault::CreateOutcomeUncertain(_) => "uncertain-create",
        EpochFault::DeleteOutcomeUncertain => "uncertain-delete",
    }
}

/// Shares an existing join handle only for diagnostics; liveness remains its abort handle.
///
/// A completed join is consumed once, never cached. Reading it cannot choose a
/// member fault, wait for completion, or add a second task to supervision.
pub(crate) struct WatchedTask<T> {
    abort: AbortHandle,
    join: Arc<Mutex<Option<tokio::task::JoinHandle<T>>>>,
}

impl<T> Clone for WatchedTask<T> {
    fn clone(&self) -> Self {
        Self {
            abort: self.abort.clone(),
            join: Arc::clone(&self.join),
        }
    }
}

impl<T> WatchedTask<T> {
    /// Retains the original task identity and join ownership without another runner.
    pub(crate) fn new(join: tokio::task::JoinHandle<T>) -> Self {
        Self {
            abort: join.abort_handle(),
            join: Arc::new(Mutex::new(Some(join))),
        }
    }

    /// Uses exactly the prior abort-handle completion proof.
    pub(crate) fn is_finished(&self) -> bool {
        self.abort.is_finished()
    }

    /// Preserves the existing abort operation; callers separately log their intent.
    pub(crate) fn abort(&self) {
        self.abort.abort();
    }

    /// Observes only a ready JoinError, without waiting, catching panics or reading payloads.
    fn record_join_failure(&self, member: MemberFailureSubject) {
        if self.is_finished() {
            let mut context = std::task::Context::from_waker(std::task::Waker::noop());
            let _ = self.poll_completion(&mut context, member);
        }
    }

    /// Delegates to the same join for startup and the nonblocking diagnostic observation.
    fn poll_completion(
        &self,
        context: &mut std::task::Context<'_>,
        member: MemberFailureSubject,
    ) -> std::task::Poll<()> {
        let Ok(mut slot) = self.join.try_lock() else {
            if self.is_finished() {
                return std::task::Poll::Ready(());
            }
            context.waker().wake_by_ref();
            return std::task::Poll::Pending;
        };
        let Some(join) = slot.as_mut() else {
            return std::task::Poll::Ready(());
        };
        let std::task::Poll::Ready(result) =
            std::future::Future::poll(std::pin::Pin::new(join), context)
        else {
            return std::task::Poll::Pending;
        };
        slot.take();
        drop(slot);
        if let Err(error) = result {
            let outcome = if error.is_panic() {
                "panicked"
            } else {
                "cancelled"
            };
            record_task_outcome(member, outcome, "none");
        }
        std::task::Poll::Ready(())
    }
}

/// Preserves the existing pre-watch response/bridge select on the original join.
impl std::future::Future
    for WatchedTask<Result<crate::openshell_client::WorkerBootstrapCompletion, EpochFault>>
{
    type Output = ();

    fn poll(
        self: std::pin::Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Self::Output> {
        self.poll_completion(context, MemberFailureSubject::HarnessResponse)
    }
}

/// Logs a producer's actual return without raw error text or authority-bearing fields.
pub(crate) fn record_task_return(member: MemberFailureSubject, error_kind: Option<&str>) {
    record_task_outcome(
        member,
        if error_kind.is_some() {
            "returned-err"
        } else {
            "returned-ok"
        },
        error_kind.unwrap_or("none"),
    );
}

/// Records an actual owner abort request, not proof that cancellation completed.
pub(crate) fn record_task_abort(member: MemberFailureSubject) {
    let _ = writeln!(
        io::stderr().lock(),
        "nanohost watched task abort member={} action=requested",
        member.token()
    );
}

/// Uses the existing private journal path; sink failure cannot choose a member fault.
fn record_task_outcome(member: MemberFailureSubject, outcome: &str, error_kind: &str) {
    let _ = writeln!(
        io::stderr().lock(),
        "nanohost watched task outcome member={} outcome={outcome} error_kind={error_kind}",
        member.token()
    );
}

/// Names the first finished watched task, response before route, independently of diagnostics.
fn finished_watched_task(tasks: &HarnessTaskHandles) -> Option<MemberFailure> {
    if tasks.0.is_finished() {
        tasks
            .0
            .record_join_failure(MemberFailureSubject::HarnessResponse);
        tasks
            .1
            .record_join_failure(MemberFailureSubject::HarnessRoute);
        Some(MemberFailure::new(
            MemberFailureSubject::HarnessResponse,
            MemberObservation::Finished,
        ))
    } else if tasks.1.is_finished() {
        tasks
            .1
            .record_join_failure(MemberFailureSubject::HarnessRoute);
        tasks
            .0
            .record_join_failure(MemberFailureSubject::HarnessResponse);
        Some(MemberFailure::new(
            MemberFailureSubject::HarnessRoute,
            MemberObservation::Finished,
        ))
    } else {
        None
    }
}

/// Exercises the production completion point without exposing it as a runtime interface.
#[cfg(test)]
pub(crate) fn fixture_finished_watched_task(tasks: &HarnessTaskHandles) -> MemberFailure {
    finished_watched_task(tasks).expect("fixture must establish actual task completion")
}

/// Projects one fault into the closed private invalidation-report fields.
fn invalidation_report_fields(fault: &EpochFault) -> Vec<(&'static str, String)> {
    match fault {
        EpochFault::CreateOutcomeUncertain(context) => vec![
            ("operation", "sandbox.create".to_string()),
            ("sandbox", context.sandbox_lineage.clone()),
            ("request_id", context.attempt_lineage.clone()),
            (
                "certainty_loss",
                context.certainty_loss.as_str().to_string(),
            ),
            ("timing", format!("elapsed_ms={}", context.elapsed_ms)),
            ("fence", "initiated".to_string()),
        ],
        EpochFault::MemberExited(Some(failure)) => vec![
            ("failed_member", failure.journal_tokens().replace(' ', ";")),
            ("fence", "initiated".to_string()),
        ],
        _ => vec![("fence", "initiated".to_string())],
    }
}

/// Converts a path to a direct argument without shell interpretation.
fn path_arg(path: &Path) -> String {
    path.as_os_str().to_string_lossy().into_owned()
}

/// Renders the Gateway configuration for one private epoch.
fn gateway_config(docker_socket: &Path, auth_path: &Path) -> io::Result<String> {
    let supervisor_image = openshell_release::supervisor_image()
        .ok_or_else(|| io::Error::other("OpenShell release metadata is invalid"))?;
    let sandbox_runtime_image = openshell_release::sandbox_runtime_image()
        .ok_or_else(|| io::Error::other("OpenShell release metadata is invalid"))?;
    Ok(format!(
        "[openshell]\nversion = 2\n\n[openshell.gateway]\ncompute_driver = \"docker\"\nguest_tls_ca = \"{auth}/ca.crt\"\n\n[openshell.gateway.tls]\ncert_path = \"{auth}/server/tls.crt\"\nkey_path = \"{auth}/server/tls.key\"\nclient_ca_path = \"{auth}/ca.crt\"\n\n[openshell.gateway.mtls_auth]\nenabled = true\n\n[openshell.gateway.gateway_jwt]\nsigning_key_path = \"{auth}/jwt/signing.pem\"\npublic_key_path = \"{auth}/jwt/public.pem\"\nkid_path = \"{auth}/jwt/kid\"\ngateway_id = \"openkit-nanohost\"\nttl_secs = 3600\n\n[openshell.drivers.docker]\nsocket_path = \"{}\"\nsupervisor_image = \"{supervisor_image}\"\nsandbox_runtime_image = \"{sandbox_runtime_image}\"\nallow_driver_config = true\nenable_bind_mounts = true\n\n[openshell.drivers.docker.resource_admission]\nenabled = false\n",
        docker_socket.display(),
        auth = auth_path.display(),
    ))
}

/// Creates one new private directory and refuses an existing epoch root.
fn create_private_dir(path: &Path) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)?;
    }
    DirBuilder::new().mode(0o700).create(path)?;
    fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o700))
}

/// Writes one private epoch configuration file with mode `0600`.
fn write_private_file(path: &Path, contents: &str) -> io::Result<()> {
    fs::write(path, contents)?;
    fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o600))
}

/// Generates the stock epoch-local TLS and JWT bundle within the startup bound.
fn generate_gateway_auth(plan: &EpochPlan) -> bool {
    for directory in [
        plan.epoch_root().join("home"),
        plan.epoch_root().join("xdg-config"),
    ] {
        if create_private_dir(&directory).is_err() {
            return false;
        }
    }
    let mut child = match gateway_cert_command(plan)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => {
            let message = match error.kind() {
                io::ErrorKind::NotFound => "stage=gateway-auth outcome=spawn-not-found",
                io::ErrorKind::PermissionDenied => "stage=gateway-auth outcome=spawn-permission",
                _ => "stage=gateway-auth outcome=spawn-other",
            };
            let _ = writeln!(std::io::stderr().lock(), "{message}");
            return false;
        }
    };
    match wait_for_success(&mut child) {
        Ok(()) => true,
        Err(outcome) => {
            let _ = writeln!(
                std::io::stderr().lock(),
                "stage=gateway-auth outcome={outcome}"
            );
            false
        }
    }
}

/// Builds the stock cert-generation command with all writable homes epoch-local.
fn gateway_cert_command(plan: &EpochPlan) -> Command {
    let mut command = Command::new(&plan.gateway_program);
    command
        .args([
            "generate-certs",
            "--output-dir",
            &path_arg(plan.gateway_auth_path()),
            "--server-san",
            "127.0.0.1",
            "--server-san",
            "host.openshell.internal",
        ])
        .env("HOME", plan.epoch_root().join("home"))
        .env("XDG_CONFIG_HOME", plan.epoch_root().join("xdg-config"));
    command
}

/// Starts one direct foreground member in its declared namespace placement.
fn spawn_member(
    children: &mut Vec<Child>,
    member: &EpochMemberSpec,
    private_namespaces: Option<&PrivateNamespaceDescriptors>,
    resolver_projection: Option<(&Path, &Path)>,
) -> io::Result<Option<UnixStream>> {
    // This observes process creation. Dependency readiness remains in startup.
    let role = match member.role() {
        EpochProcessRole::Containerd => "containerd",
        EpochProcessRole::Slirp4netns => "slirp4netns",
        EpochProcessRole::Dockerd => "dockerd",
        EpochProcessRole::OpenShellGateway => "openshell-gateway",
    };
    let mut observation = crate::telemetry::Observation::start(
        "nanohost.member.start",
        &Context::current(),
        vec![KeyValue::new("openkit.member", role)],
        None,
    );
    let mut command = Command::new(member.program());
    command
        .args(member.args())
        .envs(member.env().iter().cloned())
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    let mut ready_reader = None;
    match member.network_namespace_mode() {
        EpochNetworkNamespaceMode::CreatePrivate => {
            let (resolver_source, resolver_target) = resolver_mount(resolver_projection)?;
            // SAFETY: the closure uses only async-signal-safe namespace and mount
            // calls with owned C strings retained through spawn.
            unsafe {
                command.pre_exec(move || {
                    if unshare_network() == 0
                        && mount_private_resolver(
                            resolver_source.as_ptr(),
                            resolver_target.as_ptr(),
                        ) == 0
                    {
                        Ok(())
                    } else {
                        Err(io::Error::last_os_error())
                    }
                });
            }
        }
        EpochNetworkNamespaceMode::JoinPrivate => {
            let private_namespaces = private_namespaces
                .ok_or_else(|| io::Error::other("private namespace descriptors missing"))?;
            let network_namespace_fd = private_namespaces.network.as_raw_fd();
            let mount_namespace_fd = private_namespaces.mount.as_raw_fd();
            // SAFETY: the closure uses only async-signal-safe namespace calls
            // with owned descriptors retained through spawn.
            unsafe {
                command.pre_exec(move || {
                    if setns_network(network_namespace_fd) == 0
                        && setns_mount(mount_namespace_fd) == 0
                    {
                        Ok(())
                    } else {
                        Err(io::Error::last_os_error())
                    }
                });
            }
        }
        EpochNetworkNamespaceMode::Host if member.role() == EpochProcessRole::Slirp4netns => {
            let namespace_fd = private_namespaces
                .ok_or_else(|| io::Error::other("private namespace descriptors missing"))?
                .network
                .as_raw_fd();
            let (reader, writer) = UnixStream::pair()?;
            // SAFETY: `fcntl` returns a new owned descriptor on success.
            let staged_ready_fd =
                unsafe { libc::fcntl(writer.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 10) };
            if staged_ready_fd < 0 {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: successful `F_DUPFD_CLOEXEC` transfers ownership of this
            // previously unowned descriptor into `OwnedFd`.
            let staged_ready = unsafe { OwnedFd::from_raw_fd(staged_ready_fd) };
            // SAFETY: `fcntl` returns a new owned descriptor on success.
            let staged_namespace_fd =
                unsafe { libc::fcntl(namespace_fd, libc::F_DUPFD_CLOEXEC, 10) };
            if staged_namespace_fd < 0 {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: successful `F_DUPFD_CLOEXEC` transfers ownership of this
            // previously unowned descriptor into `OwnedFd`.
            let staged_namespace = unsafe { OwnedFd::from_raw_fd(staged_namespace_fd) };
            // SAFETY: the closure uses only async-signal-safe namespace, mount,
            // and descriptor calls. The recursively private mount tree prevents
            // slirp's own sandbox pivot from propagating unmounts to siblings.
            // Owned captures retain both sources through spawn, and staging above
            // the fixed targets avoids aliasing with descriptors 3 and 4.
            unsafe {
                command.pre_exec(move || {
                    #[cfg(target_os = "linux")]
                    let mount_namespace_result = if libc::unshare(libc::CLONE_NEWNS) != 0 {
                        -1
                    } else {
                        libc::mount(
                            std::ptr::null(),
                            c"/".as_ptr(),
                            std::ptr::null(),
                            libc::MS_REC | libc::MS_PRIVATE,
                            std::ptr::null(),
                        )
                    };
                    #[cfg(not(target_os = "linux"))]
                    let mount_namespace_result = -1;
                    if mount_namespace_result != 0 {
                        return Err(io::Error::last_os_error());
                    }
                    let ready_result = libc::dup2(staged_ready.as_raw_fd(), 3);
                    let namespace_result = libc::dup2(staged_namespace.as_raw_fd(), 4);
                    if ready_result < 0 || namespace_result < 0 {
                        Err(io::Error::last_os_error())
                    } else {
                        Ok(())
                    }
                });
            }
            ready_reader = Some(reader);
        }
        EpochNetworkNamespaceMode::Host => {}
    }
    let child = command.spawn()?;
    children.push(child);
    observation.finish(true);
    Ok(ready_reader)
}

/// Converts the one required private-member resolver projection before fork.
fn resolver_mount(projection: Option<(&Path, &Path)>) -> io::Result<(CString, CString)> {
    let (source, target) =
        projection.ok_or_else(|| io::Error::other("private resolver projection missing"))?;
    Ok((
        CString::new(source.as_os_str().as_bytes())
            .map_err(|_| io::Error::other("private resolver source rejected"))?,
        CString::new(target.as_os_str().as_bytes())
            .map_err(|_| io::Error::other("private resolver target rejected"))?,
    ))
}

/// Creates a private mount view and installs one read-only resolver file in it.
unsafe fn mount_private_resolver(source: *const libc::c_char, target: *const libc::c_char) -> i32 {
    #[cfg(target_os = "linux")]
    {
        // SAFETY: the caller supplies live NUL-terminated paths and runs before exec.
        if unsafe { libc::unshare(libc::CLONE_NEWNS) } != 0
            || unsafe {
                libc::mount(
                    std::ptr::null(),
                    c"/".as_ptr(),
                    std::ptr::null(),
                    libc::MS_REC | libc::MS_PRIVATE,
                    std::ptr::null(),
                )
            } != 0
            || unsafe {
                libc::mount(
                    source,
                    target,
                    std::ptr::null(),
                    libc::MS_BIND,
                    std::ptr::null(),
                )
            } != 0
        {
            return -1;
        }
        // SAFETY: the preceding bind created this mount in the child-private tree.
        unsafe {
            libc::mount(
                std::ptr::null(),
                target,
                std::ptr::null(),
                libc::MS_BIND | libc::MS_REMOUNT | libc::MS_RDONLY,
                std::ptr::null(),
            )
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (source, target);
        -1
    }
}

/// Returns one namespace object's stable device and inode identity.
fn namespace_identity(path: &Path) -> io::Result<(u64, u64)> {
    let metadata = fs::metadata(path)?;
    Ok((metadata.dev(), metadata.ino()))
}

/// Opens and proves both fresh namespaces created by the containerd child.
fn retain_private_namespaces(child: &mut Child) -> io::Result<PrivateNamespaceDescriptors> {
    let host_network_identity = namespace_identity(Path::new("/proc/self/ns/net"))?;
    let host_mount_identity = namespace_identity(Path::new("/proc/self/ns/mnt"))?;
    let network_path = PathBuf::from(format!("/proc/{}/ns/net", child.id()));
    let mount_path = PathBuf::from(format!("/proc/{}/ns/mnt", child.id()));
    let deadline = Instant::now() + STARTUP_TIMEOUT;
    while Instant::now() < deadline {
        if !matches!(child.try_wait(), Ok(None)) {
            return Err(io::Error::other("containerd exited before namespace proof"));
        }
        if let (Ok(network), Ok(mount)) = (File::open(&network_path), File::open(&mount_path))
            && let (Ok(network_metadata), Ok(mount_metadata)) =
                (network.metadata(), mount.metadata())
            && (network_metadata.dev(), network_metadata.ino()) != host_network_identity
            && (mount_metadata.dev(), mount_metadata.ino()) != host_mount_identity
            && namespace_identity(&network_path).ok()
                == Some((network_metadata.dev(), network_metadata.ino()))
            && namespace_identity(&mount_path).ok()
                == Some((mount_metadata.dev(), mount_metadata.ino()))
            && matches!(child.try_wait(), Ok(None))
        {
            return Ok(PrivateNamespaceDescriptors {
                network: Arc::new(OwnedFd::from(network)),
                mount: Arc::new(OwnedFd::from(mount)),
            });
        }
        thread::sleep(Duration::from_millis(25));
    }
    Err(io::Error::other("private namespace proof timed out"))
}

/// Proves one child is running in both retained private namespaces.
fn wait_for_member_namespaces(
    child: &mut Child,
    private_namespaces: &PrivateNamespaceDescriptors,
) -> bool {
    let expected_network = namespace_identity(Path::new(&format!(
        "/proc/self/fd/{}",
        private_namespaces.network.as_raw_fd()
    )))
    .ok();
    let expected_mount = namespace_identity(Path::new(&format!(
        "/proc/self/fd/{}",
        private_namespaces.mount.as_raw_fd()
    )))
    .ok();
    let member_network_path = PathBuf::from(format!("/proc/{}/ns/net", child.id()));
    let member_mount_path = PathBuf::from(format!("/proc/{}/ns/mnt", child.id()));
    let deadline = Instant::now() + STARTUP_TIMEOUT;
    while Instant::now() < deadline {
        if !matches!(child.try_wait(), Ok(None)) {
            return false;
        }
        if expected_network.is_some()
            && expected_mount.is_some()
            && namespace_identity(&member_network_path).ok() == expected_network
            && namespace_identity(&member_mount_path).ok() == expected_mount
        {
            return true;
        }
        thread::sleep(Duration::from_millis(25));
    }
    false
}

/// Returns whether one proc route table proves an up exact TAP default route.
fn has_up_tap0_default_route(route_table: &str) -> bool {
    route_table.lines().any(|line| {
        let fields = line.split_ascii_whitespace().collect::<Vec<_>>();
        fields.len() >= 8
            && fields[0] == "tap0"
            && fields[1] == "00000000"
            && fields[7] == "00000000"
            && u32::from_str_radix(fields[3], 16).is_ok_and(|flags| flags & 0x1 != 0)
    })
}

/// Proves the helper's ready signal and the private TAP default route.
fn wait_for_slirp_ready(
    child: &mut Child,
    mut ready_reader: UnixStream,
    namespace_descriptor: Arc<OwnedFd>,
) -> bool {
    if ready_reader
        .set_read_timeout(Some(STARTUP_TIMEOUT))
        .is_err()
    {
        return false;
    }
    let mut signal = [0_u8; 1];
    if ready_reader.read_exact(&mut signal).is_err() || !matches!(child.try_wait(), Ok(None)) {
        return false;
    }
    crate::attempt_runtime::spawn_epoch_thread("netns-tap0-probe", move || {
        // SAFETY: the dedicated probe thread changes only its own network
        // namespace and exits immediately after the bounded local inspection.
        if unsafe { setns_network(namespace_descriptor.as_raw_fd()) } != 0 {
            return false;
        }
        let mut route = String::new();
        let route_read = File::open("/proc/thread-self/net/route")
            .and_then(|mut file| file.read_to_string(&mut route))
            .is_ok();
        // SAFETY: the fixed NUL-terminated interface name is read-only.
        let tap_present = unsafe { libc::if_nametoindex(c"tap0".as_ptr()) } != 0;
        tap_present && route_read && has_up_tap0_default_route(&route)
    })
    .ok()
    .and_then(|handle| handle.join().ok())
    .unwrap_or(false)
}

/// Waits a bounded interval for a dependency socket while its process stays alive.
fn wait_for_socket(child: &mut Child, socket: &Path) -> bool {
    let deadline = std::time::Instant::now() + STARTUP_TIMEOUT;
    while std::time::Instant::now() < deadline {
        if socket.exists() {
            return matches!(child.try_wait(), Ok(None));
        }
        if !matches!(child.try_wait(), Ok(None)) {
            return false;
        }
        thread::sleep(Duration::from_millis(25));
    }
    false
}

/// Waits a bounded interval for a short-lived preparation process to succeed.
///
/// # Errors
///
/// Returns a fixed outcome for a nonzero exit, wait failure, or timeout.
fn wait_for_success(child: &mut Child) -> Result<(), &'static str> {
    let deadline = std::time::Instant::now() + STARTUP_TIMEOUT;
    while std::time::Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(status)) => {
                return status.success().then_some(()).ok_or("nonzero");
            }
            Ok(None) => thread::sleep(Duration::from_millis(25)),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("wait");
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    Err("timeout")
}

/// Waits for a direct child without extending the caller's absolute deadline.
fn wait_for_child_success(child: &mut Child, deadline: Instant) -> bool {
    while std::time::Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(status)) => return status.success() && Instant::now() < deadline,
            Ok(None) => thread::sleep(
                deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(25)),
            ),
            Err(_) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    false
}

/// Waits for a direct child and actively kills and reaps it on `cancelled` or `deadline` (G8, SUP-STAGE3-G8-B6-1213).
fn wait_for_child_success_cancellable(
    child: &mut Child,
    deadline: Instant,
    cancelled: &AtomicBool,
) -> bool {
    while std::time::Instant::now() < deadline && !cancelled.load(Ordering::SeqCst) {
        match child.try_wait() {
            Ok(Some(status)) => {
                return status.success()
                    && Instant::now() < deadline
                    && !cancelled.load(Ordering::SeqCst);
            }
            Ok(None) => thread::sleep(
                deadline
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(10)),
            ),
            Err(_) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    false
}

/// Waits for a direct child under `ExecutionContext` and actively kills and reaps on cancel/deadline/epoch fault (C7, A10).
fn wait_for_child_success_ctx(child: &mut Child, ctx: &ExecutionContext) -> bool {
    while ctx.check_gate().is_ok() {
        match child.try_wait() {
            Ok(Some(status)) => return status.success() && ctx.check_gate().is_ok(),
            Ok(None) => thread::sleep(ctx.remaining().min(Duration::from_millis(10))),
            Err(_) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    false
}

/// Stops and reaps all children, including after a partial start.
fn terminate_children(children: &mut [Child]) {
    for child in children.iter_mut() {
        let _ = child.kill();
    }
    for child in children.iter_mut() {
        let _ = child.wait();
    }
}

#[cfg(test)]
#[path = "transfer_export_tests.rs"]
mod transfer_export_tests;

#[cfg(test)]
mod tests {
    impl super::EpochCoordinator {
        /// A cold coordinator behind the fixture's replacement barrier, never a live owner.
        pub(crate) fn fixture_successor_epoch(&mut self) {
            self.physical_epoch = "hepoch_019af584-0000-7abc-8123-456789abcdee".into();
        }
    }

    #[tokio::test]
    async fn unwinding_a_create_keeps_the_other_incarnations_original() {
        use super::{EpochCoordinator, LifecycleEffectKind, LifecycleEffectRequest};
        use crate::persistent_volume::StorageAttachmentRequest;
        let root = std::env::temp_dir().join(format!("openkit-r15-scope-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let (mut host, _) = EpochCoordinator::collection_fixture(&root);
        host.set_max_slots(2); // Exercise the owner independently of advertised Host capacity.
        let a = "sbxi_00000000-0000-7000-8000-000000000001";
        let b = "sbxi_00000000-0000-7000-8000-000000000002";
        let a_name = crate::openshell_address::sandbox_name(a).unwrap();
        let b_name = crate::openshell_address::sandbox_name(b).unwrap();
        let a_request = "a".repeat(64);
        let b_request = "b".repeat(64);
        let create_a = LifecycleEffectRequest::new(
            &a_request, "a-attempt", &a_name, LifecycleEffectKind::CreateSandbox,
        );
        let create_b = LifecycleEffectRequest::new(
            &b_request, "b-attempt", &b_name, LifecycleEffectKind::CreateSandbox,
        );
        let storage = |name: &str| StorageAttachmentRequest {
            storage_ref: name.to_owned(),
            attachment_generation: 1,
            scope_digest: "scope".to_owned(),
            layout_digest: "layout".to_owned(),
            targets: Vec::new(),
        };
        host.reserve_incarnation(a, &create_a, &storage("volume-a")).unwrap();
        host.reserve_incarnation(b, &create_b, &storage("volume-b")).unwrap();
        let (client, _gateway) = crate::openshell_client::tests::create_gateway_fixture_for(
            "ready-collection",
            &b_name,
            Some((b, host.physical_epoch())),
        )
        .await;
        let stale = client.workspace("default").get_sandbox(&b_name).await.unwrap();
        host.incarnation_bindings_mut().unwrap().admitted_slots.get_mut(b).unwrap()
            .native_id = Some(format!("original-{}", stale.id));
        let (bridge, route) = liveness_test_bridge();
        let (bootstrap, _) = liveness_test_bootstrap(route);
        let sibling = host.live_sandboxes.get_mut(b).unwrap();
        sibling.bridge = Some(bridge);
        sibling.bootstrap = Some(bootstrap);
        assert_eq!(host.incarnation_id_for_name(&b_name), Some(b));
        assert!(!host.stop_after_file_failure(&stale));
        let original_b = &host.incarnation_bindings().unwrap().admitted_slots[b];
        assert!(original_b.stop_deadline.is_none());
        host.retire_unmaterialized_incarnation(&create_a);
        assert!(!host.live_sandboxes.contains_key(a));
        assert!(host.live_sandboxes.contains_key(b));
        let original = host.admitted_storage(b, host.physical_epoch()).unwrap();
        assert_eq!(original.storage_ref, "volume-b");
        let sibling = &host.live_sandboxes[b];
        assert!(super::harness_bridge_is_live(sibling.bridge.as_ref(), sibling.bootstrap.as_ref()));
        drop(host);
        std::fs::remove_dir_all(root).unwrap();
    }

    /// Publishes the real fence after its wait branch has yielded in the current select poll.
    #[tokio::test]
    async fn unproved_stop_cannot_start_after_a_mid_poll_fence() {
        let signal = super::MemberFailureSignal::new();
        let attempted = std::cell::Cell::new(false);
        let mut publish_fence = true;
        let result = crate::submit_live_stop(
            async {
                attempted.set(true);
                Ok(())
            },
            &signal,
            std::future::poll_fn(|context| {
                if std::mem::take(&mut publish_fence) {
                    assert!(!signal.is_failed());
                    signal.fail();
                    context.waker().wake_by_ref();
                    return std::task::Poll::Pending;
                }
                std::task::Poll::Ready(super::EpochFault::DeleteOutcomeUncertain)
            }),
        )
        .await;

        assert!(!attempted.get(), "an unproved Stop started after the fence");
        let failure = result.expect_err("the published fence must return its Epoch fault");
        assert!(failure.to_string().contains("operation=sandbox.delete"));
    }

    #[tokio::test]
    async fn unproved_stop_does_not_submit_while_a_signaled_fence_finishes() {
        let signal = super::MemberFailureSignal::new();
        signal.fail();
        let attempted = std::cell::Cell::new(false);
        let result = crate::submit_live_stop(
            async {
                attempted.set(true);
                Ok(())
            },
            &signal,
            async {
                tokio::task::yield_now().await;
                super::EpochFault::DeleteOutcomeUncertain
            },
        )
        .await;
        let failure = result.expect_err("the monitor has already fenced the Epoch");
        assert!(failure.to_string().contains("operation=sandbox.delete"));
        assert!(!attempted.get(), "an unproved result may not start sending");
    }

    /// An already admitted Stop can finish its send in the poll that publishes the fence.
    #[tokio::test]
    async fn admitted_unproved_stop_can_finish_before_the_typed_fault() {
        let signal = super::MemberFailureSignal::new();
        let attempted = std::cell::Cell::new(false);
        let result = crate::submit_live_stop(
            async {
                signal.fail();
                attempted.set(true);
                Ok(())
            },
            &signal,
            async {
                signal.cancelled().await;
                super::EpochFault::DeleteOutcomeUncertain
            },
        )
        .await;

        assert!(
            attempted.get(),
            "the admitted submission can finish its send"
        );
        let failure = result.expect_err("an admitted send still propagates the Epoch fault");
        assert!(failure.to_string().contains("operation=sandbox.delete"));
    }

    /// TRACE-R7: retain local execution timing and startup lineage after carriage removal.
    /// The process-global tracer needs an exact-test child so unrelated spans cannot affect counts.
    /// Keep the complete span count, including incorrectly unparented delivery spans, rather than filtering traces.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn native_trace_context_bounds_execution_and_survives_result_redelivery() {
        const CHILD_MARKER: &str = "OPENKIT_TEST_NATIVE_TRACE_CHILD";
        if std::env::var_os(CHILD_MARKER).is_none() {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "epoch_coordinator::tests::native_trace_context_bounds_execution_and_survives_result_redelivery",
                    "--nocapture",
                ])
                .env(CHILD_MARKER, "1")
                .output()
                .expect("run the process-global trace fixture in its own test process");
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(
                output.status.success() && stdout.contains("test result: ok. 1 passed; 0 failed;"),
                "isolated trace fixture must execute one real test successfully:\n{stdout}\n{}",
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }
        use crate::create_receipt_witness_tests::{CorePeer, exchange, status};
        use opentelemetry::trace::TraceContextExt;
        use opentelemetry::{Context, global};
        use opentelemetry_sdk::trace::{InMemorySpanExporter, SdkTracerProvider};

        let exporter = InMemorySpanExporter::default();
        let provider = SdkTracerProvider::builder()
            .with_simple_exporter(exporter.clone())
            .build();
        global::set_tracer_provider(provider.clone());
        let root = std::env::temp_dir().join(format!("nanohost-tracing-{}", std::process::id()));
        let (mut coordinator, _) =
            super::EpochCoordinator::admitted_collection_fixture(&root).await;
        coordinator.fixture_invalidation_reports(&root);
        coordinator.fixture_image_probe("/usr/bin/true".into());
        let mut startup = crate::telemetry::Observation::start(
            "nanohost.epoch.start",
            &Context::new(),
            Vec::new(),
            None,
        );
        startup.finish(true);
        coordinator.startup_context = startup.context().span().span_context().clone();
        let startup_context = coordinator.startup_context.clone();
        let id = "a".repeat(64);
        let object = serde_json::json!({
            "id":id, "kind":"storage", "want":"run",
            "spec":{"operation":"inspect","storageRef":"storage-one","attachmentGeneration":1},
        });
        let counts = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let mut peer = CorePeer::start({
            let counts = counts.clone();
            let exporter = exporter.clone();
            let id = id.clone();
            move |seen, _| {
                if status(seen, &id).is_some_and(|entry| entry["phase"] == "succeeded") {
                    counts
                        .lock()
                        .unwrap()
                        .push(exporter.get_finished_spans().unwrap().len());
                }
                exchange(seen, 1, std::slice::from_ref(&object))
            }
        })
        .await;
        let inputs = crate::tests::loopback_session_inputs(&root, &peer.url);
        let host = crate::run_sessions_fixture(
            inputs,
            coordinator,
            None,
            tokio::time::Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
        );
        tokio::pin!(host);
        tokio::select! {
            end = &mut host => panic!("Host ended before status publication: {}", end.unwrap_err()),
            result = tokio::time::timeout(std::time::Duration::from_secs(15), async {
                while counts.lock().unwrap().len() < 2 {
                    peer.version.changed().await.unwrap();
                }
            }) => result.expect("repeated complete inventory"),
        }
        let seen = peer.seen();
        let deliveries: Vec<_> = seen
            .iter()
            .filter_map(|s| status(s, &id))
            .filter(|v| v["phase"] == "succeeded")
            .collect();
        assert!(deliveries.len() >= 2);
        assert_eq!(deliveries[0]["attempt"], 1);
        assert_eq!(deliveries[0]["result"]["state"], "attached");
        assert!(deliveries.iter().all(|entry| entry == &deliveries[0]));
        let wire = deliveries[0].to_string();
        assert!(!wire.contains("traceparent") && !wire.contains("tracestate"));
        let spans = exporter.get_finished_spans().unwrap();
        let exported = format!("{spans:?}");
        assert!(!exported.contains("storage-one"));
        assert!(!exported.contains(root.to_str().unwrap()));
        let finished = counts.lock().unwrap().clone();
        drop(peer);
        std::fs::remove_dir_all(root).unwrap();
        global::set_tracer_provider(opentelemetry::trace::noop::NoopTracerProvider::new());
        provider.shutdown().unwrap();
        // A snapshot can describe several independent effects; the exchange
        // itself is not their parent. Require one local span, linked to startup.
        assert!(
            finished.iter().all(|count| *count == 2),
            "expected startup and one completed effect before each inventory: {finished:?}"
        );
        assert_eq!(spans.len(), 2, "redelivery must not open more spans");
        let effect = spans
            .iter()
            .find(|span| span.name == "nanohost.effect")
            .expect("local execution span");
        assert_eq!(effect.links.links.len(), 1);
        assert_eq!(effect.links.links[0].span_context, startup_context);
        assert_eq!(effect.status, opentelemetry::trace::Status::Unset);
        assert!(
            effect
                .attributes
                .contains(&opentelemetry::KeyValue::new("openkit.outcome", "returned"))
        );
    }

    use std::collections::{BTreeMap, BTreeSet};
    #[cfg(target_os = "linux")]
    use std::ffi::CString;
    #[cfg(target_os = "linux")]
    use std::fs;
    use std::fs::File;
    #[cfg(target_os = "linux")]
    use std::io::{Read, Write};
    #[cfg(target_os = "linux")]
    use std::net::UdpSocket;
    #[cfg(target_os = "linux")]
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;
    use std::process::Command;
    use std::sync::{Arc, Mutex};
    #[cfg(target_os = "linux")]
    use std::thread;
    use std::time::{Duration, Instant};

    use sha2::{Digest, Sha256};

    use super::{
        AttemptImportOutcome, CreateCertaintyLossPoint, CreateUncertainty, DockerImageBackend,
        EpochAction, EpochCoordinator, EpochFault, EpochMemberMonitor, EpochNetworkNamespaceMode,
        EpochPlan, EpochProcessRole, ImageBackend, ImageImportError, MID_EPOCH_IMPORT_TIMEOUT,
        MemberFailure, MemberFailureSubject, MemberObservation, MemberProofKind,
        OPENKIT_NANOHOST_SLICE, RuntimeEffectKind, compose_epoch_name, dockerd_dns_arguments,
        fence_initiated, finished_watched_task, gateway_cert_command, has_up_tap0_default_route,
        import_attempt_image, invalidation_report_fields, invalidation_trigger,
        is_canonical_local_digest, physical_epoch_for_plan, preflight_lifecycle_result,
        resolve_epoch_nameservers, run_image_metadata_command, wait_for_success,
    };
    #[cfg(target_os = "linux")]
    use super::{EpochMemberSpec, spawn_member, wait_for_child_success};
    use crate::image_store::{ImageStore, StoreLineage};
    use crate::openshell_client::{LifecycleEffectKind, LifecycleEffectRequest};

    /// Keeps a real bridge route task pending until its ordinary Drop cleanup.
    fn liveness_test_bridge() -> (
        crate::sandbox_bridge::OpenSandboxBridge,
        super::WatchedTask<Result<(), h2::Error>>,
    ) {
        let route = tokio::spawn(std::future::pending());
        let bridge = crate::sandbox_bridge::OpenSandboxBridge::new(
            route,
            "fixture-authorization".to_string(),
            "fixture-integration-binding".to_string(),
            true,
        );
        let watched_route = bridge.task_handle();
        (bridge, watched_route)
    }

    /// Creates a real pending bootstrap response task whose completion is controllable.
    fn liveness_test_bootstrap(
        route: super::WatchedTask<Result<(), h2::Error>>,
    ) -> (
        crate::openshell_client::WorkerBootstrapMonitor,
        tokio::task::AbortHandle,
    ) {
        let response = tokio::spawn(std::future::pending());
        let abort = response.abort_handle();
        (
            crate::openshell_client::WorkerBootstrapMonitor::from_test_task(response, route),
            abort,
        )
    }

    /// Requires task completion as fixture setup, rather than mistaking a setup race for red.
    async fn wait_for_liveness_test_bootstrap(
        monitor: &crate::openshell_client::WorkerBootstrapMonitor,
    ) {
        tokio::time::timeout(Duration::from_secs(1), async {
            while monitor.is_live() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("bootstrap fixture task completed");
    }

    /// Acknowledges the real failure wait's fence request without host-global fence timestamps.
    /// Existing member-owner tests cover termination; these tests decide Harness observation.
    fn liveness_test_member_monitor() -> EpochMemberMonitor {
        let (fence, requests) = std::sync::mpsc::sync_channel(1);
        let (faults, member_failure) = std::sync::mpsc::sync_channel(1);
        let harness_tasks = Arc::new(Mutex::new(None));
        let watched_tasks = Arc::clone(&harness_tasks);
        let worker = std::thread::spawn(move || {
            if let Some(observed) =
                EpochMemberMonitor::observe_members(&mut [], &requests, &watched_tasks)
            {
                faults.send(observed).expect("acknowledge requested fence");
            }
        });
        EpochMemberMonitor {
            mount_namespace: None,
            fence,
            member_failure,
            worker: Some(worker),
            harness_tasks,
            inspection: None,
            member_failure_signal: super::MemberFailureSignal::new(),
        }
    }

    /// Names a finished Harness response without an invented exit status.
    fn observed_harness_response() -> EpochFault {
        EpochFault::MemberExited(Some(MemberFailure::new(
            MemberFailureSubject::HarnessResponse,
            MemberObservation::Finished,
        )))
    }

    /// Requires the closed `failed_member` report field and the same journal tokens.
    fn assert_failed_member(fault: &EpochFault, report_value: &str) {
        let EpochFault::MemberExited(Some(failure)) = *fault else {
            panic!("member failure did not record an observation: {fault:?}");
        };
        assert_eq!(failure.journal_tokens().replace(' ', ";"), report_value);
        assert!(
            !report_value.contains("code=") || report_value.contains("observation=exit-code"),
            "only a proved exit code may carry code"
        );
        assert_eq!(
            invalidation_report_fields(fault),
            vec![
                ("failed_member", report_value.to_string()),
                ("fence", "initiated".to_string()),
            ]
        );
    }

    #[tokio::test]
    async fn harness_liveness_completed_monitor_is_not_ready() {
        let (bridge, route) = liveness_test_bridge();
        let bootstrap = crate::openshell_client::WorkerBootstrapMonitor::from_test_task(
            tokio::spawn(async {
                Ok(crate::openshell_client::WorkerBootstrapCompletion {
                    monitor_exit: true,
                    clean_response: true,
                    exit_status: 0,
                })
            }),
            route,
        );
        wait_for_liveness_test_bootstrap(&bootstrap).await;
        assert!(bridge.harness_ready(), "the route itself is still live");
        assert!(
            !super::harness_bridge_is_live(Some(&bridge), Some(&bootstrap)),
            "a retained completed bootstrap is not a live Harness"
        );
    }

    #[tokio::test]
    async fn harness_liveness_finished_monitor_wakes_existing_wait() {
        let (bridge, route) = liveness_test_bridge();
        let (bootstrap, abort) = liveness_test_bootstrap(route);
        let members = liveness_test_member_monitor();
        members
            .watch_harness(&bootstrap)
            .expect("watch real Harness tasks");
        assert!(super::harness_bridge_is_live(
            Some(&bridge),
            Some(&bootstrap)
        ));
        assert!(
            tokio::time::timeout(Duration::from_millis(100), members.member_failure(),)
                .await
                .is_err(),
            "a live Harness must not interrupt active consumers"
        );
        abort.abort();
        wait_for_liveness_test_bootstrap(&bootstrap).await;
        let observed = tokio::time::timeout(Duration::from_secs(1), members.member_failure()).await;
        drop(members);
        let fault = observed.expect("completed Harness must wake the existing failure wait");
        assert_eq!(fault, observed_harness_response());
        assert_failed_member(&fault, "subject=harness-response;observation=finished");
    }

    #[tokio::test]
    async fn harness_liveness_both_finished_tasks_report_the_response_first() {
        let (bridge, route) = liveness_test_bridge();
        let (bootstrap, response) = liveness_test_bootstrap(route.clone());
        let tasks = bootstrap
            .task_handles()
            .expect("retained response and route handles");
        response.abort();
        route.abort();
        tokio::time::timeout(Duration::from_secs(1), async {
            while !tasks.0.is_finished() || !tasks.1.is_finished() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("both watched tasks finished");
        assert!(tasks.0.is_finished(), "response handle is finished");
        assert!(tasks.1.is_finished(), "route handle is finished");
        let failure = finished_watched_task(&tasks).expect("both finished tasks classify");
        assert_eq!(
            failure,
            MemberFailure::new(
                MemberFailureSubject::HarnessResponse,
                MemberObservation::Finished,
            )
        );
        assert_eq!(
            failure.journal_tokens().replace(' ', ";"),
            "subject=harness-response;observation=finished"
        );
        drop(bridge);
        drop(bootstrap);
    }

    #[tokio::test]
    async fn harness_liveness_intentional_bridge_close_keeps_member_wait() {
        let (bridge, route) = liveness_test_bridge();
        let (bootstrap, abort) = liveness_test_bootstrap(route);
        let members = liveness_test_member_monitor();
        members
            .watch_harness(&bootstrap)
            .expect("watch real Harness tasks");
        members.begin_bridge_close().expect("live explicit close");
        drop(bridge);
        abort.abort();
        wait_for_liveness_test_bootstrap(&bootstrap).await;
        assert!(!super::harness_bridge_is_live(None, Some(&bootstrap)));
        assert!(
            tokio::time::timeout(Duration::from_millis(100), members.member_failure(),)
                .await
                .is_err(),
            "explicit bridge.close retains the monitor until Sandbox deletion"
        );
        drop(members);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn harness_liveness_completion_during_effect_without_waiter() {
        let (_bridge, route) = liveness_test_bridge();
        let (bootstrap, abort) = liveness_test_bootstrap(route);
        let members = liveness_test_member_monitor();
        members
            .watch_harness(&bootstrap)
            .expect("watch real Harness tasks");
        abort.abort();
        wait_for_liveness_test_bootstrap(&bootstrap).await;
        // Matches the synchronous local-effect window: no member_failure future exists.
        let observed = tokio::task::block_in_place(|| {
            members.member_failure.recv_timeout(Duration::from_secs(1))
        });
        drop(members);
        let fault =
            observed.expect("Harness completion must reach the fence during a local effect");
        assert_eq!(fault, observed_harness_response());
        assert_failed_member(&fault, "subject=harness-response;observation=finished");
    }

    /// Expected task completion during exact deletion must not replace its absence proof.
    #[tokio::test]
    async fn sandbox_deletion_exempts_expected_harness_completion_and_retains_monitor() {
        let root =
            std::env::temp_dir().join(format!("nanohost-delete-exemption-{}", std::process::id()));
        let (mut coordinator, _) = super::EpochCoordinator::collection_fixture(&root);
        coordinator.monitor = liveness_test_member_monitor();
        let (bridge, route) = liveness_test_bridge();
        let (bootstrap, abort) = liveness_test_bootstrap(route);
        coordinator.monitor.watch_harness(&bootstrap).unwrap();
        coordinator.bridge = Some(bridge);
        coordinator.worker_bootstrap_monitor = Some(bootstrap);

        coordinator
            .begin_sandbox_deletion("sandbox-one")
            .expect("admit exact current deletion");
        abort.abort();
        wait_for_liveness_test_bootstrap(coordinator.worker_bootstrap_monitor.as_ref().unwrap())
            .await;
        coordinator
            .check_member_liveness()
            .expect("intentional Sandbox deletion must not become member loss");
        assert!(coordinator.bridge.is_none(), "deletion closes its route");
        assert!(
            coordinator.worker_bootstrap_monitor.is_some(),
            "response proof stays retained until exact absence"
        );
        assert!(
            coordinator.monitor.worker.is_some(),
            "healthy epoch retains its member monitor"
        );

        // Failure to prove native absence must still use the existing whole-epoch fence.
        assert_eq!(
            coordinator.settle::<()>(Err(EpochFault::DeleteOutcomeUncertain)),
            Err(EpochFault::DeleteOutcomeUncertain)
        );
        assert!(
            coordinator.monitor.worker.is_none(),
            "uncertain deletion joins the epoch fence"
        );
        assert!(
            coordinator.worker_bootstrap_monitor.is_some(),
            "uncertain deletion does not manufacture absence"
        );
        drop(coordinator);
        std::fs::remove_dir_all(root).unwrap();
    }

    /// A task already finished before deletion intent is a real failure, not expected cleanup.
    #[tokio::test]
    async fn sandbox_deletion_rejects_prior_harness_completion_and_wrong_identity() {
        for prior_completion in [false, true] {
            let root = std::env::temp_dir().join(format!(
                "nanohost-delete-refusal-{}-{prior_completion}",
                std::process::id()
            ));
            let (mut coordinator, _) = super::EpochCoordinator::collection_fixture(&root);
            coordinator.monitor = liveness_test_member_monitor();
            let (bridge, route) = liveness_test_bridge();
            let (bootstrap, abort) = liveness_test_bootstrap(route);
            coordinator.monitor.watch_harness(&bootstrap).unwrap();
            coordinator.bridge = Some(bridge);
            coordinator.worker_bootstrap_monitor = Some(bootstrap);
            if prior_completion {
                abort.abort();
                wait_for_liveness_test_bootstrap(
                    coordinator.worker_bootstrap_monitor.as_ref().unwrap(),
                )
                .await;
            }
            let result = coordinator.begin_sandbox_deletion(if prior_completion {
                "sandbox-one"
            } else {
                "another-sandbox"
            });
            assert_eq!(
                result,
                Err(if prior_completion {
                    observed_harness_response()
                } else {
                    EpochFault::IdentityMismatch
                })
            );
            assert!(
                coordinator.bridge.is_some(),
                "refused deletion retains bridge ownership"
            );
            assert!(coordinator.worker_bootstrap_monitor.is_some());
            assert!(
                coordinator.monitor.worker.is_none(),
                "refused teardown remains fail closed"
            );
            abort.abort();
            drop(coordinator);
            std::fs::remove_dir_all(root).unwrap();
        }
    }

    #[tokio::test]
    async fn harness_liveness_completion_before_close_cannot_be_exempted() {
        let (bridge, route) = liveness_test_bridge();
        let (bootstrap, abort) = liveness_test_bootstrap(route);
        let members = liveness_test_member_monitor();
        members
            .watch_harness(&bootstrap)
            .expect("watch real Harness tasks");
        abort.abort();
        wait_for_liveness_test_bootstrap(&bootstrap).await;
        let closed = members.begin_bridge_close();
        drop(members);
        assert_eq!(
            closed,
            Err(observed_harness_response()),
            "completion before close cannot settle as explicit close"
        );
        assert!(
            bridge.harness_ready(),
            "close rejection retains bridge ownership"
        );
    }

    #[tokio::test]
    async fn harness_liveness_result_checkpoint_joins_fence_before_publication() {
        let (_bridge, route) = liveness_test_bridge();
        let (bootstrap, abort) = liveness_test_bootstrap(route);
        let mut members = liveness_test_member_monitor();
        members
            .watch_harness(&bootstrap)
            .expect("watch real Harness tasks");
        assert_eq!(members.check_liveness(), Ok(()));
        abort.abort();
        wait_for_liveness_test_bootstrap(&bootstrap).await;
        let fault = members.check_liveness().expect_err("finished response");
        assert_eq!(fault, observed_harness_response());
        assert_failed_member(&fault, "subject=harness-response;observation=finished");
        assert!(
            members.worker.is_none(),
            "publication checkpoint joins fence acknowledgement"
        );

        // R7: member failure has priority over publishing a ready inventory.
        // The failure branch awaits the same coordinator before returning.
        let publication = include_str!("main.rs")
            .split_once("async fn run_object_exchange(")
            .unwrap()
            .1
            .split_once("res = nanocore_session::exchange_objects(")
            .unwrap()
            .0;
        let select = publication.split_once("biased;").unwrap().1;
        let checkpoint = select.split_once("member_failure.cancelled()").unwrap().1;
        let (joined, failure) = checkpoint
            .split_once("return Err(attach_member_failure(")
            .unwrap();
        assert!(joined.contains("coordinator.lock().await.wait().await"));
        assert!(failure.contains("nanohost epoch member failed"));
    }

    /// Stops every short-lived shell child when the observation test returns.
    struct ReapTestChildren(Vec<std::process::Child>);

    impl Drop for ReapTestChildren {
        fn drop(&mut self) {
            for child in &mut self.0 {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }

    /// Spawns one shell script with no inherited standard streams.
    fn shell_child(script: &str) -> std::process::Child {
        Command::new("sh")
            .arg("-c")
            .arg(script)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("short-lived test child")
    }

    /// A terminal session failure kills every member and names that fault on the invalidation line.
    ///
    /// Expected failure if this were still a partial start (V-3): members would be classified
    /// `partial-start`, and the log trigger would not be `terminal-session-failure`.
    #[test]
    fn terminal_session_failure_fences_all_members_and_reports_terminal_session_failure() {
        let root = std::env::temp_dir().join(format!(
            "nanohost-terminal-session-fence-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
        ));
        std::fs::create_dir_all(&root).unwrap();
        let marker = root.join("fence-started");
        let mut children = vec![shell_child("sleep 30"), shell_child("sleep 30")];
        let fault = EpochFault::TerminalSession;
        fence_initiated(&mut children, &fault, &marker);
        for child in &mut children {
            assert!(
                child.try_wait().expect("member wait").is_some(),
                "terminal session failure reaps every member"
            );
        }
        assert!(
            marker.is_file(),
            "terminal session failure writes the fence marker"
        );
        assert_eq!(invalidation_trigger(&fault), "terminal-session-failure");
        assert_eq!(
            invalidation_report_fields(&fault),
            vec![("fence", "initiated".to_string())]
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn member_monitor_child_exit_names_the_first_exited_role_and_code() {
        let (fence, requests) = std::sync::mpsc::sync_channel(1);
        let tasks = std::sync::Mutex::new(None);
        let mut children = ReapTestChildren(vec![
            shell_child("sleep 30"),
            shell_child("sleep 30"),
            shell_child("exit 7"),
            shell_child("sleep 30"),
        ]);
        let fault = EpochMemberMonitor::observe_members(&mut children.0, &requests, &tasks)
            .expect("third child exit");
        drop(fence);
        assert!(
            matches!(children.0[0].try_wait(), Ok(None)),
            "an earlier child that has not exited is not the failing member"
        );
        assert!(
            matches!(children.0[1].try_wait(), Ok(None)),
            "an earlier child that has not exited is not the failing member"
        );
        assert_eq!(
            fault,
            EpochFault::MemberExited(Some(MemberFailure::new(
                MemberFailureSubject::Dockerd,
                MemberObservation::ExitCode(7),
            )))
        );
        assert_failed_member(&fault, "subject=dockerd;observation=exit-code;code=7");
        let record = invalidation_report_fields(&fault);
        let failed_member = record
            .iter()
            .find(|(name, _)| *name == "failed_member")
            .map(|(_, value)| value.as_str())
            .unwrap_or("");
        assert!(!failed_member.contains("containerd"));
        assert!(!failed_member.contains("slirp4netns"));
    }

    #[tokio::test]
    async fn member_monitor_disconnect_records_proof_unavailable_without_a_status() {
        let mut members = liveness_test_member_monitor();
        let fence = std::mem::replace(&mut members.fence, std::sync::mpsc::sync_channel(1).0);
        drop(fence);
        let observed = tokio::time::timeout(Duration::from_secs(1), members.member_failure()).await;
        drop(members);
        let fault = observed.expect("monitor disconnect must wake the failure wait");
        assert_eq!(
            fault,
            EpochFault::MemberExited(Some(MemberFailure::new(
                MemberFailureSubject::Unknown,
                MemberObservation::ProofUnavailable(MemberProofKind::MonitorDisconnected),
            )))
        );
        assert_failed_member(
            &fault,
            "subject=unknown;observation=proof-unavailable;proof=monitor-disconnected",
        );
        let EpochFault::MemberExited(Some(failure)) = fault else {
            panic!("disconnect observation missing");
        };
        let tokens = failure.journal_tokens();
        assert!(!tokens.contains("code="));
        assert!(!tokens.contains("signal="));
    }

    #[test]
    fn member_failure_proofs_do_not_invent_an_exit_status() {
        use std::os::unix::process::ExitStatusExt;
        use std::process::ExitStatus;

        let tasks = Arc::new(Mutex::new(None));
        let watched = Arc::clone(&tasks);
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = watched.lock().expect("lock before poison");
            panic!("poison harness lock");
        }));
        let (fence, requests) = std::sync::mpsc::sync_channel(1);
        let locked = EpochMemberMonitor::observe_members(&mut [], &requests, &tasks)
            .expect("poisoned harness lock");
        drop(fence);
        assert_eq!(
            locked,
            EpochFault::MemberExited(Some(MemberFailure::new(
                MemberFailureSubject::Unknown,
                MemberObservation::ProofUnavailable(MemberProofKind::LockFailure),
            )))
        );
        assert_failed_member(
            &locked,
            "subject=unknown;observation=proof-unavailable;proof=lock-failure",
        );

        let members = liveness_test_member_monitor();
        let absent = members.begin_bridge_close();
        drop(members);
        assert_eq!(
            absent,
            Err(EpochFault::MemberExited(Some(MemberFailure::new(
                MemberFailureSubject::Unknown,
                MemberObservation::ProofUnavailable(MemberProofKind::TasksAbsent),
            ))))
        );

        let wait = MemberFailure::from_child_wait(0, Err(std::io::Error::other("wait")))
            .expect("wait error");
        assert_eq!(
            wait,
            MemberFailure::new(
                MemberFailureSubject::Containerd,
                MemberObservation::ProofUnavailable(MemberProofKind::WaitError),
            )
        );
        assert!(!wait.journal_tokens().contains("code="));
        assert!(!wait.journal_tokens().contains("signal="));
        assert_eq!(
            MemberFailure::from_child_wait(2, Ok(Some(ExitStatus::from_raw(7 << 8))))
                .expect("exit code"),
            MemberFailure::new(
                MemberFailureSubject::Dockerd,
                MemberObservation::ExitCode(7)
            )
        );
        assert_eq!(
            MemberFailure::from_child_wait(3, Ok(Some(ExitStatus::from_raw(9)))).expect("signal"),
            MemberFailure::new(
                MemberFailureSubject::OpenShellGateway,
                MemberObservation::Signal(9),
            )
        );
        assert_eq!(
            MemberFailure::from_child_wait(1, Ok(Some(ExitStatus::from_raw(65))))
                .expect("out of range signal"),
            MemberFailure::new(
                MemberFailureSubject::Slirp4netns,
                MemberObservation::ProofUnavailable(MemberProofKind::WaitError),
            )
        );
        assert!(MemberFailure::from_child_wait(0, Ok(None)).is_none());
    }

    #[cfg(target_os = "linux")]
    const RESOLVER_CHILD_ENV: &str = "OPENKIT_NANOHOST_TEST_RESOLVER_CHILD";
    #[cfg(target_os = "linux")]
    const PRIVATE_MOUNT_SOURCE_ENV: &str = "OPENKIT_NANOHOST_TEST_MOUNT_SOURCE";
    #[cfg(target_os = "linux")]
    const PRIVATE_MOUNT_TARGET_ENV: &str = "OPENKIT_NANOHOST_TEST_MOUNT_TARGET";
    #[cfg(target_os = "linux")]
    const PRIVATE_MOUNT_READY_ENV: &str = "OPENKIT_NANOHOST_TEST_MOUNT_READY";
    #[cfg(target_os = "linux")]
    const PRIVATE_MOUNT_STOP_ENV: &str = "OPENKIT_NANOHOST_TEST_MOUNT_STOP";

    #[cfg(target_os = "linux")]
    fn answer_test_dns(socket: UdpSocket) {
        let mut query = [0_u8; 512];
        let (length, peer) = socket.recv_from(&mut query).expect("receive DNS query");
        let mut cursor = 12;
        while cursor < length && query[cursor] != 0 {
            cursor += usize::from(query[cursor]) + 1;
        }
        let question_end = cursor + 5;
        assert!(question_end <= length, "DNS question is bounded");
        assert_eq!(&query[question_end - 4..question_end], &[0, 1, 0, 1]);
        let mut response = query[..question_end].to_vec();
        response[2..12].copy_from_slice(&[0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0]);
        response.extend_from_slice(&[0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 30, 0, 4, 192, 0, 2, 17]);
        socket.send_to(&response, peer).expect("send DNS answer");
    }

    #[cfg(target_os = "linux")]
    fn assert_test_dns_resolution() {
        let host = CString::new("daemon-resolver.openkit.test").expect("DNS test host");
        // SAFETY: zero initializes the optional addrinfo hints.
        let mut hints: libc::addrinfo = unsafe { std::mem::zeroed() };
        hints.ai_family = libc::AF_INET;
        hints.ai_socktype = libc::SOCK_STREAM;
        let mut result = std::ptr::null_mut();
        // SAFETY: the host and hints remain live and the result is released below.
        let status =
            unsafe { libc::getaddrinfo(host.as_ptr(), std::ptr::null(), &hints, &mut result) };
        assert_eq!(status, 0, "private member must use projected DNS");
        assert!(!result.is_null(), "DNS resolution must return one address");
        // SAFETY: AF_INET success returns a sockaddr_in at ai_addr.
        let address = unsafe { &*((*result).ai_addr.cast::<libc::sockaddr_in>()) };
        assert_eq!(address.sin_addr.s_addr.to_ne_bytes(), [192, 0, 2, 17]);
        // SAFETY: getaddrinfo returned this owned result list.
        unsafe { libc::freeaddrinfo(result) };
        assert!(
            fs::OpenOptions::new()
                .write(true)
                .open("/etc/resolv.conf")
                .is_err(),
            "private resolver mount must be read-only"
        );
    }

    #[cfg(target_os = "linux")]
    fn set_test_loopback_up() {
        #[repr(C)]
        struct InterfaceRequest {
            name: [libc::c_char; libc::IFNAMSIZ],
            flags: libc::c_short,
            padding: [u8; 22],
        }

        let mut request = InterfaceRequest {
            name: [0; libc::IFNAMSIZ],
            flags: libc::IFF_UP as libc::c_short,
            padding: [0; 22],
        };
        request.name[..2].copy_from_slice(&[b'l' as libc::c_char, b'o' as libc::c_char]);
        // SAFETY: the fixed AF_INET control socket and Linux ifreq layout are
        // used only by this privileged Linux namespace regression.
        let socket = unsafe { libc::socket(libc::AF_INET, libc::SOCK_DGRAM, 0) };
        assert!(socket >= 0, "create loopback control socket");
        // SAFETY: `request` is a live writable Linux ifreq for the fixed `lo` name.
        let status = unsafe { libc::ioctl(socket, libc::SIOCSIFFLAGS, &mut request) };
        // SAFETY: `socket` is owned by this helper and no longer used.
        unsafe { libc::close(socket) };
        assert_eq!(status, 0, "bring private loopback up");
    }

    #[cfg(target_os = "linux")]
    fn run_private_namespace_test_child(role: &str) {
        let source = std::env::var_os(PRIVATE_MOUNT_SOURCE_ENV)
            .map(std::path::PathBuf::from)
            .expect("private mount source");
        let target = std::env::var_os(PRIVATE_MOUNT_TARGET_ENV)
            .map(std::path::PathBuf::from)
            .expect("private mount target");
        match role {
            "creator" => {
                set_test_loopback_up();
                let source = CString::new(source.as_os_str().as_bytes()).expect("mount source");
                let target = CString::new(target.as_os_str().as_bytes()).expect("mount target");
                // SAFETY: both paths name live test-owned directories, and the
                // creator already occupies its recursively private mount tree.
                assert_eq!(
                    unsafe {
                        libc::mount(
                            source.as_ptr(),
                            target.as_ptr(),
                            std::ptr::null(),
                            libc::MS_BIND,
                            std::ptr::null(),
                        )
                    },
                    0,
                    "create private bind mount"
                );
                let socket = UdpSocket::bind(("127.0.0.1", 53)).expect("bind private test DNS");
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .expect("bound private DNS timeout");
                fs::write(
                    std::env::var_os(PRIVATE_MOUNT_READY_ENV).expect("ready path"),
                    b"ready",
                )
                .expect("publish creator readiness");
                answer_test_dns(socket);
                let stop = std::env::var_os(PRIVATE_MOUNT_STOP_ENV)
                    .map(std::path::PathBuf::from)
                    .expect("stop path");
                let deadline = std::time::Instant::now() + Duration::from_secs(5);
                while !stop.exists() && std::time::Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(10));
                }
                assert!(stop.exists(), "creator stop signal");
            }
            "joiner" => {
                assert_test_dns_resolution();
                assert_eq!(
                    fs::read_to_string(target.join("marker")).expect("read private mount marker"),
                    "private-view",
                    "joiner must observe the creator's private mount"
                );
            }
            _ => panic!("unknown private namespace test role"),
        }
    }

    #[test]
    #[cfg(target_os = "linux")]
    #[ignore = "requires root namespace privileges and an unused 127.0.0.1:53"]
    fn nhc_imp_5o_private_member_resolver_mount_drives_real_dns() {
        if let Some(role) = std::env::var_os(RESOLVER_CHILD_ENV) {
            run_private_namespace_test_child(&role.to_string_lossy());
            return;
        }

        assert_eq!(unsafe { libc::geteuid() }, 0, "test requires root");
        let host_resolver = fs::read("/etc/resolv.conf").expect("read host resolver");
        let resolver_target = fs::canonicalize("/etc/resolv.conf").expect("resolver target");
        let fixture_root = std::env::temp_dir().join(format!(
            "nanohost-private-resolver-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        fs::create_dir(&fixture_root).expect("create resolver fixture");
        let resolver_source = fixture_root.join("resolv.conf");
        let mount_source = fixture_root.join("mount-source");
        let mount_target = fixture_root.join("mount-target");
        let ready_path = fixture_root.join("creator-ready");
        let stop_path = fixture_root.join("creator-stop");
        fs::create_dir(&mount_source).expect("create mount source");
        fs::create_dir(&mount_target).expect("create mount target");
        fs::write(mount_source.join("marker"), b"private-view").expect("write private marker");
        fs::write(mount_target.join("marker"), b"host-view").expect("write host marker");
        let mut resolver = File::create(&resolver_source).expect("create resolver projection");
        resolver
            .write_all(b"nameserver 127.0.0.1\noptions attempts:1 timeout:1\n")
            .expect("write resolver projection");
        drop(resolver);

        let child_args = vec![
            "--exact".into(),
            "epoch_coordinator::tests::nhc_imp_5o_private_member_resolver_mount_drives_real_dns"
                .into(),
            "--ignored".into(),
            "--nocapture".into(),
        ];
        let child_env = |role: &str| {
            vec![
                (RESOLVER_CHILD_ENV.into(), role.into()),
                (
                    PRIVATE_MOUNT_SOURCE_ENV.into(),
                    mount_source.display().to_string(),
                ),
                (
                    PRIVATE_MOUNT_TARGET_ENV.into(),
                    mount_target.display().to_string(),
                ),
                (
                    PRIVATE_MOUNT_READY_ENV.into(),
                    ready_path.display().to_string(),
                ),
                (
                    PRIVATE_MOUNT_STOP_ENV.into(),
                    stop_path.display().to_string(),
                ),
            ]
        };
        let creator = EpochMemberSpec {
            role: EpochProcessRole::Containerd,
            program: std::env::current_exe().expect("current test binary"),
            args: child_args.clone(),
            env: child_env("creator"),
            network_namespace_mode: EpochNetworkNamespaceMode::CreatePrivate,
            inherited_descriptor_targets: Vec::new(),
        };
        let mut children = Vec::new();
        spawn_member(
            &mut children,
            &creator,
            None,
            Some((&resolver_source, &resolver_target)),
        )
        .expect("spawn private namespace creator");
        let private_namespaces =
            super::retain_private_namespaces(children.last_mut().expect("namespace creator child"))
                .expect("retain creator namespaces");
        let ready_deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !ready_path.exists() && std::time::Instant::now() < ready_deadline {
            thread::sleep(Duration::from_millis(10));
        }
        assert!(ready_path.exists(), "creator readiness");

        let joiner = EpochMemberSpec {
            role: EpochProcessRole::OpenShellGateway,
            program: std::env::current_exe().expect("current test binary"),
            args: child_args,
            env: child_env("joiner"),
            network_namespace_mode: EpochNetworkNamespaceMode::JoinPrivate,
            inherited_descriptor_targets: Vec::new(),
        };
        spawn_member(&mut children, &joiner, Some(&private_namespaces), None)
            .expect("spawn private namespace joiner");
        let joiner_succeeded = wait_for_child_success(
            children.last_mut().expect("private namespace joiner"),
            Instant::now() + Duration::from_secs(10),
        );
        fs::write(&stop_path, b"stop").expect("signal creator stop");
        let creator_succeeded = wait_for_child_success(
            children.first_mut().expect("private namespace creator"),
            Instant::now() + Duration::from_secs(10),
        );
        assert_eq!(
            fs::read("/etc/resolv.conf").expect("re-read host resolver"),
            host_resolver,
            "shared private resolver mount must preserve host bytes"
        );
        assert_eq!(
            fs::read_to_string(mount_target.join("marker")).expect("read host mount marker"),
            "host-view",
            "creator's private mount must not propagate to the host"
        );
        fs::remove_dir_all(fixture_root).expect("remove resolver fixture");
        assert!(creator_succeeded, "namespace creator exits cleanly");
        assert!(joiner_succeeded, "namespace joiner exits cleanly");
    }

    #[test]
    fn nhc_imp_5o_requires_one_up_tap0_default_route() {
        const HEADER: &str =
            "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n";
        let exact_default =
            format!("{HEADER}tap0\t00000000\t01020304\t0001\t0\t0\t0\t00000000\t0\t0\t0\n");
        let host_route_decoy =
            format!("{HEADER}tap0\t00000000\t01020304\t0001\t0\t0\t0\tFFFFFFFF\t0\t0\t0\n");
        let non_up_default =
            format!("{HEADER}tap0\t00000000\t01020304\t0000\t0\t0\t0\t00000000\t0\t0\t0\n");

        assert!(has_up_tap0_default_route(&exact_default));
        assert!(!has_up_tap0_default_route(&host_route_decoy));
        assert!(!has_up_tap0_default_route(&non_up_default));
    }

    #[test]
    fn nhc_imp_5o_orders_namespace_entry_and_gateway_connection_proofs() {
        let production = include_str!("epoch_coordinator.rs")
            .split_once("\n#[cfg(test)]\nmod tests")
            .expect("epoch coordinator production section")
            .0;
        let setns_network_wrapper = production
            .split_once("unsafe fn setns_network(fd: i32) -> i32 {")
            .expect("network setns wrapper")
            .1
            .split_once("/// Enters one retained Linux mount namespace.")
            .expect("end of network setns wrapper")
            .0;
        assert_eq!(
            setns_network_wrapper
                .matches("libc::setns(fd, libc::CLONE_NEWNET)")
                .count(),
            1
        );
        assert_eq!(setns_network_wrapper.matches("\n        -1\n").count(), 1);
        let setns_mount_wrapper = production
            .split_once("unsafe fn setns_mount(fd: i32) -> i32 {")
            .expect("mount setns wrapper")
            .1
            .split_once("/// Creates one fresh Linux network namespace.")
            .expect("end of mount setns wrapper")
            .0;
        assert_eq!(
            setns_mount_wrapper
                .matches("libc::setns(fd, libc::CLONE_NEWNS)")
                .count(),
            1
        );
        assert_eq!(setns_mount_wrapper.matches("\n        -1\n").count(), 1);
        let unshare_network_wrapper = production
            .split_once("unsafe fn unshare_network() -> i32 {")
            .expect("network unshare wrapper")
            .1
            .split_once("/// Reads one fresh 128-bit discriminator")
            .expect("end of network unshare wrapper")
            .0;
        assert_eq!(
            unshare_network_wrapper
                .matches("libc::unshare(libc::CLONE_NEWNET)")
                .count(),
            1
        );
        assert_eq!(unshare_network_wrapper.matches("\n        -1\n").count(), 1);

        let spawn = production
            .split_once("fn spawn_member(")
            .expect("member spawn owner")
            .1
            .split_once("/// Returns one namespace object's stable")
            .expect("end of member spawn owner")
            .0;
        let create_private = spawn
            .split_once("EpochNetworkNamespaceMode::CreatePrivate => {")
            .expect("CreatePrivate arm")
            .1
            .split_once("EpochNetworkNamespaceMode::JoinPrivate => {")
            .expect("end of CreatePrivate arm")
            .0;
        let create_pre_exec = create_private
            .find("command.pre_exec")
            .expect("CreatePrivate pre-exec owner");
        let create_call = create_private
            .find("if unshare_network() == 0")
            .expect("CreatePrivate unshare success polarity");
        let resolver_projection = create_private
            .find("mount_private_resolver(")
            .expect("creator resolver projection");
        let create_success = create_private.find("Ok(())").expect("unshare success");
        let create_failure = create_private
            .find("Err(io::Error::last_os_error())")
            .expect("unshare failure");
        assert!(
            create_pre_exec < create_call
                && create_call < resolver_projection
                && resolver_projection < create_success
                && create_success < create_failure
        );
        assert_eq!(create_private.matches("command.pre_exec").count(), 1);
        assert_eq!(create_private.matches("unshare_network()").count(), 1);
        assert_eq!(create_private.matches("mount_private_resolver(").count(), 1);

        let join_private = spawn
            .split_once("EpochNetworkNamespaceMode::JoinPrivate => {")
            .expect("JoinPrivate arm")
            .1
            .split_once("EpochNetworkNamespaceMode::Host if member.role()")
            .expect("end of JoinPrivate arm")
            .0;
        let network_descriptor = join_private
            .find("let network_namespace_fd = private_namespaces.network.as_raw_fd()")
            .expect("retained network namespace descriptor");
        let mount_descriptor = join_private
            .find("let mount_namespace_fd = private_namespaces.mount.as_raw_fd()")
            .expect("retained mount namespace descriptor");
        let join_pre_exec = join_private
            .find("command.pre_exec")
            .expect("JoinPrivate pre-exec owner");
        let join_network = join_private
            .find("if setns_network(network_namespace_fd) == 0")
            .expect("JoinPrivate network setns success polarity");
        let join_mount = join_private
            .find("&& setns_mount(mount_namespace_fd) == 0")
            .expect("JoinPrivate mount setns success polarity");
        let join_success = join_private.find("Ok(())").expect("setns success");
        let join_failure = join_private
            .find("Err(io::Error::last_os_error())")
            .expect("setns failure");
        assert!(
            network_descriptor < mount_descriptor
                && mount_descriptor < join_pre_exec
                && join_pre_exec < join_network
                && join_network < join_mount
                && join_mount < join_success
                && join_success < join_failure
        );
        assert_eq!(join_private.matches("command.pre_exec").count(), 1);
        assert_eq!(join_private.matches("setns_network(").count(), 1);
        assert_eq!(join_private.matches("setns_mount(").count(), 1);
        assert!(!join_private.contains("mount_private_resolver"));
        assert!(!join_private.contains("resolver_projection"));
        assert!(!join_private.contains("unshare"));

        let startup = production
            .split_once("pub fn start(")
            .expect("coordinator startup owner")
            .1
            .split_once("/// Returns the epoch-retained outer route")
            .expect("end of coordinator startup owner")
            .0;
        let dockerd = startup
            .split_once("let dockerd_ready =")
            .expect("dockerd readiness owner")
            .1
            .split_once("if !dockerd_ready")
            .expect("end of dockerd readiness owner")
            .0;
        assert_eq!(
            dockerd
                .matches("wait_for_member_namespaces(child, &private_namespaces)")
                .count(),
            1
        );
        let gateway_start = startup
            .find("&plan.members()[3]")
            .expect("Gateway spawn owner");
        let namespace_bind = startup
            .find(".bind_network_namespace(Arc::clone(&private_namespaces.network))")
            .expect("Gateway namespace binding");
        let gateway = &startup[gateway_start..namespace_bind];
        assert_eq!(
            gateway
                .matches("wait_for_member_namespaces(child, &private_namespaces)")
                .count(),
            1
        );
        let first_connect = startup
            .find("client.connect().await")
            .expect("first typed Gateway connect");
        assert_eq!(startup.matches(".bind_network_namespace(").count(), 1);
        assert!(namespace_bind < first_connect);

        let slirp_probe = production
            .split("fn wait_for_slirp_ready")
            .nth(1)
            .and_then(|source| source.split("fn wait_for_socket").next())
            .expect("slirp readiness owner");
        assert!(slirp_probe.contains("/proc/thread-self/net/route"));
        assert!(!slirp_probe.contains("\"/proc/net/route\""));
        assert!(slirp_probe.contains("libc::if_nametoindex(c\"tap0\".as_ptr())"));

        let slirp_spawn = production
            .split(
                "EpochNetworkNamespaceMode::Host if member.role() == EpochProcessRole::Slirp4netns",
            )
            .nth(1)
            .and_then(|source| source.split("EpochNetworkNamespaceMode::Host =>").next())
            .expect("slirp spawn owner");
        let private_mount_namespace = slirp_spawn
            .find("libc::unshare(libc::CLONE_NEWNS)")
            .expect("slirp mount namespace creation");
        let recursive_private_mounts = slirp_spawn
            .find("libc::MS_REC | libc::MS_PRIVATE")
            .expect("slirp recursive private mount tree");
        assert!(slirp_spawn.contains("c\"/\".as_ptr()"));
        let inherited_descriptors = slirp_spawn
            .find("libc::dup2(staged_ready.as_raw_fd(), 3)")
            .expect("slirp inherited descriptor projection");
        assert!(private_mount_namespace < recursive_private_mounts);
        assert!(recursive_private_mounts < inherited_descriptors);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn nhc_imp_5o_keeps_slirp_inherited_descriptors_open_through_spawn() {
        let member = EpochMemberSpec {
            role: EpochProcessRole::Slirp4netns,
            program: "/bin/sh".into(),
            args: vec!["-c".into(), "test -e /dev/fd/4 && printf R >&3".into()],
            env: Vec::new(),
            network_namespace_mode: EpochNetworkNamespaceMode::Host,
            inherited_descriptor_targets: vec![3, 4],
        };
        let private_namespaces = super::PrivateNamespaceDescriptors {
            network: Arc::new(
                File::open("/proc/self/ns/net")
                    .expect("current network namespace descriptor")
                    .into(),
            ),
            mount: Arc::new(
                File::open("/proc/self/ns/mnt")
                    .expect("current mount namespace descriptor")
                    .into(),
            ),
        };
        let mut children = Vec::new();

        let effective_capabilities = std::fs::read_to_string("/proc/self/status")
            .expect("Linux process status")
            .lines()
            .find_map(|line| line.strip_prefix("CapEff:\t"))
            .and_then(|value| u64::from_str_radix(value, 16).ok())
            .expect("effective Linux capabilities");
        let spawn = spawn_member(&mut children, &member, Some(&private_namespaces), None);
        if effective_capabilities & (1 << 21) == 0 {
            let error = spawn.expect_err("mount namespace creation fails without CAP_SYS_ADMIN");
            assert_eq!(error.raw_os_error(), Some(libc::EPERM));
            assert!(children.is_empty());
            return;
        }
        let mut ready_reader = spawn
            .expect("Slirp child starts with live inherited descriptor sources")
            .expect("Slirp ready reader");
        ready_reader
            .set_read_timeout(Some(Duration::from_secs(1)))
            .expect("bounded ready read");
        let mut ready = [0_u8; 1];
        ready_reader
            .read_exact(&mut ready)
            .expect("child proves fd4 and writes readiness on fd3");

        assert_eq!(ready, [b'R']);
        assert_eq!(children.len(), 1);
        assert!(wait_for_child_success(
            children.first_mut().expect("spawned child"),
            Instant::now() + Duration::from_secs(1),
        ));
    }

    /// In-memory backend probe for import ordering, bounds, and verification results.
    #[derive(Default)]
    struct ImportBackend {
        present: BTreeSet<String>,
        inspected: BTreeMap<String, String>,
        imports: Vec<(String, Duration)>,
        fail_import: bool,
        required_import_time: Duration,
    }

    impl ImageBackend for ImportBackend {
        fn contains_digest(&mut self, digest: &str) -> Result<bool, ImageImportError> {
            Ok(self.present.contains(digest))
        }

        fn import_verified(
            &mut self,
            digest: &str,
            _content: File,
            timeout: Duration,
        ) -> Result<(), ImageImportError> {
            self.imports.push((digest.to_string(), timeout));
            if self.fail_import || timeout < self.required_import_time {
                return Err(ImageImportError::Load);
            }
            self.present.insert(digest.to_string());
            Ok(())
        }

        fn inspect_digest(&mut self, digest: &str) -> Result<String, ImageImportError> {
            Ok(self
                .inspected
                .get(digest)
                .cloned()
                .unwrap_or_else(|| digest.to_string()))
        }
    }

    /// Creates an isolated store and admits one verified image fixture.
    fn admitted_store(label: &str, content: &[u8]) -> (ImageStore, String, std::path::PathBuf) {
        let root = std::env::temp_dir().join(format!(
            "openkit-wp3b-import-{}-{label}",
            std::process::id()
        ));
        let archive = crate::image_acquisition::test_oci_archive(content);
        let digest = crate::image_acquisition::oci_manifest_digest(&archive)
            .expect("fixture manifest digest");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("fixture root");
        let archive_path = root.join("fixture.oci.tar");
        std::fs::write(&archive_path, archive).expect("fixture archive");
        let store = ImageStore::open(
            root.join("store"),
            root.join("epoch"),
            &[root.join("credentials")],
        )
        .expect("isolated store");
        store
            .admit_oci_file(
                &digest,
                File::open(archive_path).expect("open fixture archive"),
                StoreLineage::Registry(format!("ghcr.io/openkit/worker@{digest}")),
                1,
            )
            .expect("verified fixture");
        (store, digest, root)
    }

    /// Returns one deterministic accepted resolver set for plan projection tests.
    fn accepted_nameservers() -> Vec<std::net::Ipv4Addr> {
        resolve_epoch_nameservers("nameserver 1.1.1.1\nnameserver 8.8.8.8\n")
            .expect("accepted resolver fixture")
    }

    #[test]
    fn wp3a_u3a1_builds_fresh_direct_argv_epoch_members() {
        let state_root = Path::new("/var/lib/openkit/nanohost");
        let run_root = Path::new("/run/openkit/nanohost");
        let gateway = Path::new("/usr/lib/openkit/openshell-gateway");
        let nameservers = accepted_nameservers();
        let first = EpochPlan::fresh(state_root, run_root, gateway, &nameservers)
            .expect("first fresh plan");
        let second = EpochPlan::fresh(state_root, run_root, gateway, &nameservers)
            .expect("second fresh plan");

        assert_ne!(first.epoch_root(), second.epoch_root());
        assert_ne!(first.containerd_socket(), second.containerd_socket());
        assert_ne!(first.docker_socket(), second.docker_socket());
        assert_ne!(first.gateway_auth_path(), second.gateway_auth_path());
        assert!(first.epoch_root().starts_with(state_root));
        assert_eq!(
            first.resolver_path(),
            first.epoch_root().join("resolv.conf")
        );
        assert_eq!(
            first.resolver_contents(),
            "nameserver 1.1.1.1\nnameserver 8.8.8.8\n"
        );
        for path in [first.containerd_socket(), first.docker_socket()] {
            assert!(path.starts_with(run_root));
            assert!(
                path.to_str().expect("ASCII production socket path").len() <= 107,
                "production Unix socket path exceeds Linux sun_path: {}",
                path.display()
            );
        }
        assert!(
            first.gateway_auth_path().starts_with(state_root)
                || first.gateway_auth_path().starts_with(run_root)
        );

        let members = first.members();
        assert_eq!(
            members
                .iter()
                .map(|member| member.role())
                .collect::<Vec<_>>(),
            vec![
                EpochProcessRole::Containerd,
                EpochProcessRole::Slirp4netns,
                EpochProcessRole::Dockerd,
                EpochProcessRole::OpenShellGateway,
            ]
        );
        for member in members {
            assert!(!matches!(
                member.program().file_name().and_then(|name| name.to_str()),
                Some("sh" | "bash" | "env")
            ));
            assert!(!member.args().iter().any(|arg| arg == "-c"));
            assert!(member.foreground());
        }
        assert_eq!(
            members
                .iter()
                .map(|member| member.network_namespace_mode())
                .collect::<Vec<_>>(),
            vec![
                EpochNetworkNamespaceMode::CreatePrivate,
                EpochNetworkNamespaceMode::Host,
                EpochNetworkNamespaceMode::JoinPrivate,
                EpochNetworkNamespaceMode::JoinPrivate,
            ]
        );

        let dockerd = members
            .iter()
            .find(|member| member.role() == EpochProcessRole::Dockerd)
            .expect("dockerd member");
        let containerd = members
            .iter()
            .find(|member| member.role() == EpochProcessRole::Containerd)
            .expect("containerd member");
        let gateway = members
            .iter()
            .find(|member| member.role() == EpochProcessRole::OpenShellGateway)
            .expect("Gateway member");
        let slirp = members
            .iter()
            .find(|member| member.role() == EpochProcessRole::Slirp4netns)
            .expect("slirp4netns member");
        let containerd_argv = containerd.args().join(" ");
        let dockerd_argv = dockerd.args().join(" ");
        assert!(containerd_argv.contains(&first.epoch_root().display().to_string()));
        assert!(containerd_argv.contains(&first.containerd_socket().display().to_string()));
        assert!(dockerd_argv.contains(&first.epoch_root().display().to_string()));
        assert!(dockerd_argv.contains(&first.containerd_socket().display().to_string()));
        assert!(dockerd_argv.contains(&first.docker_socket().display().to_string()));
        assert!(
            dockerd
                .args()
                .windows(2)
                .any(|args| args == ["--dns", "1.1.1.1"])
        );
        assert!(
            dockerd
                .args()
                .windows(2)
                .any(|args| args == ["--dns", "8.8.8.8"])
        );
        assert_eq!(
            dockerd.args().iter().filter(|arg| *arg == "--dns").count(),
            2
        );
        assert!(
            dockerd
                .args()
                .windows(2)
                .any(|args| { args[0] == "--feature" && args[1] == "containerd-snapshotter=true" })
        );
        assert!(
            dockerd
                .args()
                .windows(2)
                .any(|args| { args[0] == "--cgroup-parent" && args[1] == OPENKIT_NANOHOST_SLICE })
        );
        assert_eq!(
            gateway.program(),
            Path::new("/usr/lib/openkit/openshell-gateway")
        );
        assert_eq!(slirp.program(), Path::new("/usr/bin/slirp4netns"));
        assert_eq!(slirp.inherited_descriptor_targets(), [3, 4]);
        assert_eq!(
            slirp.args(),
            [
                "--configure",
                "--disable-host-loopback",
                "--disable-dns",
                "--enable-sandbox",
                "--enable-seccomp",
                "--ready-fd=3",
                "--netns-type=path",
                "/proc/self/fd/4",
                "tap0",
            ]
        );

        for rejected in ["--socket", "--auth-file", "--docker-host", "--drivers"] {
            assert!(!gateway.args().iter().any(|arg| arg == rejected));
        }
        for required in ["--config", "--bind-address", "--port", "--db-url"] {
            assert!(gateway.args().iter().any(|arg| arg == required));
        }
        let value_after = |flag: &str| {
            let position = gateway
                .args()
                .iter()
                .position(|arg| arg == flag)
                .expect("required Gateway flag");
            gateway
                .args()
                .get(position + 1)
                .expect("Gateway flag value")
        };
        assert_eq!(value_after("--bind-address"), "127.0.0.1");
        assert!(value_after("--config").contains(&first.epoch_root().display().to_string()));
        assert!(value_after("--db-url").contains(&first.epoch_root().display().to_string()));
        let gateway_config = first.gateway_config_contents();
        let protected_socket = first.docker_socket().with_file_name("gateway-docker.sock");
        assert!(
            gateway_config.contains(&format!("socket_path = \"{}\"", protected_socket.display()))
        );
        assert!(!gateway_config.contains(&format!(
            "socket_path = \"{}\"",
            first.docker_socket().display()
        )));
        assert!(gateway_config.contains(&first.gateway_auth_path().display().to_string()));
        let supervisor_image = crate::openshell_release::supervisor_image().unwrap();
        assert!(gateway_config.contains(&format!("supervisor_image = \"{supervisor_image}\"")));
        assert!(gateway_config.contains("version = 2"));
        assert!(gateway_config.contains("compute_driver = \"docker\""));
        assert!(gateway_config.contains("enable_bind_mounts = true"));
        assert!(
            !gateway_config.contains(
                "sha256:ea3632b6e9528e2309103af5b6949606fcdc83ca1f69e8db81482a25bea84bb6"
            )
        );
        assert!(!gateway_config.contains("supervisor_bin"));
    }

    #[test]
    fn nhc_imp_5o_resolves_one_to_three_unique_unicast_ipv4_nameservers() {
        for (source, expected) in [
            ("nameserver 1.1.1.1\n", vec!["1.1.1.1"]),
            (
                "search example.invalid\nnameserver 1.1.1.1\noptions edns0\nnameserver 8.8.8.8\n",
                vec!["1.1.1.1", "8.8.8.8"],
            ),
            (
                "# resolver set\nnameserver 9.9.9.9\nnameserver 149.112.112.112\nnameserver 1.0.0.1\n",
                vec!["9.9.9.9", "149.112.112.112", "1.0.0.1"],
            ),
        ] {
            assert_eq!(
                resolve_epoch_nameservers(source)
                    .expect("accepted resolver set")
                    .into_iter()
                    .map(|address| address.to_string())
                    .collect::<Vec<_>>(),
                expected
            );
        }

        for rejected in [
            "",
            "search example.invalid\noptions edns0\n",
            "nameserver 1.1.1.1\nnameserver 1.1.1.1\n",
            "nameserver 0.0.0.0\n",
            "nameserver 127.0.0.1\n",
            "nameserver 224.0.0.1\n",
            "nameserver 255.255.255.255\n",
            "nameserver 2001:4860:4860::8888\n",
            "nameserver not-an-address\n",
            "nameserver 1.1.1.1 trailing\n",
            "nameserver 1.1.1.1\nnameserver 8.8.8.8\nnameserver 9.9.9.9\nnameserver 1.0.0.1\n",
        ] {
            assert!(
                resolve_epoch_nameservers(rejected).is_err(),
                "accepted invalid resolver source {rejected:?}"
            );
        }

        let resolvers = resolve_epoch_nameservers(
            "nameserver 1.1.1.1\nnameserver 8.8.8.8\nnameserver 9.9.9.9\n",
        )
        .expect("three accepted resolvers");
        assert_eq!(
            dockerd_dns_arguments(&resolvers),
            ["--dns", "1.1.1.1", "--dns", "8.8.8.8", "--dns", "9.9.9.9",]
        );
    }

    /// A typed Delete receipt for another native ID cannot settle or release the writer.
    #[test]
    fn foreign_delete_receipt_fences_without_releasing_writer() {
        use crate::openshell_client::tests::{create_gateway_fixture, on_create_fixture_stack};

        on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    for case in ["foreign-delete-completed", "foreign-delete-accepted"] {
                        let root = std::env::temp_dir()
                            .join(format!("nanohost-{}-{case}", std::process::id()));
                        fs::create_dir_all(&root).unwrap();
                        let (gateway, fixture) = create_gateway_fixture(case).await;
                        let readback = gateway.clone();
                        let (mut coordinator, worktree) =
                            super::EpochCoordinator::collection_fixture(&root);
                        coordinator.fixture_gateway(gateway);
                        coordinator.fixture_invalidation_reports(&root);
                        fs::write(worktree.join("retained"), b"original bytes").unwrap();
                        let create = LifecycleEffectRequest::new(
                            "create",
                            "lease",
                            "sandbox-one",
                            LifecycleEffectKind::CreateSandbox,
                        );
                        let original = coordinator
                            .execute_lifecycle_effect(
                                &create,
                                Some(openshell_sdk::SandboxSpec {
                                    name: Some("sandbox-one".into()),
                                    image: Some("fixture-image".into()),
                                    ..Default::default()
                                }),
                                Some(openshell_sdk::raw::proto::SandboxPolicy::default()),
                                Vec::new(),
                                None,
                            )
                            .unwrap();
                        assert_eq!(original.state, "sandbox-one");
                        assert_eq!(
                            coordinator.current_sandbox.as_ref().unwrap().id,
                            "native-id"
                        );
                        assert_eq!(
                            coordinator.inspect_storage("storage-one", 1)["state"],
                            "attached"
                        );

                        let delete = LifecycleEffectRequest::new(
                            "delete",
                            "lease",
                            "sandbox-one",
                            LifecycleEffectKind::DeleteSandbox,
                        );
                        let result = coordinator.execute_lifecycle_effect(
                            &delete,
                            None,
                            None,
                            Vec::new(),
                            None,
                        );
                        assert_eq!(
                            coordinator.inspect_storage("storage-one", 1)["state"],
                            "attached",
                            "a foreign {case} receipt released the original writer",
                        );
                        assert!(matches!(
                            result,
                            Err(super::LifecycleEffectError::Epoch(
                                EpochFault::IdentityMismatch
                            ))
                        ));
                        assert!(root.join("fence-started").exists());
                        assert!(matches!(
                            readback.get_sandbox("sandbox-one").await,
                            Err(openshell_sdk::SdkError::NotFound { .. })
                        ));
                        assert_eq!(
                            fs::read(worktree.join("retained")).unwrap(),
                            b"original bytes"
                        );
                        fixture.peer.abort();
                        assert!(fixture.peer.await.unwrap_err().is_cancelled());
                        drop(coordinator);
                        let reopened =
                            crate::persistent_volume::tests::test_store(&root.join("volumes"));
                        assert_eq!(
                            reopened.inspect("storage-one", 1)["state"],
                            "attached",
                            "coordinator drop released a writer after a foreign Delete receipt"
                        );
                        assert_eq!(
                            reopened.inspect("storage-one", 1)["attachment"]["sandboxId"],
                            "sandbox-one"
                        );
                        fs::remove_dir_all(root).unwrap();
                    }
                });
        });
    }

    /// Timeout preserves durable writer identity through shutdown and unacknowledged renewal.
    #[test]
    fn accepted_create_timeout_retains_writer_until_renewal() {
        use crate::openshell_client::tests::{create_gateway_fixture, on_create_fixture_stack};

        on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    let root = std::env::temp_dir()
                        .join(format!("nanohost-accepted-timeout-{}", std::process::id()));
                    let (mut original, worktree) =
                        super::EpochCoordinator::collection_fixture(&root);
                    let (gateway, fixture) = create_gateway_fixture("ready-stalled").await;
                    original.fixture_gateway(gateway);
                    original
                        .client
                        .fixture_create_ready_timeout(Duration::from_millis(100));
                    original.fixture_invalidation_reports(&root);
                    fs::write(worktree.join("retained"), b"original bytes").unwrap();
                    let request = LifecycleEffectRequest::new(
                        "create",
                        "lease",
                        "sandbox-one",
                        LifecycleEffectKind::CreateSandbox,
                    );
                    let result = original.execute_lifecycle_effect(
                        &request,
                        Some(openshell_sdk::SandboxSpec {
                            name: Some("sandbox-one".into()),
                            image: Some("fixture-image".into()),
                            ..Default::default()
                        }),
                        Some(openshell_sdk::raw::proto::SandboxPolicy::default()),
                        Vec::new(),
                        None,
                    );
                    assert!(matches!(
                        result,
                        Err(super::LifecycleEffectError::Epoch(
                            EpochFault::CreateOutcomeUncertain(super::CreateUncertainty {
                                certainty_loss: CreateCertaintyLossPoint::ReadyTimeout,
                                ..
                            })
                        ))
                    ));
                    assert_eq!(
                        original.inspect_storage("storage-one", 1)["state"],
                        "attached",
                        "accepted Create timeout error released the original writer"
                    );
                    assert!(root.join("fence-started").exists());
                    assert!(
                        !fixture
                            .calls
                            .lock()
                            .unwrap()
                            .iter()
                            .any(|(method, _)| method == "DeleteSandbox")
                    );
                    fixture.peer.abort();
                    assert!(fixture.peer.await.unwrap_err().is_cancelled());
                    drop(original);

                    let retained_root = root.join("volumes");
                    let retained = crate::persistent_volume::tests::test_store(&retained_root);
                    let held = retained.inspect("storage-one", 1);
                    assert_eq!(held["state"], "attached");
                    assert_eq!(held["attachment"]["sandboxId"], "sandbox-one");
                    assert_eq!(held["attachment"]["generation"], 1);

                    let (mut successor, _) =
                        super::EpochCoordinator::collection_fixture(&root.join("successor"));
                    successor.persistent_volumes = retained;
                    successor.fixture_invalidation_reports(&root.join("successor"));
                    successor.fixture_image_probe("/usr/bin/true".into());
                    let deadline = || tokio::time::Instant::now() + Duration::from_secs(3);
                    let (occupied, peer) = create_gateway_fixture("fresh-present").await;
                    successor.fixture_gateway(occupied);
                    assert!(
                        super::observe_fresh_writer_renewal(
                            &successor.runtime,
                            &successor.client,
                            &successor.image_backend,
                            deadline(),
                        )
                        .is_err()
                    );
                    let observed = successor.inspect_storage("storage-one", 1);
                    assert_eq!(observed["state"], "attached");
                    assert_eq!(observed["attachment"], held["attachment"]);
                    peer.peer.abort();
                    assert!(peer.peer.await.unwrap_err().is_cancelled());

                    let (empty, peer) = create_gateway_fixture("fresh-empty").await;
                    successor.fixture_gateway(empty);
                    successor.renewed_writer_proof = Some(
                        super::observe_fresh_writer_renewal(
                            &successor.runtime,
                            &successor.client,
                            &successor.image_backend,
                            deadline(),
                        )
                        .unwrap(),
                    );
                    // An empty local successor alone leaves the old writer held.
                    let observed = successor.inspect_storage("storage-one", 1);
                    assert_eq!(observed["state"], "attached");
                    assert_eq!(observed["attachment"], held["attachment"]);
                    crate::commit_acknowledged_readiness(
                        &mut successor,
                        &mut None,
                        &mut Some(deadline()),
                        || Ok(()),
                        |_| Ok(()),
                    )
                    .unwrap();
                    let released = successor.inspect_storage("storage-one", 1);
                    assert_eq!(released["state"], "available");
                    assert!(released["attachment"].is_null());
                    assert_eq!(
                        fs::read(worktree.join("retained")).unwrap(),
                        b"original bytes"
                    );
                    peer.peer.abort();
                    assert!(peer.peer.await.unwrap_err().is_cancelled());
                    drop(successor);
                    fs::remove_dir_all(root).unwrap();
                });
        });
    }

    #[tokio::test]
    async fn proved_sandbox_deletion_releases_attachment_without_deleting_bytes() {
        let root = std::env::temp_dir().join(format!(
            "nanohost-detach-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let (mut coordinator, worktree) = EpochCoordinator::collection_fixture(&root);
        assert_eq!(
            coordinator.inspect_storage("storage-one", 1)["state"],
            "attached"
        );
        coordinator.fixture_settle_named_sandbox = true;
        coordinator.fixture_image_probe("/usr/bin/true".into());
        coordinator
            .settle_definite_sandbox_deletion("sandbox-one")
            .expect("proved deletion releases the attachment");
        assert_eq!(
            coordinator.inspect_storage("storage-one", 1)["state"],
            "available"
        );
        assert!(
            worktree.is_dir(),
            "releasing attachment metadata keeps volume bytes"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn native_delete_readback_with_residual_container_keeps_the_writer_held() {
        let root =
            std::env::temp_dir().join(format!("nanohost-residual-delete-{}", std::process::id()));
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
        coordinator.fixture_invalidation_reports(&root);
        coordinator.fixture_settle_named_sandbox = true;
        coordinator.fixture_image_probe("/usr/bin/echo".into());

        assert_eq!(
            coordinator.settle_definite_sandbox_deletion("sandbox-one"),
            Err(EpochFault::DeleteOutcomeUncertain)
        );
        assert!(root.join("fence-started").exists());
        drop(coordinator);
        let reopened = crate::persistent_volume::tests::test_store(&root.join("volumes"));
        assert_eq!(reopened.inspect("storage-one", 1)["state"], "attached");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn contains_digest_kills_a_stalled_probe_and_keeps_stderr() {
        let root = std::env::temp_dir().join(format!(
            "nanohost-probe-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let program = root.join("docker");
        let stderr_note = root.join("stderr.txt");
        std::fs::write(
            &program,
            format!(
                "#!/bin/sh\necho probe-diagnostic >> {}\nsleep 5\nexit 0\n",
                stderr_note.display()
            ),
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut backend = DockerImageBackend::new(root.join("sock"))
            .with_probe_fixture(program, Duration::from_millis(200));
        let started = Instant::now();
        let error = backend
            .contains_digest(
                "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            )
            .expect_err("a stalled inspect must hit the metadata deadline");
        assert_eq!(error, ImageImportError::Probe);
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "presence probe must not run until the child exits"
        );
        assert_eq!(
            std::fs::read_to_string(&stderr_note).unwrap_or_default(),
            "probe-diagnostic\n",
            "the probe child must start before the deadline kills it"
        );
        let probe = include_str!("epoch_coordinator.rs")
            .split_once("fn run_bounded_probe(")
            .expect("bounded presence probe")
            .1
            .split_once("\n/// Direct Docker CLI")
            .expect("end of bounded presence probe")
            .0;
        assert!(probe.contains(".stderr(Stdio::inherit())"));
        assert!(!probe.contains(".stderr(Stdio::null())"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn installer_resolver_probe_matches_epoch_nameserver_grammar() {
        let script = include_str!("../deploy/install.sh");
        let function = script
            .split_once("# NH_RESOLVER_GRAMMAR_START\n")
            .expect("installer resolver grammar")
            .1
            .split_once("# NH_RESOLVER_GRAMMAR_END\n")
            .expect("end of installer resolver grammar")
            .0;
        let cases = [
            "nameserver 1.1.1.1\n",
            "nameserver 1.1.1.1\nnameserver 8.8.8.8\nnameserver 9.9.9.9\n",
            "nameserver 1.1.1.1\nnameserver 2606:4700:4700::1111\n",
            "nameserver 127.0.0.53\n",
            "nameserver 1.1.1.1 # comment\n",
            "nameserver 1.1.1.1\nnameserver 8.8.8.8\nnameserver 9.9.9.9\nnameserver 1.0.0.1\n",
            "nameserver 0.0.0.0\n",
            "nameserver 255.255.255.255\n",
            "nameserver 224.0.0.1\n",
            "nameserver not-an-address\nnameserver 1.1.1.1\n",
        ];
        let program = format!(
            "{function}\nimport json,sys\ntext=sys.stdin.read()\nfound=resolver_nameservers(text)\njson.dump(found, sys.stdout)\n"
        );
        for source in cases {
            let mut child = std::process::Command::new("/usr/bin/python3")
                .args(["-I", "-B", "-c", &program])
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .spawn()
                .expect("python3");
            use std::io::Write;
            child
                .stdin
                .take()
                .unwrap()
                .write_all(source.as_bytes())
                .unwrap();
            let output = child.wait_with_output().unwrap();
            assert!(output.status.success(), "resolver probe failed");
            let parsed: Option<Vec<String>> =
                serde_json::from_slice(&output.stdout).expect("probe json");
            let expected = resolve_epoch_nameservers(source).ok().map(|addresses| {
                addresses
                    .into_iter()
                    .map(|address| address.to_string())
                    .collect()
            });
            assert_eq!(parsed, expected, "installer disagreed on {source:?}");
        }
    }

    #[test]
    fn physical_epoch_is_stable_for_one_plan_and_changes_for_replacement() {
        let state_root = Path::new("/var/lib/openkit/nanohost");
        let run_root = Path::new("/run/openkit/nanohost");
        let gateway = Path::new("/usr/lib/openkit/openshell-gateway");
        let nameservers = accepted_nameservers();
        let first = EpochPlan::fresh(state_root, run_root, gateway, &nameservers)
            .expect("first fresh plan");
        let replacement = EpochPlan::fresh(state_root, run_root, gateway, &nameservers)
            .expect("replacement fresh plan");

        let first_physical_epoch = physical_epoch_for_plan(&first);
        let epoch_name = first
            .epoch_root()
            .file_name()
            .and_then(std::ffi::OsStr::to_str)
            .expect("ASCII epoch name");
        assert_eq!(first.run_root().file_name(), first.epoch_root().file_name());
        assert!(crate::nanocore_session::is_physical_epoch(
            &first_physical_epoch
        ));
        assert_eq!(first_physical_epoch, physical_epoch_for_plan(&first));
        assert_eq!(
            first_physical_epoch
                .strip_prefix("hepoch_")
                .expect("canonical prefix")
                .replace('-', ""),
            epoch_name
                .strip_prefix("epoch-")
                .expect("private path prefix")
        );
        assert_ne!(first_physical_epoch, physical_epoch_for_plan(&replacement));
    }

    #[test]
    fn random_discriminator_produces_distinct_bounded_replacement_epoch_names() {
        let first = compose_epoch_name(&[0x11; 16]);
        let replacement = compose_epoch_name(&[0x22; 16]);

        assert_eq!(first, format!("epoch-{}", "11".repeat(16)));
        assert_eq!(replacement, format!("epoch-{}", "22".repeat(16)));
        assert_ne!(first, replacement);
        assert_ne!(
            format!("{:x}", Sha256::digest(first.as_bytes())),
            format!("{:x}", Sha256::digest(replacement.as_bytes()))
        );
    }

    #[test]
    fn nhc_imp_5o_reaps_members_before_releasing_the_private_namespace_descriptors() {
        let production = include_str!("epoch_coordinator.rs")
            .split_once("\n#[cfg(test)]\nmod tests")
            .expect("epoch coordinator production section")
            .0;
        let owner = production
            .split_once("impl Drop for OwnedEpochChildren")
            .expect("owned epoch teardown")
            .1
            .split_once("impl EpochMemberMonitor")
            .expect("end of owned epoch teardown")
            .0;
        let terminate = owner
            .find("terminate_children")
            .expect("member termination and reap");
        let release = owner
            .find("private_namespaces.take()")
            .expect("retained namespace descriptor release");
        assert!(terminate < release);
    }

    #[test]
    fn wp3a_u3a1_fail_stops_every_uncertain_or_partial_epoch() {
        for fault in [
            EpochFault::PartialStart,
            EpochFault::TerminalSession,
            EpochFault::MemberExited(None),
            EpochFault::IdentityMismatch,
            EpochFault::CreateOutcomeUncertain(CreateUncertainty::new(
                CreateCertaintyLossPoint::ReadyErrorPhase,
                "sandbox-lineage",
                "attempt-lineage",
                Duration::from_millis(17),
            )),
            EpochFault::DeleteOutcomeUncertain,
        ] {
            assert_eq!(fault.action(), EpochAction::TerminateProcess);
        }
    }

    #[test]
    fn uncertain_create_report_retains_only_owned_bounded_context() {
        for (point, expected) in [
            (
                CreateCertaintyLossPoint::CreateRequestUnproved,
                "create-request-unproved",
            ),
            (
                CreateCertaintyLossPoint::CreateResponseInvalid,
                "create-response-invalid",
            ),
            (
                CreateCertaintyLossPoint::ReadyObservationUnproved,
                "ready-observation-unproved",
            ),
            (
                CreateCertaintyLossPoint::ReadyErrorPhase,
                "ready-error-phase",
            ),
            (CreateCertaintyLossPoint::ReadyTimeout, "ready-timeout"),
        ] {
            assert_eq!(point.as_str(), expected);
        }
        let fault = EpochFault::CreateOutcomeUncertain(CreateUncertainty::new(
            CreateCertaintyLossPoint::ReadyErrorPhase,
            "sandbox-lineage",
            "attempt-lineage",
            Duration::from_millis(17),
        ));
        assert_eq!(invalidation_trigger(&fault), "uncertain-create");
        assert_eq!(
            invalidation_report_fields(&fault),
            vec![
                ("operation", "sandbox.create".to_string()),
                ("sandbox", "sandbox-lineage".to_string()),
                ("request_id", "attempt-lineage".to_string()),
                ("certainty_loss", "ready-error-phase".to_string()),
                ("timing", "elapsed_ms=17".to_string()),
                ("fence", "initiated".to_string()),
            ]
        );
    }

    #[test]
    fn occupied_epoch_rejects_second_create_before_the_gateway_effect() {
        let request = LifecycleEffectRequest::new(
            "request",
            "lease",
            "replacement",
            LifecycleEffectKind::CreateSandbox,
        );
        for (sandbox, bridge, monitor) in [
            (Some("retained"), false, false),
            (Some("replacement"), true, true),
            (None, true, false),
            (None, false, true),
        ] {
            assert_eq!(
                preflight_lifecycle_result(&request, sandbox, bridge, monitor, true),
                Err(EpochFault::IdentityMismatch),
            );
        }
        assert_eq!(
            preflight_lifecycle_result(&request, None, false, false, true),
            Ok(None),
        );
    }

    #[test]
    fn fresh_empty_epoch_settles_only_exact_cleanup_absence() {
        let request = |kind| LifecycleEffectRequest::new("request", "lease", "sandbox", kind);

        assert_eq!(
            preflight_lifecycle_result(
                &request(LifecycleEffectKind::CloseBridge),
                None,
                false,
                false,
                false,
            ),
            Ok(Some("closed"))
        );
        assert_eq!(
            preflight_lifecycle_result(
                &request(LifecycleEffectKind::DeleteSandbox),
                None,
                false,
                false,
                false,
            ),
            Ok(Some("deleted"))
        );
        for kind in [
            LifecycleEffectKind::CreateSandbox,
            LifecycleEffectKind::OpenBridge,
        ] {
            assert_eq!(
                preflight_lifecycle_result(&request(kind), None, false, false, false),
                Ok(None)
            );
        }
        for (bridge_present, monitor_present) in [(true, false), (false, true)] {
            assert_eq!(
                preflight_lifecycle_result(
                    &request(LifecycleEffectKind::CloseBridge),
                    None,
                    bridge_present,
                    monitor_present,
                    false,
                ),
                Err(EpochFault::IdentityMismatch)
            );
        }
        assert_eq!(
            preflight_lifecycle_result(
                &request(LifecycleEffectKind::CloseBridge),
                Some("sandbox"),
                true,
                true,
                false,
            ),
            Ok(None)
        );
        assert_eq!(
            preflight_lifecycle_result(
                &request(LifecycleEffectKind::DeleteSandbox),
                Some("sandbox"),
                false,
                true,
                false,
            ),
            Ok(None)
        );
        for (kind, bridge_present) in [
            (LifecycleEffectKind::CloseBridge, false),
            (LifecycleEffectKind::DeleteSandbox, true),
        ] {
            assert_eq!(
                preflight_lifecycle_result(
                    &request(kind),
                    Some("sandbox"),
                    bridge_present,
                    true,
                    false,
                ),
                Err(EpochFault::IdentityMismatch)
            );
        }
        assert_eq!(
            preflight_lifecycle_result(
                &request(LifecycleEffectKind::CloseBridge),
                Some("sandbox"),
                true,
                false,
                false,
            ),
            Err(EpochFault::IdentityMismatch)
        );
        assert_eq!(
            preflight_lifecycle_result(
                &LifecycleEffectRequest::new(
                    "request",
                    "lease",
                    "other-sandbox",
                    LifecycleEffectKind::CloseBridge,
                ),
                Some("sandbox"),
                true,
                true,
                false,
            ),
            Err(EpochFault::IdentityMismatch)
        );
        assert_eq!(
            preflight_lifecycle_result(
                &request(LifecycleEffectKind::CloseBridge),
                None,
                false,
                false,
                true,
            ),
            Err(EpochFault::IdentityMismatch)
        );
        assert_eq!(
            preflight_lifecycle_result(
                &LifecycleEffectRequest::new(
                    "",
                    "lease",
                    "sandbox",
                    LifecycleEffectKind::DeleteSandbox,
                ),
                None,
                false,
                false,
                false,
            ),
            Err(EpochFault::IdentityMismatch)
        );
    }

    #[test]
    fn wp3a_u3a1_fences_host_docker_and_cert_state_inside_each_epoch() {
        let nameservers = accepted_nameservers();
        let first = EpochPlan::fresh(
            Path::new("/var/lib/openkit/nanohost"),
            Path::new("/run/openkit/nanohost"),
            Path::new("/usr/lib/openkit/openshell-gateway"),
            &nameservers,
        )
        .expect("first fresh plan");
        let second = EpochPlan::fresh(
            Path::new("/var/lib/openkit/nanohost"),
            Path::new("/run/openkit/nanohost"),
            Path::new("/usr/lib/openkit/openshell-gateway"),
            &nameservers,
        )
        .expect("second fresh plan");
        /// Returns the dockerd value following one required isolation flag.
        fn value_after<'a>(plan: &'a EpochPlan, flag: &str) -> &'a String {
            let args = plan
                .members()
                .iter()
                .find(|member| member.role() == EpochProcessRole::Dockerd)
                .expect("dockerd member")
                .args();
            let position = args
                .iter()
                .position(|arg| arg == flag)
                .expect("required dockerd isolation flag");
            args.get(position + 1).expect("dockerd isolation value")
        }

        assert_eq!(value_after(&first, "--config-file"), "/dev/null");
        for flag in ["--containerd-namespace", "--containerd-plugins-namespace"] {
            let first_namespace = value_after(&first, flag);
            let second_namespace = value_after(&second, flag);
            assert_ne!(first_namespace, second_namespace);
            assert!(!first_namespace.is_empty());
        }
        assert_eq!(value_after(&first, "--bridge"), "none");
        assert_eq!(value_after(&second, "--bridge"), "none");
        assert!(
            first
                .gateway_config_contents()
                .contains("[openshell.drivers.docker]")
        );

        let cert_command = gateway_cert_command(&first);
        assert_eq!(
            cert_command.get_program(),
            Path::new("/usr/lib/openkit/openshell-gateway")
        );
        let cert_args = cert_command
            .get_args()
            .map(|arg| arg.to_string_lossy())
            .collect::<Vec<_>>();
        assert!(cert_args.iter().any(|arg| arg == "generate-certs"));
        assert_eq!(
            cert_args
                .windows(2)
                .filter_map(|args| (args[0] == "--server-san").then_some(args[1].as_ref()))
                .collect::<Vec<_>>(),
            vec!["127.0.0.1", "host.openshell.internal"]
        );
        assert!(
            cert_args
                .iter()
                .any(|arg| arg == &first.gateway_auth_path().to_string_lossy())
        );
        for variable in ["HOME", "XDG_CONFIG_HOME"] {
            let value = cert_command
                .get_envs()
                .find_map(|(key, value)| (key == variable).then_some(value).flatten())
                .expect("epoch-local cert-generation environment");
            assert!(Path::new(value).starts_with(first.epoch_root()));
        }
    }

    #[cfg(unix)]
    #[test]
    fn wp5_stabilization_classifies_gateway_auth_wait_and_logging() {
        unsafe extern "C" {
            fn waitpid(pid: i32, status: *mut i32, options: i32) -> i32;
        }

        let mut succeeded = Command::new("/usr/bin/true")
            .spawn()
            .expect("successful direct child");
        assert_eq!(wait_for_success(&mut succeeded), Ok(()));

        let mut nonzero = Command::new("/usr/bin/false")
            .spawn()
            .expect("nonzero direct child");
        assert_eq!(wait_for_success(&mut nonzero), Err("nonzero"));

        let mut already_reaped = Command::new("/usr/bin/true")
            .spawn()
            .expect("direct child for invalid wait");
        let child_pid = already_reaped.id() as i32;
        let mut status = 0;
        // SAFETY: `already_reaped` is this process's live child, and `status` is a valid output slot.
        assert_eq!(unsafe { waitpid(child_pid, &mut status, 0) }, child_pid);
        assert_eq!(wait_for_success(&mut already_reaped), Err("wait"));

        let production = include_str!("epoch_coordinator.rs")
            .split_once("\n#[cfg(test)]\nmod tests")
            .expect("coordinator production section")
            .0;
        let gateway_auth = production
            .split_once("fn generate_gateway_auth")
            .expect("Gateway auth generation")
            .1
            .split_once("fn gateway_cert_command")
            .expect("end of Gateway auth generation")
            .0;
        assert!(gateway_auth.contains(".stdout(Stdio::null())"));
        assert!(gateway_auth.contains(".stderr(Stdio::null())"));
        assert!(gateway_auth.contains("stage=gateway-auth outcome=spawn"));
        assert!(gateway_auth.contains("stage=gateway-auth outcome={"));
        assert!(!gateway_auth.contains(".output()"));

        let wait = production
            .split_once("fn wait_for_success")
            .expect("Gateway auth child wait")
            .1
            .split_once("fn wait_for_child_success")
            .expect("end of Gateway auth child wait")
            .0;
        assert!(wait.contains("Err(\"timeout\")"));

        let startup = production
            .split_once("pub fn start(")
            .expect("coordinator startup")
            .1
            .split_once("/// Settles one definite native Sandbox deletion")
            .expect("end of coordinator startup")
            .0;
        let gateway_auth_failure = startup
            .split_once("if !generate_gateway_auth(plan)")
            .expect("Gateway auth failure branch")
            .1
            .split_once("let runtime = Handle::current()")
            .expect("end of Gateway auth failure branch")
            .0;
        assert!(gateway_auth_failure.contains("return Err(EpochFault::PartialStart);"));
    }

    #[tokio::test(start_paused = true)]
    async fn cold_gateway_health_uses_only_the_remaining_startup_budget() {
        let began = tokio::time::Instant::now();
        let deadline = began + super::STARTUP_READINESS_HARD_LIMIT;
        let cold_health = async {
            tokio::time::sleep(Duration::from_secs(11)).await;
            Ok::<(), EpochFault>(())
        };
        assert_eq!(
            super::await_gateway_health(deadline, cold_health).await,
            Ok(())
        );
        assert!(tokio::time::Instant::now() - began > Duration::from_secs(10));

        // Earlier preparation consumes the same budget; health must not restart it.
        tokio::time::advance(Duration::from_secs(108)).await;
        let still_cold = async {
            tokio::time::sleep(Duration::from_secs(2)).await;
            Ok::<(), EpochFault>(())
        };
        assert_eq!(
            super::await_gateway_health(deadline, still_cold).await,
            Err(EpochFault::PartialStart)
        );
        assert_eq!(tokio::time::Instant::now(), deadline);
    }

    #[test]
    fn wp3a_u3a1_enters_the_runtime_before_constructing_startup_timeout() {
        let production = include_str!("epoch_coordinator.rs")
            .split("\n#[cfg(test)]\nmod tests")
            .next()
            .expect("coordinator production section");
        let startup = production
            .split("pub fn start")
            .nth(1)
            .and_then(|source| source.split("fn settle_definite_sandbox_deletion").next())
            .expect("coordinator startup path");

        assert!(!startup.contains("block_on(timeout("));
        let runtime_future = startup
            .split("block_on(async")
            .nth(1)
            .expect("startup future entered through the Tokio runtime");
        assert!(runtime_future.contains("await_gateway_health(startup_deadline,"));
        assert!(runtime_future.contains(".await"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn wp5_f6_reuses_the_process_runtime_and_joins_the_monitor_without_masking_errors() {
        let handle = tokio::runtime::Handle::current();
        let driven = tokio::task::block_in_place(|| handle.block_on(async { "effect-complete" }));
        assert_eq!(driven, "effect-complete");

        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("test clock")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "openkit-wp5-f6-runtime-{}-{nonce}",
            std::process::id()
        ));
        let normal = {
            let _monitor = EpochMemberMonitor::start(Vec::new());
            Ok::<(), &'static str>(())
        };
        assert_eq!(normal, Ok(()));
        let original_error = {
            let _monitor = EpochMemberMonitor::start(Vec::new());
            Err::<(), &'static str>("post-readiness session failed")
        };
        assert_eq!(original_error, Err("post-readiness session failed"));
        let _ = std::fs::remove_dir_all(root);

        let production = include_str!("epoch_coordinator.rs")
            .split_once("\n#[cfg(test)]\nmod tests")
            .expect("coordinator production section")
            .0;
        assert!(!production.contains("use tokio::runtime::Runtime"));
        assert!(!production.contains("runtime: Runtime"));
        assert!(!production.contains("Runtime::new()"));
        assert!(production.contains("use tokio::runtime::Handle"));
        assert!(production.contains("runtime: Handle"));
        let startup = production
            .split_once("pub fn start(")
            .expect("coordinator startup")
            .1
            .split_once("/// Settles one definite native Sandbox deletion")
            .expect("end of coordinator startup")
            .0;
        assert!(startup.contains("Handle::current()"));
        assert!(startup.contains("tokio::task::block_in_place"));
        assert!(startup.contains("runtime.block_on"));
        assert!(production.contains("self.runtime.block_on"));
        let monitor_drop = production
            .split_once("impl Drop for EpochMemberMonitor")
            .expect("normal monitor teardown")
            .1
            .split_once("impl EpochCoordinator")
            .expect("end of monitor teardown")
            .0;
        assert!(monitor_drop.contains("self.fence.send(None)"));
        assert!(monitor_drop.contains("worker.join()"));
    }

    #[test]
    fn wp3a_u3a1_retries_transient_gateway_readiness_without_retrying_identity_mismatch() {
        let production = include_str!("epoch_coordinator.rs")
            .split("\n#[cfg(test)]\nmod tests")
            .next()
            .expect("coordinator production section");
        let startup = production
            .split("pub fn start")
            .nth(1)
            .and_then(|source| source.split("fn settle_definite_sandbox_deletion").next())
            .expect("coordinator startup path");
        let gateway_spawn = startup
            .find("plan.members()[3]")
            .expect("Gateway spawn path");
        let bounded_readiness = startup
            .find("await_gateway_health(startup_deadline,")
            .expect("bounded Gateway readiness path");
        assert!(gateway_spawn < bounded_readiness);

        let readiness_future = &startup[bounded_readiness..];
        assert!(readiness_future.contains("loop"));
        assert!(!readiness_future.contains("client.connect().await?"));
        assert!(readiness_future.contains("client.connect().await"));
        assert!(readiness_future.contains("client.health().await"));
        assert!(readiness_future.contains("EpochFault::IdentityMismatch"));
        assert!(readiness_future.contains("sleep("));
    }

    #[test]
    fn wp3a_u3a1_projects_epoch_local_home_and_tls_into_the_stock_gateway_child() {
        let nameservers = accepted_nameservers();
        let first = EpochPlan::fresh(
            Path::new("/var/lib/openkit/nanohost"),
            Path::new("/run/openkit/nanohost"),
            Path::new("/usr/lib/openkit/openshell-gateway"),
            &nameservers,
        )
        .expect("first fresh plan");
        let second = EpochPlan::fresh(
            Path::new("/var/lib/openkit/nanohost"),
            Path::new("/run/openkit/nanohost"),
            Path::new("/usr/lib/openkit/openshell-gateway"),
            &nameservers,
        )
        .expect("second fresh plan");
        let first_gateway = first
            .members()
            .iter()
            .find(|member| member.role() == EpochProcessRole::OpenShellGateway)
            .expect("first Gateway member");
        let second_gateway = second
            .members()
            .iter()
            .find(|member| member.role() == EpochProcessRole::OpenShellGateway)
            .expect("second Gateway member");
        let first_local_tls = first_gateway
            .env()
            .iter()
            .filter(|(key, _)| key == "OPENSHELL_LOCAL_TLS_DIR")
            .collect::<Vec<_>>();
        let second_local_tls = second_gateway
            .env()
            .iter()
            .filter(|(key, _)| key == "OPENSHELL_LOCAL_TLS_DIR")
            .collect::<Vec<_>>();

        assert_eq!(
            first_local_tls,
            vec![&(
                "OPENSHELL_LOCAL_TLS_DIR".to_string(),
                first.gateway_auth_path().display().to_string(),
            )]
        );
        assert_eq!(
            second_local_tls,
            vec![&(
                "OPENSHELL_LOCAL_TLS_DIR".to_string(),
                second.gateway_auth_path().display().to_string(),
            )]
        );
        assert_ne!(first.gateway_auth_path(), second.gateway_auth_path());
        for plan in [&first, &second] {
            let gateway = plan
                .members()
                .iter()
                .find(|member| member.role() == EpochProcessRole::OpenShellGateway)
                .expect("Gateway member");
            assert_eq!(
                gateway.env().iter().find(|(key, _)| key == "HOME"),
                Some(&(
                    "HOME".to_string(),
                    plan.epoch_root().join("home").display().to_string(),
                ))
            );
        }

        let production = include_str!("epoch_coordinator.rs")
            .split("\n#[cfg(test)]\nmod tests")
            .next()
            .expect("coordinator production section");
        let spawn_member = production
            .split("fn spawn_member")
            .nth(1)
            .and_then(|source| source.split("fn wait_for_socket").next())
            .expect("member Command projection");
        assert!(spawn_member.contains(".envs(member.env().iter().cloned())"));
    }

    #[tokio::test]
    async fn resource_summary_collects_before_sdk_delete_can_remove_the_container() {
        use std::io::Write;

        let fixture = crate::resource_summary::collector_tests::Fixture::new();
        let deletion = async {
            writeln!(
                std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(fixture.root.join("events"))
                    .unwrap(),
                "sdk-delete"
            )
            .unwrap();
            // The lifecycle boundary removes the only fixture observation source.
            std::fs::remove_file(fixture.root.join("inspect.json")).unwrap();
            Ok(crate::openshell_client::LifecycleEffectResult::SandboxDeleteObserved)
        };
        let (result, summary) = super::sandbox_delete_with_observation(
            deletion,
            fixture.observe(),
            tokio::time::Instant::now() + Duration::from_secs(120),
        )
        .await;
        assert!(matches!(
            result,
            Ok(crate::openshell_client::LifecycleEffectResult::SandboxDeleteObserved)
        ));
        assert_eq!(
            std::fs::read_to_string(fixture.root.join("events")).unwrap(),
            "ls\ninspect\ninspect\nsdk-delete\n",
            "all actual collector commands must finish before SDK deletion starts"
        );
        assert_eq!(
            summary,
            Some(serde_json::json!({"backendOomKilled": false, "exitState": "running"}))
        );
    }

    /// Records observation destruction, which must precede SDK admission on timeout or completion.
    struct ResourceObservationDrop<'a>(&'a std::cell::RefCell<Vec<&'static str>>);

    impl Drop for ResourceObservationDrop<'_> {
        fn drop(&mut self) {
            self.0.borrow_mut().push("observation-dropped");
        }
    }

    #[tokio::test]
    async fn resource_summary_abandons_stalled_private_io_before_sdk_delete() {
        let fixture = crate::resource_summary::collector_tests::Fixture::new();
        fixture.script(&format!(
            "echo $$ > '{}/child.pid'\nexec sleep 20\n",
            fixture.root.display()
        ));
        let events = std::cell::RefCell::new(Vec::new());
        let observation = async {
            events.borrow_mut().push("observation-started");
            let _drop = ResourceObservationDrop(&events);
            fixture.observe().await
        };
        let deletion = async {
            events.borrow_mut().push("sdk-delete");
            fixture.child_pid().await;
            Err(super::EpochFault::DeleteOutcomeUncertain)
        };
        let (result, summary) = tokio::time::timeout(
            Duration::from_millis(750),
            super::sandbox_delete_with_observation(
                deletion,
                observation,
                tokio::time::Instant::now() + Duration::from_millis(125),
            ),
        )
        .await
        .expect("the owned command and lifecycle must settle within the fixture guard");
        let pid = fixture.child_pid().await;
        fixture.assert_reaped(pid).await;
        assert!(matches!(
            result,
            Err(super::EpochFault::DeleteOutcomeUncertain)
        ));
        assert!(summary.is_none());
        assert_eq!(
            *events.borrow(),
            ["observation-started", "observation-dropped", "sdk-delete"]
        );
    }

    /// Uses paused monotonic time to measure the collector allowance without scheduler tolerances.
    async fn assert_resource_summary_allowance(remaining: Duration, expected: Duration) {
        let start = tokio::time::Instant::now();
        let events = std::cell::RefCell::new(Vec::new());
        let observation = async {
            events.borrow_mut().push("observation-started");
            let _drop = ResourceObservationDrop(&events);
            std::future::pending::<Option<serde_json::Value>>().await
        };
        let deletion = async {
            events.borrow_mut().push("sdk-delete");
            Err(super::EpochFault::DeleteOutcomeUncertain)
        };
        let (result, summary) = tokio::time::timeout(
            Duration::from_secs(2),
            super::sandbox_delete_with_observation(deletion, observation, start + remaining),
        )
        .await
        .expect("stalled observation must not consume the lifecycle allowance");
        assert!(matches!(
            result,
            Err(super::EpochFault::DeleteOutcomeUncertain)
        ));
        assert!(summary.is_none());
        assert_eq!(tokio::time::Instant::now() - start, expected);
        let expected_events = if remaining.is_zero() {
            vec!["sdk-delete"]
        } else {
            vec!["observation-started", "observation-dropped", "sdk-delete"]
        };
        assert_eq!(*events.borrow(), expected_events);
    }

    #[tokio::test(start_paused = true)]
    async fn resource_summary_caps_collection_at_one_second_before_delete() {
        assert_resource_summary_allowance(Duration::from_secs(120), Duration::from_secs(1)).await;
    }

    #[tokio::test(start_paused = true)]
    async fn resource_summary_uses_only_the_remaining_operation_budget() {
        assert_resource_summary_allowance(Duration::from_millis(125), Duration::from_millis(125))
            .await;
    }

    #[tokio::test(start_paused = true)]
    async fn resource_summary_expired_operation_does_not_start_observation() {
        assert_resource_summary_allowance(Duration::ZERO, Duration::ZERO).await;
    }

    #[tokio::test]
    async fn resource_summary_enclosing_future_cancellation_kills_private_io() {
        let fixture = crate::resource_summary::collector_tests::Fixture::new();
        fixture.script(&format!(
            "echo $$ > '{}/child.pid'\nexec sleep 20\n",
            fixture.root.display()
        ));
        let mut deletion = Box::pin(super::sandbox_delete_with_observation(
            std::future::pending(),
            fixture.observe(),
            tokio::time::Instant::now() + Duration::from_secs(120),
        ));
        let pid = tokio::select! {
            pid = fixture.child_pid() => pid,
            _ = &mut deletion => panic!("pending deletion cannot complete"),
        };
        drop(deletion);
        fixture.assert_reaped(pid).await;
    }

    #[test]
    fn image_import_deadline_is_not_rebased_and_expiry_reaps_the_child() {
        let (store, digest, root) = admitted_store("expired-import", b"deadline-content");
        let content = store.read_verified(&digest).expect("verified fixture");
        let backend = super::DockerImageBackend::new(root.join("absent-docker.sock"));
        assert_eq!(
            backend.import_verified_before(content, Instant::now()),
            Err(ImageImportError::Load),
        );
        let mut child = Command::new("/bin/sleep")
            .arg("10")
            .spawn()
            .expect("slow child");
        let deadline = Instant::now() + Duration::from_millis(20);
        assert!(!super::wait_for_child_success(&mut child, deadline));
        assert!(child.try_wait().expect("reaped child").is_some());
        assert!(Instant::now() < deadline + Duration::from_secs(1));
        std::fs::remove_dir_all(root).expect("remove fixture");
    }

    #[test]
    fn image_import_streams_one_verified_file_and_checks_the_exact_digest() {
        let production = include_str!("epoch_coordinator.rs")
            .split("\n#[cfg(test)]\nmod tests")
            .next()
            .expect("coordinator production section");
        let docker_backend = production
            .split_once("impl ImageBackend for DockerImageBackend")
            .expect("direct Docker backend implementation")
            .1;
        let contains_source = docker_backend
            .split_once("fn contains_digest")
            .expect("Docker presence probe")
            .1
            .split_once("fn import_verified")
            .expect("end of Docker presence probe")
            .0;
        let import_source = production
            .split_once("fn import_verified_before")
            .expect("Docker import implementation")
            .1
            .split_once("impl ImageBackend for DockerImageBackend")
            .expect("end of Docker import implementation")
            .0;
        let inspect_source = docker_backend
            .split_once("fn inspect_digest")
            .expect("Docker digest inspection")
            .1
            .split_once("/// Imports one already-authorized attempt digest")
            .expect("end of Docker digest inspection")
            .0;

        assert!(contains_source.contains("ImageImportError::Probe"));
        assert!(import_source.contains(r#".args(["image", "load"])"#));
        assert!(import_source.contains(".stdin(Stdio::from(content))"));
        assert!(import_source.contains("wait_for_child_success(&mut child, deadline)"));
        assert!(import_source.contains(".stderr(Stdio::inherit())"));
        for forbidden in [
            "--input",
            "staging_root",
            "write_private_bytes",
            "fs::read(",
        ] {
            assert!(
                !import_source.contains(forbidden),
                "import retained {forbidden}"
            );
        }
        assert!(
            inspect_source
                .contains("self.inspect_manifest(digest, Instant::now() + IMAGE_METADATA_TIMEOUT)")
        );
        assert!(inspect_source.contains("actual == digest"));
        assert!(inspect_source.contains("Err(ImageImportError::DigestMismatch)"));
        for forbidden in [
            "RepoDigests",
            "org.opencontainers.image.ref.name",
            "io.containerd.image.name",
        ] {
            assert!(!inspect_source.contains(forbidden));
            assert!(!import_source.contains(forbidden));
        }
    }

    #[test]
    fn image_metadata_command_is_bounded_and_requires_success() {
        let mut success = Command::new("/bin/sh");
        success.args(["-c", "printf manifest"]);
        assert_eq!(
            run_image_metadata_command(success, Instant::now() + Duration::from_secs(1)),
            Ok("manifest".to_string())
        );
        let mut failure = Command::new("/bin/sh");
        failure.args(["-c", "printf manifest; exit 1"]);
        assert!(
            run_image_metadata_command(failure, Instant::now() + Duration::from_secs(1)).is_err()
        );
        let mut timeout = Command::new("/bin/sh");
        timeout.args(["-c", "exec sleep 10"]);
        let started = Instant::now();
        assert!(run_image_metadata_command(timeout, started + Duration::from_millis(20)).is_err());
        assert!(started.elapsed() < Duration::from_secs(2));
        let mut oversized = Command::new("/bin/sh");
        oversized.args(["-c", "head -c 8193 /dev/zero"]);
        assert!(
            run_image_metadata_command(oversized, Instant::now() + Duration::from_secs(1)).is_err()
        );
    }

    /// A cold load that needs one minute must fit the admitted import budget.
    #[test]
    fn cold_image_import_allows_a_load_longer_than_metadata_commands() {
        let (store, digest, root) = admitted_store("cold-import", b"cold image");
        let mut backend = ImportBackend {
            required_import_time: Duration::from_secs(60),
            ..ImportBackend::default()
        };
        assert_eq!(
            import_attempt_image(&store, &digest, &mut backend),
            Ok(AttemptImportOutcome::Imported)
        );
        assert!(backend.present.contains(&digest));
        drop(store);
        std::fs::remove_dir_all(root).expect("remove fixture");
    }

    #[test]
    fn attempt_import_verifies_store_before_backend_hit_and_is_failure_isolated() {
        assert_eq!(MID_EPOCH_IMPORT_TIMEOUT, Duration::from_secs(300));
        assert_eq!(super::IMAGE_METADATA_TIMEOUT, Duration::from_secs(45));
        let (store, digest, root) = admitted_store("attempt", b"attempt image");

        let mut already_present = ImportBackend {
            present: BTreeSet::from([digest.clone()]),
            ..ImportBackend::default()
        };
        assert_eq!(
            import_attempt_image(&store, &digest, &mut already_present),
            Ok(AttemptImportOutcome::AlreadyPresent)
        );
        assert!(already_present.imports.is_empty());
        let mut mismatched_present = ImportBackend {
            present: BTreeSet::from([digest.clone()]),
            inspected: BTreeMap::from([(digest.clone(), format!("sha256:{}", "0".repeat(64)))]),
            ..ImportBackend::default()
        };
        assert_eq!(
            import_attempt_image(&store, &digest, &mut mismatched_present),
            Err(ImageImportError::DigestMismatch)
        );

        let mut imported = ImportBackend::default();
        assert_eq!(
            import_attempt_image(&store, &digest, &mut imported),
            Ok(AttemptImportOutcome::Imported)
        );
        assert_eq!(
            imported.imports,
            vec![(digest.clone(), MID_EPOCH_IMPORT_TIMEOUT)]
        );

        let mut failed = ImportBackend {
            fail_import: true,
            ..ImportBackend::default()
        };
        assert_eq!(
            import_attempt_image(&store, &digest, &mut failed),
            Err(ImageImportError::Load)
        );
        let absent = format!("sha256:{}", "f".repeat(64));
        let mut backend_hit_without_store = ImportBackend {
            present: BTreeSet::from([absent.clone()]),
            ..ImportBackend::default()
        };
        assert_eq!(
            import_attempt_image(&store, &absent, &mut backend_hit_without_store),
            Err(ImageImportError::Store)
        );
        drop(store);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn local_image_acquire_accepts_only_one_canonical_digest_shape() {
        let digest = format!("sha256:{}", "a".repeat(64));
        assert!(is_canonical_local_digest(&digest));
        for rejected in [
            "sha256:abc".to_string(),
            format!("sha256:{}", "A".repeat(64)),
            format!("docker.io/openkit/worker@{digest}"),
            digest.trim_start_matches("sha256:").to_string(),
        ] {
            assert!(!is_canonical_local_digest(&rejected));
        }
    }

    #[test]
    fn nhc_imp_5n_turn_export_preserves_the_harness_lifetime_monitor_until_sandbox_deletion() {
        let source = include_str!("epoch_coordinator.rs")
            .split_once("\n#[cfg(test)]\nmod tests")
            .expect("coordinator production section")
            .0;
        let compact = |value: &str| value.split_whitespace().collect::<Vec<_>>().join(" ");
        let export = source
            .split_once("pub fn export_file(")
            .expect("file export owner")
            .1
            .split_once("/// Waits for the monitor")
            .expect("end of file export owner")
            .0;
        let public_delete = source
            .split_once("pub fn delete_sandbox(")
            .expect("public sandbox deletion owner")
            .1
            .split_once("/// Calls the existing lifecycle owner")
            .expect("end of public sandbox deletion owner")
            .0;
        let lifecycle = source
            .split_once("pub fn execute_lifecycle_effect(")
            .expect("lifecycle effect owner")
            .1
            .split_once("pub fn acquire_image(")
            .expect("end of lifecycle effect owner")
            .0;
        let sandbox_deleted = lifecycle
            .split_once("LifecycleEffectResult::SandboxDeleteObserved =>")
            .expect("sandbox deletion owner")
            .1
            .split_once("LifecycleEffectResult::BridgeOpened")
            .expect("end of sandbox deletion owner")
            .0;
        let bridge_closed = lifecycle
            .split_once("LifecycleEffectResult::BridgeClosed =>")
            .expect("bridge close owner")
            .1;

        let compact_export = compact(export);
        assert!(compact_export.contains(
            "if request.kind != FileEffectKind::ExportFile || (!request.artifact_submission && (!terminal_barrier_proved || !final_status)) {"
        ));
        assert!(compact_export.contains("result.exit_status == 2 && result.stdout_bytes == 0"));
        assert!(export.contains("exec_sandbox_interactive"));
        for harness_lifetime_fact in [
            "worker_terminal_barrier_proved",
            "worker_bootstrap_monitor",
            "exec_monitor",
            ".complete()",
            "monitor_exit",
            "clean_response",
        ] {
            assert!(
                !export.contains(harness_lifetime_fact),
                "per-Turn export consumed Harness-lifetime fact {harness_lifetime_fact}"
            );
        }
        assert_eq!(
            export
                .matches("self.stop_after_file_failure(&sandbox)")
                .count(),
            2
        );
        assert!(!export.contains("self.delete_sandbox("));
        let exact_stop = source
            .split_once("fn stop_original(")
            .expect("exact stop owner")
            .1
            .split_once("fn prove_stopped_incarnation(")
            .expect("end of exact stop owner")
            .0;
        let exact_monitor = exact_stop
            .find("monitor.discard_after_sandbox_deletion()")
            .expect("exact stop must discard its Harness monitor");
        let select = exact_stop[..exact_monitor]
            .rfind("self.live_sandboxes.get_mut(&original.id)")
            .expect("stop must select resources from the original incarnation");
        let take = exact_stop
            .find("resources.bootstrap.take()")
            .expect("take only the selected incarnation's bootstrap monitor");
        assert!(select < take && take < exact_monitor);
        assert!(exact_stop.find("containers.kill_join(deadline)").unwrap() < take);
        assert!(exact_monitor < exact_stop.find(".detach_stopped_writer(").unwrap());
        assert_eq!(exact_stop.matches("resources.bootstrap.take()").count(), 1);
        assert!(!exact_stop.contains("self.worker_bootstrap_monitor"));
        let exact_settlement = source
            .split_once("fn stop_selected_incarnation(")
            .unwrap()
            .1
            .split_once("fn stop_original(")
            .unwrap()
            .0;
        let stop = exact_settlement.find("self.stop_original(").unwrap();
        let release = exact_settlement.find("bindings.admitted_slots.remove(id)").unwrap();
        let remove = exact_settlement.find("self.live_sandboxes.remove(id)").unwrap();
        assert!(stop < release && release < remove);
        assert!(remove < exact_settlement.find("self.current_sandbox = None").unwrap());

        let legacy = source
            .split_once("fn settle_definite_sandbox_deletion(")
            .unwrap()
            .1;
        assert_eq!(legacy.matches("worker_bootstrap_monitor.take()").count(), 1);
        let legacy_start = source.find("fn settle_definite_sandbox_deletion(").unwrap();
        let monitor_take = legacy_start
            + legacy
                .find("worker_bootstrap_monitor.take()")
                .expect("legacy deletion settlement must take the optional Harness monitor");
        let private_owner = source[..monitor_take].rfind("\n    fn ");
        let public_owner = source[..monitor_take].rfind("\n    pub fn ");
        let owner_start = match (private_owner, public_owner) {
            (Some(left), Some(right)) => left.max(right),
            (Some(owner), None) | (None, Some(owner)) => owner,
            (None, None) => panic!("Harness monitor settlement is outside a coordinator owner"),
        };
        let deletion_settlement = source[owner_start..]
            .split_once("\n    ///")
            .map_or(&source[owner_start..], |(owner, _)| owner);
        let deletion_owner = deletion_settlement
            .split_once("fn ")
            .and_then(|(_, signature)| signature.split_once('('))
            .map(|(name, _)| name.trim())
            .expect("shared deletion settlement function name");
        assert_ne!(
            deletion_owner, "execute_lifecycle_effect",
            "Harness settlement must remain in the shared deletion owner"
        );
        assert_ne!(deletion_owner, "delete_sandbox");
        let settlement = compact(deletion_settlement);
        assert!(
            settlement
                .contains("if let Some(exec_monitor) = self.worker_bootstrap_monitor.take() {")
        );
        assert!(settlement.contains("exec_monitor.discard_after_sandbox_deletion()"));
        for rejected_monitor_proof in ["exec_monitor.complete()", "monitor_exit", "clean_response"]
        {
            assert!(!settlement.contains(rejected_monitor_proof));
        }
        assert!(!deletion_settlement.contains("unwrap"));
        let monitor_discard = deletion_settlement
            .find("exec_monitor.discard_after_sandbox_deletion()")
            .expect("shared deletion settlement must discard the process-local monitor");
        let sandbox_clear = deletion_settlement
            .find("self.current_sandbox = None")
            .expect("shared deletion settlement must clear Sandbox state");
        assert!(
            monitor_discard < sandbox_clear,
            "shared deletion settlement released state before monitor discard"
        );

        let shared_call = format!("self.{deletion_owner}(");
        let native_delete = public_delete
            .find("self.client.delete_sandbox(")
            .expect("public deletion must first prove native Sandbox absence");
        let public_settlement = public_delete
            .find(&shared_call)
            .expect("public deletion must call the shared deletion settlement");
        assert!(native_delete < public_settlement);
        assert!(sandbox_deleted.contains(&shared_call));
        for forbidden in [
            "worker_bootstrap_monitor",
            ".complete()",
            "self.current_sandbox = None",
        ] {
            assert!(!sandbox_deleted.contains(forbidden));
            assert!(!bridge_closed.contains(forbidden));
        }
    }

    #[test]
    fn wp5_runtime_effect_vocabulary_is_closed_and_excludes_commands_proxies_and_bulk_bytes() {
        for operation in [
            "sandbox.create",
            "sandbox.delete",
            "bridge.open",
            "bridge.close",
            "image.acquire",
            "image.build",
            "file.export",
            "reference.import",
            "workspace.collect",
        ] {
            assert!(
                RuntimeEffectKind::parse(operation).is_ok(),
                "rejected {operation}"
            );
        }
        for rejected in [
            "command.run",
            "proxy.open",
            "bulk.bytes",
            "gateway.forward",
            "",
        ] {
            assert!(
                RuntimeEffectKind::parse(rejected).is_err(),
                "accepted {rejected}"
            );
        }
        let source = include_str!("epoch_coordinator.rs")
            .split_once("\n#[cfg(test)]\nmod tests")
            .expect("coordinator production section")
            .0;
        let coordinator = source
            .split_once("pub struct EpochCoordinator")
            .expect("coordinator owner")
            .1
            .split_once("impl EpochCoordinator")
            .expect("coordinator implementation")
            .0;
        assert_eq!(
            coordinator
                .matches("client: NanoHostOpenShellClient")
                .count(),
            1
        );
        assert!(
            coordinator.contains("current_sandbox: Option<SandboxRef>"),
            "current sandbox must retain both the stock object id and public name"
        );
        assert!(!source.contains("Arc<Mutex<NanoHostOpenShellClient"));
        assert!(source.contains("member_failure"));
        assert!(!source.contains("pub fn wait(&mut self)"));
        for owner in [
            "execute_lifecycle_effect",
            "RegistryAcquisition::validate",
            "BuildPlan::validate",
            "reference.import",
            "file.export",
        ] {
            assert!(
                source.contains(owner),
                "missing composed effect owner {owner}"
            );
        }
        let lifecycle = source
            .split_once("pub fn execute_lifecycle_effect(")
            .expect("lifecycle effect owner")
            .1
            .split_once("pub fn acquire_image(")
            .expect("end of lifecycle effect owner")
            .0;
        let created = lifecycle
            .split_once("LifecycleEffectResult::SandboxCreated(sandbox)")
            .expect("sandbox create result owner")
            .1
            .split_once("LifecycleEffectResult::SandboxDeleteObserved")
            .expect("end of sandbox create result owner")
            .0;
        assert!(created.contains("current_sandbox.replace("));
        assert!(created.contains("sandbox.name"));
        assert!(
            lifecycle.contains("worker_bootstrap.sandbox_id = sandbox.id.clone()"),
            "bridge bootstrap must carry the stock sandbox object id"
        );
        assert!(
            lifecycle.contains("delete_sandbox(&sandbox.name"),
            "bridge mismatch and failure cleanup must delete by public sandbox name"
        );
        let deleted = lifecycle
            .split_once("LifecycleEffectResult::SandboxDeleteObserved")
            .expect("sandbox delete result owner")
            .1
            .split_once("LifecycleEffectResult::BridgeOpened")
            .expect("end of sandbox delete result owner")
            .0;
        assert!(deleted.contains("request.sandbox_id()"));
        let definite_deletion = source
            .split_once("fn settle_definite_sandbox_deletion(")
            .expect("shared definite Sandbox deletion owner")
            .1
            .split_once("/// Deletes a sandbox")
            .expect("end of shared definite Sandbox deletion owner")
            .0
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        assert!(definite_deletion.contains(
            "self .current_sandbox .as_ref() .is_some_and(|sandbox| sandbox.name.as_str() == name)"
        ));
        assert!(definite_deletion.contains("if !exact_current_sandbox"));
        let build = source
            .split_once("pub(crate) fn build_image_blocking(")
            .expect("attempt-local image build owner")
            .1
            .split_once("let acquired_at = SystemTime::now()")
            .expect("end of image build owner")
            .0;
        let context_ref = build
            .find("definition.context_ref != EMPTY_BUILD_CONTEXT_REF")
            .expect("resolved empty-context reference carriage");
        let request_validation = build
            .find("request.validate()")
            .expect("pre-effect build-lineage validation");
        let build_root = build
            .find("let build_root")
            .expect("private build-root selection");
        let build_plan = build
            .find("BuildPlan::validate")
            .expect("bounded build-plan validation");
        assert!(context_ref < request_validation);
        assert!(request_validation < build_root);
        assert!(build_root < build_plan);
        let import = source
            .split_once("pub fn import_reference(")
            .expect("reference import owner")
            .1
            .split_once("/// Exports one regular file")
            .expect("end of reference import owner")
            .0;
        assert!(
            import
                .find("read_import_staging")
                .expect("complete import staging")
                < import
                    .find("exec_sandbox_interactive")
                    .expect("sandbox helper admission")
        );
        assert!(import.contains("sandbox_id: sandbox.name.clone()"));
        assert!(import.contains("exec_sandbox_interactive(\n                &sandbox.name"));
        let acknowledgement_success = import
            .find("Ok(result) if result.exit_status == 0 && acknowledgement == expected.as_bytes()")
            .expect("exact helper acknowledgement success");
        let acknowledgement_mismatch = import
            .find("Ok(_) =>")
            .expect("successful helper with mismatched acknowledgement");
        let acknowledgement_diagnostic = import
            .find("eprintln!(\"stage=reference-import outcome=stdout-acknowledgement\")")
            .expect("fixed value-free stdout acknowledgement mismatch");
        let helper_failure = import[acknowledgement_diagnostic..]
            .find("Err(_) =>")
            .map(|position| acknowledgement_diagnostic + position)
            .expect("classified raw helper failure");
        assert!(
            acknowledgement_success < acknowledgement_mismatch
                && acknowledgement_mismatch < acknowledgement_diagnostic
                && acknowledgement_diagnostic < helper_failure,
            "stdout acknowledgement mismatch must be classified only for a successful raw helper result"
        );
        assert_eq!(
            import
                .matches("stage=reference-import outcome=stdout-acknowledgement")
                .count(),
            1,
            "stdout acknowledgement mismatch must emit one fixed value-free category"
        );
        assert_eq!(import.matches("eprintln!(").count(), 1);
        assert!(!import.contains("std::io::stderr"));
        let (credential_dispatch, retained_import) = import
            .split_once("let (sha256, byte_length, kind) = match entry")
            .expect("retained import boundary");
        assert!(
            credential_dispatch
                .contains(".import_credential(sandbox, request_id, slot, relative_path, entry)")
        );
        assert!(
            credential_dispatch
                .contains(".map_err(|_| self.cleanup_failed_reference_import(sandbox))")
        );
        // Check each original failure obligation, rather than a fixed total of call sites.
        for (start, end) in [
            ("let mut source = match entry", "let mut empty_source"),
            (
                "let command = match request.helper_command()",
                "let expected =",
            ),
            (
                "let carriage = EffectCarriage::reference(",
                "\n            Ok(_) =>",
            ),
            ("\n            Ok(_) =>", "\n            Err(_) =>"),
            ("\n            Err(_) => Err(", "\n        }\n    }"),
        ] {
            let failure = retained_import
                .split_once(start)
                .expect("import failure owner")
                .1
                .split_once(end)
                .expect("end of import failure owner")
                .0;
            assert!(
                failure.contains("cleanup_failed_reference_import(sandbox)"),
                "every retained import failure must pass the exact resident to cleanup"
            );
        }
        assert_eq!(
            import.matches("cleanup_failed_reference_import(").count(),
            import
                .matches("cleanup_failed_reference_import(sandbox)")
                .count(),
            "every import cleanup must use the exact resident"
        );
        let import_cleanup = source
            .split_once("fn cleanup_failed_reference_import(")
            .expect("import cleanup certainty owner")
            .1
            .split_once("/// Consumes sealed private material")
            .unwrap()
            .0;
        assert!(import_cleanup.contains("self.stop_after_file_failure(sandbox)"));
        let exact_stop = source
            .split_once("fn stop_after_file_failure(")
            .unwrap()
            .1
            .split_once("fn cleanup_failed_reference_import(")
            .unwrap()
            .0;
        let name_lookup = source
            .split_once("fn incarnation_id_for_name(")
            .expect("shared admitted-incarnation name selector")
            .1
            .split_once("/// Reserves the original incarnation")
            .unwrap()
            .0;
        assert!(name_lookup.contains("admitted_slots.values()"));
        assert!(name_lookup.contains("sandbox_name(&entry.id).as_deref() == Ok(name)"));
        assert!(exact_stop.contains("self.incarnation_id_for_name(&sandbox.name)"));
        assert!(exact_stop.contains(".admitted_slots.get(id)"));
        assert!(exact_stop.contains("original.native_id.as_deref() == Some(sandbox.id.as_str())"));
        assert!(exact_stop.contains("self.stop_incarnation(&incarnation, &origin, &sandbox.name)"));
        assert!(exact_stop.contains("proof.state == \"deleted\""));
        assert!(import_cleanup.contains("REFERENCE_IMPORT_CLEANUP_PROVED_FAILURE"));
        assert!(import_cleanup.contains("\"reference.import failed or unknown\""));
        let export = source
            .split_once("pub fn export_file(")
            .expect("file export owner")
            .1
            .split_once("/// Waits for the monitor")
            .expect("end of file export owner")
            .0;
        assert!(export.contains("terminal_barrier_proved"));
        assert!(export.contains("stage_export(request, stage, terminal_barrier_proved)"));
        assert!(export.contains("successor"));
        assert!(export.contains("sandbox.name.as_str()"));
        assert!(export.contains("exec_sandbox_interactive(\n                &sandbox.name"));
        assert_eq!(
            export.matches("stop_after_file_failure(").count(),
            export.matches("stop_after_file_failure(&sandbox)").count(),
            "every export failure must clean up the exact resident"
        );
        for bootstrap_rule in ["harness_ready", "final_status"] {
            assert!(
                source.contains(bootstrap_rule),
                "missing worker bootstrap lifecycle rule {bootstrap_rule}"
            );
        }
        assert!(!source.contains("workerControlToken"));
        assert!(!source.contains("workerInferenceToken"));
        let bridge_open = source
            .split_once("LifecycleEffectKind::OpenBridge")
            .expect("bridge-open worker bootstrap owner")
            .1;
        assert!(bridge_open.contains("exec_sandbox_interactive"));
        assert!(bridge_open.contains("open_sandbox_bridge"));
        assert!(bridge_open.contains("harness_ready"));
        let client_source = include_str!("openshell_client.rs")
            .split_once("\n#[cfg(test)]\nimpl NanoHostOpenShellClient {")
            .expect("OpenShell client production section")
            .0;
        for monitor_rule in ["monitor_exit", "clean_response"] {
            assert!(
                client_source.contains(monitor_rule),
                "OpenShell client omitted bootstrap monitor rule {monitor_rule}"
            );
        }
        let client_bridge_open = client_source
            .split_once(
                "KeepPresent::Carry((sandbox_name, worker_bootstrap, route_projection)) => {",
            )
            .expect("provider bridge-open owner")
            .1
            .split_once("async fn keep_absent")
            .expect("end of provider bridge-open owner")
            .0;
        let retained_object_id = client_bridge_open
            .find("worker_bootstrap.sandbox_id.clone()")
            .expect("bridge-open retained sandbox object id");
        let worker_bootstrap = client_bridge_open
            .find("exec_sandbox_worker_bootstrap")
            .expect("sole worker bootstrap");
        let open_bridge = client_bridge_open
            .find("open_sandbox_bridge")
            .expect("raw bridge open");
        assert!(retained_object_id < worker_bootstrap && worker_bootstrap < open_bridge);
        assert!(client_bridge_open[open_bridge..].contains("&sandbox_id"));
        assert_eq!(
            client_source
                .matches(".exec_sandbox_worker_bootstrap(")
                .count(),
            1,
            "bridge.open must remain the sole worker bootstrap owner"
        );
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn provider_capture_missing_raw_evidence_and_unproved_epoch_refuse_before_scan() {
        // Negative owner proof: a declared binding without any Raw import is not evidence.
        // This does not synthesize a successful Provider delivery or SDK absence receipt.
        let root = std::env::temp_dir().join(format!(
            "openkit-provider-capture-missing-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let (mut coordinator, _) =
            super::EpochCoordinator::admitted_collection_fixture(&root).await;
        let raw = serde_json::json!({
            "requestId": "ab".repeat(32), "mode": "baseline", "storageRef": "storage-one",
            "scopeDigest": format!("sha256:{}", "b".repeat(64)), "attachmentGeneration": 1,
            "sandboxId": super::EpochCoordinator::COLLECTION_FIXTURE_NAME, "workSlot": "slotA", "collectionId": "baseline",
            "acceptedBase": null, "previousHead": null,
            "checkValues": {"runtimeEnv": [], "loopbackDigests": ["c".repeat(64), "d".repeat(64)]}
        });
        let command =
            crate::workspace_collect::validate_collect_command(&serde_json::to_vec(&raw).unwrap())
                .unwrap();
        assert!(coordinator.resolve_collection(&command).is_ok());
        assert_eq!(
            coordinator.provider_capture_check_values(&command),
            Ok(Vec::new())
        );
        let binding = crate::openshell_provider_delivery::prepare_static_binding(&serde_json::json!({
            "declarationId":"provider", "grantId":"grant", "planId":"plan", "receiptId":"receipt", "vaultReferenceId":"reference", "materialVersion":1,
            "providerInstanceId":"logical-provider", "providerType":"generic", "credentialKey":"GITHUB_TOKEN", "profileId":"github_mcp",
            "deploymentId":"deployment", "workspaceId":"workspace",
            "accessShape":{"id":"github_mcp","credentialKey":"GITHUB_TOKEN","endpoints":[{"name":"github_api","host":"api.github.com","port":443,"binaries":["/usr/bin/curl"]}]},
            "policyIntent":{"additionalFilesystemGrants":[],"additionalNetworkEndpoints":[]}
        })).unwrap();
        assert!(binding.comparison_values.is_empty());
        coordinator.static_provider_bindings.push(binding);
        assert_eq!(
            coordinator.provider_capture_check_values(&command),
            Err("Provider check material unavailable")
        );
        let mut raw = raw;
        raw["sandboxId"] = serde_json::json!(super::EpochCoordinator::COLLECTION_FIXTURE_ID);
        let delivery =
            crate::workspace_collect::execute_collect(&coordinator, &command.request_id, &raw);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&delivery.body()).unwrap(),
            serde_json::json!({"requestId": command.request_id, "outcome": "effect_failed"})
        );
        assert!(!coordinator.collection_scan_root.exists());

        // Unit invocation of the cleanup step, NOT a claim of physical Sandbox absence.
        // The real disconnected SDK owner must fail; no receipt, flag or success is supplied.
        let invalidation_root = root.join("invalidation");
        coordinator.fixture_invalidation_reports(&invalidation_root);
        coordinator.client = crate::openshell_client::NanoHostOpenShellClient::new(
            "http://127.0.0.1:1".into(),
            root.join("missing-auth"),
        );
        let original_metadata = coordinator.static_provider_bindings[0].metadata.clone();
        assert_eq!(
            coordinator.remove_credentials_after_absence(),
            Err(super::EpochFault::MemberExited(None))
        );
        assert!(invalidation_root.join("fence-started").exists());
        assert_eq!(coordinator.static_provider_bindings.len(), 1);
        assert_eq!(
            coordinator.static_provider_bindings[0].metadata,
            original_metadata
        );
        assert!(
            coordinator.static_provider_bindings[0]
                .comparison_values
                .is_empty()
        );
        let late =
            crate::workspace_collect::execute_collect(&coordinator, &command.request_id, &raw);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&late.body()).unwrap(),
            serde_json::json!({"requestId": command.request_id, "outcome": "effect_failed"})
        );
        assert!(!coordinator.collection_scan_root.exists());
        coordinator.current_sandbox.as_mut().unwrap().name = "other-epoch-sandbox".into();
        assert_eq!(
            coordinator.provider_capture_check_values(&command),
            Err("Provider check Sandbox unproved")
        );
        coordinator.current_sandbox = None;
        assert_eq!(
            coordinator.provider_capture_check_values(&command),
            Err("Provider check Sandbox unproved")
        );
        let missing =
            crate::workspace_collect::execute_collect(&coordinator, &command.request_id, &raw);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&missing.body()).unwrap(),
            serde_json::json!({"requestId": command.request_id, "outcome": "effect_failed"})
        );
        assert!(!coordinator.collection_scan_root.exists());
        drop(coordinator);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn h1_r3_current_epoch_is_required_before_storage_resolution() {
        let root = std::env::temp_dir().join(format!("openkit-h1-epoch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (mut coordinator, _) =
            super::EpochCoordinator::admitted_collection_fixture(&root).await;
        let command = crate::workspace_collect::validate_collect_command(&serde_json::to_vec(&serde_json::json!({
            "requestId": "ab".repeat(32), "mode": "baseline", "storageRef": "storage-one",
            "scopeDigest": format!("sha256:{}", "b".repeat(64)), "attachmentGeneration": 1,
            "sandboxId": super::EpochCoordinator::COLLECTION_FIXTURE_NAME, "workSlot": "slotA", "collectionId": "baseline",
            "acceptedBase": null, "previousHead": null,
            "checkValues": {"runtimeEnv": [], "loopbackDigests": ["c".repeat(64), "d".repeat(64)]}
        })).unwrap()).unwrap();
        let original = coordinator.current_sandbox.clone();
        coordinator.current_sandbox.as_mut().unwrap().name = "other-epoch-sandbox".into();
        assert!(coordinator.resolve_collection(&command).is_err());
        assert!(!coordinator.collection_scan_root.exists());
        coordinator.current_sandbox = None;
        assert!(coordinator.resolve_collection(&command).is_err());
        coordinator.current_sandbox = original;
        assert!(coordinator.resolve_collection(&command).is_ok());
        drop(coordinator);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn c6_cas_commits_refuse_mismatched_exec_id_generation_or_native_id() {
        let root = std::env::temp_dir().join(format!("openkit-c7-apply-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (mut coordinator, _) = super::EpochCoordinator::collection_fixture_for(
            &root,
            super::EpochCoordinator::COLLECTION_FIXTURE_NAME,
        );
        coordinator.fixture_invalidation_reports(&root);
        let object_id = "sandbox-obj-1";
        let id = super::EpochCoordinator::COLLECTION_FIXTURE_ID;
        let name = super::EpochCoordinator::COLLECTION_FIXTURE_NAME;
        let epoch = coordinator.physical_epoch().to_owned();
        let storage = crate::persistent_volume::StorageAttachmentRequest {
            storage_ref: "storage-one".to_owned(),
            scope_digest: format!("sha256:{}", "b".repeat(64)),
            layout_digest: format!("sha256:{}", "c".repeat(64)),
            attachment_generation: 1,
            targets: vec![crate::persistent_volume::StorageTargetBinding {
                target: "/workspace".to_owned(),
                volume_ref: "vol-one".to_owned(),
            }],
        };
        let request = crate::openshell_client::LifecycleEffectRequest::new(
            &"ab".repeat(32),
            "attempt_00000000-0000-7000-8000-000000000001",
            name,
            crate::openshell_client::LifecycleEffectKind::CreateSandbox,
        );

        let (client, gateway) = crate::openshell_client::tests::create_gateway_fixture_for(
            "ready-collection",
            name,
            Some((id, &epoch)),
        )
        .await;
        let sandbox = client.workspace("default").get_sandbox(name).await.unwrap();
        coordinator.fixture_gateway(client);

        let plan = coordinator
            .begin_create_plan_for_object(object_id, id, &epoch, &request, &storage, 10)
            .expect("create plan reserved");

        // 1. Mismatch on ANY of the 6 identity dimensions refuses CreateBindReady & CreateUncertain with ZERO fence!
        let mut wrong_object = plan.identity.clone();
        wrong_object.object_id = "sandbox-obj-other".to_owned();
        assert!(matches!(
            coordinator.apply_host_mutation(
                &wrong_object,
                super::HostMutation::CreateBindReady {
                    sandbox: sandbox.clone(),
                    carrier: None,
                },
            ),
            Err(super::HostApplyError::Mismatch(_))
        ));
        let mut wrong_exec = plan.identity.clone();
        wrong_exec.exec_id = 99;
        assert!(matches!(
            coordinator.apply_host_mutation(
                &wrong_exec,
                super::HostMutation::CreateUncertain {
                    request: request.clone(),
                    carrier: None,
                    loss: super::CreateCertaintyLossPoint::CreateRequestUnproved,
                    elapsed: Duration::from_millis(10),
                },
            ),
            Err(super::HostApplyError::Mismatch(_))
        ));
        assert!(
            !coordinator.member_failure_signal().is_failed(),
            "A12: mismatched CreateUncertain must NOT request a fence"
        );
        let mut wrong_gen = plan.identity.clone();
        wrong_gen.attachment_generation = 2;
        assert!(matches!(
            coordinator.apply_host_mutation(
                &wrong_gen,
                super::HostMutation::CreateBindReady {
                    sandbox: sandbox.clone(),
                    carrier: None,
                },
            ),
            Err(super::HostApplyError::Mismatch(_))
        ));
        // A12 atomicity: if live_sandboxes row is missing, admitted_slots stays untouched!
        let removed_row = coordinator.live_sandboxes.remove(id).unwrap();
        assert!(matches!(
            coordinator.apply_host_mutation(
                &plan.identity,
                super::HostMutation::CreateBindReady {
                    sandbox: sandbox.clone(),
                    carrier: None,
                },
            ),
            Err(super::HostApplyError::Mismatch(_))
        ));
        let slot_after = coordinator
            .incarnation_bindings()
            .unwrap()
            .admitted_slots
            .get(id)
            .unwrap();
        assert_eq!(slot_after.native_id, None);
        assert_eq!(slot_after.owner_exec_id, Some(10));
        coordinator.live_sandboxes.insert(id.to_owned(), removed_row);

        // Exact 6-tuple commits CreateBindReady.
        assert!(matches!(
            coordinator.apply_host_mutation(
                &plan.identity,
                super::HostMutation::CreateBindReady {
                    sandbox,
                    carrier: None,
                },
            ),
            Ok(super::HostApplyOutcome::Unit)
        ));

        // 2. Static provider commit requires transfer_exec_id + exact 6-tuple.
        let import_plan = coordinator
            .plan_transfer_import(id, 1, 11)
            .expect("import plan");
        let binding = crate::openshell_provider_delivery::StaticProviderBinding {
            metadata: serde_json::json!({}),
            profile: openshell_sdk::raw::proto::ProviderProfile::default(),
            provider_name: "p1".to_owned(),
            deployment: "dep".to_owned(),
            workspace: "ws".to_owned(),
            grant: "g1".to_owned(),
            base_policy: openshell_sdk::raw::proto::SandboxPolicy::default(),
            expires_at_ms: None,
            comparison_values: Vec::new(),
        };
        let mut wrong_native = import_plan.prove.identity.clone();
        wrong_native.expected_native_id = Some("native-other".to_owned());
        assert!(matches!(
            coordinator.apply_host_mutation(
                &wrong_native,
                super::HostMutation::CommitStaticProviderEvidence {
                    binding: binding.clone(),
                    material: super::ZeroizingString::new("secret-1".to_owned()),
                },
            ),
            Err(super::HostApplyError::Mismatch(_))
        ));
        let mut wrong_transfer = import_plan.prove.identity.clone();
        wrong_transfer.expected_transfer_exec_id = Some(999);
        assert!(matches!(
            coordinator.apply_host_mutation(
                &wrong_transfer,
                super::HostMutation::CommitStaticProviderEvidence {
                    binding,
                    material: super::ZeroizingString::new("secret-1".to_owned()),
                },
            ),
            Err(super::HostApplyError::Mismatch(_))
        ));
        assert!(coordinator.live_sandboxes[id].providers.is_empty());
        assert!(matches!(
            coordinator.apply_host_mutation(
                &import_plan.prove.identity,
                super::HostMutation::ReleaseTransferClaim,
            ),
            Ok(super::HostApplyOutcome::Unit)
        ));

        // 3. Stop plan claims owner_exec_id=12; mismatched StopOriginalPending/Deleted refuse with ZERO fence!
        let stop_plan = coordinator.begin_stop_plan(
            id,
            &epoch,
            name,
            std::time::Instant::now() + std::time::Duration::from_secs(30),
            12,
        );
        let super::StopPlan::Original(original_plan) = stop_plan else {
            panic!("expected StopPlan::Original");
        };
        let mut wrong_stop_exec = original_plan.identity.clone();
        wrong_stop_exec.exec_id = 13;
        assert!(matches!(
            coordinator.apply_host_mutation(
                &wrong_stop_exec,
                super::HostMutation::StopOriginalPending {
                    resources: super::IncarnationResources::default(),
                    shared_host_dead: true,
                },
            ),
            Err(super::HostApplyError::Mismatch(_))
        ));
        assert!(
            !coordinator.member_failure_signal().is_failed(),
            "A12: mismatched StopOriginalPending must NOT request a fence"
        );
        assert!(matches!(
            coordinator.apply_host_mutation(
                &wrong_stop_exec,
                super::HostMutation::StopOriginalDeleted {
                    name: name.to_owned(),
                },
            ),
            Err(super::HostApplyError::Mismatch(_))
        ));
        assert!(coordinator.admitted_storage(id, &epoch).is_some());
        assert!(matches!(
            coordinator.apply_host_mutation(
                &original_plan.identity,
                super::HostMutation::StopOriginalDeleted {
                    name: name.to_owned(),
                },
            ),
            Ok(super::HostApplyOutcome::Storage(_))
        ));
        assert!(coordinator.stopped_storage(id, &epoch).is_some());

        // 4. Reprove plan claims owner_exec_id=14 on stopped row; mismatched StopReprovePending/Deleted refuse with ZERO fence!
        let reprove_plan = coordinator.begin_stop_plan(
            id,
            &epoch,
            name,
            std::time::Instant::now() + std::time::Duration::from_secs(30),
            14,
        );
        let super::StopPlan::Reprove(reprove_plan) = reprove_plan else {
            panic!("expected StopPlan::Reprove");
        };
        let mut wrong_reprove = reprove_plan.identity.clone();
        wrong_reprove.expected_native_id = Some("native-other".to_owned());
        assert!(matches!(
            coordinator.apply_host_mutation(
                &wrong_reprove,
                super::HostMutation::StopReprovePending {
                    shared_host_dead: true,
                },
            ),
            Err(super::HostApplyError::Mismatch(_))
        ));
        assert!(
            !coordinator.member_failure_signal().is_failed(),
            "A12: mismatched StopReprovePending must NOT request a fence"
        );
        assert!(matches!(
            coordinator.apply_host_mutation(&wrong_reprove, super::HostMutation::StopReproveDeleted),
            Err(super::HostApplyError::Mismatch(_))
        ));
        assert!(matches!(
            coordinator.apply_host_mutation(
                &reprove_plan.identity,
                super::HostMutation::StopReproveDeleted,
            ),
            Ok(super::HostApplyOutcome::Storage(_))
        ));

        gateway.peer.abort();
        drop(coordinator);
        let _ = std::fs::remove_dir_all(root);
    }
}
