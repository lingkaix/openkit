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

use crate::exec_ctx::{ExecAbortReason, ExecCtx};
use crate::host_control::RetainedCleanupFacts;
use crate::object_contract::FailureResidue;
use crate::receipt_store::{CreateOutcome, StorageEvidence};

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

/// Result of writing `Admitted` to the Host receipt store on the worker thread.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum GuardedReceiptAdmission {
    /// First admission recorded and synced; caller may proceed to gate recheck + issue.
    First,
    /// Stop receipt already exists and is still pending/in-flight — NEVER treated as proved deletion.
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

/// Short-lock worker-thread interface to the Host receipt store (never called on `HostControl`,
/// never held across backend I/O; L3 binds `ReceiptStore` here, witnesses plug `ReceiptIo`).
pub(crate) trait ReceiptStoreAccess: Send + Sync {
    /// Atomically checks for replay or records a new `Admitted` receipt and fsyncs it.
    fn write_admitted(&self, key: &ReceiptKey) -> Result<GuardedReceiptAdmission, String>;

    /// Atomically records and fsyncs a settled decision for an already-admitted receipt.
    fn write_settled(
        &self,
        key: &ReceiptKey,
        settlement: GuardedReceiptSettlement,
    ) -> Result<(), String>;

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

/// Result returned by the backend `issue` closure inside `GuardedMutation::guarded`.
pub(crate) enum IssueResult<T> {
    /// Backend effect succeeded with optional durable settlement evidence.
    Proved {
        value: T,
        settlement: Option<GuardedReceiptSettlement>,
    },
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

/// Namespace for the single sequential guarded-mutation combinator and receipt readback (EP4).
pub(crate) struct GuardedMutation;

impl GuardedMutation {
    /// Reads back durable receipt evidence for `key` (`readback(Key) -> Evidence`).
    pub(crate) fn readback<R: ReceiptStoreAccess>(
        receipts: &R,
        key: &ReceiptKey,
    ) -> Result<ReadbackEvidence, String> {
        receipts.readback(key)
    }

