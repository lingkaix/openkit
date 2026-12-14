//! Sequential guarded-mutation combinator (`GuardedMutation`) and sealed outcome disposition
//! for the Host execution re-cut (D6 + Delta 1 / EP4).
//!
//! Enforces the single worker-thread sequence for external mutations:
//! 1. Pre-commit validation (`validate(&ctx)`) with zero receipt write and truthful `NoIssue`
//!    (`FailureResidue::None`) on refusal — never `PendingRecovery` / `Unknown`.
//! 2. Gate check (`ctx.check()`) before any new receipt admission.
//! 3. Optional Host receipt admission (strictly `Create` or `Stop` only) on a short worker-thread
//!    store lock (never on the control loop, never held across backend calls).
//! 4. Gate recheck (`ctx.check()`) immediately before actual backend issue.
//!    - For `Create`: cancellation/expiry after admission and before issue settles the receipt
//!      with `StorageEvidence::NotTouched` (`AbortedBeforeDispatch`).
//!    - For `Stop`: admission that expires or cancels before delete is issued **stays pending**
//!      (never Settled), recoverable by original key; replay never reads it as proved deletion.
//! 5. Backend effect execution bounded by `&ExecCtx` and truthful settlement/disposition.

use std::future::Future;
use std::pin::Pin;

use super::exec_ctx::{ExecAbortReason, ExecCtx};
use super::host_control::RetainedCleanupFacts;
use super::receipt_store::{
    CreateOutcome, RecoveryPermit, SettlementPermit, SharedReceiptStore, StorageEvidence,
};
use crate::object_contract::FailureResidue;

/// Host-side receipt keys — strictly scoped to `Create` and `Stop` (Delta 1 D6).
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub(crate) enum ReceiptKey {
    Create {
        request_id: String,
        attempt_id: String,
        sandbox_id: String,
        storage_ref: String,
        attachment_generation: u64,
    },
    Stop {
        delete_request_id: String,
        sandbox_id: String,
        incarnation_id: String,
    },
}

/// Settled evidence carried in a replayed receipt or returned by `readback(Key) -> Evidence`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum SettledReceiptEvidence {
    Create(CreateOutcome),
    StopDeleted {
        storage_ref: String,
        scope_digest: String,
        attachment_generation: u64,
        outcome_digest: String,
    },
}

/// Result of writing `Admitted` to the Host receipt store on the dedicated writer thread (U9).
///
/// Non-`Clone`: `First` carries the unique, non-`Clone` `SettlementPermit` bound to the
/// original `ReceiptKey`.
#[derive(Debug)]
pub(crate) enum GuardedReceiptAdmission {
    /// First admission recorded and synced; caller holds the unique `SettlementPermit`.
    First(SettlementPermit),
    /// Receipt already exists and is still pending/in-flight — NEVER treated as proved deletion.
    PendingInFlight,
    /// Receipt already settled with exact durable evidence.
    Replay(SettledReceiptEvidence),
}

/// Durable readback state returned by `GuardedMutation::readback(Key) -> Evidence` (Delta 1).
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum ReadbackEvidence {
    Absent,
    PendingAdmitted,
    Settled(SettledReceiptEvidence),
}

/// Settlement payload passed to `ReceiptStoreAccess::write_settled`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum GuardedReceiptSettlement {
    CreateCreated {
        outcome_digest: String,
    },
    CreatePreDispatchFailed {
        storage_evidence: StorageEvidence,
        outcome_digest: String,
    },
    StopDeleted {
        storage_ref: String,
        scope_digest: String,
        attachment_generation: u64,
        outcome_digest: String,
    },
}

/// Sealed internal interface between `GuardedMutation` and `SharedReceiptStore` (U1 / U9).
///
/// Not exported outside `exec_core`. Every settlement consumes a non-`Clone` `SettlementPermit`
/// or `RecoveryPermit` minted exclusively by the receipt writer.
pub(super) trait ReceiptStoreAccess: Send + Sync {
    /// Acquires the writer position, checks `ctx.check()` inside the writer before the first
    /// write, and returns `First(SettlementPermit)` on first admission.
    fn write_admitted_async<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        key: &'a ReceiptKey,
    ) -> Pin<
        Box<
            dyn Future<Output = Result<Result<GuardedReceiptAdmission, ExecAbortReason>, String>>
                + Send
                + 'a,
        >,
    >;

    /// Consumes a `SettlementPermit` minted by `First` to atomically record and fsync settlement.
    fn write_settled_async<'a>(
        &'a self,
        permit: SettlementPermit,
        settlement: GuardedReceiptSettlement,
    ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>>;

    /// Requests a limited `RecoveryPermit` from the writer for a key whose original responsibility
    /// has ended (re-verifying the original record on disk, including quarantined keys).
    fn acquire_recovery_permit_async<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        key: &'a ReceiptKey,
    ) -> Pin<
        Box<
            dyn Future<Output = Result<Result<RecoveryPermit, ExecAbortReason>, String>>
                + Send
                + 'a,
        >,
    >;

    /// Consumes a `RecoveryPermit` to atomically record and fsync recovered settlement.
    fn write_settled_recovered_async<'a>(
        &'a self,
        permit: RecoveryPermit,
        settlement: GuardedReceiptSettlement,
    ) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>>;

    /// Reads back the current durable state of `key` (`readback(Key) -> Evidence`).
    fn readback(&self, key: &ReceiptKey) -> Result<ReadbackEvidence, String>;
}

/// Decision returned by the pre-commit validation closure in `GuardedMutation::guarded`.
pub(crate) enum ValidateDecision<P> {
    /// Inputs valid and no local mutation occurred yet; proceed to admission + issue.
    Proceed(P),
    /// Pre-commit refusal with zero external write/residue (always maps to `NoIssue`, never `PendingRecovery`).
    Refused { cause: String },
    /// Partial local work occurred before refusal/cancel (O2); return cleanup facts for Stop.
    PartialWork {
        cause: String,
        cleanup_facts: RetainedCleanupFacts,
        storage_evidence: Option<StorageEvidence>,
    },
}

/// Result returned by a concrete backend submit inside `GuardedMutation` (U5).
///
/// Each submit reports one closed outcome: proved-not-sent, proved result, partial local work,
/// maybe-sent/uncertain, or Epoch fault.
pub(crate) enum IssueResult<T> {
    /// Backend effect succeeded with optional durable settlement evidence.
    Proved {
        value: T,
        settlement: Option<GuardedReceiptSettlement>,
    },
    /// Proved not sent / local pre-write refusal with zero external mutation or residue (U5).
    ProvedNotSent { cause: String },
    /// Definite pre-dispatch Create/effect failure with actual `StorageEvidence` (Delta 1 D6).
    ProvedPreDispatchFailure {
        cause: String,
        storage_evidence: StorageEvidence,
        outcome_digest: String,
    },
    /// Partial local work (attach/projection) occurred before cancellation/failure prior to Gateway Create (O2).
    PartialWork {
        cause: String,
        cleanup_facts: RetainedCleanupFacts,
        storage_evidence: Option<StorageEvidence>,
        outcome_digest: Option<String>,
    },
    /// Post-dispatch uncertainty (timeout, drop, ambiguous error): receipt stays unsettled -> `PendingRecovery`.
    Uncertain { what: String, inspection: String },
    /// Host containment / helper / gateway fault requiring monotonic Epoch invalidation (O2, I8).
    EpochFault { reason: String },
}

