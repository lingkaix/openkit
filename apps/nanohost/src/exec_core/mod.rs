//! Rank 1 (`exec_core`): sealed Host control, execution runtime, receipt writer, and staging.
//!
//! Depends ONLY on `crate::contract` (Rank 0). Zero upward imports, zero heavy I/O handles on
//! the control loop (`StandingCustodyHandle` replaces heavy carrier/bridge/monitor objects).
//! Inner ring `kernel` depends ONLY on `crate::contract`.

mod attempt_runtime;
mod capabilities;
mod credential_slots;
mod exec_ctx;
mod guarded_mutation;
mod host_control;
mod kernel;
mod receipt_store;
mod staging;
#[cfg(test)]
mod fixtures;

#[cfg(test)]
pub(crate) mod test_points;

// --- Kernel outcome vocabulary (HostKernel / KernelEvent / KernelAction stay sealed) ---
pub(crate) use kernel::{ExactStopProof, ExecutorOutcome, StopVerifierMintKey};

// --- Base identity & custody handles ---
pub(crate) use capabilities::{
    AttemptKey, AttemptOp, CredentialSelectionContext, RetainedCleanupFacts, SandboxFacts,
    StandingCustodyHandle, StandingCustodyId, WriterAbsenceProof,
};
#[cfg(test)]
pub(crate) use capabilities::{
    AttemptId, SandboxStorageTuple, StandingServiceKind, StandingServiceRecord,
};

// --- Control owner & physical boundary entries ---
pub(crate) use host_control::{
    ControlAction, ControlEvent, HostControl, PublicationDecision, PublicationProposal,
    PublicationRefusal,
};
#[cfg(test)]
pub(crate) use host_control::EpochHealth;

// --- Attempt runtime & execution handles ---
pub(crate) use attempt_runtime::{
    AttemptExitNotice, AttemptGrant, AttemptHandle, AttemptLoans, AttemptProof, AttemptResidue,
    AttemptReturns, AttemptRuntime, AttemptWorkResult, BlockingError, LaneConfig, SpawnOutcome,
};
#[allow(unused_imports)]
pub(crate) use attempt_runtime::JoinTicket;
#[cfg(test)]
pub(crate) use attempt_runtime::{
    ChildResource, ReapSignal, attempt_residue_from_failure, spawn_epoch_blocking,
    spawn_epoch_standing_task,
};

// --- Execution context, clock, deadlines, and single Epoch owner ---
pub(crate) use exec_ctx::{
    Clock, EpochCancelToken, ExecAbortReason, ExecCtx, ExecDeadline, RegisteredChild, SystemClock,
};
#[cfg(test)]
pub(crate) use exec_ctx::{AttemptCancelHandle, ManualClock, OwnerBudget};

// --- Credential slots ---
pub(crate) use credential_slots::{CredentialSlot, SlotPairPaths};
#[cfg(test)]
pub(crate) use credential_slots::{
    SelectedCredential, SelectedSecretCredential, SlotSecretWriteMaterial, SlotWriteMaterial,
    select_usable_credential_secret, write_credential_slot_secret,
};

// --- Guarded delivery & receipt rights (ReceiptStoreAccess stays sealed) ---
pub(crate) use guarded_mutation::{
    DispositionKind, GuardedMutation, IssueResult, ValidateDecision,
};
#[cfg(test)]
pub(crate) use guarded_mutation::MutationDisposition;

pub(crate) use receipt_store::{
    CreateOutcome, ReadbackEvidence, ReceiptStore, SettledReceiptEvidence, SharedReceiptStore,
    StorageEvidence,
};
#[cfg(test)]
#[allow(unused_imports)]
pub(crate) use receipt_store::{
    GuardedReceiptAdmission, GuardedReceiptSettlement, ReceiptIndexSnapshot, ReceiptKey,
    ReceiptRetirePermit, create_request_id, outcome_digest,
};

// --- Lock-free revocable material & staging ---
pub(crate) use staging::{
    FileStage, ImportEntry, MaterialRevocationScope, MaterialUnit, RevocableView, ScrubbedBytes,
    SealedSecret, SecretBuf, StagedTempDir, VerifiedFile,
};
#[cfg(test)]
pub(crate) use staging::{DeferredSecret, SecretBufError, SecretWipeObserver};

#[cfg(test)]
pub(crate) use fixtures::{ReconnectGateHook, write_credential_slot};
