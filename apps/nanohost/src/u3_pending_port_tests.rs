//! Verbatim inline unit tests moved unchanged from product files pending port to the sealed `exec_core` boundary.
//! Not registered in `main.rs` (see `NEEDS-PORT` lines in `/home/simonx/AI/temp/seams/host-recut-1213.md`).

// === Moved verbatim from exec_core/guarded_mutation.rs:810-1678 (GuardedMutation sync/ReceiptStoreAccess tests) ===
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

// === Moved verbatim from exec_core/staging.rs:1117-1213 (SecretRegistry drop + staged_temp_dir ticket.mark_joined tests) ===
    #[test]
    fn secret_registry_drop_zeroes_secrets_and_releases_arc_without_leak() {
        let observer;
        let view;
        {
            let mut registry = SecretRegistry::new();
            let key = AttemptKey {
                object_id: "transfer-drop".to_owned(),
                attempt_id: AttemptId::for_test(9),
            };
            view = registry.register_secret(key, SecretBuf::from_string("drop-on-registry".to_owned()));
            observer = view.wipe_observer();
            assert!(!observer.is_wiped());
            // Registry holds 1 handle, view holds 1, observer holds 1 -> strong_count == 3 (no leaked forget).
            assert_eq!(Arc::strong_count(&observer.slot), 3);
        }
        assert!(
            observer.is_wiped(),
            "dropping SecretRegistry must synchronously zero registered secrets"
        );
        assert_eq!(view.with_unsealed_bytes(|_| ()), Err(SecretBufError::Zeroed));
        drop(view);
        assert_eq!(Arc::strong_count(&observer.slot), 1);
    }

    #[tokio::test]
    async fn staged_temp_dir_cleaned_off_loop_via_attempt_runtime_before_attempt_exited() {
        use super::super::attempt_runtime::{AttemptRuntime, AttemptWorkResult, LaneConfig, SpawnOutcome};
        use super::super::exec_ctx::{
            AttemptCancelHandle, Clock, EpochCancelToken, ExecCtx, ManualClock, OwnerBudget,
        };
        use super::super::host_control::{AttemptGrant, AttemptOp, AttemptResidue};
        use super::super::host_kernel::ExecutorOutcome;
        use crate::object_contract::HostObjectKind;

        let root = std::env::temp_dir().join(format!(
            "nanohost-staging-offloop-{}",
            std::process::id()
        ));
        let (runtime, mut done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
        let clock = Arc::new(ManualClock::new(0));
        let budget = OwnerBudget::new(5_000, None, None);
        let admitted_at = clock.now();
        let deadline_at = budget.deadline_from(admitted_at);
        let attempt_id = AttemptId::for_test(41);
        let grant = AttemptGrant {
            key: AttemptKey::new("stage-cleanup-obj", attempt_id),
            kind: HostObjectKind::Transfer,
            op: AttemptOp::StartObject,
            spec: serde_json::json!({}),
            budget,
            admitted_at,
            deadline_at,
            ctx: ExecCtx::bind_deadline(
                attempt_id,
                deadline_at,
                clock,
                AttemptCancelHandle::new(),
                EpochCancelToken::new(),
            ),
            sandbox_facts: None,
        };

        let root_clone = root.clone();
        let (obs_tx, obs_rx) = tokio::sync::oneshot::channel();
        let outcome = runtime.spawn(grant, Default::default(), move |_grant, _loans, handle| async move {
            let stage = StagedTempDir::create(&root_clone, "offloop").expect("create staged dir");
            let stage_path = stage.path().to_path_buf();
            stage
                .stage_file("artifact.bin", b"non-secret-data")
                .expect("stage file");
            let observer = stage.cleanup_observer();
            let ticket = handle.cleanup(stage).expect("schedule off-loop cleanup");
            let _ = obs_tx.send((observer, stage_path));
            let _ = ticket.mark_joined(true, None);
            AttemptWorkResult::simple(
                ExecutorOutcome::Succeeded {
                    result: serde_json::json!({}),
                },
                AttemptResidue::None,
            )
        });
        assert!(matches!(outcome, SpawnOutcome::Registered { .. }));

        let (observer, stage_path) = obs_rx.await.expect("receive stage observer");
        let notice = done_rx.recv().await.expect("AttemptExited emitted after cleanup");
        assert_eq!(notice.key.attempt_id.as_u64(), 41);
        assert!(
            observer.is_cleaned(),
            "off-loop StagedTempDir cleanup must finish before AttemptExited"
        );
        assert!(
            !stage_path.exists(),
            "staged temp dir must be removed before AttemptExited"
        );
        let _ = fs::remove_dir_all(&root);
    }

// === Moved verbatim from exec_core/staging.rs:1082-1101 (SecretRegistry revoke test) ===
    #[test]
    fn secret_registry_revokes_registered_view_synchronously() {
        let mut registry = SecretRegistry::new();
        let key = AttemptKey {
            object_id: "transfer-1".to_owned(),
            attempt_id: AttemptId::for_test(1),
        };
        let view = registry.register_secret(key.clone(), SecretBuf::from_string("cred".to_owned()));
        let observer = view.wipe_observer();
        assert!(!observer.is_wiped());
        assert_eq!(registry.active_count(), 1);
        view.with_unsealed_bytes(|b| assert_eq!(b, b"cred"))
            .expect("registered view readable before revoke");

        assert_eq!(registry.revoke_object("transfer-1"), 1);
        assert_eq!(registry.active_count(), 0);
        assert!(observer.is_wiped());
        assert_eq!(view.with_unsealed_bytes(|_| ()), Err(SecretBufError::Zeroed));
    }


// === Moved verbatim from exec_core/attempt_runtime.rs:1558-1604 (AttemptRuntime::reap test) ===
    #[tokio::test]
    async fn exit_guard_waits_for_all_attempt_children_but_not_adopted_standing_services() {
        let (runtime, mut done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
        let (child_tx, child_rx) = tokio::sync::oneshot::channel::<JoinTicket>();

        let outcome = runtime.spawn(
            test_grant(1, "sbx-1"),
            AttemptLoans::default(),
            move |_grant, _loans, handle| async move {
                // Standing service adopted under incarnation does NOT block attempt exit (Delta 1 D3).
                handle
                    .adopt_standing(StandingServiceRecord {
                        kind: StandingServiceKind::Bridge,
                        incarnation_id: "inc-1".to_owned(),
                        service_id: "bridge-1".to_owned(),
                    })
                    .expect("adopt standing service");
                // Attempt child MUST join before AttemptExited fires.
                let ticket = handle
                    .register_child(ChildResource::Reader {
                        label: "stream-reader".to_owned(),
                    })
                    .expect("register child");
                let _ = child_tx.send(ticket);
                AttemptWorkResult::simple(
                    ExecutorOutcome::Succeeded { result: json!({}) },
                    AttemptResidue::None,
                )
            },
        );
        assert!(matches!(outcome, SpawnOutcome::Registered { .. }));

        let ticket = child_rx.await.expect("receive child ticket");
        // Yield so worker body finishes and calls guard.finish(...).
        tokio::task::yield_now().await;
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        // AttemptExited MUST NOT have fired while child ticket is still live!
        assert!(done_rx.try_recv().is_err());

        // Once the child joins via reap(), AttemptExited fires immediately.
        let evidence = runtime.reap(ticket);
        assert!(evidence.clean_exit);
        let notice = done_rx.recv().await.expect("AttemptExited emitted after child join");
        assert_eq!(notice.key().attempt_id.as_u64(), 1);
        assert_eq!(runtime.active_attempt_count(), 0);
    }


// === Moved verbatim from file_transfer.rs:2750-2840 (SecretRegistrar transfer import test) ===
    #[tokio::test]
    async fn l4b_transfer_import_static_provider_honors_d7_revocation_and_wipes_secret() {
        use crate::attempt_runtime::{AttemptRuntime, LaneConfig, SpawnOutcome};
        use crate::host_control::PublicationRefusal;

        let root = Fixture::new();
        let inc_id = "sbxi_019af584-1234-7abc-8123-456789abcdef";
        let req_id = "1111111111111111111111111111111111111111111111111111111111111111";
        let registrar = Arc::new(FakeSecretRegistrar::new());
        let client = Arc::new(FakeSandboxTransferClient::ok_prove());
        let activate_calls = Arc::clone(&client.activate_calls);

        let deps = TransferImportWorkerDeps {
            sandbox_client: client,
            fetcher: Some(Arc::new(FakeImportFetcher {
                incarnation_id: inc_id.to_string(),
                slot: "runtime-credential".to_string(),
                relative_path: "openai-key".to_string(),
                payload: b"fixture-provider-secret-value".to_vec(),
                provider_binding: Some(json!({
                    "declarationId": "provider",
                    "grantId": "grant",
                    "planId": "plan",
                    "receiptId": "receipt",
                    "vaultReferenceId": "reference",
                    "materialVersion": 1,
                    "providerInstanceId": "logical-provider",
                    "providerType": "generic",
                    "credentialKey": "GITHUB_TOKEN",
                    "profileId": "github_mcp",
                    "deploymentId": "deployment",
                    "workspaceId": "workspace",
                    "accessShape": {
                        "id": "github_mcp",
                        "credentialKey": "GITHUB_TOKEN",
                        "endpoints": [{
                            "name": "github_api",
                            "host": "api.github.com",
                            "port": 443,
                            "binaries": ["/usr/bin/curl"]
                        }]
                    },
                    "policyIntent": {
                        "additionalFilesystemGrants": [],
                        "additionalNetworkEndpoints": []
                    }
                })),
            })),
            provider_publisher: Some(Arc::new(FakeProviderPublisher(
                PublicationDecision::Revoked(PublicationRefusal::ObjectCancelling),
            ))),
            secret_registrar: Some(registrar.clone()),
            prior_static_providers: Vec::new(),
            file_staging_root: root.0.clone(),
        };

        let (grant, _cancel) = test_transfer_grant(
            req_id,
            1,
            json!({
                "operation": "import",
                "incarnationId": inc_id,
                "sandboxId": inc_id,
                "attachmentGeneration": 1,
                "slot": "runtime-credential",
                "relativePath": "openai-key",
                "entryKind": "file"
            }),
            Some(test_sandbox_facts(inc_id)),
        );
        let (runtime, mut exit_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
        assert!(matches!(
            runtime.spawn(grant, AttemptLoans::default(), move |g, l, h| {
                run_transfer_import_attempt(deps, g, l, h)
            }),
            SpawnOutcome::Registered { .. }
        ));
        let notice = exit_rx.recv().await.expect("exit notice");
        assert!(matches!(notice.outcome, ExecutorOutcome::Unknown { .. }));
        assert_eq!(notice.residue, AttemptResidue::Unknown);
        assert_eq!(
            activate_calls.load(Ordering::SeqCst),
            1,
            "H-P5: activation runs before standing publication; revoked publish reports post-contact Unknown"
        );
        assert!(
            registrar.all_wiped(),
            "D8 secret buffer must be wiped synchronously after revocation"
        );
    }


// === Moved verbatim from file_transfer.rs:2605-2631 (FakeSecretRegistrar helper) ===
    struct FakeSecretRegistrar {
        registry: Mutex<crate::staging::SecretRegistry>,
        observers: Mutex<Vec<crate::staging::SecretWipeObserver>>,
    }

    impl FakeSecretRegistrar {
        fn new() -> Self {
            Self {
                registry: Mutex::new(crate::staging::SecretRegistry::new()),
                observers: Mutex::new(Vec::new()),
            }
        }

        fn all_wiped(&self) -> bool {
            let obs = self.observers.lock().unwrap();
            !obs.is_empty() && obs.iter().all(|o| o.is_wiped())
        }
    }

    impl SecretRegistrar for FakeSecretRegistrar {
        fn register_secret(&self, key: AttemptKey, buf: SecretBuf) -> RevocableView {
            let observer = buf.wipe_observer();
            self.observers.lock().unwrap().push(observer);
            self.registry.lock().unwrap().register_secret(key, buf)
        }
    }


// === Moved verbatim from credential_slots.rs:1662-1809 (credential_slots ticket.mark_joined test) ===
    #[tokio::test]
    async fn write_credential_slot_secret_seals_at_delivery_and_cleans_staged_dirs_off_loop() {
        use crate::exec_core::{AttemptRuntime, AttemptWorkResult, LaneConfig, SpawnOutcome};
        use crate::exec_core::{
            AttemptCancelHandle, Clock, EpochCancelToken, ExecCtx, ManualClock, OwnerBudget,
        };
        use crate::exec_core::{AttemptGrant, AttemptId, AttemptKey, AttemptOp, AttemptResidue};
        use crate::exec_core::ExecutorOutcome;
        use crate::object_contract::HostObjectKind;

        let fixture = Fixture::new();

        // 1. Pre-zeroed SecretBuf fails closed without writing slot files.
        let withdrawn = SecretBuf::from_string(SECRET_A.to_owned());
        withdrawn.zero_now();
        let err = write_credential_slot_secret(
            &fixture.paths,
            CredentialSlot::A,
            SlotSecretWriteMaterial {
                token_id: "tok_withdrawn".to_owned(),
                issuance_generation: 1,
                identity_id: IDENTITY.to_owned(),
                deployment_id: DEPLOYMENT.to_owned(),
                secret: withdrawn,
            },
            None,
        )
        .err()
        .expect("zeroed secret must be refused");
        assert!(err.message.contains("zeroed"));
        assert!(!fixture.paths.slot_a_secret.exists());

        // 2. Invalid secret fails before sealing and leaves no files.
        let invalid = SecretBuf::from_string("not-okt-prefix".to_owned());
        let invalid_view = invalid.revocable_view();
        let invalid_obs = invalid.wipe_observer();
        assert!(
            write_credential_slot_secret(
                &fixture.paths,
                CredentialSlot::A,
                SlotSecretWriteMaterial {
                    token_id: "tok_bad".to_owned(),
                    issuance_generation: 1,
                    identity_id: IDENTITY.to_owned(),
                    deployment_id: DEPLOYMENT.to_owned(),
                    secret: invalid,
                },
                None,
            )
            .is_err()
        );
        assert!(!invalid_view.is_sealed(), "invalid secret must not be sealed");
        assert!(invalid_obs.is_wiped(), "dropped invalid secret must be zeroed");

        // 3. Valid SecretBuf seals at delivery and schedules StagedTempDirs off-loop via AttemptRuntime.
        let (runtime, mut done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
        let clock = Arc::new(ManualClock::new(0));
        let budget = OwnerBudget::new(5_000, None, None);
        let admitted_at = clock.now();
        let deadline_at = budget.deadline_from(admitted_at);
        let attempt_id = AttemptId::for_test(55);
        let grant = AttemptGrant {
            key: AttemptKey::new("slot-write-obj", attempt_id),
            kind: HostObjectKind::Transfer,
            op: AttemptOp::StartObject,
            spec: serde_json::json!({}),
            budget,
            admitted_at,
            deadline_at,
            ctx: ExecCtx::bind_deadline(
                attempt_id,
                deadline_at,
                clock,
                AttemptCancelHandle::new(),
                EpochCancelToken::new(),
            ),
            sandbox_facts: None,
        };

        let paths = fixture.paths.clone();
        let secret = SecretBuf::from_string(SECRET_A.to_owned());
        let observer = secret.wipe_observer();
        let view = secret.revocable_view();
        let outcome = runtime.spawn(grant, Default::default(), move |_grant, _loans, handle| async move {
            let tickets = write_credential_slot_secret(
                &paths,
                CredentialSlot::A,
                SlotSecretWriteMaterial {
                    token_id: "tok_offloop".to_owned(),
                    issuance_generation: 4,
                    identity_id: IDENTITY.to_owned(),
                    deployment_id: DEPLOYMENT.to_owned(),
                    secret,
                },
                Some(&handle),
            )
            .expect("write_credential_slot_secret off-loop");
            assert_eq!(tickets.len(), 2, "both staged dirs scheduled as cleanup stages");
            for ticket in tickets {
                let _ = ticket.mark_joined(true, None);
            }
            AttemptWorkResult::simple(
                ExecutorOutcome::Succeeded {
                    result: serde_json::json!({}),
                },
                AttemptResidue::None,
            )
        });
        assert!(matches!(outcome, SpawnOutcome::Registered { .. }));

        let notice = done_rx
            .recv()
            .await
            .expect("AttemptExited emitted after off-loop staged dir cleanup");
        assert_eq!(notice.key.attempt_id.as_u64(), 55);
        assert!(view.is_sealed(), "delivered secret must be sealed");
        assert!(observer.is_wiped(), "delivered secret buffer must be wiped");

        // Verify no leftover .slot-stage-* directories remain under fixture.root.
        let leftover_stages: Vec<_> = fs::read_dir(&fixture.root)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains("slot-stage"))
            .collect();
        assert!(
            leftover_stages.is_empty(),
            "all StagedTempDirs must be removed before AttemptExited: {leftover_stages:?}"
        );

        // Verify installed slot is selectable.
        let selected = select_usable_credential_secret(&fixture.paths, &fixture.context);
        match selected {
            SelectedSecretCredential::Usable {
                slot,
                token_id,
                issuance_generation,
                secret,
            } => {
                assert_eq!(slot, CredentialSlot::A);
                assert_eq!(token_id, "tok_offloop");
                assert_eq!(issuance_generation, 4);
                secret
                    .with_unsealed_bytes(|b| assert_eq!(b, SECRET_A.as_bytes()))
                    .unwrap();
            }
            SelectedSecretCredential::Empty => panic!("expected installed slot to be usable"),
        }
    }

// === Moved verbatim from nanocore_session.rs:8067-8219 (nanocore_session sealed KernelAction/KernelEvent test) ===
    async fn collect_object(
        runtime: &mut crate::SessionControlLoop,
        id: &str,
        spec: serde_json::Value,
        sender: Option<&h2::client::SendRequest<Bytes>>,
    ) -> crate::host_kernel::ExecutorOutcome {
        use crate::host_kernel::{KernelAction, KernelEvent};
        crate::create_receipt_witness_tests::start(
            runtime,
            KernelAction::StartObject {
                id: id.to_string(),
                kind: crate::object_contract::HostObjectKind::Transfer,
                spec,
                attempt: 1,
                deadline_ms: 300_000,
            },
            Some("http://nanocore.test"),
            sender,
        );
        let event = tokio::time::timeout(
            std::time::Duration::from_secs(8),
            crate::create_receipt_witness_tests::completion(runtime),
        ).await.expect("collection stalled");
        let KernelEvent::ExecutorFinished {
            id: actual,
            attempt: 1,
            outcome,
        } = event
        else {
            panic!("unexpected event: {event:?}")
        };
        assert_eq!(actual, id);
        outcome
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn h1_r3_real_object_dispatch_collector_and_sender() {
        use crate::epoch_coordinator::EpochCoordinator;
        use crate::host_kernel::ExecutorOutcome;
        use serde_json::json;
        let root = std::env::temp_dir().join(format!("openkit-h1-dispatch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let (coordinator, worktree) = EpochCoordinator::admitted_collection_fixture(&root).await;
        let mut runtime = crate::create_receipt_witness_tests::open_session(
            &root,
            &root.join("receipts"),
            &coordinator,
        );
        crate::create_receipt_witness_tests::resident(
            &mut runtime, coordinator.fixture_native_id(EpochCoordinator::COLLECTION_FIXTURE_ID),
        );
        std::fs::write(worktree.join("a"), b"base").unwrap();
        let sandbox = EpochCoordinator::COLLECTION_FIXTURE_ID;
        let mut spec = json!({
            "operation":"collect", "incarnationId":sandbox, "sandboxId":sandbox,
            "mode":"baseline", "storageRef":"storage-one", "scopeDigest":format!("sha256:{}", "b".repeat(64)),
            "attachmentGeneration":1, "workSlot":"slotA", "collectionId":"collect.1",
            "acceptedBase":null, "lastCaptured":null, "hasCredentialChecks":true,
            "attemptNonce":"baseline",
        });
        let baseline_id = collect_request_id();
        let (sender, driver, server) =
            collect_transport(CollectResultScript::ChecksOnly, 1024, 256 * 1024).await;
        let event = collect_object(&mut runtime, &baseline_id, spec.clone(), Some(&sender)).await;
        drop(sender);
        assert_eq!(server.await.unwrap().paths, ["collect-checks"]);
        driver.await.unwrap().unwrap();
        let ExecutorOutcome::Succeeded { result: baseline } = event else {
            panic!("baseline failed: {event:?}")
        };
        assert_eq!(baseline["outcome"], "baseline");
        assert_eq!(baseline["requestId"], baseline_id);
        assert_eq!(baseline.as_object().unwrap().len(), 3);
        let base = baseline["head"].clone();
        spec["mode"] = json!("capture");
        spec["acceptedBase"] = base.clone();
        spec["lastCaptured"] = base.clone();
        spec["collectionId"] = json!("capture-1");
        spec["attemptNonce"] = json!("first");
        std::fs::write(worktree.join("a"), vec![0x41; 200 * 1024]).unwrap();
        let (sender, driver, server) =
            collect_transport(CollectResultScript::CloseAfterOneChunk, 1024, 256 * 1024).await;
        let lost =
            collect_object(&mut runtime, &"cd".repeat(32), spec.clone(), Some(&sender)).await;
        assert!(matches!(
            lost,
            ExecutorOutcome::Failed { .. } | ExecutorOutcome::Unknown { .. }
        ));
        drop(sender);
        let lost = server.await.unwrap();
        assert!(!lost.result_body.is_empty());
        let _ = driver.await.unwrap();

        spec["collectionId"] = json!("capture-2");
        spec["attemptNonce"] = json!("second");
        let (sender, driver, server) =
            collect_transport(CollectResultScript::NoContent, 1024, 256 * 1024).await;
        let id = "ef".repeat(32);
        let outcome = collect_object(&mut runtime, &id, spec, Some(&sender)).await;
        drop(sender);
        let observed = server.await.unwrap();
        driver.await.unwrap().unwrap();
        let ExecutorOutcome::Succeeded { result } = outcome else {
            panic!("fresh candidate failed: {outcome:?}")
        };
        assert_eq!(result["outcome"], "candidate");
        assert_eq!(result["requestId"], id);
        assert_eq!(result["byteLength"], observed.result_body.len());
        assert_eq!(
            result["sha256"],
            format!("sha256:{:x}", Sha256::digest(&observed.result_body))
        );
        assert_eq!(result["acceptedBase"], base);
        let header = |name| {
            let values = observed
                .result_headers
                .iter()
                .filter(|(key, _)| key == name)
                .collect::<Vec<_>>();
            assert_eq!(values.len(), 1, "{name}");
            values[0].1.clone()
        };
        let pair = format!(
            "{} {}",
            base["tree"].as_str().unwrap(),
            base["manifest"].as_str().unwrap()
        );
        assert_eq!(header("x-openkit-accepted-base"), pair);
        assert_eq!(header("x-openkit-previous-head"), pair);
        assert_eq!(header("x-openkit-request-id"), "ef".repeat(32));
        assert_eq!(
            header("x-openkit-sha256"),
            format!("sha256:{:x}", sha2::Sha256::digest(&observed.result_body))
        );
        assert_eq!(
            header("content-length"),
            observed.result_body.len().to_string()
        );
        assert_eq!(
            header("x-openkit-byte-length"),
            observed.result_body.len().to_string()
        );
        assert_eq!(header("x-openkit-unstable"), "false");
        assert!(observed.chunks.iter().all(|length| *length <= 65536));
        assert!(
            observed
                .result_body
                .windows(b"diff --git".len())
                .any(|window| window == b"diff --git")
        );
        drop(runtime);
        std::fs::remove_dir_all(root).unwrap();
    }

// === Moved verbatim from telemetry.rs:306-387 (telemetry sealed KernelAction/KernelEvent test) ===
    #[test]
    fn failed_stock_export_does_not_change_local_storage_result() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        // A fixture-owned listener accepts no HTTP response. Stock export times out.
        let provider = provider_for_endpoint(&format!(
            "http://{}/v1/traces",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        global::set_tracer_provider(provider.clone());
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let root =
            std::env::temp_dir().join(format!("nanohost-telemetry-export-{}", std::process::id()));
        let mut owner = runtime.block_on(async {
            let (coordinator, _) =
                crate::epoch_coordinator::EpochCoordinator::admitted_collection_fixture(&root)
                    .await;
            let mut session = crate::create_receipt_witness_tests::open_session(
                &root,
                &root.join("receipts"),
                &coordinator,
            );
            crate::create_receipt_witness_tests::resident(
                &mut session, coordinator.fixture_native_id(crate::epoch_coordinator::EpochCoordinator::COLLECTION_FIXTURE_ID),
            );
            session
        });
        async fn inspect(
            owner: &mut crate::SessionControlLoop,
            id: String,
        ) -> serde_json::Value {
            use crate::host_kernel::{ExecutorOutcome, KernelAction, KernelEvent};
            crate::create_receipt_witness_tests::start(
                owner,
                KernelAction::StartObject {
                    id: id.clone(),
                    kind: crate::object_contract::HostObjectKind::Storage,
                    spec: serde_json::json!({
                        "operation":"inspect", "storageRef":"storage-one", "attachmentGeneration":1,
                    }),
                    attempt: 1,
                    deadline_ms: 60_000,
                },
                None,
                None,
            );
            let event = crate::create_receipt_witness_tests::completion(owner).await;
            let KernelEvent::ExecutorFinished {
                id: observed,
                attempt: 1,
                outcome: ExecutorOutcome::Succeeded { result },
            } = event
            else {
                panic!("storage inspection did not succeed: {event:?}")
            };
            assert_eq!(observed, id);
            result
        }
        // Queue the real startup observation independently of whether the
        // storage executor itself emits an execution span.
        let mut startup = Observation::start("nanohost.epoch.start", &Context::new(), vec![], None);
        startup.finish(true);
        let mut before = runtime.block_on(inspect(&mut owner, "a".repeat(64)));
        assert!(
            provider.force_flush().is_err(),
            "the actual stock exporter must observe the unavailable collector"
        );
        let mut after = runtime.block_on(inspect(&mut owner, "b".repeat(64)));
        assert_eq!(before["state"], "attached");
        // Live host capacity changes independently of exporter and association state.
        before.as_object_mut().unwrap().remove("capacity");
        after.as_object_mut().unwrap().remove("capacity");
        assert_eq!(before, after);
        global::set_tracer_provider(opentelemetry::trace::noop::NoopTracerProvider::new());
        let _ = provider.shutdown_with_timeout(std::time::Duration::from_millis(20));
        drop(owner);
        std::fs::remove_dir_all(root).unwrap();
    }

