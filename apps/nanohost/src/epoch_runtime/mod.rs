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
#[cfg(test)]
mod fixtures;
mod mount_ops;
mod openshell_client;
mod route_projection;
mod sandbox_bridge;
mod source_projection;
mod standing_vault;
mod start_barrier;
mod stop_verifier;

#[cfg(test)]
pub(crate) use credential_carrier::remove_fenced_epoch_carriers;
pub(crate) use credential_carrier::{CredentialCarrier, StorageMount};

pub(crate) use docker_image::DockerImageBackend;

#[cfg(test)]
pub(crate) use docker_ingress::DockerIngress;
pub(crate) use docker_ingress::DockerIngressHandle;

#[cfg(test)]
pub(crate) use environment_provider::{
    AbsenceProof, Absent, EnvironmentProvider, ProviderInventory,
};
#[cfg(test)]
pub(crate) use fixtures::{
    KeepAbsent, KeepPresent, LifecycleEffectError, LifecycleEffectOutput, Present,
    dormant_provider_create, dormant_provider_import, storage_driver_config, tests,
};
#[cfg(test)]
#[allow(unused_imports)]
pub(crate) use fixtures::{VaultHoldGuard, hold_session_vault};

pub(crate) use epoch_coordinator::{EpochCoordinator, EpochPlan};
#[cfg(test)]
pub(crate) use epoch_coordinator::{RuntimeBackend, configured_backend};

pub(crate) use epoch_evidence::observe_recovery_at;
#[cfg(test)]
pub(crate) use epoch_evidence::{clear_fence_started_at, record_fence_started_at};

#[cfg(test)]
pub(crate) use fault::{
    CreateCertaintyLossPoint, REFERENCE_IMPORT_CLEANUP_PROVED_FAILURE, STARTUP_READINESS_HARD_LIMIT,
};
pub(crate) use fault::{EpochFault, MemberFailureSignal};

#[cfg(test)]
pub(crate) use mount_ops::{mount_present, unmount};

pub(crate) use openshell_client::{
    IncarnationCreate, IncarnationCreateFailure, NanoHostOpenShellClient,
    StaticProviderActivationError,
};
#[cfg(test)]
pub(crate) use openshell_client::{
    LifecycleEffectKind, LifecycleEffectRequest, WorkerBootstrapCompletion, WorkerBootstrapMonitor,
    WorkerBootstrapRequest, observed_release_identity,
};

#[cfg(test)]
pub(crate) use crate::session::SessionSender;
pub(crate) use route_projection::OuterRouteProjection;
#[cfg(test)]
pub(crate) use route_projection::{is_initial_harness_poll, send_h2_bytes};

#[cfg(test)]
pub(crate) use sandbox_bridge::{
    FILE_EFFECT_MAX_BYTES, FORWARD_FRAME_CHANNEL_CAPACITY, FileEffectKind, FileEffectPresence,
    TcpForwardByteStream, serve_sandbox_http2, stage_export,
};
pub(crate) use sandbox_bridge::{FileEffectRequest, OpenSandboxBridge, RetainedExportResult};

pub(crate) use source_projection::SourceProjection;
#[cfg(test)]
pub(crate) use source_projection::observe_readiness_containers;

pub(crate) use standing_vault::StandingResourceVault;

pub(crate) use start_barrier::require_previous_failure_group_gone;

pub(crate) use stop_verifier::StopContainers;
