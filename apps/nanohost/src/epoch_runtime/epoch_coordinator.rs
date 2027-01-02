//! Closed Docker Runtime Epoch process coordination.

// Owner of Epoch coordinator member monitor and shared coordinator locks.
#![allow(clippy::disallowed_types)]

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::CString;
use std::fs::{self, DirBuilder, File};
use std::io::{self, Read, Write};
use std::net::Ipv4Addr;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::os::unix::fs::{DirBuilderExt, FileTypeExt};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use opentelemetry::trace::TraceContextExt;
use opentelemetry::{Context, KeyValue};
use tokio::runtime::Handle;

use super::docker_image::DockerImageBackend;
#[cfg(test)]
use super::docker_image::{is_canonical_local_digest, run_image_metadata_command};
#[cfg(test)]
use super::docker_ingress::DockerIngress;
use super::docker_ingress::DockerIngressHandle;
use super::environment_provider::EnvironmentProvider;
use super::epoch_evidence::{REBUILD_FENCE_STARTED_PATH, record_fence_started_at};
#[cfg(test)]
use super::fault::{
    CreateCertaintyLossPoint, CreateUncertainty, STARTUP_READINESS_HARD_LIMIT,
    member_failure_from_child_wait,
};
use super::fault::{
    EpochFault, EpochIncarnationBindings, FenceCompletionLatch, GATEWAY_HEALTH_ACTIVE_FENCE_LIMIT,
    GATEWAY_HEALTH_IDLE_FENCE_LIMIT, GATEWAY_HEALTH_INTERVAL, GATEWAY_HEALTH_SUSPICION_THRESHOLD,
    GATEWAY_HEALTH_TIMEOUT, MemberFailureSignal, OPENKIT_NANOHOST_SLICE, SandboxIncarnation,
};
#[cfg(test)]
use super::fixtures::tests::create_gateway_fixture_for as openshell_create_gateway_fixture_for;
use super::route_projection::OuterRouteProjection;
use super::source_projection::SourceProjection;
#[cfg(test)]
use crate::contract::RuntimeEffectKind;
use crate::contract::{MemberFailure, MemberFailureSubject, MemberObservation, MemberProofKind};
use crate::durable_store::ImageStore;
use crate::exec_core::{SystemClock, WriterAbsenceProof};

use super::openshell_client::{
    GatewayHealthProbeOutcome, GatewayHealthTarget, NanoHostOpenShellClient,
};
use crate::durable_store::PersistentVolumeStore;

/// Fixed loopback port for the closed V1 epoch-local Gateway.
const GATEWAY_PORT: &str = "17670";

#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
compile_error!("NanoHost supports only linux/amd64 and linux/arm64 Supervisor images");

/// Maximum wait for each local socket, namespace or process prerequisite.
const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);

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
    if fs::symlink_metadata("/dev/urandom")?
        .file_type()
        .is_symlink()
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "epoch randomness source must not be a symlink",
        ));
    }
    let mut source = File::open("/dev/urandom")?;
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
        let discriminator = epoch_uuid_v7(fresh_epoch_discriminator()?, SystemClock::wall_now())?;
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
impl EpochCoordinator {
    pub const STARTUP_READINESS_HARD_LIMIT: Duration = super::fault::STARTUP_READINESS_HARD_LIMIT;
    pub const REBUILD_FENCE_STARTED_PATH: &str = super::epoch_evidence::REBUILD_FENCE_STARTED_PATH;
    pub const REBUILD_HARD_LIMIT: Duration = super::epoch_evidence::REBUILD_HARD_LIMIT;

    pub fn validate_backend(value: &str) -> Result<(), &'static str> {
        match configured_backend(value)? {
            RuntimeBackend::Docker => Ok(()),
        }
    }

    pub fn physical_epoch_for_plan(plan: &EpochPlan) -> String {
        physical_epoch_for_plan(plan)
    }

    pub fn resolve_epoch_nameservers(source: &str) -> Result<Vec<Ipv4Addr>, &'static str> {
        resolve_epoch_nameservers(source)
    }

    pub fn require_prior_mounts_absent(root: &Path) -> Result<(), &'static str> {
        super::mount_ops::require_prior_mounts_absent(root)
    }

    pub fn record_fence_started_at(path: &Path, fence_started: SystemTime) -> io::Result<()> {
        super::epoch_evidence::record_fence_started_at(path, fence_started)
    }

    pub fn clear_fence_started_at(path: &Path) -> io::Result<()> {
        super::epoch_evidence::clear_fence_started_at(path)
    }

    pub fn fence_to_ready_within_limit(elapsed: Duration, readiness_proved: bool) -> bool {
        super::epoch_evidence::measure_fence_to_ready(elapsed, readiness_proved).ready
    }
}

pub fn physical_epoch_for_plan(plan: &EpochPlan) -> String {
    plan.physical_epoch.clone()
}

/// Closed Epoch readiness-enable state machine owned by `EpochCoordinator` (R2-4 C6).
/// Replaces the previous `Option<WriterAbsenceProof>` take/restore slot so a lost or panicked
/// in-flight commit is never read as `Done` and instead faults the Epoch through the fence path.
enum EpochEnableState {
    Pending(WriterAbsenceProof<'static>),
    InFlight,
    Done,
}

/// Owns all child processes in one fresh Runtime Epoch.
#[allow(dead_code)]
pub struct EpochCoordinator {
    monitor: EpochMemberMonitor,
    inspection_server: Option<crate::observe::InspectionServer>,
    runtime: Handle,
    client: NanoHostOpenShellClient,
    image_store: ImageStore,
    image_backend: DockerImageBackend,
    persistent_volumes: PersistentVolumeStore,
    enable_state: EpochEnableState,
    physical_epoch: String,
    /// Ended local startup observation; never a readiness or delivery witness.
    startup_context: opentelemetry::trace::SpanContext,
    run_root: PathBuf,
    epoch_root: PathBuf,
    file_staging_root: PathBuf,
    route_projection: OuterRouteProjection,
    /// Monotonic per-Epoch Host readiness sequence reported to Core on each connect/reconnect (H2).
    host_sequence: u64,
    docker_ingress: Option<super::docker_ingress::DockerIngress>,
    source_projection: Option<super::source_projection::SourceProjection>,
    #[cfg(test)]
    fixture_incarnation_bindings: EpochIncarnationBindings,
    #[cfg(test)]
    fixture_stop_cgroup_root: Option<PathBuf>,
    #[cfg(test)]
    pub fixture_stop_daemon: Option<tokio::task::JoinHandle<()>>,
    #[cfg(test)]
    collection_scan_root: PathBuf,
    /// Injects a storage-owner refusal before any native Sandbox effect.
    #[cfg(test)]
    pub fixture_storage_failure: Option<&'static str>,
    /// Substitutes immutable Docker image observations while retaining real attachment operations.
    #[cfg(test)]
    pub fixture_storage_layout: Option<crate::durable_store::ImageStorageLayout>,
}

/// Lock-free signals shared between `EpochMemberMonitor`'s Gateway health watch and `HostControl`.
#[derive(Clone)]
pub(crate) struct GatewayHealthSignals {
    suspected: Arc<AtomicBool>,
    active_work: Arc<AtomicBool>,
    active_work_notify: Arc<tokio::sync::Notify>,
    #[cfg(test)]
    completed_probes: Arc<std::sync::atomic::AtomicU64>,
    #[cfg(test)]
    probe_notify: Arc<tokio::sync::Notify>,
}

impl GatewayHealthSignals {
    pub(crate) fn new() -> Self {
        Self {
            suspected: Arc::new(AtomicBool::new(false)),
            active_work: Arc::new(AtomicBool::new(false)),
            active_work_notify: Arc::new(tokio::sync::Notify::new()),
            #[cfg(test)]
            completed_probes: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            #[cfg(test)]
            probe_notify: Arc::new(tokio::sync::Notify::new()),
        }
    }

    #[cfg(test)]
    pub(crate) fn record_probe_completed(&self) {
        self.completed_probes.fetch_add(1, Ordering::AcqRel);
        self.probe_notify.notify_waiters();
    }

    #[cfg(test)]
    pub(crate) async fn wait_for_completed_probes(&self, at_least: u64) {
        loop {
            let notified = self.probe_notify.notified();
            if self.completed_probes.load(Ordering::Acquire) >= at_least {
                return;
            }
            notified.await;
        }
    }

    pub(crate) fn is_suspected(&self) -> bool {
        self.suspected.load(Ordering::Acquire)
    }

    pub(crate) fn set_suspected(&self, suspected: bool) {
        self.suspected.store(suspected, Ordering::Release);
    }

