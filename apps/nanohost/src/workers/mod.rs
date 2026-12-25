//! Attempt worker facade (Rank 6).
//!
//! May depend on `contract` (0), `exec_core` (1), `observe` (2),
//! `durable_store` (3), `epoch_runtime` (4), and `session` (5).

mod file_transfer;
#[cfg(test)]
mod fixtures;
mod image_acquisition;
mod sandbox_worker;
mod workspace_collect;

#[cfg(test)]
pub(crate) use file_transfer::SandboxTransferClient;
pub(crate) use file_transfer::{TransferExportWorkerDeps, TransferImportWorkerDeps};

pub(crate) use image_acquisition::ImageWorkerDeps;
#[cfg(test)]
pub(crate) use image_acquisition::{EMPTY_BUILD_CONTEXT_DIGEST, EMPTY_BUILD_CONTEXT_REF};

pub(crate) use sandbox_worker::{
    ControlPublicationMsg, OwnerControlBridge, SandboxStopWorkerDeps, SandboxWorkerDeps,
};
#[cfg(test)]
pub(crate) use sandbox_worker::{
    canonical_create_input, parse_sandbox_environment, parse_storage_attachment,
    storage_targets_allowed,
};

pub(crate) use workspace_collect::TransferCollectWorkerDeps;

#[cfg(test)]
#[cfg(target_os = "linux")]
pub(crate) use fixtures::session_registry;
#[cfg(test)]
pub(crate) use fixtures::{build_sandbox_worker_deps, execute_collect};
