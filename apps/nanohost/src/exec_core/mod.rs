//! Rank 1 (`exec_core`): sealed Host control, execution runtime, receipt writer, and staging.
//!
//! Depends ONLY on `crate::contract` (Rank 0). Zero upward imports, zero heavy I/O handles on
//! the control loop (`StandingCustodyHandle` replaces heavy carrier/bridge/monitor objects).
//! Inner ring `kernel` depends ONLY on `crate::contract`.

mod attempt_runtime;
mod capabilities;
mod credential_slots;
mod driver;
mod exec_ctx;
mod guarded_mutation;
mod host_control;
mod kernel;
mod receipt_store;
mod staging;

#[cfg(test)]
pub(crate) mod test_points;

// --- Kernel outcome vocabulary (HostKernel / KernelEvent / KernelAction stay sealed) ---
pub(crate) use driver::{Driver, DriverCommand, DriverEvent};
pub(crate) use kernel::{ExactStopProof, ExecutorOutcome, StopVerifierMintKey};
#[allow(unused_imports)]
pub(crate) use kernel::T24_DEADLINE_BEFORE_START_CAUSE;

/// Hands one non-forgeable `StopVerifierMintKey` from `exec_core` to `epoch_runtime::stop_verifier` (U3 / U10 R5).
pub(crate) const fn init_stop_verifier_key() -> StopVerifierMintKey {
    StopVerifierMintKey::new()
}

/// Mints an `ExactStopProof` inside `exec_core` ONLY from a verified `SettledReceiptEvidence::StopDeleted`
/// matching the Sandbox spec and current physical Epoch (U3).
pub(crate) fn exact_stop_proof_from_settled(
    spec: &crate::contract::HostSandboxObjectSpec,
    observing_physical_epoch: &str,
    evidence: &SettledReceiptEvidence,
) -> Result<ExactStopProof, &'static str> {
    let SettledReceiptEvidence::StopDeleted {
        storage_ref,
        scope_digest,
        attachment_generation,
        ..
    } = evidence
    else {
        return Err("sandbox_stop_receipt_kind_mismatch");
    };
    if spec.origin_physical_epoch != observing_physical_epoch
        || storage_ref != &spec.storage.storage_ref
        || scope_digest != &spec.storage.scope_digest
        || *attachment_generation != spec.storage.attachment_generation
    {
        return Err("sandbox_stop_receipt_target_mismatch");
    }
    let proof = crate::contract::HostObjectAbsenceProof::ExactStop {
        incarnation_id: spec.incarnation_id.clone(),
        sandbox_id: spec.sandbox_id.clone(),
        origin_physical_epoch: spec.origin_physical_epoch.clone(),
        observing_physical_epoch: observing_physical_epoch.to_owned(),
        writer_observation: serde_json::json!({
            "state": "detached",
            "storageRef": storage_ref,
            "scopeDigest": scope_digest,
            "attachmentGeneration": attachment_generation,
        }),
        resource_summary: None,
    };
    ExactStopProof::from_settled_exact_stop(proof)
}

// --- Base identity & custody handles ---
#[allow(unused_imports)]
pub(crate) use capabilities::{
    AttemptId, AttemptKey, AttemptOp, CredentialSelectionContext, RetainedCleanupFacts,
    SandboxFacts, SandboxStorageTuple, StandingCustodyHandle, StandingCustodyId,
    StandingServiceKind, StandingServiceRecord, WriterAbsenceProof,
};

// --- Control owner & physical boundary entries ---
#[allow(unused_imports)]
pub(crate) use host_control::{
    ControlAction, ControlEvent, EpochHealth, HostControl, PublicationDecision,
    PublicationProposal, PublicationRefusal, ReadinessSandboxSnapshot,
};

// --- Attempt runtime & execution handles ---
#[allow(unused_imports)]
pub(crate) use attempt_runtime::{
    AttemptExitNotice, AttemptGrant, AttemptHandle, AttemptLoans, AttemptProof, AttemptResidue,
    AttemptReturns, AttemptRuntime, AttemptWorkResult, BlockingError, ChildResource, ExitEvidence,
    JoinTicket, LaneConfig, ReapSignal, SpawnOutcome, attempt_residue_from_failure,
    run_scoped_thread, run_startup_block_in_place, spawn_epoch_blocking, spawn_epoch_standing_task,
    spawn_in_join_set,
};

// --- Execution context, clock, deadlines, and single Epoch owner ---
#[allow(unused_imports)]
pub(crate) use exec_ctx::{
    AttemptCancelHandle, Clock, EpochCancelToken, EpochOwner, ExecAbortReason, ExecCtx,
    ExecDeadline, ManualClock, OwnerBudget, RegisteredChild, SystemClock, command_pgid,
    sleep_async_step, sleep_blocking_step, spawn_epoch_thread,
};

// --- Credential slots ---
#[allow(unused_imports)]
pub(crate) use credential_slots::{
    CredentialSlot, SelectedCredential, SelectedSecretCredential, SlotPairPaths,
    SlotSecretWriteMaterial, SlotWriteError, SlotWriteMaterial,
    select_usable_credential_secret, write_credential_slot_secret,
};

// --- Guarded delivery & receipt rights (ReceiptStoreAccess stays sealed) ---
#[allow(unused_imports)]
pub(crate) use guarded_mutation::{
    DispositionKind, GuardedMutation, IssueResult, MutationDisposition, ValidateDecision,
};
#[allow(unused_imports)]
pub(crate) use receipt_store::{
    CreateOutcome, GuardedReceiptAdmission, GuardedReceiptSettlement, LiveCreateCandidate,
    ReadbackEvidence, ReceiptIndexSnapshot, ReceiptKey, ReceiptRecord, ReceiptStore,
    RecoveryPermit, SettledReceiptEvidence, SettlementPermit, SharedReceiptStore, StorageEvidence,
    create_request_id, outcome_digest, stop_outcome_digest,
};

// --- Lock-free revocable material & staging ---
#[allow(unused_imports)]
pub(crate) use staging::{
    FileStage, ImportEntry, MaterialRevocationScope, MaterialUnit, RevocableView, ScrubbedBytes,
    SealedSecret, SecretBuf, SecretBufError, SecretWipeObserver, SecretZeroHandle,
    StagedDirCleanupObserver, StagedTempDir, VerifiedFile, scrub_slice,
};

#[cfg(test)]
pub(crate) use credential_slots::{select_usable_credential, write_credential_slot};

#[cfg(test)]
pub(crate) use receipt_store::ReconnectGateHook;
