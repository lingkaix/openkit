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

use super::capabilities::RetainedCleanupFacts;
use super::exec_ctx::{ExecAbortReason, ExecCtx};
use super::receipt_store::{
    AdmitReply, CreateOutcome, GuardedReceiptSettlement, ReadbackError, ReadbackEvidence,
    ReceiptKey, RecoveryPermit, RecoveryReply, SettlePermit, SettleReply, SettledReceiptEvidence,
    SettlementPermit, SharedReceiptStore, StorageEvidence,
};
use crate::contract::FailureResidue;

/// Sealed internal interface between `GuardedMutation` and `SharedReceiptStore` (U1 / U9 / R3).
///
/// Not exported outside `exec_core`. Every settlement consumes a non-`Clone` `SettlePermit`
/// (`SettlementPermit` or `RecoveryPermit`) minted exclusively by the receipt writer, and every
/// reply is a closed typed enum (zero string-based error decisions).
pub(super) trait ReceiptStoreAccess: Send + Sync {
    /// Acquires the writer position, checks `ctx.check()` inside the writer before the first
    /// write, and returns a closed typed `AdmitReply`.
    fn write_admitted_async<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        key: &'a ReceiptKey,
    ) -> Pin<Box<dyn Future<Output = AdmitReply> + Send + 'a>>;

    /// Consumes a `SettlePermit` (`SettlementPermit` or `RecoveryPermit`) to atomically record
    /// and fsync settlement on the single unified settlement path.
    fn write_settled_async<'a>(
        &'a self,
        permit: SettlePermit,
        settlement: GuardedReceiptSettlement,
    ) -> Pin<Box<dyn Future<Output = SettleReply> + Send + 'a>>;

    /// Requests a proof-gated `RecoveryPermit` from the writer for a key whose original
    /// responsibility has ended.
    fn acquire_recovery_permit_async<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        key: &'a ReceiptKey,
    ) -> Pin<Box<dyn Future<Output = RecoveryReply> + Send + 'a>>;

    /// Reads back the current durable state of `key` with a closed typed error enum.
    fn readback_typed(&self, key: &ReceiptKey) -> Result<ReadbackEvidence, ReadbackError>;
}

impl<T> IssueResult<T> {
    pub fn proved_create_settled(value: T, outcome_digest: String) -> Self {
        Self::Proved {
            value,
            settlement: Some(GuardedReceiptSettlement::CreateCreated { outcome_digest }),
        }
    }

    pub fn proved_stop_settled(
        value: T,
        storage_ref: String,
        scope_digest: String,
        attachment_generation: u64,
        outcome_digest: String,
    ) -> Self {
        Self::Proved {
            value,
            settlement: Some(GuardedReceiptSettlement::StopDeleted {
                storage_ref,
                scope_digest,
                attachment_generation,
                outcome_digest,
            }),
        }
    }
}

/// Decision returned by the pre-commit validation closure in `GuardedMutation::guarded`.
#[allow(dead_code)]
pub enum ValidateDecision<P> {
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
#[allow(dead_code)]
pub enum IssueResult<T> {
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
pub struct MutationDisposition<T> {
    inner: DispositionKind<T>,
}

/// Public read-only classification of a `MutationDisposition<T>`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DispositionKind<T> {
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
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn kind(&self) -> &DispositionKind<T> {
        &self.inner
    }

    /// Consumes the wrapper and exposes its classification for settlement mapping.
    pub fn into_kind(self) -> DispositionKind<T> {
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
    ) -> SettleReply {
        let permit = match self {
            Self::Settlement(permit) => SettlePermit::Settlement(permit),
            Self::Recovery(permit) => SettlePermit::Recovery(permit),
        };
        store.write_settled_async(permit, settlement).await
    }
}

/// Namespace for the single guarded-mutation delivery engine and receipt readback (U5 / U9).
pub struct GuardedMutation;

impl GuardedMutation {
    /// Reads back durable receipt evidence for `key` (`readback(Key) -> Evidence`).
    pub fn readback(
        receipts: &SharedReceiptStore,
        key: &ReceiptKey,
    ) -> Result<ReadbackEvidence, String> {
        receipts.readback(key)
    }