/// Sealed disposition returned by `GuardedMutation::guarded` (Delta 1 / SC4).
///
/// Internal variants are constructed exclusively by `GuardedMutation` so pre-commit closures
/// cannot forge `PendingRecovery` (`Unknown`) without crossing the admission/dispatch boundary.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct MutationDisposition<T> {
    inner: DispositionKind<T>,
}

/// Public read-only classification of a `MutationDisposition<T>`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum DispositionKind<T> {
    /// Refused or cancelled before any backend issue (`residue == None`).
    NoIssue {
        cause: String,
        residue: FailureResidue,
        abort: Option<ExecAbortReason>,
    },
    /// Partial local work occurred before Gateway Create; retained cleanup facts returned (O2).
    PartialWork {
        cause: String,
        cleanup_facts: RetainedCleanupFacts,
        storage_evidence: Option<StorageEvidence>,
    },
    /// Effect completed with proved outcome (either live or replayed from a settled receipt).
    ProvedOutcome {
        value: Option<T>,
        replayed: Option<SettledReceiptEvidence>,
    },
    /// Post-dispatch uncertainty or Stop admitted-but-unissued pending recovery (Delta 1 D6).
    PendingRecovery {
        key: Option<ReceiptKey>,
        what: String,
        inspection: String,
        reason: Option<ExecAbortReason>,
    },
    /// Containment/helper fault requiring Epoch invalidation.
    EpochFault { reason: String },
}

impl<T> MutationDisposition<T> {
    fn no_issue(cause: String, abort: Option<ExecAbortReason>) -> Self {
        Self {
            inner: DispositionKind::NoIssue {
                cause,
                residue: FailureResidue::None,
                abort,
            },
        }
    }

    fn partial_work(
        cause: String,
        cleanup_facts: RetainedCleanupFacts,
        storage_evidence: Option<StorageEvidence>,
    ) -> Self {
        Self {
            inner: DispositionKind::PartialWork {
                cause,
                cleanup_facts,
                storage_evidence,
            },
        }
    }

    fn proved_live(value: T) -> Self {
        Self {
            inner: DispositionKind::ProvedOutcome {
                value: Some(value),
                replayed: None,
            },
        }
    }

    fn proved_replay(evidence: SettledReceiptEvidence) -> Self {
        Self {
            inner: DispositionKind::ProvedOutcome {
                value: None,
                replayed: Some(evidence),
            },
        }
    }

    fn pending_recovery(
        key: Option<ReceiptKey>,
        what: String,
        inspection: String,
        reason: Option<ExecAbortReason>,
    ) -> Self {
        Self {
            inner: DispositionKind::PendingRecovery {
                key,
                what,
                inspection,
                reason,
            },
        }
    }

    fn epoch_fault(reason: String) -> Self {
        Self {
            inner: DispositionKind::EpochFault { reason },
        }
    }

    /// Borrows the sealed disposition classification.
    pub(crate) fn kind(&self) -> &DispositionKind<T> {
        &self.inner
    }

    /// Consumes the wrapper and exposes its classification for settlement mapping.
    pub(crate) fn into_kind(self) -> DispositionKind<T> {
        self.inner
    }
}

enum ActivePermit {
    Settlement(SettlementPermit),
    Recovery(RecoveryPermit),
}

impl ActivePermit {
    fn key(&self) -> &ReceiptKey {
        match self {
            Self::Settlement(p) => p.key(),
            Self::Recovery(p) => p.key(),
        }
    }

    async fn settle<R: ReceiptStoreAccess>(
        self,
        store: &R,
        settlement: GuardedReceiptSettlement,
    ) -> Result<(), String> {
        match self {
            Self::Settlement(permit) => store.write_settled_async(permit, settlement).await,
            Self::Recovery(permit) => store.write_settled_recovered_async(permit, settlement).await,
        }
    }
}

/// Namespace for the single guarded-mutation delivery engine and receipt readback (U5 / U9).
pub(crate) struct GuardedMutation;

impl GuardedMutation {
    /// Reads back durable receipt evidence for `key` (`readback(Key) -> Evidence`).
    pub(crate) fn readback(
        receipts: &SharedReceiptStore,
        key: &ReceiptKey,
    ) -> Result<ReadbackEvidence, String> {
        receipts.readback(key)
    }

    /// Delivery entry for receipt-backed mutations (`Create` or `Stop`, U9).
    ///
    /// Replaces caller-composed `Option<store>/Option<key>`. First admission mints a non-`Clone`
    /// `SettlementPermit` that this delivery point consumes to settle (normal, refused, or late).
    pub(crate) async fn guarded_with_receipt<P, T, V, VFut, I, IFut>(
        ctx: &ExecCtx,
        receipts: &SharedReceiptStore,
        key: ReceiptKey,
        validate: V,
        issue: I,
    ) -> MutationDisposition<T>
    where
        V: FnOnce(&ExecCtx) -> VFut,
        VFut: Future<Output = ValidateDecision<P>>,
        I: FnOnce(&ExecCtx, P) -> IFut,
        IFut: Future<Output = IssueResult<T>>,
    {
        Self::guarded_with_receipt_access(ctx, receipts, key, validate, issue).await
    }

    /// Delivery entry for non-receipt mutations (Image, Volume, Transfer, Provider, Carrier — U5 / U9).
    pub(crate) async fn guarded_without_receipt<P, T, V, VFut, I, IFut>(
        ctx: &ExecCtx,
        validate: V,
        issue: I,
    ) -> MutationDisposition<T>
    where
        V: FnOnce(&ExecCtx) -> VFut,
        VFut: Future<Output = ValidateDecision<P>>,
        I: FnOnce(&ExecCtx, P) -> IFut,
        IFut: Future<Output = IssueResult<T>>,
    {
        let prepared = match validate(ctx).await {
            ValidateDecision::Proceed(p) => p,
            ValidateDecision::Refused { cause } => return MutationDisposition::no_issue(cause, None),
            ValidateDecision::PartialWork {
                cause,
                cleanup_facts,
                storage_evidence,
            } => {
                return MutationDisposition::partial_work(cause, cleanup_facts, storage_evidence);
            }
        };
        if let Err(reason) = ctx.check() {
            return MutationDisposition::no_issue(reason.to_string(), Some(reason));
        }
        let result = issue(ctx, prepared).await;
        Self::finish_without_receipt(ctx, result)
    }

