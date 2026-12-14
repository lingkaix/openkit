//! Rank 4 (`epoch_runtime`): Runtime Epoch lifecycle, Docker/OpenShell admission, standing
//! resource vault, outer route projection, and the sealed `stop_verifier` inner ring.
//!
//! Depends ONLY on `contract` (0), `exec_core` (1), `observe` (2), `durable_store` (3).
//! `stop_verifier` is named ONLY by this `mod.rs` facade (U10 R5).

mod credential_carrier;
mod docker_image;
mod docker_ingress;
mod environment_provider;
mod epoch_coordinator;
mod epoch_evidence;
mod fault;
mod mount_ops;
mod openshell_client;
mod route_projection;
mod sandbox_bridge;
mod source_projection;
mod standing_vault;
mod start_barrier;
mod stop_verifier;

#[allow(unused_imports)]
pub(crate) use credential_carrier::{
    CarrierImportError, CredentialCarrier, CredentialMount, CredentialMountView, StorageMount,
    remove_fenced_epoch_carriers,
};

#[allow(unused_imports)]
pub(crate) use docker_image::{
    AttemptImportOutcome, DockerImageBackend, ImageBackend, ImageImportError,
    MID_EPOCH_IMPORT_TIMEOUT, import_attempt_image,
};

#[allow(unused_imports)]
pub(crate) use docker_ingress::{DockerIngress, DockerIngressHandle};

#[allow(unused_imports)]
pub(crate) use environment_provider::{AbsenceProof, Absent, EnvironmentProvider, ProviderInventory};
#[cfg(test)]
pub(crate) use environment_provider::{KeepAbsent, KeepPresent, LifecycleEffectError, Present};

#[allow(unused_imports)]
pub(crate) use epoch_coordinator::{
    EpochCoordinator, EpochMemberSpec, EpochNetworkNamespaceMode, EpochPlan, EpochProcessRole,
    ReadinessCheckInput, ReadinessCheckOutput, RuntimeBackend, SharedEpochCoordinator,
    configured_backend, dockerd_dns_arguments, physical_epoch_for_plan, resolve_epoch_nameservers,
};

#[allow(unused_imports)]
pub(crate) use epoch_evidence::{
    REBUILD_FENCE_STARTED_PATH, REBUILD_HARD_LIMIT, clear_fence_started_at,
    measure_fence_to_ready, observe_recovery_at, record_fence_started_at,
};

#[allow(unused_imports)]
pub(crate) use fault::{
    CreateCertaintyLossPoint, CreateUncertainty, EpochAction, EpochFault,
    EpochIncarnationBindings, FenceCompletionLatch, MemberFailureSignal, OPENKIT_NANOHOST_SLICE,
    REFERENCE_IMPORT_CLEANUP_PROVED_FAILURE, STARTUP_READINESS_HARD_LIMIT, SandboxIncarnation,
    WatchedTask, read_process_cgroup, record_task_abort, record_task_return,
};

#[allow(unused_imports)]
pub(crate) use mount_ops::{
    mount_present, require_no_mounts, require_prior_mounts_absent, unmount,
};

#[cfg(test)]
#[allow(unused_imports)]
pub(crate) use openshell_client::tests;
#[allow(unused_imports)]
pub(crate) use openshell_client::{
    IncarnationCreate, IncarnationCreateFailure, LifecycleEffectKind, LifecycleEffectRequest,
    LifecycleEffectResult, NanoHostOpenShellClient, StaticProviderActivationError,
    WorkerBootstrapCompletion, WorkerBootstrapMonitor, WorkerBootstrapRequest,
    observed_release_identity,
};

#[allow(unused_imports)]
pub(crate) use route_projection::{OuterRouteProjection, is_initial_harness_poll, send_h2_bytes};

#[allow(unused_imports)]
pub(crate) use sandbox_bridge::{
    EffectCarriage, FORWARD_FRAME_CHANNEL_CAPACITY, TcpForwardByteStream, serve_sandbox_http2, FILE_EFFECT_MAX_BYTES, FileEffectKind, FileEffectPresence, FileEffectRequest,
    OpenSandboxBridge, RetainedExportResult, read_import_staging, stage_export,
};

#[allow(unused_imports)]
pub(crate) use source_projection::{
    ReadinessContainer, SourceProjection, observe_readiness_containers,
};

#[allow(unused_imports)]
pub(crate) use standing_vault::StandingResourceVault;

#[allow(unused_imports)]
pub(crate) use start_barrier::require_previous_failure_group_gone;

#[allow(unused_imports)]
pub(crate) use stop_verifier::StopContainers;

#[cfg(test)]
pub(crate) use epoch_coordinator::LifecycleEffectOutput;
#[cfg(test)]
pub(crate) use fault::{IncarnationResources, ReservedCreate, StopIncarnationError};
#[cfg(test)]
pub(crate) use openshell_client::{
    dormant_provider_create, dormant_provider_import, storage_driver_config,
};

#[cfg(test)]
pub(crate) use epoch_coordinator::fixture_finished_watched_task;