    /// Delivery entry for receipt-backed mutations (`Create` or `Stop`, U9).
    ///
    /// Replaces caller-composed `Option<store>/Option<key>`. First admission mints a non-`Clone`
    /// `SettlementPermit` that this delivery point consumes to settle (normal, refused, or late).
    pub async fn guarded_with_receipt<P, T, V, VFut, I, IFut>(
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
    pub async fn guarded_without_receipt<P, T, V, VFut, I, IFut>(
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
            ValidateDecision::Refused { cause } => {
                return MutationDisposition::no_issue(cause, None);
            }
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
            ValidateDecision::Refused { cause } => {
                return MutationDisposition::no_issue(cause, None);
            }
            ValidateDecision::PartialWork {
                cause,
                cleanup_facts,
                storage_evidence,
            } => {
                return MutationDisposition::partial_work(cause, cleanup_facts, storage_evidence);
            }
        };

        let permit = match store.write_admitted_async(ctx, &key).await {
            AdmitReply::Aborted(reason) => {
                return MutationDisposition::no_issue(reason.to_string(), Some(reason));
            }
            AdmitReply::First(permit) => permit,
            AdmitReply::PendingInFlight => {
                return MutationDisposition::pending_recovery(
                    Some(key),
                    "receipt_already_pending".to_owned(),
                    "original_key_recovery_required".to_owned(),
                    ctx.check().err(),
                );
            }
            AdmitReply::Replay(evidence) => {
                return Self::map_replay(evidence);
            }
            AdmitReply::RefusedPreDisk(refusal) => {
                return MutationDisposition::no_issue(
                    format!("receipt admission failed before dispatch: {refusal}"),
                    None,
                );
            }
            AdmitReply::Uncertain(err) => {
                return MutationDisposition::pending_recovery(
                    Some(key),
                    format!("receipt_admission_unproved: {err}"),
                    "original_key_recovery_required".to_owned(),
                    ctx.check().err(),
                );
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
    pub async fn recover_pending_async<T, I, IFut>(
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
        match receipts.readback_typed(&key) {
            Ok(ReadbackEvidence::Settled(evidence)) => return Self::map_replay(evidence),
            Ok(ReadbackEvidence::Absent) => {
                return MutationDisposition::no_issue(
                    "no pending receipt to recover".to_owned(),
                    None,
                );
            }
            Ok(ReadbackEvidence::PendingAdmitted) | Err(ReadbackError::IdentityUncertain) => {}
            Err(err) => {
                return MutationDisposition::pending_recovery(
                    Some(key),
                    format!("receipt_readback_failed: {err}"),
                    "original_key_recovery_required".to_owned(),
                    ctx.check().err(),
                );
            }
        }
        let recovery_permit = match receipts.acquire_recovery_permit_async(ctx, &key).await {
            RecoveryReply::Permit(permit) => permit,
            RecoveryReply::Aborted(reason) => {
                return MutationDisposition::pending_recovery(
                    Some(key),
                    "pending_receipt_recovery_aborted_before_issue".to_owned(),
                    "original_key_recovery_required".to_owned(),
                    Some(reason),
                );
            }
            RecoveryReply::AlreadySettled(evidence) => {
                return Self::map_replay(evidence);
            }
            RecoveryReply::Absent => {
                return MutationDisposition::no_issue(
                    "no pending receipt to recover".to_owned(),
                    None,
                );
            }
            RecoveryReply::Refused(refusal) => {
                return MutationDisposition::pending_recovery(
                    Some(key),
                    format!("receipt_recovery_permit_refused: {refusal}"),
                    "original_key_recovery_required".to_owned(),
                    ctx.check().err(),
                );
            }
            RecoveryReply::Uncertain(err) => {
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
        Self::finish_with_permit_async(
            ctx,
            receipts,
            ActivePermit::Recovery(recovery_permit),
            result,
        )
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
                storage_evidence,
                ..
            }) => MutationDisposition::no_issue(
                format!("replayed pre-dispatch create failure ({storage_evidence:?})"),
                None,
            ),
            other => MutationDisposition::proved_replay(other),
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
                        SettlePermit::Settlement(permit),
                        GuardedReceiptSettlement::CreatePreDispatchFailed {
                            storage_evidence: StorageEvidence::NotTouched,
                            outcome_digest: digest,
                        },
                    )
                    .await
                {
                    SettleReply::Settled => {
                        MutationDisposition::no_issue(reason.to_string(), Some(reason))
                    }
                    err => MutationDisposition::pending_recovery(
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
                match permit.settle(store, payload).await {
                    SettleReply::Settled => MutationDisposition::proved_live(value),
                    err => MutationDisposition::pending_recovery(
                        Some(key),
                        format!("post_issue_settle_failed: {err}"),
                        "original_key_recovery_required".to_owned(),
                        ctx.check().err(),
                    ),
                }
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
                    match permit
                        .settle(
                            store,
                            GuardedReceiptSettlement::CreatePreDispatchFailed {
                                storage_evidence: StorageEvidence::NotTouched,
                                outcome_digest: digest,
                            },
                        )
                        .await
                    {
                        SettleReply::Settled => MutationDisposition::no_issue(cause, None),
                        err => MutationDisposition::pending_recovery(
                            Some(key),
                            format!("proved_not_sent_settle_failed: {err}"),
                            "original_key_recovery_required".to_owned(),
                            ctx.check().err(),
                        ),
                    }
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
                    match permit
                        .settle(
                            store,
                            GuardedReceiptSettlement::CreatePreDispatchFailed {
                                storage_evidence,
                                outcome_digest,
                            },
                        )
                        .await
                    {
                        SettleReply::Settled => MutationDisposition::no_issue(cause, None),
                        err => MutationDisposition::pending_recovery(
                            Some(key),
                            format!("pre_dispatch_failure_settle_failed: {err}"),
                            "original_key_recovery_required".to_owned(),
                            ctx.check().err(),
                        ),
                    }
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
                {
                    let reply = permit
                        .settle(
                            store,
                            GuardedReceiptSettlement::CreatePreDispatchFailed {
                                storage_evidence: ev,
                                outcome_digest: digest,
                            },
                        )
                        .await;
                    if !matches!(reply, SettleReply::Settled) {
                        return MutationDisposition::pending_recovery(
                            Some(key),
                            format!("partial_work_settle_failed: {reply}"),
                            "original_key_recovery_required".to_owned(),
                            ctx.check().err(),
                        );
                    }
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

impl ReceiptStoreAccess for SharedReceiptStore {
    fn write_admitted_async<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        key: &'a ReceiptKey,
    ) -> Pin<Box<dyn Future<Output = AdmitReply> + Send + 'a>> {
        SharedReceiptStore::write_admitted_async(self, ctx, key)
    }

    fn write_settled_async<'a>(
        &'a self,
        permit: SettlePermit,
        settlement: GuardedReceiptSettlement,
    ) -> Pin<Box<dyn Future<Output = SettleReply> + Send + 'a>> {
        SharedReceiptStore::write_settled_async(self, permit, settlement)
    }

    fn acquire_recovery_permit_async<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        key: &'a ReceiptKey,
    ) -> Pin<Box<dyn Future<Output = RecoveryReply> + Send + 'a>> {
        SharedReceiptStore::acquire_recovery_permit_async(self, ctx, key)
    }

    fn readback_typed(&self, key: &ReceiptKey) -> Result<ReadbackEvidence, ReadbackError> {
        SharedReceiptStore::readback_typed(self, key)
    }
}