    async fn guarded_with_receipt_access<R, P, T, V, VFut, I, IFut>(
        ctx: &ExecCtx,
        store: &R,
        key: ReceiptKey,
        validate: V,
        issue: I,
    ) -> MutationDisposition<T>
    where
        R: ReceiptStoreAccess,
        V: FnOnce(&ExecCtx) -> VFut,
        VFut: Future<Output = ValidateDecision<P>>,
        I: FnOnce(&ExecCtx, P) -> IFut,
        IFut: Future<Output = IssueResult<T>>,
    {
        let prepared = match validate(ctx).await {
            ValidateDecision::Proceed(p) => p,
            ValidateDecision::Refused { cause } => return MutationDisposition::no_issue(cause, None),
            ValidateDecision::PartialWork {
                cause,
                cleanup_facts,
                storage_evidence,
            } => {
                return MutationDisposition::partial_work(cause, cleanup_facts, storage_evidence);
            }
        };

        let permit = match store.write_admitted_async(ctx, &key).await {
            Ok(Err(reason)) => {
                return MutationDisposition::no_issue(reason.to_string(), Some(reason));
            }
            Ok(Ok(GuardedReceiptAdmission::First(permit))) => permit,
            Ok(Ok(GuardedReceiptAdmission::PendingInFlight)) => {
                return MutationDisposition::pending_recovery(
                    Some(key),
                    "receipt_already_pending".to_owned(),
                    "original_key_recovery_required".to_owned(),
                    ctx.check().err(),
                );
            }
            Ok(Ok(GuardedReceiptAdmission::Replay(evidence))) => {
                return Self::map_replay(evidence);
            }
            Err(err) => {
                return Self::handle_admit_error(store, &key, err, ctx.check().err());
            }
        };

        if let Err(reason) = ctx.check() {
            return Self::handle_post_admit_pre_issue_abort_async(store, permit, reason).await;
        }

        let result = issue(ctx, prepared).await;
        Self::finish_with_permit_async(ctx, store, ActivePermit::Settlement(permit), result).await
    }

    /// Pending-receipt recovery using a writer-granted `RecoveryPermit` (U9).
    ///
    /// Re-verifies the original disk record on the writer (including quarantined keys) and
    /// issues a limited `RecoveryPermit` only when the record is `PendingAdmitted`.
    pub(crate) async fn recover_pending_async<T, I, IFut>(
        ctx: &ExecCtx,
        receipts: &SharedReceiptStore,
        key: ReceiptKey,
        recover_issue: I,
    ) -> MutationDisposition<T>
    where
        I: FnOnce(&ExecCtx) -> IFut,
        IFut: Future<Output = IssueResult<T>>,
    {
        Self::recover_pending_access(ctx, receipts, key, recover_issue).await
    }

    async fn recover_pending_access<R, T, I, IFut>(
        ctx: &ExecCtx,
        receipts: &R,
        key: ReceiptKey,
        recover_issue: I,
    ) -> MutationDisposition<T>
    where
        R: ReceiptStoreAccess,
        I: FnOnce(&ExecCtx) -> IFut,
        IFut: Future<Output = IssueResult<T>>,
    {
        if let Err(reason) = ctx.check() {
            return MutationDisposition::no_issue(reason.to_string(), Some(reason));
        }
        match receipts.readback(&key) {
            Ok(ReadbackEvidence::Settled(evidence)) => return Self::map_replay(evidence),
            Ok(ReadbackEvidence::Absent) => {
                return MutationDisposition::no_issue(
                    "no pending receipt to recover".to_owned(),
                    None,
                );
            }
            Ok(ReadbackEvidence::PendingAdmitted) => {}
            Err(err) => {
                // U9: quarantined/corrupt record is re-verified from original disk record on recovery.
                if !err.contains("quarantined") && !err.contains("corrupt") {
                    return MutationDisposition::pending_recovery(
                        Some(key),
                        format!("receipt_readback_failed: {err}"),
                        "original_key_recovery_required".to_owned(),
                        ctx.check().err(),
                    );
                }
            }
        }
        let recovery_permit = match receipts.acquire_recovery_permit_async(ctx, &key).await {
            Ok(Ok(permit)) => permit,
            Ok(Err(reason)) => {
                return MutationDisposition::pending_recovery(
                    Some(key),
                    "pending_receipt_recovery_aborted_before_issue".to_owned(),
                    "original_key_recovery_required".to_owned(),
                    Some(reason),
                );
            }
            Err(err) => {
                if let Ok(ReadbackEvidence::Settled(evidence)) = receipts.readback(&key) {
                    return Self::map_replay(evidence);
                }
                if let Ok(ReadbackEvidence::Absent) = receipts.readback(&key) {
                    return MutationDisposition::no_issue(
                        "no pending receipt to recover".to_owned(),
                        None,
                    );
                }
                return MutationDisposition::pending_recovery(
                    Some(key),
                    format!("receipt_recovery_permit_failed: {err}"),
                    "original_key_recovery_required".to_owned(),
                    ctx.check().err(),
                );
            }
        };
        if let Err(reason) = ctx.check() {
            return MutationDisposition::pending_recovery(
                Some(key),
                "pending_receipt_recovery_aborted_before_issue".to_owned(),
                "original_key_recovery_required".to_owned(),
                Some(reason),
            );
        }
        let result = recover_issue(ctx).await;
        Self::finish_with_permit_async(ctx, receipts, ActivePermit::Recovery(recovery_permit), result)
            .await
    }

    fn finish_without_receipt<T>(ctx: &ExecCtx, result: IssueResult<T>) -> MutationDisposition<T> {
        match result {
            IssueResult::Proved { value, .. } => MutationDisposition::proved_live(value),
            IssueResult::ProvedNotSent { cause }
            | IssueResult::ProvedPreDispatchFailure { cause, .. } => {
                MutationDisposition::no_issue(cause, None)
            }
            IssueResult::PartialWork {
                cause,
                cleanup_facts,
                storage_evidence,
                ..
            } => MutationDisposition::partial_work(cause, cleanup_facts, storage_evidence),
            IssueResult::Uncertain { what, inspection } => {
                MutationDisposition::pending_recovery(None, what, inspection, ctx.check().err())
            }
            IssueResult::EpochFault { reason } => MutationDisposition::epoch_fault(reason),
        }
    }

    fn map_replay<T>(evidence: SettledReceiptEvidence) -> MutationDisposition<T> {
        match evidence {
            SettledReceiptEvidence::Create(CreateOutcome::EffectFailed {
                storage_evidence, ..
            }) => MutationDisposition::no_issue(
                format!("replayed pre-dispatch create failure ({storage_evidence:?})"),
                None,
            ),
            other => MutationDisposition::proved_replay(other),
        }
    }

    fn handle_admit_error<R: ReceiptStoreAccess, T>(
        store: &R,
        key: &ReceiptKey,
        err: String,
        abort: Option<ExecAbortReason>,
    ) -> MutationDisposition<T> {
        match store.readback(key) {
            Ok(ReadbackEvidence::Absent) => MutationDisposition::no_issue(
                format!("receipt admission failed before dispatch: {err}"),
                None,
            ),
            Ok(ReadbackEvidence::Settled(evidence)) => Self::map_replay(evidence),
            Ok(ReadbackEvidence::PendingAdmitted) => MutationDisposition::pending_recovery(
                Some(key.clone()),
                format!("receipt_admission_committed_reply_lost: {err}"),
                "original_key_recovery_required".to_owned(),
                abort,
            ),
            Err(readback_err) => {
                if err.contains("key invalid")
                    || err.contains("key mismatch")
                    || err.contains("identity invalid")
                    || readback_err.contains("retired in current epoch")
                    || readback_err.contains("key invalid")
                    || readback_err.contains("key mismatch")
                {
                    MutationDisposition::no_issue(
                        format!("receipt admission failed before dispatch: {err}"),
                        None,
                    )
                } else {
                    MutationDisposition::pending_recovery(
                        Some(key.clone()),
                        format!("receipt_admission_unproved: {err}"),
                        "original_key_recovery_required".to_owned(),
                        abort,
                    )
                }
            }
        }
    }

