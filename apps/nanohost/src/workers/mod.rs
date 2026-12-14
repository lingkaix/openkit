//! Attempt worker facade (Rank 6).
//!
//! May depend on `contract` (0), `exec_core` (1), `observe` (2),
//! `durable_store` (3), `epoch_runtime` (4), and `session` (5).

mod file_transfer;
mod image_acquisition;
mod sandbox_worker;
mod workspace_collect;

pub(crate) use file_transfer::{
    H2TransferExportUploader, H2TransferImportFetcher, OpenShellTransferClient, ProvedSandbox,
    ProviderPublisher, SandboxTransferClient, TransferExecError, TransferExportUploader,
    TransferExportWorkerDeps, TransferImportFetcher, TransferImportWorkerDeps,
    prove_sandbox_with_ctx, run_transfer_export_attempt, run_transfer_import_attempt,
};
pub(crate) use image_acquisition::{
    AcquisitionTrigger, BUILD_MAX_LAYERS, BUILD_MAX_OUTPUT_BYTES, BUILD_MAX_TIME,
    BuildCapabilities, BuildDefinition, BuildInputFetcher, BuildPlan, EMPTY_BUILD_CONTEXT_DIGEST,
    EMPTY_BUILD_CONTEXT_REF, H2BuildInputFetcher, ImageEffectEvidence, ImageEffectRequest,
    ImageWorkerDeps, RegistryAcquisition,
    VerifiedOciImage, run_image_acquire_attempt,
    run_image_attempt, run_image_build_attempt, run_image_inspect_attempt,
    stage_registry_layout, 
};
#[cfg(test)]
pub(crate) use image_acquisition::session_registry;
pub(crate) use sandbox_worker::{
    OwnerControlBridge, OwnerControlMsg, SandboxWorkerDeps, build_sandbox_worker_deps,
    canonical_create_input, exact_stop_proof_from_settled, finish_effect_observation,
    handle_owner_control_msg, parse_sandbox_environment, parse_storage_attachment,
    run_sandbox_start_attempt, run_sandbox_stop_attempt, start_effect_observation,
    storage_targets_allowed, stopped_writer_projection,
};
pub(crate) use workspace_collect::{
    CollectCandidateUploader, CollectChecksFetcher, H2CollectCandidateUploader,
    H2CollectChecksFetcher, TransferCollectWorkerDeps,
    execute_collect_direct_with_ctx, pinned_git, run_transfer_collect_attempt, store_directory,
    verify_host_git, verify_host_git_with_ctx,
};

#[cfg(test)]
pub(crate) use workspace_collect::execute_collect;
