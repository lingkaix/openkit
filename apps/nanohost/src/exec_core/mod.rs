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
pub(crate) use kernel::{
    ExactStopProof, ExecutorOutcome, StopVerifierMintKey, init_stop_verifier_key,
};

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
    create_request_id, exact_stop_proof_from_settled, outcome_digest, stop_outcome_digest,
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