    pub(crate) fn has_active_work(&self) -> bool {
        self.active_work.load(Ordering::Acquire)
    }

    /// Updates active work (`Running` Sandbox or active `exec:image` write) and wakes the health
    /// watch immediately when the last active work ends so the idle fence bound applies without delay.
    pub(crate) fn set_active_work(&self, active: bool) {
        let previous = self.active_work.swap(active, Ordering::AcqRel);
        if previous && !active {
            self.active_work_notify.notify_waiters();
        }
    }
}

/// Bounds for the single fresh-connection Gateway `/Health` watch inside `EpochMemberMonitor`.
#[derive(Clone, Copy, Debug)]
pub(crate) struct GatewayHealthWatchConfig {
    pub(crate) interval: Duration,
    pub(crate) timeout: Duration,
    pub(crate) idle_fence_limit: Duration,
    pub(crate) active_fence_limit: Duration,
    pub(crate) suspicion_threshold: u32,
}

impl GatewayHealthWatchConfig {
    pub(crate) const fn production() -> Self {
        Self {
            interval: GATEWAY_HEALTH_INTERVAL,
            timeout: GATEWAY_HEALTH_TIMEOUT,
            idle_fence_limit: GATEWAY_HEALTH_IDLE_FENCE_LIMIT,
            active_fence_limit: GATEWAY_HEALTH_ACTIVE_FENCE_LIMIT,
            suspicion_threshold: GATEWAY_HEALTH_SUSPICION_THRESHOLD,
        }
    }
}

/// Deterministic decision state for continuous Gateway health watching.
struct GatewayHealthWatchState {
    config: GatewayHealthWatchConfig,
    first_unhealthy_at: Option<Instant>,
    consecutive_unhealthy: u32,
}

impl GatewayHealthWatchState {
    fn new(config: GatewayHealthWatchConfig) -> Self {
        Self {
            config,
            first_unhealthy_at: None,
            consecutive_unhealthy: 0,
        }
    }

    fn evaluate_fence(&self, now: Instant, active_work: bool) -> Option<EpochFault> {
        let since = self.first_unhealthy_at?;
        let limit = if active_work {
            self.config.active_fence_limit
        } else {
            self.config.idle_fence_limit
        };
        if now.saturating_duration_since(since) >= limit {
            Some(EpochFault::MemberExited(Some(MemberFailure::new(
                MemberFailureSubject::OpenShellGateway,
                MemberObservation::ProofUnavailable(MemberProofKind::HealthCheckFailed),
            ))))
        } else {
            None
        }
    }

    fn on_probe(
        &mut self,
        outcome: GatewayHealthProbeOutcome,
        now: Instant,
        active_work: bool,
        signals: &GatewayHealthSignals,
    ) -> Option<EpochFault> {
        match outcome {
            GatewayHealthProbeOutcome::WrongRelease => Some(EpochFault::IdentityMismatch),
            GatewayHealthProbeOutcome::Healthy => {
                self.first_unhealthy_at = None;
                self.consecutive_unhealthy = 0;
                signals.set_suspected(false);
                None
            }
            GatewayHealthProbeOutcome::NotHealthy => {
                self.first_unhealthy_at.get_or_insert(now);
                self.consecutive_unhealthy = self.consecutive_unhealthy.saturating_add(1);
                if self.consecutive_unhealthy >= self.config.suspicion_threshold {
                    signals.set_suspected(true);
                }
                self.evaluate_fence(now, active_work)
            }
        }
    }
}

/// Waits until `clock.now() >= deadline`, supporting both `SystemClock` and `ManualClock`.
async fn wait_until_clock(clock: &dyn crate::exec_core::Clock, deadline: Instant) {
    loop {
        let now = clock.now();
        let remaining = deadline.saturating_duration_since(now);
        if remaining.is_zero() {
            return;
        }
        if let Some(notify) = clock.tick_notify() {
            let notified = notify.notified();
            if clock.now() >= deadline {
                return;
            }
            notified.await;
        } else {
            crate::exec_core::ExecCtx::sleep_async_step(remaining).await;
            return;
        }
    }
}

/// Drop guard ensuring an unexpected Gateway health-watch exit reports `MonitorDisconnected` once
/// to `EpochMemberMonitor` without closing the Epoch permit itself or firing after an orderly fence.
struct HealthWatchGuard {
    stop_rx: tokio::sync::watch::Receiver<bool>,
    fence_tx: mpsc::SyncSender<Option<EpochFault>>,
    member_failure_signal: MemberFailureSignal,
    fault_sent: bool,
}

impl Drop for HealthWatchGuard {
    fn drop(&mut self) {
        if !self.fault_sent && !*self.stop_rx.borrow() && !self.member_failure_signal.is_failed() {
            let _ =
                self.fence_tx
                    .try_send(Some(EpochFault::MemberExited(Some(MemberFailure::new(
                        MemberFailureSubject::OpenShellGateway,
                        MemberObservation::ProofUnavailable(MemberProofKind::MonitorDisconnected),
                    )))));
        }
    }
}

/// Exact lifecycle bindings retained by the live Docker ingress until Epoch teardown.
/// Secret-bearing string scrubbed in-place on drop (C7, A7).
struct EpochMemberMonitor {
    mount_namespace: Option<Arc<OwnedFd>>,
    fence: mpsc::SyncSender<Option<EpochFault>>,
    member_failure: mpsc::Receiver<EpochFault>,
    worker: Option<JoinHandle<()>>,
    inspection: Option<Arc<crate::observe::InspectionState>>,
    member_failure_signal: MemberFailureSignal,
    fence_completed_signal: FenceCompletionLatch,
    observed_fault: Arc<std::sync::OnceLock<EpochFault>>,
    gateway_health: GatewayHealthSignals,
    health_watch_stop: Option<tokio::sync::watch::Sender<bool>>,
    health_watch_task: Option<tokio::task::JoinHandle<()>>,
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

impl Drop for OwnedEpochChildren {
    /// Performs normal fail-stop teardown without creating invalidation evidence.
    fn drop(&mut self) {
        terminate_children(&mut self.children);
        self.private_namespaces.take();
    }
}

impl EpochMemberMonitor {
    /// Starts the monitor while retaining the proved private namespace descriptors.
    #[cfg_attr(not(test), allow(dead_code))]
    fn start_with_namespaces(
        children: Vec<Child>,
        private_namespaces: Option<PrivateNamespaceDescriptors>,
        fence_started_path: PathBuf,
        inspection: Option<Arc<crate::observe::InspectionState>>,
    ) -> Self {
        Self::start_with_signal(
            children,
            private_namespaces,
            fence_started_path,
            inspection,
            MemberFailureSignal::with_cancel_token(crate::exec_core::EpochCancelToken::new()),
        )
    }

    fn start_with_signal(
        children: Vec<Child>,
        private_namespaces: Option<PrivateNamespaceDescriptors>,
        fence_started_path: PathBuf,
        inspection: Option<Arc<crate::observe::InspectionState>>,
        member_failure_signal: MemberFailureSignal,
    ) -> Self {
        let mount_namespace = private_namespaces
            .as_ref()
            .map(|namespaces| Arc::clone(&namespaces.mount));
        let (fence, fence_rx) = mpsc::sync_channel(1);
        // U6: attach direct monitor wake to the single Epoch owner so ANY close(reason)
        // wakes the supervisor thread directly without forwarding through owner_rx.
        let fence_for_wake = fence.clone();
        member_failure_signal
            .epoch_cancel_token()
            .attach_monitor_wake(Arc::new(move |reason| {
                if reason == "nanohost epoch member failed" {
                    return;
                }
                let fault = if reason.contains("stop") || reason.contains("delete") {
                    EpochFault::DeleteOutcomeUncertain
                } else {
                    EpochFault::TerminalSession
                };
                let _ = fence_for_wake.try_send(Some(fault));
            }));
        let (failure_tx, member_failure) = mpsc::sync_channel(1);
        let observed_inspection = inspection.clone();
        let worker_signal = member_failure_signal.clone();
        let fence_completed_signal = FenceCompletionLatch::new();
        let worker_fence_completed = fence_completed_signal.clone();
        let observed_fault = Arc::new(std::sync::OnceLock::new());
        let worker_observed_fault = Arc::clone(&observed_fault);
        let gateway_health = GatewayHealthSignals::new();
        let worker_gateway_health = gateway_health.clone();
        let worker = crate::exec_core::ExecCtx::spawn_epoch_thread("epoch-supervisor", move || {
            let mut children = OwnedEpochChildren {
                children,
                private_namespaces,
            };
            if let Some(fault) = Self::observe_members(&mut children.children, &fence_rx) {
                let _ = worker_observed_fault.set(fault.clone());
                #[cfg(test)]
                crate::exec_core::test_points::record_member_exit_observed();
                // R2-4 CR2 Rule 8: signal Epoch failure FIRST, before trace, inspection close,
                // or fence I/O so no session can observe a live Epoch after exit is known.
                worker_signal.fail();
                worker_gateway_health.set_suspected(false);
                #[cfg(test)]
                crate::exec_core::test_points::hit_member_monitor_after_fail_blocking();
                if let EpochFault::MemberExited(Some(failure)) = &fault {
                    super::fault::trace_member_failure(failure);
                }
                if let Some(inspection) = &observed_inspection {
                    inspection.close();
                }
                fence_initiated(&mut children.children, &fault, &fence_started_path);
                worker_fence_completed.mark_done();
                let _ = failure_tx.send(fault);
            }
        })
        .expect("spawn epoch-supervisor thread");
        Self {
            mount_namespace,
            fence,
            member_failure,
            worker: Some(worker),
            inspection,
            member_failure_signal,
            fence_completed_signal,
            observed_fault,
            gateway_health,
            health_watch_stop: None,
            health_watch_task: None,
        }
    }

