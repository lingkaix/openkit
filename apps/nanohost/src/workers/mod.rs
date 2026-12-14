//! Attempt worker facade (Rank 6).
//!
//! May depend on `contract` (0), `exec_core` (1), `observe` (2),
//! `durable_store` (3), `epoch_runtime` (4), and `session` (5).

mod file_transfer;
mod image_acquisition;
mod sandbox_worker;
mod workspace_collect;
#[cfg(test)]
mod fixtures;

pub(crate) use file_transfer::{TransferExportWorkerDeps, TransferImportWorkerDeps};
#[cfg(test)]
pub(crate) use file_transfer::{
    H2TransferImportFetcher, OpenShellTransferClient, SandboxTransferClient, TransferImportFetcher,
    prove_sandbox_with_ctx, run_transfer_import_attempt,
};

pub(crate) use image_acquisition::ImageWorkerDeps;
#[cfg(test)]
pub(crate) use image_acquisition::{
    BuildDefinition, BuildPlan, EMPTY_BUILD_CONTEXT_DIGEST, EMPTY_BUILD_CONTEXT_REF,
    ImageEffectRequest,
};

pub(crate) use sandbox_worker::{
    ControlPublicationMsg, OwnerControlBridge, SandboxStopWorkerDeps, SandboxWorkerDeps,
};
#[cfg(test)]
pub(crate) use sandbox_worker::{
    parse_sandbox_environment, parse_storage_attachment, stopped_writer_projection,
    storage_targets_allowed,
};

pub(crate) use workspace_collect::TransferCollectWorkerDeps;

#[cfg(test)]
pub(crate) use fixtures::{build_sandbox_worker_deps, execute_collect};
#[cfg(test)]
#[cfg(target_os = "linux")]
pub(crate) use fixtures::session_registry;