    async fn handle_post_admit_pre_issue_abort_async<R: ReceiptStoreAccess, T>(
        store: &R,
        permit: SettlementPermit,
        reason: ExecAbortReason,
    ) -> MutationDisposition<T> {
        let key = permit.key().clone();
        match &key {
            ReceiptKey::Create { request_id, .. } => {
                let digest = match super::receipt_store::outcome_digest(&serde_json::json!({
                    "kind": "aborted_before_dispatch",
                    "reason": reason.to_string(),
                    "requestId": request_id,
                    "storageEvidence": "not_touched",
                })) {
                    Ok(digest) => digest,
                    Err(err) => {
                        return MutationDisposition::pending_recovery(
                            Some(key),
                            format!("aborted_before_dispatch_digest_failed: {err}"),
                            "original_key_recovery_required".to_owned(),
                            Some(reason),
                        );
                    }
                };
                match store
                    .write_settled_async(
                        permit,
                        GuardedReceiptSettlement::CreatePreDispatchFailed {
                            storage_evidence: StorageEvidence::NotTouched,
                            outcome_digest: digest,
                        },
                    )
                    .await
                {
                    Ok(()) => MutationDisposition::no_issue(reason.to_string(), Some(reason)),
                    Err(err) => MutationDisposition::pending_recovery(
                        Some(key),
                        format!("aborted_before_dispatch_settle_failed: {err}"),
                        "original_key_recovery_required".to_owned(),
                        Some(reason),
                    ),
                }
            }
            ReceiptKey::Stop { .. } => MutationDisposition::pending_recovery(
                Some(key),
                "stop_admitted_before_issue_aborted".to_owned(),
                "original_key_recovery_required".to_owned(),
                Some(reason),
            ),
        }
    }