    /// Starts the single fresh-connection Gateway `/Health` watch inside `EpochMemberMonitor`.
    fn start_gateway_health_watch(
        &mut self,
        runtime: &Handle,
        target: GatewayHealthTarget,
        config: GatewayHealthWatchConfig,
        clock: Arc<dyn crate::exec_core::Clock>,
    ) {
        self.stop_gateway_health_watch();
        let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
        let signals = self.gateway_health.clone();
        let fence_tx = self.fence.clone();
        let member_failure_signal = self.member_failure_signal.clone();
        let guard_stop_rx = stop_rx.clone();
        let mut next_probe_at = clock.now() + config.interval;
        let _runtime_guard = runtime.enter();
        let task = crate::exec_core::AttemptRuntime::spawn_epoch_standing_task(
            "gateway-health-watch",
            async move {
                let mut guard = HealthWatchGuard {
                    stop_rx: guard_stop_rx,
                    fence_tx: fence_tx.clone(),
                    member_failure_signal: member_failure_signal.clone(),
                    fault_sent: false,
                };
                let mut state = GatewayHealthWatchState::new(config);
                loop {
                    loop {
                        if *stop_rx.borrow() || member_failure_signal.is_failed() {
                            return;
                        }
                        if let Some(fault) =
                            state.evaluate_fence(clock.now(), signals.has_active_work())
                        {
                            guard.fault_sent = true;
                            let _ = fence_tx.try_send(Some(fault));
                            return;
                        }
                        if clock.now() >= next_probe_at {
                            break;
                        }
                        tokio::select! {
                            biased;
                            _ = stop_rx.changed() => {
                                if *stop_rx.borrow() {
                                    return;
                                }
                            }
                            _ = signals.active_work_notify.notified() => {}
                            () = wait_until_clock(clock.as_ref(), next_probe_at) => {
                                break;
                            }
                        }
                    }
                    let probe_deadline = clock.now() + config.timeout;
                    let outcome = tokio::select! {
                        biased;
                        _ = stop_rx.changed() => {
                            if *stop_rx.borrow() {
                                return;
                            }
                            GatewayHealthProbeOutcome::NotHealthy
                        }
                        () = wait_until_clock(clock.as_ref(), probe_deadline) => {
                            GatewayHealthProbeOutcome::NotHealthy
                        }
                        outcome = target.probe_fresh_health_unbounded() => outcome,
                    };
                    let observed_at = clock.now();
                    let fault =
                        state.on_probe(outcome, observed_at, signals.has_active_work(), &signals);
                    #[cfg(test)]
                    signals.record_probe_completed();
                    if let Some(fault) = fault {
                        guard.fault_sent = true;
                        let _ = fence_tx.try_send(Some(fault));
                        return;
                    }
                    let scheduled_next = next_probe_at + config.interval;
                    next_probe_at = if scheduled_next > observed_at {
                        scheduled_next
                    } else {
                        observed_at + config.interval
                    };
                }
            },
        );
        self.health_watch_stop = Some(stop_tx);
        self.health_watch_task = Some(task);
    }

    /// Cleanly stops the Gateway health watch and clears any active suspicion.
    fn stop_gateway_health_watch(&mut self) {
        self.gateway_health.set_suspected(false);
        if let Some(stop_tx) = self.health_watch_stop.take() {
            let _ = stop_tx.send(true);
        }
        if let Some(task) = self.health_watch_task.take() {
            task.abort();
        }
    }

