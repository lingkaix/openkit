//! Sealed Host control and execution core (`exec_core`, U1).
//!
//! All seven control/execution submodules live inside this sealed parent module and use
//! `pub(super)` for internal collaboration. Outside code sees ONLY:
//! - physical Host entries (session events, desired snapshots, clock, joined exits, backend results),
//! - read-only views (`ReceiptIndexSnapshot`, `ReadinessSandboxSnapshot`, observers),
//! - unforgeable rights types (`AttemptExitNotice`, `AttemptGrant`, `JoinTicket`,
//!   `SettlementPermit`, `RecoveryPermit`, `EpochOwner`) that are non-`Clone`, non-`Default`,
//!   non-`Deserialize` with private fields built only by their single producer.

mod attempt_runtime;
mod exec_ctx;
mod guarded_mutation;
mod host_control;
mod host_kernel;
mod receipt_store;
mod staging;

#[cfg(test)]
pub(crate) mod test_points;

// --- Kernel outcome vocabulary (HostKernel / KernelEvent / KernelAction stay sealed) ---
pub(crate) use host_kernel::ExecutorOutcome;

// --- Control owner & physical boundary entries ---
#[allow(unused_imports)]
pub(crate) use host_control::{
    AttemptGrant, AttemptId, AttemptKey, AttemptLoans, AttemptOp, AttemptProof, AttemptResidue,
    AttemptReturns, ControlAction, ControlEvent, EpochHealth, HostControl, PublicationDecision,
    PublicationProposal, PublicationRefusal, ReadinessSandboxSnapshot, RetainedCleanupFacts,
    SandboxFacts, SandboxStorageTuple, StandingServiceKind, StandingServiceRecord,
    T24_DEADLINE_BEFORE_START_CAUSE,
};

// --- Attempt runtime & execution handles ---
#[allow(unused_imports)]
pub(crate) use attempt_runtime::{
    AttemptExitNotice, AttemptHandle, AttemptRuntime, AttemptWorkResult, BlockingError,
    ChildResource, ExitEvidence, JoinTicket, LaneConfig, ReapSignal, SpawnOutcome,
    attempt_residue_from_failure, run_scoped_thread, run_startup_block_in_place,
    spawn_epoch_blocking, spawn_epoch_standing_task, spawn_epoch_thread, spawn_in_join_set,
};

// --- Execution context, clock, deadlines, and single Epoch owner ---
#[allow(unused_imports)]
pub(crate) use exec_ctx::{
    AttemptCancelHandle, Clock, EpochCancelToken, EpochOwner, ExecAbortReason, ExecCtx,
    ExecDeadline, ManualClock, OwnerBudget, RegisteredChild, SystemClock, command_pgid,
    sleep_async_step, sleep_blocking_step,
};

// --- Guarded delivery & receipt rights (ReceiptStoreAccess stays sealed) ---
#[allow(unused_imports)]
pub(crate) use guarded_mutation::{
    DispositionKind, GuardedMutation, GuardedReceiptAdmission, GuardedReceiptSettlement,
    IssueResult, MutationDisposition, ReadbackEvidence, ReceiptKey, SettledReceiptEvidence,
    ValidateDecision,
};
#[allow(unused_imports)]
pub(crate) use receipt_store::{
    CreateOutcome, LiveCreateCandidate, ReceiptIndexSnapshot, ReceiptRecord, ReceiptStore,
    RecoveryPermit, SettlementPermit, SharedReceiptStore, StorageEvidence, create_request_id,
    hex_id, outcome_digest, stop_outcome_digest,
};

// --- Lock-free revocable material & staging ---
#[allow(unused_imports)]
pub(crate) use staging::{
    MaterialRevocationScope, MaterialUnit, RevocableView, ScrubbedBytes, SealedSecret, SecretBuf,
    SecretBufError, SecretWipeObserver, SecretZeroHandle, StagedDirCleanupObserver, StagedTempDir,
    scrub_slice,
};