    async fn finish_with_permit_async<R: ReceiptStoreAccess, T>(
        ctx: &ExecCtx,
        store: &R,
        permit: ActivePermit,
        result: IssueResult<T>,
    ) -> MutationDisposition<T> {
        let key = permit.key().clone();
        match result {
            IssueResult::Proved { value, settlement } => {
                let Some(payload) = settlement else {
                    return MutationDisposition::pending_recovery(
                        Some(key),
                        "post_issue_missing_receipt_settlement".to_owned(),
                        "original_key_recovery_required".to_owned(),
                        ctx.check().err(),
                    );
                };
                if let Err(err) = permit.settle(store, payload).await {
                    return MutationDisposition::pending_recovery(
                        Some(key),
                        format!("post_issue_settle_failed: {err}"),
                        "original_key_recovery_required".to_owned(),
                        ctx.check().err(),
                    );
                }
                MutationDisposition::proved_live(value)
            }
            IssueResult::ProvedNotSent { cause } => match &key {
                ReceiptKey::Create { request_id, .. } => {
                    let digest = match super::receipt_store::outcome_digest(&serde_json::json!({
                        "kind": "proved_not_sent",
                        "cause": cause,
                        "requestId": request_id,
                        "storageEvidence": "not_touched",
                    })) {
                        Ok(d) => d,
                        Err(err) => {
                            return MutationDisposition::pending_recovery(
                                Some(key),
                                format!("proved_not_sent_digest_failed: {err}"),
                                "original_key_recovery_required".to_owned(),
                                ctx.check().err(),
                            );
                        }
                    };
                    if let Err(err) = permit
                        .settle(
                            store,
                            GuardedReceiptSettlement::CreatePreDispatchFailed {
                                storage_evidence: StorageEvidence::NotTouched,
                                outcome_digest: digest,
                            },
                        )
                        .await
                    {
                        return MutationDisposition::pending_recovery(
                            Some(key),
                            format!("proved_not_sent_settle_failed: {err}"),
                            "original_key_recovery_required".to_owned(),
                            ctx.check().err(),
                        );
                    }
                    MutationDisposition::no_issue(cause, None)
                }
                ReceiptKey::Stop { .. } => MutationDisposition::pending_recovery(
                    Some(key),
                    cause,
                    "original_key_recovery_required".to_owned(),
                    ctx.check().err(),
                ),
            },
            IssueResult::ProvedPreDispatchFailure {
                cause,
                storage_evidence,
                outcome_digest,
            } => match &key {
                ReceiptKey::Create { .. } => {
                    if let Err(err) = permit
                        .settle(
                            store,
                            GuardedReceiptSettlement::CreatePreDispatchFailed {
                                storage_evidence,
                                outcome_digest,
                            },
                        )
                        .await
                    {
                        return MutationDisposition::pending_recovery(
                            Some(key),
                            format!("pre_dispatch_failure_settle_failed: {err}"),
                            "original_key_recovery_required".to_owned(),
                            ctx.check().err(),
                        );
                    }
                    MutationDisposition::no_issue(cause, None)
                }
                ReceiptKey::Stop { .. } => MutationDisposition::pending_recovery(
                    Some(key),
                    cause,
                    "original_key_recovery_required".to_owned(),
                    ctx.check().err(),
                ),
            },
            IssueResult::PartialWork {
                cause,
                cleanup_facts,
                storage_evidence,
                outcome_digest,
            } => {
                if matches!(&key, ReceiptKey::Create { .. })
                    && let (Some(ev), Some(digest)) = (storage_evidence, outcome_digest)
                    && let Err(err) = permit
                        .settle(
                            store,
                            GuardedReceiptSettlement::CreatePreDispatchFailed {
                                storage_evidence: ev,
                                outcome_digest: digest,
                            },
                        )
                        .await
                {
                    return MutationDisposition::pending_recovery(
                        Some(key),
                        format!("partial_work_settle_failed: {err}"),
                        "original_key_recovery_required".to_owned(),
                        ctx.check().err(),
                    );
                }
                MutationDisposition::partial_work(cause, cleanup_facts, storage_evidence)
            }
            IssueResult::Uncertain { what, inspection } => MutationDisposition::pending_recovery(
                Some(key),
                what,
                inspection,
                ctx.check().err(),
            ),
            IssueResult::EpochFault { reason } => MutationDisposition::epoch_fault(reason),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::exec_ctx::{AttemptCancelHandle, Clock, EpochCancelToken, ManualClock, OwnerBudget};
    use super::super::host_control::AttemptId;
    use std::collections::BTreeMap;
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct MemReceiptStore {
        entries: Mutex<BTreeMap<String, ReadbackEvidence>>,
        cancel_on_admit: Option<AttemptCancelHandle>,
    }

    impl MemReceiptStore {
        fn key_str(key: &ReceiptKey) -> String {
            match key {
                ReceiptKey::Create { request_id, .. } => format!("create:{request_id}"),
                ReceiptKey::Stop {
                    delete_request_id, ..
                } => format!("stop:{delete_request_id}"),
            }
        }
    }

    impl ReceiptStoreAccess for MemReceiptStore {
        fn write_admitted(&self, key: &ReceiptKey) -> Result<GuardedReceiptAdmission, String> {
            let k = Self::key_str(key);
            let mut guard = self.entries.lock().unwrap();
            if let Some(existing) = guard.get(&k) {
                return Ok(match existing {
                    ReadbackEvidence::PendingAdmitted => GuardedReceiptAdmission::PendingInFlight,
                    ReadbackEvidence::Settled(ev) => GuardedReceiptAdmission::Replay(ev.clone()),
                    ReadbackEvidence::Absent => GuardedReceiptAdmission::First,
                });
            }
            guard.insert(k, ReadbackEvidence::PendingAdmitted);
            drop(guard);
            if let Some(cancel) = &self.cancel_on_admit {
                cancel.cancel();
            }
            Ok(GuardedReceiptAdmission::First)
        }

        fn write_settled(
            &self,
            key: &ReceiptKey,
            settlement: GuardedReceiptSettlement,
        ) -> Result<(), String> {
            let k = Self::key_str(key);
            let mut guard = self.entries.lock().unwrap();
            let ev = match settlement {
                GuardedReceiptSettlement::CreateCreated { outcome_digest } => {
                    SettledReceiptEvidence::Create(CreateOutcome::Created { outcome_digest })
                }
                GuardedReceiptSettlement::CreatePreDispatchFailed {
                    storage_evidence,
                    outcome_digest,
                } => SettledReceiptEvidence::Create(CreateOutcome::EffectFailed {
                    storage_evidence,
                    outcome_digest,
                }),
                GuardedReceiptSettlement::StopDeleted {
                    storage_ref,
                    scope_digest,
                    attachment_generation,
                    outcome_digest,
                } => SettledReceiptEvidence::StopDeleted {
                    storage_ref,
                    scope_digest,
                    attachment_generation,
                    outcome_digest,
                },
            };
            guard.insert(k, ReadbackEvidence::Settled(ev));
            Ok(())
        }

        fn readback(&self, key: &ReceiptKey) -> Result<ReadbackEvidence, String> {
            let guard = self.entries.lock().unwrap();
            Ok(guard
                .get(&Self::key_str(key))
                .cloned()
                .unwrap_or(ReadbackEvidence::Absent))
        }
    }

    fn make_ctx() -> (ExecCtx, AttemptCancelHandle) {
        let clock = Arc::new(ManualClock::new(0));
        let cancel = AttemptCancelHandle::new();
        let epoch = EpochCancelToken::new();
        let ctx = ExecCtx::bind(
            AttemptId::for_test(1),
            OwnerBudget::new(10_000, None, None),
            clock.now(),
            clock,
            cancel.clone(),
            epoch,
        );
        (ctx, cancel)
    }

    #[test]
    fn pre_commit_refusal_and_pre_admit_cancel_write_zero_receipts() {
        let store = MemReceiptStore::default();
        let key = ReceiptKey::Create {
            request_id: "req-1".to_owned(),
            attempt_id: "att-1".to_owned(),
            sandbox_id: "sbx-1".to_owned(),
            storage_ref: "vol-1".to_owned(),
            attachment_generation: 1,
        };
        let (ctx, cancel) = make_ctx();

        // Validation refusal -> NoIssue, zero receipt written.
        let disp: MutationDisposition<()> = GuardedMutation::guarded(
            &ctx,
            Some(&store),
            Some(key.clone()),
            |_| ValidateDecision::Refused {
                cause: "invalid_intent".to_owned(),
            },
            |_, _: ()| panic!("issue must not run"),
        );
        assert!(matches!(
            disp.kind(),
            DispositionKind::NoIssue {
                residue: FailureResidue::None,
                ..
            }
        ));
        assert_eq!(
            GuardedMutation::readback(&store, &key).unwrap(),
            ReadbackEvidence::Absent
        );

        // Cancelled before admission -> NoIssue, zero receipt written (W6).
        cancel.cancel();
        let disp2: MutationDisposition<()> = GuardedMutation::guarded(
            &ctx,
            Some(&store),
            Some(key.clone()),
            |_| ValidateDecision::Proceed(()),
            |_, _| panic!("issue must not run"),
        );
        assert!(matches!(
            disp2.kind(),
            DispositionKind::NoIssue {
                abort: Some(ExecAbortReason::Cancelled),
                ..
            }
        ));
        assert_eq!(
            GuardedMutation::readback(&store, &key).unwrap(),
            ReadbackEvidence::Absent
        );
    }

    #[test]
    fn post_admit_pre_issue_cancel_settles_create_but_keeps_stop_pending() {
        // 1. Create cancelled during admission sync -> settled as NotTouched, issue never called.
        let (ctx_c, cancel_c) = make_ctx();
        let store_c = MemReceiptStore {
            entries: Mutex::new(BTreeMap::new()),
            cancel_on_admit: Some(cancel_c),
        };
        let create_key = ReceiptKey::Create {
            request_id: "req-create".to_owned(),
            attempt_id: "att-2".to_owned(),
            sandbox_id: "sbx-2".to_owned(),
            storage_ref: "vol-2".to_owned(),
            attachment_generation: 1,
        };
        let disp_c: MutationDisposition<()> = GuardedMutation::guarded(
            &ctx_c,
            Some(&store_c),
            Some(create_key.clone()),
            |_| ValidateDecision::Proceed(()),
            |_, _| panic!("create issue must not run after post-admit cancel"),
        );
        assert!(matches!(
            disp_c.kind(),
            DispositionKind::NoIssue {
                abort: Some(ExecAbortReason::Cancelled),
                ..
            }
        ));
        assert!(matches!(
            GuardedMutation::readback(&store_c, &create_key).unwrap(),
            ReadbackEvidence::Settled(SettledReceiptEvidence::Create(
                CreateOutcome::EffectFailed {
                    storage_evidence: StorageEvidence::NotTouched,
                    ..
                }
            ))
        ));

        // 2. Stop cancelled during admission sync -> STAYS PENDING (Delta 1 D6), replay never reads as proved!
        let (ctx_s, cancel_s) = make_ctx();
        let store_s = MemReceiptStore {
            entries: Mutex::new(BTreeMap::new()),
            cancel_on_admit: Some(cancel_s),
        };
        let stop_key = ReceiptKey::Stop {
            delete_request_id: "req-stop".to_owned(),
            sandbox_id: "sbx-2".to_owned(),
            incarnation_id: "inc-2".to_owned(),
        };
        let disp_s: MutationDisposition<()> = GuardedMutation::guarded(
            &ctx_s,
            Some(&store_s),
            Some(stop_key.clone()),
            |_| ValidateDecision::Proceed(()),
            |_, _| panic!("stop issue must not run after post-admit cancel"),
        );
        assert!(matches!(
            disp_s.kind(),
            DispositionKind::PendingRecovery { .. }
        ));
        assert_eq!(
            GuardedMutation::readback(&store_s, &stop_key).unwrap(),
            ReadbackEvidence::PendingAdmitted
        );

        // Replay of the pending Stop receipt MUST NOT read as ProvedOutcome.
        let (ctx_replay, _) = make_ctx();
        let disp_replay: MutationDisposition<()> = GuardedMutation::guarded(
            &ctx_replay,
            Some(&store_s),
            Some(stop_key),
            |_| ValidateDecision::Proceed(()),
            |_, _| panic!("pending stop replay must not re-issue blindly"),
        );
        assert!(matches!(
            disp_replay.kind(),
            DispositionKind::PendingRecovery { .. }
        ));
    }

    #[test]
    fn admitted_receipt_without_settlement_returns_pending_recovery() {
        let store = MemReceiptStore::default();
        let key = ReceiptKey::Create {
            request_id: "a".repeat(64),
            attempt_id: "att-missing-settle".to_owned(),
            sandbox_id: "sbxi_019af584-1234-7abc-8123-456789abcdef".to_owned(),
            storage_ref: "vol-1".to_owned(),
            attachment_generation: 1,
        };
        let (ctx, _) = make_ctx();
        let disp: MutationDisposition<&'static str> = GuardedMutation::guarded(
            &ctx,
            Some(&store),
            Some(key.clone()),
            |_| ValidateDecision::Proceed(()),
            |_, _| IssueResult::Proved {
                value: "ok",
                settlement: None,
            },
        );
        assert!(
            matches!(disp.kind(), DispositionKind::PendingRecovery { .. }),
            "an admitted receipt without settlement must not report ProvedOutcome: {:?}",
            disp.kind()
        );
        assert_eq!(
            GuardedMutation::readback(&store, &key).unwrap(),
            ReadbackEvidence::PendingAdmitted
        );
    }

    #[test]
    fn post_admit_pre_issue_create_abort_uses_canonical_sha256_digest() {
        let (ctx, cancel) = make_ctx();
        let store = MemReceiptStore {
            entries: Mutex::new(BTreeMap::new()),
            cancel_on_admit: Some(cancel),
        };
        let req_id = "b".repeat(64);
        let key = ReceiptKey::Create {
            request_id: req_id.clone(),
            attempt_id: "att-digest".to_owned(),
            sandbox_id: "sbxi_019af584-1234-7abc-8123-456789abcdef".to_owned(),
            storage_ref: "vol-2".to_owned(),
            attachment_generation: 1,
        };
        let _: MutationDisposition<()> = GuardedMutation::guarded(
            &ctx,
            Some(&store),
            Some(key.clone()),
            |_| ValidateDecision::Proceed(()),
            |_, _| panic!("issue must not run"),
        );
        let expected = super::super::receipt_store::outcome_digest(&serde_json::json!({
            "kind": "aborted_before_dispatch",
            "reason": ExecAbortReason::Cancelled.to_string(),
            "requestId": req_id,
            "storageEvidence": "not_touched",
        }))
        .unwrap();
        match GuardedMutation::readback(&store, &key).unwrap() {
            ReadbackEvidence::Settled(SettledReceiptEvidence::Create(
                CreateOutcome::EffectFailed {
                    storage_evidence: StorageEvidence::NotTouched,
                    outcome_digest,
                },
            )) => assert_eq!(outcome_digest, expected),
            other => panic!("unexpected readback evidence: {other:?}"),
        }
    }

    #[test]
    fn stop_pre_dispatch_failure_after_admit_stays_pending_recovery() {
        let store = MemReceiptStore::default();
        let key = ReceiptKey::Stop {
            delete_request_id: "c".repeat(64),
            sandbox_id: "sbxi_019af584-1234-7abc-8123-456789abcdef".to_owned(),
            incarnation_id: "sbxi_019af584-1234-7abc-8123-456789abcdef".to_owned(),
        };
        let (ctx, _) = make_ctx();
        let disp: MutationDisposition<()> = GuardedMutation::guarded(
            &ctx,
            Some(&store),
            Some(key.clone()),
            |_| ValidateDecision::Proceed(()),
            |_, _| IssueResult::ProvedPreDispatchFailure {
                cause: "stop_aborted_before_delete".to_owned(),
                storage_evidence: StorageEvidence::NotTouched,
                outcome_digest: format!("sha256:{}", "d".repeat(64)),
            },
        );
        assert!(
            matches!(disp.kind(), DispositionKind::PendingRecovery { .. }),
            "Stop admitted before delete must stay PendingRecovery: {:?}",
            disp.kind()
        );
        assert_eq!(
            GuardedMutation::readback(&store, &key).unwrap(),
            ReadbackEvidence::PendingAdmitted
        );
    }

    const TEST_EPOCH: &str = "hepoch_019af584-0000-7abc-8123-456789abcdef";
    const TEST_SANDBOX_ID: &str = "sbxi_019af584-1234-7abc-8123-456789abcdef";

    struct RealStoreFixture {
        root: std::path::PathBuf,
    }

    impl RealStoreFixture {
        fn new(tag: &str) -> Self {
            static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
            let root = std::env::temp_dir().join(format!(
                "nanohost-gm-real-{tag}-{}-{}",
                std::process::id(),
                SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            ));
            std::fs::create_dir_all(&root).unwrap();
            Self { root }
        }

        fn open(&self) -> super::super::receipt_store::SharedReceiptStore {
            let store = super::super::receipt_store::ReceiptStore::open(
                &self.root.join("receipts"),
                &self.root.join("volumes"),
                &self.root.join("fence"),
                &crate::credential_slots::CredentialSelectionContext {
                    identity_id: "identity".to_owned(),
                    deployment_id: "deployment".to_owned(),
                },
                TEST_EPOCH,
            )
            .unwrap();
            super::super::receipt_store::SharedReceiptStore::new(store)
        }
    }

    impl Drop for RealStoreFixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    struct AbortOnAdmitStore {
        inner: super::super::receipt_store::SharedReceiptStore,
        on_admit: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    }

    impl ReceiptStoreAccess for AbortOnAdmitStore {
        fn write_admitted(&self, key: &ReceiptKey) -> Result<GuardedReceiptAdmission, String> {
            let res = self.inner.write_admitted(key);
            if matches!(res, Ok(GuardedReceiptAdmission::First))
                && let Some(hook) = self.on_admit.lock().unwrap().take()
            {
                hook();
            }
            res
        }

        fn write_settled(
            &self,
            key: &ReceiptKey,
            settlement: GuardedReceiptSettlement,
        ) -> Result<(), String> {
            self.inner.write_settled(key, settlement)
        }

        fn readback(&self, key: &ReceiptKey) -> Result<ReadbackEvidence, String> {
            self.inner.readback(key)
        }
    }

    #[test]
    fn real_receipt_store_create_admit_issue_settle_and_replay() {
        let fixture = RealStoreFixture::new("create-replay");
        let store = fixture.open();
        let key = ReceiptKey::Create {
            request_id: "1".repeat(64),
            attempt_id: "lease-1".to_owned(),
            sandbox_id: TEST_SANDBOX_ID.to_owned(),
            storage_ref: "vol-1".to_owned(),
            attachment_generation: 1,
        };
        assert_eq!(
            GuardedMutation::readback(&store, &key).unwrap(),
            ReadbackEvidence::Absent
        );
        let (ctx, _) = make_ctx();
        let digest = format!("sha256:{}", "a".repeat(64));
        let disp = GuardedMutation::guarded(
            &ctx,
            Some(&store),
            Some(key.clone()),
            |_| ValidateDecision::Proceed("prepared"),
            |_, prepared| {
                assert_eq!(prepared, "prepared");
                // Prove store mutex is NOT held across issue by reading back pending admission.
                assert_eq!(
                    GuardedMutation::readback(&store, &key).unwrap(),
                    ReadbackEvidence::PendingAdmitted
                );
                IssueResult::Proved {
                    value: 42u32,
                    settlement: Some(GuardedReceiptSettlement::CreateCreated {
                        outcome_digest: digest.clone(),
                    }),
                }
            },
        );
        assert_eq!(
            disp.kind(),
            &DispositionKind::ProvedOutcome {
                value: Some(42u32),
                replayed: None,
            }
        );
        assert_eq!(
            GuardedMutation::readback(&store, &key).unwrap(),
            ReadbackEvidence::Settled(SettledReceiptEvidence::Create(CreateOutcome::Created {
                outcome_digest: digest.clone(),
            }))
        );

        // Replay hits settled receipt without re-invoking issue.
        let replay: MutationDisposition<u32> = GuardedMutation::guarded(
            &ctx,
            Some(&store),
            Some(key.clone()),
            |_| ValidateDecision::Proceed(()),
            |_, _| panic!("replayed create must not re-issue"),
        );
        assert_eq!(
            replay.kind(),
            &DispositionKind::ProvedOutcome {
                value: None,
                replayed: Some(SettledReceiptEvidence::Create(CreateOutcome::Created {
                    outcome_digest: digest.clone(),
                })),
            }
        );

        // Durability across reopen on disk.
        drop(store);
        let reopened = fixture.open();
        assert_eq!(
            GuardedMutation::readback(&reopened, &key).unwrap(),
            ReadbackEvidence::Settled(SettledReceiptEvidence::Create(CreateOutcome::Created {
                outcome_digest: digest,
            }))
        );
    }

    #[test]
    fn real_receipt_store_create_pre_and_post_admit_aborts_and_pre_dispatch_storage_evidence() {
        let fixture = RealStoreFixture::new("create-abort");
        let store = fixture.open();

        // 1. Pre-admit deadline expiry writes zero receipts.
        let clock = Arc::new(ManualClock::new(0));
        let ctx_expired = ExecCtx::bind(
            AttemptId::for_test(10),
            OwnerBudget::new(100, None, None),
            clock.now(),
            Arc::clone(&clock) as Arc<dyn Clock>,
            AttemptCancelHandle::new(),
            EpochCancelToken::new(),
        );
        clock.advance_ms(100);
        let key_zero = ReceiptKey::Create {
            request_id: "2".repeat(64),
            attempt_id: "lease-2".to_owned(),
            sandbox_id: TEST_SANDBOX_ID.to_owned(),
            storage_ref: "vol-2".to_owned(),
            attachment_generation: 1,
        };
        let disp_zero: MutationDisposition<()> = GuardedMutation::guarded(
            &ctx_expired,
            Some(&store),
            Some(key_zero.clone()),
            |_| ValidateDecision::Proceed(()),
            |_, _| panic!("must not issue when deadline expired before admit"),
        );
        assert!(matches!(
            disp_zero.kind(),
            DispositionKind::NoIssue {
                abort: Some(ExecAbortReason::DeadlineExceeded),
                ..
            }
        ));
        assert_eq!(
            GuardedMutation::readback(&store, &key_zero).unwrap(),
            ReadbackEvidence::Absent
        );

        // 2. Post-admit / pre-issue cancel settles real on-disk Create receipt as NotTouched.
        let (ctx_c, cancel_c) = make_ctx();
        let aborting_store = AbortOnAdmitStore {
            inner: store.clone(),
            on_admit: Mutex::new(Some(Box::new(move || cancel_c.cancel()))),
        };
        let key_post = ReceiptKey::Create {
            request_id: "3".repeat(64),
            attempt_id: "lease-3".to_owned(),
            sandbox_id: TEST_SANDBOX_ID.to_owned(),
            storage_ref: "vol-3".to_owned(),
            attachment_generation: 1,
        };
        let disp_post: MutationDisposition<()> = GuardedMutation::guarded(
            &ctx_c,
            Some(&aborting_store),
            Some(key_post.clone()),
            |_| ValidateDecision::Proceed(()),
            |_, _| panic!("must not issue after post-admit cancel"),
        );
        assert!(matches!(
            disp_post.kind(),
            DispositionKind::NoIssue {
                abort: Some(ExecAbortReason::Cancelled),
                ..
            }
        ));
        assert!(matches!(
            GuardedMutation::readback(&store, &key_post).unwrap(),
            ReadbackEvidence::Settled(SettledReceiptEvidence::Create(
                CreateOutcome::EffectFailed {
                    storage_evidence: StorageEvidence::NotTouched,
                    ..
                }
            ))
        ));

        // 3. Proved pre-dispatch Create failure settles with actual StorageEvidence::DetachedAvailable.
        let (ctx_pd, _) = make_ctx();
        let key_pd = ReceiptKey::Create {
            request_id: "4".repeat(64),
            attempt_id: "lease-4".to_owned(),
            sandbox_id: TEST_SANDBOX_ID.to_owned(),
            storage_ref: "vol-4".to_owned(),
            attachment_generation: 2,
        };
        let pd_digest = format!("sha256:{}", "e".repeat(64));
        let disp_pd: MutationDisposition<()> = GuardedMutation::guarded(
            &ctx_pd,
            Some(&store),
            Some(key_pd.clone()),
            |_| ValidateDecision::Proceed(()),
            |_, _| IssueResult::ProvedPreDispatchFailure {
                cause: "storage_detached".to_owned(),
                storage_evidence: StorageEvidence::DetachedAvailable,
                outcome_digest: pd_digest.clone(),
            },
        );
        assert!(matches!(disp_pd.kind(), DispositionKind::NoIssue { .. }));
        assert_eq!(
            GuardedMutation::readback(&store, &key_pd).unwrap(),
            ReadbackEvidence::Settled(SettledReceiptEvidence::Create(
                CreateOutcome::EffectFailed {
                    storage_evidence: StorageEvidence::DetachedAvailable,
                    outcome_digest: pd_digest,
                }
            ))
        );
    }

    #[test]
    fn real_receipt_store_stop_expired_before_delete_stays_pending_and_recoverable_by_original_key() {
        let fixture = RealStoreFixture::new("stop-pending-recover");
        let store = fixture.open();
        let clock = Arc::new(ManualClock::new(0));
        let clock_for_hook = Arc::clone(&clock);
        let ctx_expire = ExecCtx::bind(
            AttemptId::for_test(20),
            OwnerBudget::new(500, None, None),
            clock.now(),
            Arc::clone(&clock) as Arc<dyn Clock>,
            AttemptCancelHandle::new(),
            EpochCancelToken::new(),
        );
        let aborting_store = AbortOnAdmitStore {
            inner: store.clone(),
            on_admit: Mutex::new(Some(Box::new(move || clock_for_hook.advance_ms(500)))),
        };
        let stop_key = ReceiptKey::Stop {
            delete_request_id: "5".repeat(64),
            sandbox_id: TEST_SANDBOX_ID.to_owned(),
            incarnation_id: TEST_SANDBOX_ID.to_owned(),
        };

        // 1. Stop expires after admission and before delete is issued -> stays pending on disk.
        let disp_exp: MutationDisposition<&'static str> = GuardedMutation::guarded(
            &ctx_expire,
            Some(&aborting_store),
            Some(stop_key.clone()),
            |_| ValidateDecision::Proceed(()),
            |_, _| panic!("expired stop must not issue delete"),
        );
        assert!(matches!(
            disp_exp.kind(),
            DispositionKind::PendingRecovery {
                key: Some(k),
                reason: Some(ExecAbortReason::DeadlineExceeded),
                ..
            } if k == &stop_key
        ));
        assert_eq!(
            GuardedMutation::readback(&store, &stop_key).unwrap(),
            ReadbackEvidence::PendingAdmitted
        );

        // 2. Reopen store from disk: still PendingAdmitted, and blind guarded() NEVER reads it as proved!
        drop(aborting_store);
        drop(store);
        let reopened = fixture.open();
        assert_eq!(
            GuardedMutation::readback(&reopened, &stop_key).unwrap(),
            ReadbackEvidence::PendingAdmitted
        );
        let (ctx_fresh, _) = make_ctx();
        let blind_replay: MutationDisposition<&'static str> = GuardedMutation::guarded(
            &ctx_fresh,
            Some(&reopened),
            Some(stop_key.clone()),
            |_| ValidateDecision::Proceed(()),
            |_, _| panic!("blind replay on pending stop must not re-issue"),
        );
        assert!(matches!(
            blind_replay.kind(),
            DispositionKind::PendingRecovery { .. }
        ));