    /// Runs the existing member observation loop independently of outer-session polling.
    fn observe_members(
        children: &mut [Child],
        requests: &mpsc::Receiver<Option<EpochFault>>,
    ) -> Option<EpochFault> {
        loop {
            for (index, child) in children.iter_mut().enumerate() {
                if let Some(failure) =
                    super::fault::member_failure_from_child_wait(index, child.try_wait())
                {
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
                Err(mpsc::TryRecvError::Empty) => {
                    crate::exec_core::ExecCtx::sleep_async_step(Duration::from_millis(50)).await
                }
            }
        }
    }

    /// Requests one export-before-fence and waits for complete sibling reap.
    fn fence(&mut self, fault: EpochFault) {
        // R2-4 CR2 Rule 8: signal Epoch failure lock-free FIRST, before inspection close, fence IO, or join.
        self.member_failure_signal.fail();
        self.stop_gateway_health_watch();
        if let Some(inspection) = &self.inspection {
            inspection.close();
        }
        let _ = self.fence.try_send(Some(fault.clone()));
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        } else {
            let _ = self.observed_fault.set(fault);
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
        // R2-4 CR2 Rule 8: signal Epoch failure lock-free FIRST, before inspection close or worker.join.
        self.member_failure_signal.fail();
        self.stop_gateway_health_watch();
        if let Some(inspection) = &self.inspection {
            inspection.close();
        }
        if self.worker.is_some() {
            let _ = self.fence.try_send(None);
        }
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

impl Drop for EpochMemberMonitor {
    /// Performs normal whole-group termination exactly once.
    fn drop(&mut self) {
        // R2-4 CR2 Rule 8: signal Epoch failure lock-free FIRST, before inspection close or worker.join.
        self.member_failure_signal.fail();
        self.stop_gateway_health_watch();
        if let Some(inspection) = &self.inspection {
            inspection.close();
        }
        if self.worker.is_some() {
            let _ = self.fence.try_send(None);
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
    crate::exec_core::ExecDeadline::from_std_deadline(startup_deadline.into_std())
        .run_cancellable(health)
        .await
        .unwrap_or(Err(EpochFault::PartialStart))
}

/// Retry only transient Gateway failures within the original startup deadline.
async fn await_gateway_startup_readiness(
    startup_deadline: tokio::time::Instant,
    mut attempt: impl AsyncFnMut() -> Result<(), EpochFault>,
) -> Result<(), EpochFault> {
    await_gateway_health(startup_deadline, async {
        loop {
            match attempt().await {
                Err(EpochFault::PartialStart | EpochFault::MemberExited(_)) => {
                    crate::exec_core::ExecCtx::sleep_async_step(Duration::from_millis(50)).await;
                }
                result => break result,
            }
        }
    })
    .await
}

/// After the process-start predecessor fence, prove the successor empty before any work.
fn observe_fresh_writer_renewal(
    runtime: &Handle,
    client: &NanoHostOpenShellClient,
    docker: &DockerImageBackend,
    startup_deadline: tokio::time::Instant,
) -> Result<WriterAbsenceProof<'static>, EpochFault> {
    crate::exec_core::AttemptRuntime::run_startup_block_in_place(|| {
        runtime.block_on(await_gateway_health(startup_deadline, async {
            if !client.report_inventory().await?.observed.is_empty() {
                return Err(EpochFault::PartialStart);
            }
            Ok(())
        }))?;
        let left = startup_deadline.saturating_duration_since(SystemClock::tokio_now());
        docker.prove_empty_containers(SystemClock::std_now() + left.min(Duration::from_secs(2)))?;
        Ok(WriterAbsenceProof::for_renewal())
    })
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
        let mut startup = crate::observe::Observation::start(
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
            let source_projection = match super::source_projection::SourceProjection::start(
                Arc::clone(&private_namespaces.mount),
                plan.run_root().join("sources"),
            ) {
                Ok(projection) => projection,
                Err(_) => {
                    fence_failed_startup(EpochFault::PartialStart, &mut children);
                    return Err(EpochFault::PartialStart);
                }
            };
            let member_failure_signal =
                MemberFailureSignal::with_cancel_token(crate::exec_core::EpochCancelToken::new());
            let docker_ingress = match super::docker_ingress::DockerIngress::start_with_ctx(
                &plan.run_root().join("gateway-docker.sock"),
                plan.docker_socket(),
                Arc::new(crate::exec_core::SystemClock::new()),
                member_failure_signal.epoch_cancel_token(),
                None,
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

            let health = crate::exec_core::AttemptRuntime::run_startup_block_in_place(|| {
                runtime.block_on(async {
                    await_gateway_startup_readiness(startup_deadline, async || {
                        client.connect().await?;
                        client.health().await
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
                member_failure_signal,
            )
        };

        let (runtime, private_namespaces, docker_ingress, source_projection, member_failure_signal) =
            runtime;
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
            crate::observe::InspectionState::new(physical_epoch.clone(), gateway.id()).ok()
        });
        let inspection_server = inspection
            .as_ref()
            .and_then(|state| crate::observe::InspectionServer::start(Arc::clone(state)).ok());

        let startup_context = startup.context().span().span_context().clone();
        // Local Gateway health ends startup; later Core acknowledgement owns readiness.
        startup.finish(true);
        let mut monitor = EpochMemberMonitor::start_with_signal(
            children,
            Some(private_namespaces),
            PathBuf::from(REBUILD_FENCE_STARTED_PATH),
            inspection,
            member_failure_signal,
        );
        monitor.start_gateway_health_watch(
            &runtime,
            client.health_target(),
            GatewayHealthWatchConfig::production(),
            Arc::new(SystemClock::new()),
        );
        Ok(Self {
            monitor,
            inspection_server,
            runtime,
            client,
            image_store,
            image_backend,
            persistent_volumes,
            enable_state: EpochEnableState::Pending(renewed_writer_proof),
            physical_epoch,
            startup_context,
            run_root: plan.run_root().to_path_buf(),
            epoch_root: plan.epoch_root().to_path_buf(),
            file_staging_root: plan.epoch_root().join("file-transfer"),
            route_projection: OuterRouteProjection::new(),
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
            collection_scan_root: PathBuf::from(crate::contract::WORKSPACE_SCAN_ROOT),
            #[cfg(test)]
            fixture_storage_failure: None,
            #[cfg(test)]
            fixture_storage_layout: None,
        })
    }

    /// Configures both the default and machine-ceiling Sandbox slot counts for this Epoch.
    pub fn set_slot_capacity(&mut self, default_slots: usize, machine_max_sandboxes: usize) {
        let ceiling = machine_max_sandboxes.max(1);
        let default = default_slots.clamp(1, ceiling);
        if let Some(bindings) = self.incarnation_bindings_mut() {
            bindings.machine_max_sandboxes = ceiling;
            bindings.default_slots = default;
            bindings.max_slots = default;
        }
    }

    /// Configures physical Sandbox slot capacity for multi-Sandbox hosting on this Epoch (r15, A2).
    pub fn set_max_slots(&mut self, slots: usize) {
        if let Some(bindings) = self.incarnation_bindings_mut() {
            let ceiling = bindings.machine_max_sandboxes;
            bindings.max_slots = if ceiling > 0 {
                slots.clamp(1, ceiling)
            } else {
                slots.max(1)
            };
        }
    }

    /// Returns the filesystem roots whose free space bounds Sandbox creation on this Host.
    pub fn storage_capacity_paths(&self) -> Vec<PathBuf> {
        vec![
            self.epoch_root.clone(),
            self.persistent_volumes.root().to_path_buf(),
        ]
    }

    /// Returns the lock-free Gateway health signals owned by this Epoch's member monitor.
    pub(crate) fn gateway_health_signals(&self) -> GatewayHealthSignals {
        self.monitor.gateway_health.clone()
    }
}

/// Snapshot inputs captured purely in memory before off-loop readiness observation (O1, D11).
pub struct ReadinessCheckInput {
    docker_socket: PathBuf,
    slot_count: usize,
    machine_max_sandboxes: usize,
    known: KnownSandboxes,
    vault: super::standing_vault::StandingResourceVault,
    projection: super::source_projection::SourceProjection,
    persistent_volumes: PersistentVolumeStore,
}

/// The Sandboxes that this Epoch admitted, by Sandbox name.
type KnownSandboxes = BTreeMap<
    String,
    (
        SandboxIncarnation,
        Option<crate::exec_core::StandingCustodyId>,
    ),
>;

fn known_sandboxes(control: &crate::exec_core::HostControl) -> KnownSandboxes {
    let mut known = KnownSandboxes::new();
    for snap in control.readiness_known_sandboxes() {
        let inc = SandboxIncarnation {
            id: snap.incarnation_id,
            original_request: snap.original_request,
            attempt: snap.attempt_id,
            storage: crate::contract::StorageAttachmentRequest {
                storage_ref: snap.storage.storage_ref,
                scope_digest: snap.storage.scope_digest,
                attachment_generation: snap.storage.attachment_generation,
                layout_digest: snap.storage.layout_digest,
                targets: snap.storage_targets,
            },
            native_id: snap.native_id,
            stop_deadline: snap.stop_in_progress.then(SystemClock::std_now),
        };
        known.insert(snap.sandbox_name, (inc, snap.credential_view_custody));
    }
    known
}

/// Gives each container and each mounted source to the Sandbox that owns it. Only what no admitted
/// Sandbox owns makes the Host not ready.
#[allow(clippy::type_complexity)]
fn attribute_footprint(
    known: &KnownSandboxes,
    containers: &[super::source_projection::ReadinessContainer],
    root: &Path,
    mounted: &BTreeSet<PathBuf>,
    persistent_volumes: &PersistentVolumeStore,
    vault: &super::standing_vault::StandingResourceVault,
) -> Result<
    (
        BTreeSet<String>,
        Vec<crate::exec_core::LiveCreateCandidate>,
        bool,
    ),
    (&'static str, Vec<(String, String)>),
> {
    if mounted.iter().any(|path| {
        path.strip_prefix(root)
            .ok()
            .and_then(|relative| relative.components().next())
            .and_then(|name| name.as_os_str().to_str())
            .is_none_or(|name| !known.contains_key(name))
    }) {
        return Err((
            "Sandbox readiness cannot attribute a mounted source",
            Vec::new(),
        ));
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
    for item in containers {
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
                path.starts_with(root) && !path.starts_with(&home)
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
    for (name, (entry, credential_view_id)) in known {
        let volume = persistent_volumes.inspect(
            &entry.storage.storage_ref,
            entry.storage.attachment_generation,
        );
        let ledger_matches = volume["state"] == "attached"
            && volume["attachment"]["sandboxId"].as_str() == Some(name.as_str())
            && volume["scopeDigest"].as_str() == Some(entry.storage.scope_digest.as_str())
            && volume["layoutDigest"].as_str() == Some(entry.storage.layout_digest.as_str());
        // A volume stays in use until its Sandbox is proved stopped, also without a container.
        if ledger_matches {
            live_mounts.insert(entry.storage.storage_ref.clone());
        }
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
                            && row["Source"].as_str().map(Path::new) == Some(source.as_path())
                    })
                    .count()
                    == 1
            {
                volumes += 1;
            }
        }
        let credential_view = credential_view_id.and_then(|id| vault.credential_view(id));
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
            candidates.push(crate::exec_core::ReceiptStore::live_create_candidate(
                entry.id.clone(),
                entry.original_request.clone(),
                entry.attempt.clone(),
                entry.storage.clone(),
            ));
        }
    }
    Ok((
        live_mounts,
        candidates,
        !containers.is_empty() || !mounted.is_empty(),
    ))
}

/// Verified off-loop readiness result ready for pure in-memory commit on the owner loop (O1).
pub struct ReadinessCheckOutput {
    slot_count: usize,
    machine_max_sandboxes: usize,
    live_mounts: BTreeSet<String>,
    confirmed_ids: Vec<String>,
    has_containers_or_mounts: bool,
}

impl EpochCoordinator {
    /// Narrow port getters for root and workers (U10 Ruling 7: no facility bundle crosses a group).
    pub fn image_store_handle(&self) -> ImageStore {
        self.image_store.clone()
    }

    pub fn image_backend_handle(&self) -> Arc<DockerImageBackend> {
        Arc::new(self.image_backend.clone())
    }

    pub fn epoch_root(&self) -> &Path {
        &self.epoch_root
    }

    pub fn epoch_cancel_token(&self) -> crate::exec_core::EpochCancelToken {
        self.monitor.member_failure_signal.epoch_cancel_token()
    }

    /// Narrow port getters used by `workers::sandbox_worker` to build `SandboxWorkerDeps`
    /// without passing the coordinator bundle across groups (U10 Ruling 7).
    pub fn mount_namespace(&self) -> Option<Arc<OwnedFd>> {
        self.monitor.mount_namespace.clone()
    }

    pub fn docker_ingress_handle(&self) -> Option<DockerIngressHandle> {
        self.docker_ingress.as_ref().map(|ingress| ingress.handle())
    }

    pub fn source_projection(&self) -> Option<SourceProjection> {
        self.source_projection.clone()
    }

    pub fn epoch_fence_pair(
        &self,
    ) -> Option<(mpsc::SyncSender<Option<EpochFault>>, FenceCompletionLatch)> {
        Some((
            self.monitor.fence.clone(),
            self.monitor.fence_completed_signal.clone(),
        ))
    }

    pub fn run_root(&self) -> &Path {
        &self.run_root
    }

    pub fn docker_socket_path(&self) -> &Path {
        self.image_backend.docker_socket()
    }

    pub fn openshell_client_handle(&self) -> NanoHostOpenShellClient {
        self.client.clone()
    }

    /// Captures pure in-memory readiness inputs from `HostControl` plus the Epoch's mount owner (O1, D1).
    pub fn prepare_readiness_check_with_control(
        &self,
        control: &crate::exec_core::HostControl,
        vault: &super::standing_vault::StandingResourceVault,
    ) -> Result<Option<ReadinessCheckInput>, &'static str> {
        #[cfg(test)]
        if self.docker_ingress.is_none() || self.fixture_stop_daemon.is_some() {
            return Ok(None);
        }
        let docker_socket = self.image_backend.docker_socket().to_path_buf();
        let (slot_count, machine_max_sandboxes) = self.incarnation_bindings().map_or((1, 1), |b| {
            let slots = if b.default_slots > 0 {
                b.default_slots
            } else {
                b.max_slots.max(1)
            };
            let ceiling = b.machine_max_sandboxes.max(slots);
            (slots, ceiling)
        });
        let known = known_sandboxes(control);
        let projection = self
            .source_projection
            .clone()
            .ok_or("Sandbox readiness mount owner unavailable")?;
        let persistent_volumes = self.persistent_volumes.clone();
        Ok(Some(ReadinessCheckInput {
            docker_socket,
            slot_count,
            machine_max_sandboxes,
            known,
            vault: vault.clone(),
            projection,
            persistent_volumes,
        }))
    }

    /// Runs off-loop readiness checks against `SharedReceiptStore` with inter-stage cancellation
    /// (R2-4 C4: read-only probes stop at stage boundaries when the session attempt ends).
    pub async fn execute_readiness_check_cancellable(
        input: ReadinessCheckInput,
        receipts: crate::exec_core::SharedReceiptStore,
        cancel: Arc<AtomicBool>,
    ) -> Result<ReadinessCheckOutput, (&'static str, Vec<(String, String)>)> {
        if cancel.load(Ordering::Acquire) {
            return Err(("Sandbox readiness check cancelled", Vec::new()));
        }
        // Run async Docker census before blocking-pool checks so reconnect census never waits
        // behind a saturated blocking worker queued on receipt I/O (R5).
        let containers =
            super::source_projection::observe_readiness_containers(&input.docker_socket)
                .await
                .map_err(|reason| (reason, Vec::new()))?;
        if cancel.load(Ordering::Acquire) {
            return Err(("Sandbox readiness check cancelled", Vec::new()));
        }
        let receipts_id = receipts.clone();
        let cancel_id = Arc::clone(&cancel);
        crate::exec_core::AttemptRuntime::spawn_epoch_blocking(
            "readiness-receipt-identity",
            move || {
                if cancel_id.load(Ordering::Acquire) {
                    return Err(std::io::Error::other("readiness cancelled"));
                }
                receipts_id.check_identity()
            },
        )
        .await
        .map_err(|_| ("Sandbox readiness receipt store unavailable", Vec::new()))?
        .map_err(|_| ("Sandbox readiness receipt store unavailable", Vec::new()))?;
        if cancel.load(Ordering::Acquire) {
            return Err(("Sandbox readiness check cancelled", Vec::new()));
        }
        let slot_count = input.slot_count;
        let machine_max_sandboxes = input.machine_max_sandboxes;
        let known = input.known;
        let vault = input.vault;
        let projection = input.projection;
        let persistent_volumes = input.persistent_volumes;
        let cancel_probe = Arc::clone(&cancel);
        let computed =
            crate::exec_core::AttemptRuntime::spawn_epoch_blocking("readiness-probe", move || {
                if cancel_probe.load(Ordering::Acquire) {
                    return Err(("Sandbox readiness check cancelled", Vec::new()));
                }
                let (root, mounted) = projection
                    .readiness_mounts()
                    .map_err(|reason| (reason, Vec::new()))?;
                attribute_footprint(
                    &known,
                    &containers,
                    &root,
                    &mounted,
                    &persistent_volumes,
                    &vault,
                )
            })
            .await
            .map_err(|_| ("Sandbox readiness mount owner unavailable", Vec::new()))??;
        let (live_mounts, candidates, has_containers_or_mounts) = computed;
        if cancel.load(Ordering::Acquire) {
            return Err(("Sandbox readiness check cancelled", Vec::new()));
        }
        let confirmed_ids: Vec<String> = if candidates.is_empty() {
            Vec::new()
        } else {
            let receipts_confirm = receipts.clone();
            let cancel_confirm = Arc::clone(&cancel);
            crate::exec_core::AttemptRuntime::spawn_epoch_blocking(
                "readiness-confirm-creates",
                move || {
                    if cancel_confirm.load(Ordering::Acquire) {
                        return Err("readiness cancelled".to_owned());
                    }
                    receipts_confirm.confirm_live_creates(&candidates)
                },
            )
            .await
            .map_err(|_| ("Sandbox readiness receipt store unavailable", Vec::new()))?
            .map_err(|_| ("Sandbox readiness receipt store unavailable", Vec::new()))?
        };
        Ok(ReadinessCheckOutput {
            slot_count,
            machine_max_sandboxes,
            live_mounts,
            confirmed_ids,
            has_containers_or_mounts,
        })
    }

    /// Commits a verified off-loop readiness snapshot purely in memory on the owner loop (O1, H-P2).
    ///
    /// Live Sandboxes are already authenticated against `HostControl`'s admitted target records,
    /// active mounts, volume ledger, and confirmed Create receipts during `execute_readiness_check_shared`;
    /// no secondary `admitted_slots` filter is applied.
    /// Validates readiness output and advances monotonic `host_sequence` purely in memory (U8),
    /// returning the narrow `(InspectionState, ReadinessInventory)` pair for off-loop recording.
    pub fn prepare_readiness_inventory_commit(
        &mut self,
        output: ReadinessCheckOutput,
    ) -> Result<
        (
            Arc<crate::observe::InspectionState>,
            crate::observe::ReadinessInventory,
        ),
        &'static str,
    > {
        let live_sandboxes: Vec<String> = output.confirmed_ids;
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
        let state = self
            .inspection_state()
            .ok_or("Sandbox readiness observation unavailable")?;
        Ok((
            state,
            crate::observe::ReadinessInventory {
                host_sequence,
                slot_count: output.slot_count,
                machine_max_sandboxes: output.machine_max_sandboxes,
                live_sandboxes,
                live_mounts: output.live_mounts.into_iter().collect(),
            },
        ))
    }

    /// Returns only the ended startup context for one optional later-effect link.
    #[allow(dead_code)]
    pub fn startup_context(&self) -> &opentelemetry::trace::SpanContext {
        &self.startup_context
    }

    /// Returns the private physical-incarnation witness retained by this coordinator.
    pub fn physical_epoch(&self) -> &str {
        &self.physical_epoch
    }

    /// Shares only the ephemeral operator observation with native connection carriage.
    pub fn inspection_state(&self) -> Option<Arc<crate::observe::InspectionState>> {
        self.monitor.inspection.clone()
    }

    /// Transitions `EpochEnableState` for one off-loop readiness commit (`Pending(proof) -> InFlight`
    /// or `Done -> Done`), returning narrow ports without sharing or locking `EpochCoordinator`
    /// (R2-4 C6 / H10 / U8). Never treats `InFlight` as `Done`; faults the Epoch if invoked while
    /// a previous enable is still `InFlight`.
    pub fn begin_readiness_enable(
        &mut self,
    ) -> Result<
        (
            Option<WriterAbsenceProof<'static>>,
            crate::durable_store::PersistentVolumeStore,
        ),
        Option<EpochFault>,
    > {
        if self.monitor.member_failure_signal.is_failed() {
            return Err(self.monitor.member_failure.try_recv().ok());
        }
        match self.monitor.member_failure.try_recv() {
            Ok(fault) => return Err(Some(fault)),
            Err(mpsc::TryRecvError::Disconnected) => {
                return Err(Some(EpochFault::MemberExited(Some(MemberFailure::new(
                    MemberFailureSubject::Unknown,
                    MemberObservation::ProofUnavailable(MemberProofKind::MonitorDisconnected),
                )))));
            }
            Err(mpsc::TryRecvError::Empty) => {}
        }
        let proof = match std::mem::replace(&mut self.enable_state, EpochEnableState::InFlight) {
            EpochEnableState::Pending(proof) => Some(proof),
            EpochEnableState::Done => {
                self.enable_state = EpochEnableState::Done;
                None
            }
            EpochEnableState::InFlight => {
                let fault = self.fault_lost_readiness_enable();
                return Err(Some(fault));
            }
        };
        Ok((proof, self.persistent_volumes.clone()))
    }

    /// Marks `EpochEnableState` as `Done` ONLY from a verified successful readiness commit (R2-4 C6).
    pub fn finish_readiness_enable_succeeded(&mut self) {
        self.enable_state = EpochEnableState::Done;
    }

    /// Returns an unconsumed proof to `Pending(proof)` after a normal commit error so a successor
    /// session can safely retry (R2-4 C6: no attach was possible before `Done`).
    pub fn finish_readiness_enable_failed_with_proof(
        &mut self,
        proof: WriterAbsenceProof<'static>,
    ) {
        if matches!(self.enable_state, EpochEnableState::InFlight) {
            self.enable_state = EpochEnableState::Pending(proof);
        }
    }

    /// Returns `true` while a proof-bearing readiness enable is `InFlight` (R2-4 C6).
    pub fn is_readiness_enable_in_flight(&self) -> bool {
        matches!(self.enable_state, EpochEnableState::InFlight)
    }

    /// Faults the Epoch through the existing fence path when an `InFlight` readiness commit panics,
    /// loses its result, or returns without its proof (R2-4 C6). Never transitions to `Done`.
    pub fn fault_lost_readiness_enable(&mut self) -> EpochFault {
        let fault = EpochFault::MemberExited(Some(MemberFailure::new(
            MemberFailureSubject::Unknown,
            MemberObservation::ProofUnavailable(MemberProofKind::MonitorDisconnected),
        )));
        self.monitor
            .member_failure_signal
            .epoch_cancel_token()
            .invalidate("epoch readiness enable lost");
        let _ = self.monitor.fence.send(Some(fault.clone()));
        fault
    }

    /// Returns the epoch-retained outer route projection for successor rebinding.
    pub fn outer_route_projection(&self) -> OuterRouteProjection {
        self.route_projection.clone()
    }

    pub fn incarnation_bindings(&self) -> Option<&EpochIncarnationBindings> {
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

    /// Returns a cloned handle to the persistent volume store.
    pub fn persistent_volumes_handle(&self) -> PersistentVolumeStore {
        #[cfg(test)]
        if let Some(layout) = &self.fixture_storage_layout {
            self.persistent_volumes
                .set_fixture_prepared_layout(layout.clone());
        }
        self.persistent_volumes.clone()
    }

    /// Returns the fixed private store root; fixtures substitute only its placement.
    pub fn collection_scan_root(&self) -> &Path {
        #[cfg(test)]
        {
            &self.collection_scan_root
        }
        #[cfg(not(test))]
        {
            Path::new(crate::contract::Contract::WORKSPACE_SCAN_ROOT)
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

    /// Waits for the monitor's terminal shared-Host member event without faulting on one instance.
    pub async fn wait(&self) -> EpochFault {
        self.member_failure().await
    }

    /// Waits for any in-flight monitor fence to finish and returns the single latched `EpochFault`.
    pub async fn wait_for_observed_fault(&self) -> EpochFault {
        if self.monitor.worker.is_some() && self.monitor.observed_fault.get().is_some() {
            self.monitor.fence_completed_signal.wait().await;
        }
        if let Some(fault) = self.monitor.observed_fault.get() {
            return fault.clone();
        }
        match self.monitor.member_failure.try_recv() {
            Ok(fault) => fault,
            Err(_) => EpochFault::TerminalSession,
        }
    }

    /// Shares the monitor's fence decision so connect and admission can observe it
    /// without borrowing the coordinator for the whole session.
    pub fn member_failure_signal(&self) -> MemberFailureSignal {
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

/// Fences the owned children, records the fence start, then logs one invalidation line.
///
/// The kill comes first and the log line is detached, so that no disk or log write can delay containment. A lost
/// marker only makes the next process start its rebuild measurement at its own start.
fn fence_initiated(children: &mut [Child], fault: &EpochFault, fence_started_path: &Path) {
    let fence_started = SystemClock::wall_now();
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
    let _ =
        crate::exec_core::ExecCtx::spawn_epoch_thread("log-detached", move || eprintln!("{line}"));
}

/// Names the epoch fault in the invalidation log line.
fn invalidation_trigger(fault: &EpochFault) -> &'static str {
    match fault {
        EpochFault::PartialStart => "partial-start",
        EpochFault::TerminalSession => "terminal-session-failure",
        EpochFault::MemberExited(_) => "member-exit",
        EpochFault::IdentityMismatch => "member-identity-change",
        #[cfg(test)]
        EpochFault::CreateOutcomeUncertain(_) => "uncertain-create",
        EpochFault::DeleteOutcomeUncertain => "uncertain-delete",
    }
}

/// Projects one fault into the closed private invalidation-report fields.
fn invalidation_report_fields(fault: &EpochFault) -> Vec<(&'static str, String)> {
    match fault {
        #[cfg(test)]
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
    let supervisor_image = crate::contract::Contract::supervisor_image()
        .ok_or_else(|| io::Error::other("OpenShell release metadata is invalid"))?;
    let sandbox_runtime_image = crate::contract::Contract::sandbox_runtime_image()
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
    super::epoch_evidence::write_private_file(path, contents)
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
// Owner of Epoch gateway certificate process factory.
#[allow(clippy::disallowed_methods)]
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
// Owner of Epoch member process spawning.
#[allow(clippy::disallowed_methods)]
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
    let mut observation = crate::observe::Observation::start(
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
    let deadline = SystemClock::std_now() + STARTUP_TIMEOUT;
    while SystemClock::std_now() < deadline {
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
        crate::exec_core::ExecCtx::sleep_blocking_step(Duration::from_millis(25));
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
    let deadline = SystemClock::std_now() + STARTUP_TIMEOUT;
    while SystemClock::std_now() < deadline {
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
        crate::exec_core::ExecCtx::sleep_blocking_step(Duration::from_millis(25));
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
    crate::exec_core::ExecCtx::spawn_epoch_thread("netns-tap0-probe", move || {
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
    let deadline = SystemClock::std_now() + STARTUP_TIMEOUT;
    while SystemClock::std_now() < deadline {
        if socket.exists() {
            return matches!(child.try_wait(), Ok(None));
        }
        if !matches!(child.try_wait(), Ok(None)) {
            return false;
        }
        crate::exec_core::ExecCtx::sleep_blocking_step(Duration::from_millis(25));
    }
    false
}

/// Waits a bounded interval for a short-lived preparation process to succeed.
///
/// # Errors
///
/// Returns a fixed outcome for a nonzero exit, wait failure, or timeout.
fn wait_for_success(child: &mut Child) -> Result<(), &'static str> {
    let deadline = SystemClock::std_now() + STARTUP_TIMEOUT;
    while SystemClock::std_now() < deadline {
        match child.try_wait() {
            Ok(Some(status)) => {
                return status.success().then_some(()).ok_or("nonzero");
            }
            Ok(None) => crate::exec_core::ExecCtx::sleep_blocking_step(Duration::from_millis(25)),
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

#[cfg(test)]
fn wait_for_child_success(child: &mut Child, deadline: Instant) -> bool {
    while crate::exec_core::SystemClock::std_now() < deadline {
        match child.try_wait() {
            Ok(Some(status)) => {
                return status.success() && crate::exec_core::SystemClock::std_now() < deadline;
            }
            Ok(None) => crate::exec_core::ExecCtx::sleep_blocking_step(
                deadline
                    .saturating_duration_since(crate::exec_core::SystemClock::std_now())
                    .min(Duration::from_millis(25)),
            ),
            Err(_) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    false
}

fn terminate_children(children: &mut [Child]) {
    for child in children.iter_mut() {
        let _ = child.kill();
    }
    for child in children.iter_mut() {
        let _ = child.wait();
    }
}

#[cfg(test)]
mod fixtures;

#[cfg(test)]
mod tests {
    #![allow(clippy::disallowed_methods, clippy::disallowed_types)]
    #[cfg(target_os = "linux")]
    mod member_failure_order;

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
    use std::sync::Arc;
    #[cfg(target_os = "linux")]
    use std::thread;
    use std::time::{Duration, Instant};

    use super::{
        CreateCertaintyLossPoint, CreateUncertainty, EpochFault, EpochMemberMonitor,
        EpochNetworkNamespaceMode, EpochPlan, EpochProcessRole, MemberFailure,
        MemberFailureSubject, MemberObservation, MemberProofKind, OPENKIT_NANOHOST_SLICE,
        RuntimeEffectKind, compose_epoch_name, dockerd_dns_arguments, fence_initiated,
        gateway_cert_command, has_up_tap0_default_route, invalidation_report_fields,
        invalidation_trigger, is_canonical_local_digest, physical_epoch_for_plan,
        resolve_epoch_nameservers, run_image_metadata_command, wait_for_success,
    };
    #[cfg(target_os = "linux")]
    use super::{EpochMemberSpec, spawn_member, wait_for_child_success};

    /// Acknowledges the real failure wait's fence request without host-global fence timestamps.
    /// Existing member-owner tests cover termination; these tests decide Harness observation.
    fn liveness_test_member_monitor() -> EpochMemberMonitor {
        let (fence, requests) = std::sync::mpsc::sync_channel(1);
        let (faults, member_failure) = std::sync::mpsc::sync_channel(1);
        let worker = std::thread::spawn(move || {
            if let Some(observed) = EpochMemberMonitor::observe_members(&mut [], &requests) {
                faults.send(observed).expect("acknowledge requested fence");
            }
        });
        EpochMemberMonitor {
            mount_namespace: None,
            fence,
            member_failure,
            worker: Some(worker),
            inspection: None,
            member_failure_signal: super::MemberFailureSignal::new(),
            fence_completed_signal: super::FenceCompletionLatch::new(),
            observed_fault: Arc::new(std::sync::OnceLock::new()),
            gateway_health: super::GatewayHealthSignals::new(),
            health_watch_stop: None,
            health_watch_task: None,
        }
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
        let mut children = ReapTestChildren(vec![
            shell_child("sleep 30"),
            shell_child("sleep 30"),
            shell_child("exit 7"),
            shell_child("sleep 30"),
        ]);
        let fault = EpochMemberMonitor::observe_members(&mut children.0, &requests)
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

        let wait = super::member_failure_from_child_wait(0, Err(std::io::Error::other("wait")))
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
            super::member_failure_from_child_wait(2, Ok(Some(ExitStatus::from_raw(7 << 8))))
                .expect("exit code"),
            MemberFailure::new(
                MemberFailureSubject::Dockerd,
                MemberObservation::ExitCode(7)
            )
        );
        assert_eq!(
            super::member_failure_from_child_wait(3, Ok(Some(ExitStatus::from_raw(9))))
                .expect("signal"),
            MemberFailure::new(
                MemberFailureSubject::OpenShellGateway,
                MemberObservation::Signal(9),
            )
        );
        assert_eq!(
            super::member_failure_from_child_wait(1, Ok(Some(ExitStatus::from_raw(65))))
                .expect("out of range signal"),
            MemberFailure::new(
                MemberFailureSubject::Slirp4netns,
                MemberObservation::ProofUnavailable(MemberProofKind::WaitError),
            )
        );
        assert!(super::member_failure_from_child_wait(0, Ok(None)).is_none());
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
            "epoch_runtime::epoch_coordinator::tests::nhc_imp_5o_private_member_resolver_mount_drives_real_dns"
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
        let supervisor_image = crate::contract::supervisor_image().unwrap();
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
    fn installer_resolver_probe_matches_epoch_nameserver_grammar() {
        let script = include_str!("../../deploy/install.sh");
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
        assert!(crate::contract::is_physical_epoch(&first_physical_epoch));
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
        use sha2::{Digest, Sha256};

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

    #[tokio::test(start_paused = true)]
    async fn wp3a_u3a1_retries_transient_gateway_readiness_without_retrying_identity_mismatch() {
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
            .find("await_gateway_startup_readiness(startup_deadline,")
            .expect("bounded Gateway readiness path");
        assert!(gateway_spawn < bounded_readiness);

        let readiness_future = &startup[bounded_readiness..];
        assert!(readiness_future.contains("client.connect().await"));
        assert!(readiness_future.contains("client.health().await"));

        let began = tokio::time::Instant::now();
        let deadline = began + Duration::from_secs(1);
        let mut gateway_responses = [Err(EpochFault::PartialStart), Ok(())].into_iter();
        assert_eq!(
            super::await_gateway_startup_readiness(deadline, async || {
                gateway_responses
                    .next()
                    .expect("bounded transient Gateway response script")
            })
            .await,
            Ok(())
        );
        assert_eq!(gateway_responses.next(), None);
        assert!(tokio::time::Instant::now() > began);
        assert!(tokio::time::Instant::now() < deadline);
    }

    #[tokio::test(start_paused = true)]
    async fn gateway_startup_readiness_refuses_identity_mismatch_immediately() {
        let began = tokio::time::Instant::now();
        let deadline = began + Duration::from_secs(1);
        let mut gateway_responses = [Err(EpochFault::IdentityMismatch), Ok(())].into_iter();
        assert_eq!(
            super::await_gateway_startup_readiness(deadline, async || {
                gateway_responses
                    .next()
                    .expect("bounded identity-refusal Gateway response script")
            })
            .await,
            Err(EpochFault::IdentityMismatch)
        );
        assert_eq!(gateway_responses.next(), Some(Ok(())));
        assert_eq!(tokio::time::Instant::now(), began);
    }

    #[tokio::test(start_paused = true)]
    async fn gateway_startup_readiness_exhausts_the_original_deadline() {
        let began = tokio::time::Instant::now();
        let deadline = began + Duration::from_millis(120);
        tokio::time::advance(Duration::from_millis(45)).await;
        let mut gateway_responses = [
            Err(EpochFault::PartialStart),
            Err(EpochFault::PartialStart),
            Ok(()),
        ]
        .into_iter();
        assert_eq!(
            super::await_gateway_startup_readiness(deadline, async || {
                gateway_responses
                    .next()
                    .expect("bounded deadline-exhaustion Gateway response script")
            })
            .await,
            Err(EpochFault::PartialStart)
        );
        assert_eq!(gateway_responses.next(), Some(Ok(())));
        assert_eq!(tokio::time::Instant::now(), deadline);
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
    }

    #[test]
    fn c6_cas_commits_refuse_mismatched_exec_id_generation_or_native_id() {
        use crate::contract::{
            HostDesiredObject, HostDesiredSet, HostObjectKind, HostObjectWant, HostSessionRef,
        };
        use crate::exec_core::ExecutorOutcome;
        use crate::exec_core::SecretBuf;
        use crate::exec_core::{
            AttemptId, AttemptKey, AttemptResidue, AttemptReturns, ControlAction, ControlEvent,
            HostControl, PublicationDecision, PublicationProposal, SandboxFacts,
            SandboxStorageTuple,
        };
        use crate::exec_core::{Clock, EpochCancelToken, ManualClock};

        let epoch = "hepoch_019af584-0000-7abc-8123-456789abcdef";
        let id = super::EpochCoordinator::COLLECTION_FIXTURE_ID;
        let clock = Arc::new(ManualClock::new(1_000));
        let epoch_cancel = EpochCancelToken::new();
        let mut control = HostControl::new(2, clock.clone() as Arc<dyn Clock>, epoch_cancel);
        let _ = control.step(
            ControlEvent::SessionConnected {
                physical_epoch: epoch.to_owned(),
                connection_generation: 1,
                receipt_store_id: "store-1".to_owned(),
            },
            clock.now(),
        );
        let desired = HostDesiredSet {
            schema_version: 1,
            revision: 1,
            session: HostSessionRef {
                physical_epoch: epoch.to_owned(),
                connection_generation: 1,
            },
            objects: vec![HostDesiredObject {
                id: id.to_owned(),
                kind: HostObjectKind::Sandbox,
                want: HostObjectWant::Run,
                spec: serde_json::json!({
                    "incarnationId": id,
                    "sandboxId": id,
                    "attemptId": "lease-1",
                    "leaseId": "lease-1",
                    "packageSnapshotId": "snap-1",
                    "backendSessionId": id,
                    "originPhysicalEpoch": epoch,
                    "createRequestId": "ab".repeat(32),
                    "deleteRequestId": "cd".repeat(32),
                    "imageDigest": "sha256:0000000000000000000000000000000000000000000000000000000000000001",
                    "sandboxBindingRef": "sbx-bind-1",
                    "sandboxIntegrationBindingRef": "int-bind-1",
                    "policyIntent": { "version": 1, "filesystem": { "readOnly": [], "readWrite": ["/workspace"] } },
                    "storage": {
                        "storageRef": "storage-one",
                        "scopeDigest": format!("sha256:{}", "b".repeat(64)),
                        "attachmentGeneration": 1,
                        "layoutDigest": format!("sha256:{}", "c".repeat(64)),
                        "targets": [{ "target": "/workspace", "volumeRef": "vol-one" }]
                    },
                    "createInput": {}
                }),
            }],
        };
        let actions = control.step(ControlEvent::DesiredReceived { desired }, clock.now());
        let grant = actions
            .into_iter()
            .find_map(|a| match a {
                ControlAction::SpawnAttempt { grant, .. } => Some(grant),
                _ => None,
            })
            .expect("spawn attempt");

        let facts = SandboxFacts {
            incarnation_id: id.to_owned(),
            sandbox_id: id.to_owned(),
            sandbox_binding_ref: "sbx-bind-1".to_owned(),
            sandbox_integration_binding_ref: "int-bind-1".to_owned(),
            origin_physical_epoch: epoch.to_owned(),
            native_id: Some("native-1".to_owned()),
            storage: SandboxStorageTuple {
                storage_ref: "storage-one".to_owned(),
                attachment_generation: 1,
                scope_digest: format!("sha256:{}", "b".repeat(64)),
                layout_digest: format!("sha256:{}", "c".repeat(64)),
            },
            credential_view_custody: None,
            bridge_open: false,
            static_provider_names: Vec::new(),
            standing_services: Vec::new(),
            cleanup_facts: None,
        };

        // 1. Mismatched object_id or AttemptId refuses NewSandboxFacts without invalidating Epoch.
        let wrong_object = AttemptKey::new("sandbox-obj-other", grant.key.attempt_id);
        assert!(matches!(
            control.publish(
                wrong_object,
                PublicationProposal::NewSandboxFacts {
                    sandbox_id: id.to_owned(),
                    facts: facts.clone(),
                    carrier: None,
                },
                clock.now(),
            ),
            PublicationDecision::Revoked(_)
        ));
        let wrong_attempt = AttemptKey::new(id, AttemptId::for_test(99));
        assert!(matches!(
            control.publish(
                wrong_attempt.clone(),
                PublicationProposal::NewSandboxFacts {
                    sandbox_id: id.to_owned(),
                    facts: facts.clone(),
                    carrier: None,
                },
                clock.now(),
            ),
            PublicationDecision::Revoked(_)
        ));
        assert!(control.is_epoch_healthy());
        assert!(control.sandbox_facts(id).is_none());

        // Exact AttemptKey commits NewSandboxFacts.
        assert_eq!(
            control.publish(
                grant.key.clone(),
                PublicationProposal::NewSandboxFacts {
                    sandbox_id: id.to_owned(),
                    facts,
                    carrier: None,
                },
                clock.now(),
            ),
            PublicationDecision::Accepted
        );
        assert_eq!(
            control
                .sandbox_facts(id)
                .and_then(|f| f.native_id.as_deref()),
            Some("native-1")
        );

        // 2. Mismatched AttemptKey refuses NewProviderMaterial and zeroes rejected SecretBuf.
        let binding = crate::contract::StaticProviderBinding {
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
        let secret = SecretBuf::from_string("secret-1".to_owned());
        let observer = secret.wipe_observer();
        assert!(matches!(
            control.publish(
                wrong_attempt.clone(),
                PublicationProposal::NewProviderMaterial {
                    sandbox_id: id.to_owned(),
                    binding,
                    material: crate::exec_core::DeferredSecret::from_secret_for_test(secret),
                },
                clock.now(),
            ),
            PublicationDecision::Revoked(_)
        ));
        assert!(observer.is_revoked());
        assert!(!observer.is_wiped());
        for action in control.drain_off_loop_cleanup() {
            if let crate::exec_core::ControlAction::ScrubProviderMaterial { buffers } = action {
                for buf in buffers {
                    buf.scrub_now();
                }
            }
        }
        assert!(observer.is_wiped());
        assert_eq!(control.provider_material_count(id), 0);

        // 3. Stale AttemptExited with mismatched AttemptId is ignored without clobbering live facts.
        let stale_actions = control.step(
            ControlEvent::AttemptExited(crate::exec_core::AttemptExitNotice::for_unit_test(
                wrong_attempt,
                ExecutorOutcome::Unknown {
                    what: "stale".to_owned(),
                    inspection: "none".to_owned(),
                    detail: None,
                },
                AttemptReturns {
                    sandbox_id: Some(id.to_owned()),
                    carrier: None,
                    bridge: None,
                    late_native_id: Some("native-stale".to_owned()),
                    cleanup_facts: None,
                },
                AttemptResidue::Unknown,
                None,
            )),
            clock.now(),
        );
        assert!(stale_actions.is_empty());
        assert_eq!(
            control
                .sandbox_facts(id)
                .and_then(|f| f.native_id.as_deref()),
            Some("native-1")
        );
        assert!(control.is_epoch_healthy());
    }

    #[test]
    fn gateway_health_watch_keeps_suspicion_until_epoch_ends_and_guard_does_not_fire_after_fence() {
        let signals = super::GatewayHealthSignals::new();
        let mut state =
            super::GatewayHealthWatchState::new(super::GatewayHealthWatchConfig::production());
        let start = super::SystemClock::std_now();
        assert!(
            state
                .on_probe(
                    super::GatewayHealthProbeOutcome::NotHealthy,
                    start,
                    false,
                    &signals
                )
                .is_none()
        );
        assert!(!signals.is_suspected());
        assert!(
            state
                .on_probe(
                    super::GatewayHealthProbeOutcome::NotHealthy,
                    start + std::time::Duration::from_secs(15),
                    false,
                    &signals
                )
                .is_none()
        );
        assert!(signals.is_suspected());
        // Returning a fence fault (WrongRelease or 90 s idle) must NOT drop suspicion before the
        // monitor closes the Epoch permit.
        let wrong = state.on_probe(
            super::GatewayHealthProbeOutcome::WrongRelease,
            start + std::time::Duration::from_secs(30),
            false,
            &signals,
        );
        assert_eq!(wrong, Some(super::EpochFault::IdentityMismatch));
        assert!(
            signals.is_suspected(),
            "suspicion must remain true until the Epoch itself ends"
        );
        let fence = state.on_probe(
            super::GatewayHealthProbeOutcome::NotHealthy,
            start + std::time::Duration::from_secs(90),
            false,
            &signals,
        );
        assert!(matches!(fence, Some(super::EpochFault::MemberExited(_))));
        assert!(
            signals.is_suspected(),
            "suspicion must not clear before monitor closes the Epoch"
        );

        // Orderly fence (fault_sent = true): dropping HealthWatchGuard sends nothing and never
        // closes member_failure_signal itself.
        let (fence_tx, fence_rx) = std::sync::mpsc::sync_channel(2);
        let (_stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        let signal = super::MemberFailureSignal::new();
        {
            let _guard = super::HealthWatchGuard {
                stop_rx: stop_rx.clone(),
                fence_tx: fence_tx.clone(),
                member_failure_signal: signal.clone(),
                fault_sent: true,
            };
        }
        assert!(!signal.is_failed());
        assert!(fence_rx.try_recv().is_err());

        // Unexpected watch end (fault_sent = false, stop_rx = false): sends MonitorDisconnected
        // once to fence_tx, and still leaves closing member_failure_signal solely to the monitor.
        {
            let _guard = super::HealthWatchGuard {
                stop_rx,
                fence_tx,
                member_failure_signal: signal.clone(),
                fault_sent: false,
            };
        }
        assert!(
            !signal.is_failed(),
            "HealthWatchGuard must never close the Epoch permit itself"
        );
        let sent = fence_rx.try_recv().expect("unexpected exit sends fault");
        assert_eq!(
            sent,
            Some(super::EpochFault::MemberExited(Some(
                super::MemberFailure::new(
                    super::MemberFailureSubject::OpenShellGateway,
                    super::MemberObservation::ProofUnavailable(
                        super::MemberProofKind::MonitorDisconnected
                    ),
                )
            )))
        );
        assert!(fence_rx.try_recv().is_err());
    }
}