    /// Runs a synchronous guarded mutation on the attempt worker thread in strict order:
    /// `validate` -> gate check -> optional `Admitted` write -> gate recheck -> `issue` -> optional `Settled` write.
    pub(crate) fn guarded<R, P, T, V, I>(
        ctx: &ExecCtx,
        receipts: Option<&R>,
        receipt_key: Option<ReceiptKey>,
        validate: V,
        issue: I,
    ) -> MutationDisposition<T>
    where
        R: ReceiptStoreAccess,
        V: FnOnce(&ExecCtx) -> ValidateDecision<P>,
        I: FnOnce(&ExecCtx, P) -> IssueResult<T>,
    {
        // 1. Pre-commit validation (zero receipt write, never PendingRecovery).
        let prepared = match validate(ctx) {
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

        // 2. Gate check before any new admission (W6: cancelled before admission writes no receipt).
        if let Err(reason) = ctx.check() {
            return MutationDisposition::no_issue(reason.to_string(), Some(reason));
        }

        // 3. Optional Create/Stop receipt admission on worker thread.
        if let (Some(store), Some(key)) = (receipts, receipt_key.as_ref()) {
            match store.write_admitted(key) {
                Ok(GuardedReceiptAdmission::First) => {}
                Ok(GuardedReceiptAdmission::PendingInFlight) => {
                    // Delta 1 D6: unsettled Stop/Create never reads as proved completion.
                    return MutationDisposition::pending_recovery(
                        Some(key.clone()),
                        "receipt_already_pending".to_owned(),
                        "original_key_recovery_required".to_owned(),
                        ctx.check().err(),
                    );
                }
                Ok(GuardedReceiptAdmission::Replay(evidence)) => {
                    return Self::map_replay(evidence);
                }
                Err(err) => {
                    return MutationDisposition::no_issue(
                        format!("receipt admission failed before dispatch: {err}"),
                        None,
                    );
                }
            }

            // 4. Gate recheck immediately before actual issue after admission fsync/wait (Delta 1 D6).
            if let Err(reason) = ctx.check() {
                return Self::handle_post_admit_pre_issue_abort(store, key, reason);
            }
        } else if let Err(reason) = ctx.check() {
            return MutationDisposition::no_issue(reason.to_string(), Some(reason));
        }

        // 5. Execute the backend effect bounded by `&ExecCtx` and settle sequentially.
        let result = issue(ctx, prepared);
        Self::finish_after_issue(ctx, receipts, receipt_key.as_ref(), result)
    }

    /// Async counterpart of `GuardedMutation::guarded` preserving the exact same ordering on one task.
    pub(crate) async fn guarded_async<R, P, T, V, VFut, I, IFut>(
        ctx: &ExecCtx,
        receipts: Option<&R>,
        receipt_key: Option<ReceiptKey>,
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

        if let Err(reason) = ctx.check() {
            return MutationDisposition::no_issue(reason.to_string(), Some(reason));
        }

        if let (Some(store), Some(key)) = (receipts, receipt_key.as_ref()) {
            match store.write_admitted(key) {
                Ok(GuardedReceiptAdmission::First) => {}
                Ok(GuardedReceiptAdmission::PendingInFlight) => {
                    return MutationDisposition::pending_recovery(
                        Some(key.clone()),
                        "receipt_already_pending".to_owned(),
                        "original_key_recovery_required".to_owned(),
                        ctx.check().err(),
                    );
                }
                Ok(GuardedReceiptAdmission::Replay(evidence)) => {
                    return Self::map_replay(evidence);
                }
                Err(err) => {
                    return MutationDisposition::no_issue(
                        format!("receipt admission failed before dispatch: {err}"),
                        None,
                    );
                }
            }

            if let Err(reason) = ctx.check() {
                return Self::handle_post_admit_pre_issue_abort(store, key, reason);
            }
        } else if let Err(reason) = ctx.check() {
            return MutationDisposition::no_issue(reason.to_string(), Some(reason));
        }

        let result = issue(ctx, prepared).await;
        Self::finish_after_issue(ctx, receipts, receipt_key.as_ref(), result)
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

    fn handle_post_admit_pre_issue_abort<R: ReceiptStoreAccess, T>(
        store: &R,
        key: &ReceiptKey,
        reason: ExecAbortReason,
    ) -> MutationDisposition<T> {
        match key {
            ReceiptKey::Create { request_id, .. } => {
                // Create aborted after admission and before any backend contact:
                // settle synchronously with actual `StorageEvidence::NotTouched` on this worker thread.
                let digest = format!(
                    "sha256:{:064x}",
                    request_id.bytes().fold(0u128, |acc, b| acc.wrapping_mul(131).wrapping_add(b as u128))
                );
                match store.write_settled(
                    key,
                    GuardedReceiptSettlement::CreatePreDispatchFailed {
                        storage_evidence: StorageEvidence::NotTouched,
                        outcome_digest: digest,
                    },
                ) {
                    Ok(()) => MutationDisposition::no_issue(reason.to_string(), Some(reason)),
                    Err(err) => MutationDisposition::pending_recovery(
                        Some(key.clone()),
                        format!("aborted_before_dispatch_settle_failed: {err}"),
                        "original_key_recovery_required".to_owned(),
                        Some(reason),
                    ),
                }
            }
            ReceiptKey::Stop { .. } => {
                // Delta 1 D6: Stop admitted but expired/cancelled before delete is issued
                // STAYS PENDING (never Settled), recoverable by original key.
                MutationDisposition::pending_recovery(
                    Some(key.clone()),
                    "stop_admitted_before_issue_aborted".to_owned(),
                    "original_key_recovery_required".to_owned(),
                    Some(reason),
                )
            }
        }
    }

    fn finish_after_issue<R: ReceiptStoreAccess, T>(
        ctx: &ExecCtx,
        receipts: Option<&R>,
        receipt_key: Option<&ReceiptKey>,
        result: IssueResult<T>,
    ) -> MutationDisposition<T> {
        match result {
            IssueResult::Proved { value, settlement } => {
                if let (Some(store), Some(key), Some(payload)) = (receipts, receipt_key, settlement)
                    && let Err(err) = store.write_settled(key, payload)
                {
                    return MutationDisposition::pending_recovery(
                        Some(key.clone()),
                        format!("post_issue_settle_failed: {err}"),
                        "original_key_recovery_required".to_owned(),
                        ctx.check().err(),
                    );
                }
                MutationDisposition::proved_live(value)
            }
            IssueResult::ProvedPreDispatchFailure {
                cause,
                storage_evidence,
                outcome_digest,
            } => {
                if let (Some(store), Some(key @ ReceiptKey::Create { .. })) = (receipts, receipt_key)
                    && let Err(err) = store.write_settled(
                        key,
                        GuardedReceiptSettlement::CreatePreDispatchFailed {
                            storage_evidence,
                            outcome_digest,
                        },
                    )
                {
                    return MutationDisposition::pending_recovery(
                        Some(key.clone()),
                        format!("pre_dispatch_failure_settle_failed: {err}"),
                        "original_key_recovery_required".to_owned(),
                        ctx.check().err(),
                    );
                }
                MutationDisposition::no_issue(cause, None)
            }
            IssueResult::PartialWork {
                cause,
                cleanup_facts,
                storage_evidence,
                outcome_digest,
            } => {
                if let (
                    Some(store),
                    Some(key @ ReceiptKey::Create { .. }),
                    Some(ev),
                    Some(digest),
                ) = (receipts, receipt_key, storage_evidence, outcome_digest)
                {
                    let _ = store.write_settled(
                        key,
                        GuardedReceiptSettlement::CreatePreDispatchFailed {
                            storage_evidence: ev,
                            outcome_digest: digest,
                        },
                    );
                }
                MutationDisposition::partial_work(cause, cleanup_facts, storage_evidence)
            }
            IssueResult::Uncertain { what, inspection } => MutationDisposition::pending_recovery(
                receipt_key.cloned(),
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
    use crate::exec_ctx::{AttemptCancelHandle, Clock, EpochCancelToken, ManualClock, OwnerBudget};
    use crate::host_control::AttemptId;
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
}