        // 3. Recover by original key -> settles StopDeleted on disk -> subsequent replay returns ProvedOutcome.
        let scope_digest = format!("sha256:{}", "b".repeat(64));
        let stop_digest = format!("sha256:{}", "c".repeat(64));
        let recovered = GuardedMutation::recover_pending(
            &ctx_fresh,
            &reopened,
            stop_key.clone(),
            |_| IssueResult::Proved {
                value: "deleted",
                settlement: Some(GuardedReceiptSettlement::StopDeleted {
                    storage_ref: "vol-stop".to_owned(),
                    scope_digest: scope_digest.clone(),
                    attachment_generation: 3,
                    outcome_digest: stop_digest.clone(),
                }),
            },
        );
        assert_eq!(
            recovered.kind(),
            &DispositionKind::ProvedOutcome {
                value: Some("deleted"),
                replayed: None,
            }
        );
        let expected_settled = SettledReceiptEvidence::StopDeleted {
            storage_ref: "vol-stop".to_owned(),
            scope_digest,
            attachment_generation: 3,
            outcome_digest: stop_digest,
        };
        assert_eq!(
            GuardedMutation::readback(&reopened, &stop_key).unwrap(),
            ReadbackEvidence::Settled(expected_settled.clone())
        );
        let final_replay: MutationDisposition<&'static str> = GuardedMutation::guarded(
            &ctx_fresh,
            Some(&reopened),
            Some(stop_key),
            |_| ValidateDecision::Proceed(()),
            |_, _| panic!("settled stop replay must not re-issue"),
        );
        assert_eq!(
            final_replay.kind(),
            &DispositionKind::ProvedOutcome {
                value: None,
                replayed: Some(expected_settled),
            }
        );
    }

    #[tokio::test]
    async fn real_receipt_store_guarded_async_and_recover_async_never_hold_lock_across_issue() {
        let fixture = RealStoreFixture::new("async-flow");
        let store = fixture.open();
        let (ctx, _) = make_ctx();
        let stop_key = ReceiptKey::Stop {
            delete_request_id: "6".repeat(64),
            sandbox_id: TEST_SANDBOX_ID.to_owned(),
            incarnation_id: TEST_SANDBOX_ID.to_owned(),
        };

        // 1. Async Stop enters Uncertain -> receipt remains PendingAdmitted on disk.
        let store_for_issue = store.clone();
        let key_for_issue = stop_key.clone();
        let disp_uncertain: MutationDisposition<&'static str> = GuardedMutation::guarded_async(
            &ctx,
            Some(&store),
            Some(stop_key.clone()),
            |_| async { ValidateDecision::Proceed(()) },
            move |_, _| {
                let s = store_for_issue;
                let k = key_for_issue;
                async move {
                    tokio::task::yield_now().await;
                    // Re-acquiring store readback inside async issue proves mutex is not held across .await.
                    assert_eq!(
                        GuardedMutation::readback(&s, &k).unwrap(),
                        ReadbackEvidence::PendingAdmitted
                    );
                    IssueResult::Uncertain {
                        what: "gateway_timeout".to_owned(),
                        inspection: "inspect_sandbox".to_owned(),
                    }
                }
            },
        )
        .await;
        assert!(matches!(
            disp_uncertain.kind(),
            DispositionKind::PendingRecovery { .. }
        ));

        // 2. Async recovery settles original Stop key cleanly.
        let digest = format!("sha256:{}", "f".repeat(64));
        let scope = format!("sha256:{}", "9".repeat(64));
        let disp_rec = GuardedMutation::recover_pending_async(
            &ctx,
            &store,
            stop_key.clone(),
            |_| {
                let d = digest.clone();
                let sc = scope.clone();
                async move {
                    tokio::task::yield_now().await;
                    IssueResult::Proved {
                        value: "recovered_async",
                        settlement: Some(GuardedReceiptSettlement::StopDeleted {
                            storage_ref: "vol-async".to_owned(),
                            scope_digest: sc,
                            attachment_generation: 4,
                            outcome_digest: d,
                        }),
                    }
                }
            },
        )
        .await;
        assert_eq!(
            disp_rec.kind(),
            &DispositionKind::ProvedOutcome {
                value: Some("recovered_async"),
                replayed: None,
            }
        );

        // 3. Non-receipted mutation (image/storage/transfer per Delta 1 D6) writes zero receipts.
        let non_receipted: MutationDisposition<&'static str> = GuardedMutation::guarded_async(
            &ctx,
            Option::<&super::super::receipt_store::SharedReceiptStore>::None,
            None,
            |_| async { ValidateDecision::Proceed(7u8) },
            |_, n| async move {
                assert_eq!(n, 7);
                IssueResult::Proved {
                    value: "no_receipt_ok",
                    settlement: None,
                }
            },
        )
        .await;
        assert_eq!(
            non_receipted.kind(),
            &DispositionKind::ProvedOutcome {
                value: Some("no_receipt_ok"),
                replayed: None,
            }
        );
    }

    #[test]
    fn real_receipt_store_key_mismatch_and_retired_key_fail_closed() {
        let fixture = RealStoreFixture::new("mismatch-retired");
        let store = fixture.open();
        let req_id = "7".repeat(64);
        let key = ReceiptKey::Create {
            request_id: req_id.clone(),
            attempt_id: "lease-7".to_owned(),
            sandbox_id: TEST_SANDBOX_ID.to_owned(),
            storage_ref: "vol-7".to_owned(),
            attachment_generation: 1,
        };
        let wrong_key = ReceiptKey::Create {
            request_id: req_id.clone(),
            attempt_id: "lease-7".to_owned(),
            sandbox_id: TEST_SANDBOX_ID.to_owned(),
            storage_ref: "vol-OTHER".to_owned(),
            attachment_generation: 1,
        };
        assert_eq!(
            store.write_admitted(&key).unwrap(),
            GuardedReceiptAdmission::First
        );
        assert!(store.readback(&wrong_key).is_err());
        assert!(store.write_admitted(&wrong_key).is_err());
        store
            .write_settled(
                &key,
                GuardedReceiptSettlement::CreateCreated {
                    outcome_digest: format!("sha256:{}", "a".repeat(64)),
                },
            )
            .unwrap();
        // Second settlement on Create must fail closed.
        assert!(
            store
                .write_settled(
                    &key,
                    GuardedReceiptSettlement::CreateCreated {
                        outcome_digest: format!("sha256:{}", "b".repeat(64)),
                    },
                )
                .is_err()
        );
        // Retired key fails closed on readback and admission.
        store.ack(&req_id).unwrap();
        assert!(store.readback(&key).is_err());
        assert!(store.write_admitted(&key).is_err());
    }
}
