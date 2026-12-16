//! GuardedMutation ports from u3_pending_port_tests. Use the real writer in all cases.
use crate::boundary_tests::host_u3_cases_a_tests::{ID, LIMIT, open, root, run_in_child};
use crate::boundary_tests::session_test_peer::FixtureRoot;
use crate::contract::FailureResidue;
use crate::exec_core::{
    AttemptCancelHandle, AttemptId, Clock, CreateOutcome, DispositionKind, EpochCancelToken,
    ExecAbortReason, ExecCtx, GuardedMutation, GuardedReceiptAdmission, GuardedReceiptSettlement,
    IssueResult, ManualClock, MutationDisposition, OwnerBudget, ReadbackEvidence, ReceiptKey,
    SettledReceiptEvidence, SharedReceiptStore, StorageEvidence, ValidateDecision, outcome_digest,
    test_points as points,
};
use std::sync::Arc;
use tokio::time::timeout;

fn writer(dir: &FixtureRoot) -> SharedReceiptStore {
    SharedReceiptStore::try_new(open(&dir.0, "hepoch_019af584-0000-7abc-8123-456789abcdef"))
        .unwrap()
}

fn create() -> ReceiptKey {
    ReceiptKey::Create {
        request_id: "a".repeat(64),
        attempt_id: "lease-7".into(),
        sandbox_id: ID.into(),
        incarnation_id: ID.into(),
        storage_ref: "storage-one".into(),
        attachment_generation: 1,
    }
}

fn stop() -> ReceiptKey {
    ReceiptKey::Stop {
        delete_request_id: "b".repeat(64),
        sandbox_id: ID.into(),
        incarnation_id: ID.into(),
    }
}

fn context() -> (ExecCtx, AttemptCancelHandle, Arc<ManualClock>) {
    let clock = Arc::new(ManualClock::new(0));
    let cancel = AttemptCancelHandle::new();
    let ctx = ExecCtx::bind(
        AttemptId::for_test(1),
        OwnerBudget::new(10_000, None, None),
        clock.now(),
        clock.clone(),
        cancel.clone(),
        EpochCancelToken::new(),
    );
    (ctx, cancel, clock)
}

fn read(store: &SharedReceiptStore, key: &ReceiptKey) -> ReadbackEvidence {
    GuardedMutation::readback(store, key).unwrap()
}

async fn no_issue(
    ctx: &ExecCtx,
    store: &SharedReceiptStore,
    key: ReceiptKey,
) -> MutationDisposition<()> {
    GuardedMutation::guarded_with_receipt(
        ctx,
        store,
        key,
        |_| async { ValidateDecision::Proceed(()) },
        |_, _| async { panic!("backend call without a first admission") },
    )
    .await
}

async fn interrupt(
    store: &SharedReceiptStore,
    key: ReceiptKey,
    expire: bool,
) -> MutationDisposition<()> {
    let (ctx, cancel, clock) = context();
    let (_guard, pause) = points::arm_writer_index_before_driver_copy();
    let (result, ()) = tokio::join!(no_issue(&ctx, store, key), async {
        timeout(LIMIT, pause.wait_arrived())
            .await
            .expect("admission committed");
        if expire {
            clock.advance_ms(10_001);
        } else {
            cancel.cancel();
        }
        pause.release();
    });
    result
}

async fn refuse(
    store: &SharedReceiptStore,
    key: ReceiptKey,
    storage_evidence: StorageEvidence,
) -> MutationDisposition<()> {
    GuardedMutation::guarded_with_receipt(
        &context().0,
        store,
        key,
        |_| async { ValidateDecision::Proceed(()) },
        |_, _| async move {
            IssueResult::ProvedPreDispatchFailure {
                cause: "before delivery".into(),
                storage_evidence,
                outcome_digest: format!("sha256:{}", "d".repeat(64)),
            }
        },
    )
    .await
}

fn clean(result: &MutationDisposition<()>) {
    assert!(matches!(
        result.kind(),
        DispositionKind::NoIssue {
            residue: FailureResidue::None,
            ..
        }
    ));
}

#[tokio::test]
async fn pre_commit_refusal_and_pre_admit_cancel_write_zero_receipts() {
    let dir = root("refusal");
    let store = writer(&dir);
    let (ctx, cancel, _) = context();
    let result = GuardedMutation::guarded_with_receipt(
        &ctx,
        &store,
        create(),
        |_| async {
            ValidateDecision::Refused {
                cause: "invalid_intent".into(),
            }
        },
        |_, _: ()| async { panic!("refused") },
    )
    .await;
    clean(&result);
    assert_eq!(read(&store, &create()), ReadbackEvidence::Absent);
    cancel.cancel();
    clean(&no_issue(&ctx, &store, create()).await);
    assert_eq!(read(&store, &create()), ReadbackEvidence::Absent);
}

#[tokio::test]
async fn post_admit_pre_issue_cancel_settles_create_but_keeps_stop_pending() {
    if run_in_child() {
        return;
    }
    let dir = root("admission");
    let store = writer(&dir);
    clean(&interrupt(&store, create(), false).await);
    assert!(matches!(
        read(&store, &create()),
        ReadbackEvidence::Settled(SettledReceiptEvidence::Create(
            CreateOutcome::EffectFailed {
                storage_evidence: StorageEvidence::NotTouched,
                ..
            }
        ))
    ));
    let result = interrupt(&store, stop(), false).await;
    assert!(matches!(
        result.kind(),
        DispositionKind::PendingRecovery { .. }
    ));
    assert_eq!(read(&store, &stop()), ReadbackEvidence::PendingAdmitted);
    assert!(matches!(
        no_issue(&context().0, &store, stop()).await.kind(),
        DispositionKind::PendingRecovery { .. }
    ));
}

#[tokio::test]
async fn admitted_receipt_without_settlement_returns_pending_recovery() {
    let dir = root("pending");
    let store = writer(&dir);
    store.seed_admitted_for_test(&create()).unwrap();
    assert!(matches!(
        no_issue(&context().0, &store, create()).await.kind(),
        DispositionKind::PendingRecovery { .. }
    ));
    assert_eq!(read(&store, &create()), ReadbackEvidence::PendingAdmitted);
}

#[tokio::test]
async fn post_admit_pre_issue_create_abort_uses_canonical_sha256_digest() {
    if run_in_child() {
        return;
    }
    let dir = root("digest");
    let store = writer(&dir);
    clean(&interrupt(&store, create(), false).await);
    let expected = outcome_digest(&serde_json::json!({
        "kind":"aborted_before_dispatch","reason":ExecAbortReason::Cancelled.to_string(),
        "requestId":"a".repeat(64),"storageEvidence":"not_touched"
    }))
    .unwrap();
    assert_eq!(
        read(&store, &create()),
        ReadbackEvidence::Settled(SettledReceiptEvidence::Create(
            CreateOutcome::EffectFailed {
                storage_evidence: StorageEvidence::NotTouched,
                outcome_digest: expected
            }
        ))
    );
}

#[tokio::test]
async fn stop_pre_dispatch_failure_after_admit_stays_pending_recovery() {
    let dir = root("stop-pending");
    let store = writer(&dir);
    let result = refuse(&store, stop(), StorageEvidence::NotTouched).await;
    assert!(matches!(
        result.kind(),
        DispositionKind::PendingRecovery { .. }
    ));
    assert_eq!(read(&store, &stop()), ReadbackEvidence::PendingAdmitted);
}

#[tokio::test]
async fn real_receipt_store_create_admit_issue_settle_and_replay() {
    let dir = root("create-replay");
    let store = writer(&dir);
    assert_eq!(read(&store, &create()), ReadbackEvidence::Absent);
    let digest = format!("sha256:{}", "e".repeat(64));
    let result = GuardedMutation::guarded_with_receipt(
        &context().0,
        &store,
        create(),
        |_| async { ValidateDecision::Proceed("prepared") },
        |_, prepared| {
            assert_eq!(prepared, "prepared");
            async {
                assert_eq!(read(&store, &create()), ReadbackEvidence::PendingAdmitted);
                IssueResult::Proved {
                    value: "created",
                    settlement: Some(GuardedReceiptSettlement::CreateCreated {
                        outcome_digest: digest.clone(),
                    }),
                }
            }
        },
    )
    .await;
    assert!(matches!(
        result.kind(),
        DispositionKind::ProvedOutcome {
            value: Some("created"),
            replayed: None
        }
    ));
    let expected = SettledReceiptEvidence::Create(CreateOutcome::Created {
        outcome_digest: digest,
    });
    assert_eq!(
        read(&store, &create()),
        ReadbackEvidence::Settled(expected.clone())
    );
    assert!(
        matches!(no_issue(&context().0,&store,create()).await.kind(),
        DispositionKind::ProvedOutcome{value:None,replayed:Some(e)} if *e==expected)
    );
    drop(store);
    assert_eq!(
        read(&writer(&dir), &create()),
        ReadbackEvidence::Settled(expected)
    );
}

#[tokio::test]
async fn real_receipt_store_create_pre_and_post_admit_aborts_and_pre_dispatch_storage_evidence() {
    if run_in_child() {
        return;
    }
    let dir = root("storage");
    let store = writer(&dir);
    let (ctx, cancel, _) = context();
    cancel.cancel();
    clean(&no_issue(&ctx, &store, create()).await);
    assert_eq!(read(&store, &create()), ReadbackEvidence::Absent);
    clean(&interrupt(&store, create(), false).await);
    assert!(matches!(
        read(&store, &create()),
        ReadbackEvidence::Settled(SettledReceiptEvidence::Create(
            CreateOutcome::EffectFailed {
                storage_evidence: StorageEvidence::NotTouched,
                ..
            }
        ))
    ));
    let mut key = create();
    if let ReceiptKey::Create { request_id, .. } = &mut key {
        *request_id = "c".repeat(64);
    }
    let result = refuse(&store, key.clone(), StorageEvidence::DetachedAvailable).await;
    assert!(matches!(result.kind(), DispositionKind::NoIssue { .. }));
    assert_eq!(
        read(&store, &key),
        ReadbackEvidence::Settled(SettledReceiptEvidence::Create(
            CreateOutcome::EffectFailed {
                storage_evidence: StorageEvidence::DetachedAvailable,
                outcome_digest: format!("sha256:{}", "d".repeat(64))
            }
        ))
    );
}

async fn recover(store: &SharedReceiptStore) {
    let digest = format!("sha256:{}", "f".repeat(64));
    let scope = format!("sha256:{}", "9".repeat(64));
    let result = GuardedMutation::recover_pending_async(&context().0, store, stop(), |_| async {
        tokio::task::yield_now().await;
        assert_eq!(read(store, &stop()), ReadbackEvidence::PendingAdmitted);
        IssueResult::Proved {
            value: "recovered",
            settlement: Some(GuardedReceiptSettlement::StopDeleted {
                storage_ref: "vol-async".into(),
                scope_digest: scope.clone(),
                attachment_generation: 4,
                outcome_digest: digest.clone(),
            }),
        }
    })
    .await;
    assert_eq!(
        result.kind(),
        &DispositionKind::ProvedOutcome {
            value: Some("recovered"),
            replayed: None
        }
    );
    let expected = SettledReceiptEvidence::StopDeleted {
        storage_ref: "vol-async".into(),
        scope_digest: scope,
        attachment_generation: 4,
        outcome_digest: digest,
    };
    assert_eq!(
        read(store, &stop()),
        ReadbackEvidence::Settled(expected.clone())
    );
    assert_eq!(
        no_issue(&context().0, store, stop()).await.kind(),
        &DispositionKind::ProvedOutcome {
            value: None,
            replayed: Some(expected)
        }
    );
}

#[tokio::test]
async fn real_receipt_store_stop_expired_before_delete_stays_pending_and_recoverable_by_original_key()
 {
    if run_in_child() {
        return;
    }
    let dir = root("stop-expire");
    let store = writer(&dir);
    let result = interrupt(&store, stop(), true).await;
    assert!(matches!(result.kind(), DispositionKind::PendingRecovery{
        key:Some(k), reason:Some(ExecAbortReason::DeadlineExceeded), ..} if *k==stop()));
    assert_eq!(read(&store, &stop()), ReadbackEvidence::PendingAdmitted);
    drop(store);
    let store = writer(&dir);
    assert_eq!(read(&store, &stop()), ReadbackEvidence::PendingAdmitted);
    assert!(matches!(
        no_issue(&context().0, &store, stop()).await.kind(),
        DispositionKind::PendingRecovery { .. }
    ));
    recover(&store).await;
}

#[tokio::test]
async fn real_receipt_store_guarded_async_and_recover_async_never_hold_lock_across_issue() {
    let dir = root("async-writer");
    let store = writer(&dir);
    let result: MutationDisposition<()> = GuardedMutation::guarded_with_receipt(
        &context().0,
        &store,
        stop(),
        |_| async { ValidateDecision::Proceed(()) },
        |_, _| async {
            tokio::task::yield_now().await;
            assert_eq!(read(&store, &stop()), ReadbackEvidence::PendingAdmitted);
            IssueResult::Uncertain {
                what: "unconfirmed".into(),
                inspection: "required".into(),
            }
        },
    )
    .await;
    assert!(matches!(
        result.kind(),
        DispositionKind::PendingRecovery { .. }
    ));
    recover(&store).await;
    let other = GuardedMutation::guarded_without_receipt(
        &context().0,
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
        other.kind(),
        &DispositionKind::ProvedOutcome {
            value: Some("no_receipt_ok"),
            replayed: None
        }
    );
}

#[test]
fn real_receipt_store_key_mismatch_and_retired_key_fail_closed() {
    let dir = root("mismatch");
    let store = writer(&dir);
    let mut wrong = create();
    if let ReceiptKey::Create { storage_ref, .. } = &mut wrong {
        *storage_ref = "other".to_owned();
    }
    assert!(matches!(
        store.seed_admitted_for_test(&create()).unwrap(),
        GuardedReceiptAdmission::First(_)
    ));
    assert!(GuardedMutation::readback(&store, &wrong).is_err());
    assert!(store.seed_admitted_for_test(&wrong).is_err());
    let settle = |digit: &str| {
        store.seed_settled_for_test(
            &create(),
            GuardedReceiptSettlement::CreateCreated {
                outcome_digest: format!("sha256:{}", digit.repeat(64)),
            },
        )
    };
    settle("a").unwrap();
    assert!(settle("b").is_err());
    store
        .ack_verified_for_test(&create(), "hepoch_019af584-0000-7abc-8123-456789abcdef")
        .unwrap();
    assert!(GuardedMutation::readback(&store, &create()).is_err());
    assert!(store.seed_admitted_for_test(&create()).is_err());
}

fn receipt_answers(store: &SharedReceiptStore, key: &ReceiptKey) -> (&'static str, &'static str) {
    let request = match key {
        ReceiptKey::Create { request_id, .. } => request_id,
        ReceiptKey::Stop {
            delete_request_id, ..
        } => delete_request_id,
    };
    let state = store.lookup_receipt(request).0;
    let evidence = match GuardedMutation::readback(store, key) {
        Ok(ReadbackEvidence::Absent) => "absent",
        Ok(ReadbackEvidence::PendingAdmitted) => "admitted",
        Ok(ReadbackEvidence::Settled(_)) => "settled",
        Err(_) => "unknown",
    };
    (state, evidence)
}

#[tokio::test]
async fn r2_02_quiet_empty_history_is_absent() {
    let dir = root("quiet-empty");
    let store = writer(&dir);
    store.check_identity().unwrap();
    for key in [create(), stop()] {
        assert_eq!(receipt_answers(&store, &key), ("absent", "absent"));
    }
}

#[tokio::test]
async fn r2_02_untouched_key_stays_definite_during_write() {
    if run_in_child() {
        return;
    }
    let dir = root("other-key");
    let store = writer(&dir);
    let (ctx, _cancel, _clock) = context();
    let active = create();
    let untouched = stop();
    assert_eq!(receipt_answers(&store, &untouched), ("absent", "absent"));
    let (_guard, pause) = points::arm_writer_after_disk_commit();
    let (_, during) = tokio::join!(
        admit_without_settlement(&ctx, &store, active.clone()),
        async {
            timeout(LIMIT, pause.wait_arrived()).await.unwrap();
            let observed = receipt_answers(&store, &untouched);
            pause.release();
            observed
        },
    );
    assert_eq!(receipt_answers(&store, &active), ("admitted", "admitted"));
    assert_eq!(receipt_answers(&store, &untouched), ("absent", "absent"));
    assert_eq!(
        during,
        ("absent", "absent"),
        "an unrelated write hid a quiet key"
    );
}

async fn admit_without_settlement(ctx: &ExecCtx, store: &SharedReceiptStore, key: ReceiptKey) {
    let issue = GuardedMutation::guarded_with_receipt::<(), (), _, _, _, _>(
        ctx,
        store,
        key,
        |_| async { ValidateDecision::Proceed(()) },
        |_, _| async {
            IssueResult::Uncertain {
                what: "no reply".into(),
                inspection: "check receipt".into(),
            }
        },
    );
    let _ = timeout(LIMIT, issue)
        .await
        .expect("admission did not finish");
}

#[tokio::test]
async fn r2_02_settled_on_disk_is_unknown_until_publication() {
    if run_in_child() {
        return;
    }
    let dir = root("settled-unpublished");
    let store = writer(&dir);
    let (ctx, _cancel, _clock) = context();
    let key = create();
    let ReceiptKey::Create { request_id, .. } = &key else {
        unreachable!()
    };
    let path = dir.0.join("receipts").join(format!("{request_id}.json"));
    let (armed, ready) = tokio::sync::oneshot::channel();
    let issue = GuardedMutation::guarded_with_receipt::<(), (), _, _, _, _>(
        &ctx,
        &store,
        key.clone(),
        |_| async { ValidateDecision::Proceed(()) },
        |_, _| async move {
            // Admission is published before issue. Pause only the settlement.
            assert!(
                armed
                    .send(points::arm_writer_before_index_publish())
                    .is_ok()
            );
            IssueResult::proved_create_settled((), format!("sha256:{}", "e".repeat(64)))
        },
    );
    let (_, observed) = tokio::join!(issue, async {
        let (_guard, pause) = timeout(LIMIT, ready).await.unwrap().unwrap();
        timeout(LIMIT, pause.wait_arrived()).await.unwrap();
        let disk: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert!(!disk["outcome"].is_null());
        let observed = receipt_answers(&store, &key);
        pause.release();
        observed
    });
    assert_eq!(receipt_answers(&store, &key), ("settled", "settled"));
    assert_eq!(observed, ("unknown", "unknown"), "unpublished settlement");
}

#[tokio::test]
async fn r2_02_failed_rename_leaves_staging_unknown() {
    if run_in_child() {
        return;
    }
    let dir = root("rename-stage");
    let store = writer(&dir);
    let (ctx, _cancel, _clock) = context();
    let key = create();
    let ReceiptKey::Create { request_id, .. } = &key else {
        unreachable!()
    };
    let files = dir.0.join("receipts");
    let (_guard, fault) = points::arm_fail_receipt_rename_once();
    admit_without_settlement(&ctx, &store, key.clone()).await;
    store.check_identity().unwrap();
    assert_eq!(fault.hits(), 1);
    assert!(files.join(format!(".{request_id}.tmp")).is_file());
    assert!(!files.join(format!("{request_id}.json")).exists());
    assert_eq!(
        receipt_answers(&store, &key),
        ("unknown", "unknown"),
        "staging remains after failed rename"
    );
}

#[tokio::test]
async fn r2_02_failed_ack_sync_after_unlink_is_unknown() {
    use crate::boundary_tests::create_receipt_witness_tests::resident;
    use crate::boundary_tests::host_u3_cases_a_tests::{send, session, status};
    use crate::boundary_tests::host_u3_cases_b_tests::seed_stop;
    use crate::boundary_tests::release_recut_tests::sandbox;
    use crate::contract::HostObjectWant::{Absent, Forget};

    if run_in_child() {
        return;
    }
    let dir = root("ack-directory");
    let (_host, mut s) = session(&dir.0);
    let q = seed_stop(&s.shared_receipts, ID);
    let key = ReceiptKey::Stop {
        delete_request_id: q.clone(),
        sandbox_id: ID.into(),
        incarnation_id: ID.into(),
    };
    resident(&mut s, "native-id".into());
    send(&mut s, 2, vec![sandbox(ID, Absent)]).await;
    assert_eq!(status(&mut s, ID)["phase"], "absent");
    assert_eq!(
        receipt_answers(&s.shared_receipts, &key),
        ("settled", "settled")
    );
    let (_guard, fault) = points::arm_fail_ack_dir_sync_once();
    send(&mut s, 3, vec![sandbox(ID, Forget)]).await;
    s.shared_receipts.check_identity().unwrap();
    assert_eq!(fault.hits(), 1);
    let files = dir.0.join("receipts");
    assert!(!files.join(format!("{q}.json")).exists());
    let identity = std::fs::read_to_string(files.join(".store-identity.json")).unwrap();
    assert!(identity.contains(&q));
    assert_eq!(
        receipt_answers(&s.shared_receipts, &key),
        ("unknown", "unknown"),
        "ACK directory sync did not complete"
    );
}

#[tokio::test]
async fn r2_02_stopped_writer_never_publishes_absence() {
    if run_in_child() {
        return;
    }
    let dir = root("writer-end");
    let store = writer(&dir);
    let (ctx, _cancel, _clock) = context();
    let key = create();
    let ReceiptKey::Create { request_id, .. } = &key else {
        unreachable!()
    };
    let before = store.snapshot();
    assert_eq!(before.lookup(request_id).0, "absent");
    let (_guard, fault) = points::arm_stop_writer_after_admit_once();
    admit_without_settlement(&ctx, &store, key.clone()).await;
    assert_eq!(fault.hits(), 1);
    assert!(
        dir.0
            .join("receipts")
            .join(format!("{request_id}.json"))
            .is_file()
    );
    assert!(store.check_identity().is_err());
    for reader in [before, store.snapshot()] {
        assert_eq!(reader.lookup(request_id).0, "unknown");
        assert!(reader.readback(&key).is_err());
    }
}

#[tokio::test]
async fn r2_01_changed_stop_outcome_is_quarantined_at_retirement() {
    use crate::boundary_tests::create_receipt_witness_tests::resident;
    use crate::boundary_tests::host_u3_cases_a_tests::{send, session, status};
    use crate::boundary_tests::host_u3_cases_b_tests::seed_stop;
    use crate::boundary_tests::release_recut_tests::sandbox;
    use crate::contract::HostObjectWant::{Absent, Forget};

    let dir = root("changed-stop");
    let (_host, mut s) = session(&dir.0);
    let q = seed_stop(&s.shared_receipts, ID);
    let path = dir.0.join("receipts").join(format!("{q}.json"));
    let key = ReceiptKey::Stop {
        delete_request_id: q.clone(),
        sandbox_id: ID.into(),
        incarnation_id: ID.into(),
    };
    resident(&mut s, "native-id".into());
    send(&mut s, 2, vec![sandbox(ID, Absent)]).await;
    assert_eq!(status(&mut s, ID)["phase"], "absent");
    assert_eq!(
        receipt_answers(&s.shared_receipts, &key),
        ("settled", "settled")
    );

    // Keep the owner, request and valid Stop shape. Change only the digest
    // between the accepted proof and the writer's reread at Forget.
    let mut record: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let digest = &mut record["outcome"]["outcomeDigest"];
    assert_eq!(*digest, format!("sha256:{}", "c".repeat(64)));
    *digest = serde_json::json!(format!("sha256:{}", "d".repeat(64)));
    let changed = serde_json::to_vec(&record).unwrap();
    std::fs::write(&path, &changed).unwrap();
    send(&mut s, 3, vec![sandbox(ID, Forget)]).await;
    s.shared_receipts.check_identity().unwrap();
    let answers = receipt_answers(&s.shared_receipts, &key);
    assert!(path.is_file(), "changed Stop outcome removed: {answers:?}");
    assert_eq!(std::fs::read(path).unwrap(), changed);
    assert_eq!(answers, ("unknown", "unknown"));
}

#[tokio::test]
async fn r2_02_identity_read_error_cannot_prove_absence() {
    let dir = root("identity-error");
    let store = writer(&dir);
    let (ctx, _cancel, _clock) = context();
    let key = create();
    let ReceiptKey::Create { request_id, .. } = &key else {
        unreachable!()
    };
    let before = store.snapshot();
    assert_eq!(before.lookup(request_id).0, "absent");
    let files = dir.0.join("receipts");
    let identity = files.join(".store-identity.json");
    std::fs::rename(&identity, files.join("saved-identity")).unwrap();
    std::fs::create_dir(&identity).unwrap();
    let result = GuardedMutation::guarded_with_receipt::<(), (), _, _, _, _>(
        &ctx,
        &store,
        key.clone(),
        |_| async { ValidateDecision::Proceed(()) },
        |_, _| async { panic!("operation ran with unreadable identity") },
    )
    .await;
    assert!(store.check_identity().is_err());
    assert!(!matches!(
        result.kind(),
        DispositionKind::ProvedOutcome { .. }
    ));
    assert!(!files.join(format!("{request_id}.json")).exists());
    for reader in [before, store.snapshot()] {
        let state = reader.lookup(request_id).0;
        let unknown = reader.readback(&key).is_err();
        assert_eq!((state, unknown), ("unknown", true), "identity error");
    }
}

#[tokio::test]
async fn r2_02_quarantined_settlement_cannot_replay_on_retry() {
    if run_in_child() {
        return;
    }
    let dir = root("retry-after-sync");
    let store = writer(&dir);
    let (ctx, _cancel, _clock) = context();
    let key = create();
    let ReceiptKey::Create { request_id, .. } = &key else {
        unreachable!()
    };
    let (_guard, fault) = points::arm_fail_settlement_dir_sync_once();
    let first = GuardedMutation::guarded_with_receipt::<(), (), _, _, _, _>(
        &ctx,
        &store,
        key.clone(),
        |_| async { ValidateDecision::Proceed(()) },
        |_, _| async {
            IssueResult::proved_create_settled((), format!("sha256:{}", "e".repeat(64)))
        },
    )
    .await;
    assert_eq!(fault.hits(), 1);
    let path = dir.0.join("receipts").join(format!("{request_id}.json"));
    let disk: serde_json::Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    assert!(!disk["outcome"].is_null());
    assert!(!matches!(
        first.kind(),
        DispositionKind::ProvedOutcome { .. }
    ));
    assert_eq!(receipt_answers(&store, &key), ("unknown", "unknown"));

    let retry = GuardedMutation::guarded_with_receipt::<(), (), _, _, _, _>(
        &ctx,
        &store,
        key.clone(),
        |_| async { ValidateDecision::Proceed(()) },
        |_, _| async { panic!("retry issued the operation twice") },
    )
    .await;
    assert_eq!(receipt_answers(&store, &key), ("unknown", "unknown"));
    assert!(
        matches!(
            retry.kind(),
            DispositionKind::PendingRecovery { key: Some(pending), .. } if pending == &key
        ),
        "retry must preserve uncertainty for the original request: {:?}",
        retry.kind()
    );
}

async fn check_recovery_identity(key: ReceiptKey, fail_from: usize) {
    use crate::boundary_tests::host_u3_cases_a_tests::OTHER;
    use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

    let dir = root("recovery-identity");
    let store = writer(&dir);
    let (ctx, _cancel, _clock) = context();
    let missing_q = "ef".repeat(32);
    let missing = ReceiptKey::Stop {
        delete_request_id: missing_q.clone(),
        sandbox_id: OTHER.into(),
        incarnation_id: OTHER.into(),
    };
    admit_without_settlement(&ctx, &store, key.clone()).await;
    store.check_identity().unwrap();
    let before = store.snapshot();
    assert_eq!(receipt_answers(&store, &key), ("admitted", "admitted"));
    assert_eq!(receipt_answers(&store, &missing), ("absent", "absent"));

    let entered = AtomicBool::new(false);
    let (guard, fault) = points::arm_fail_identity_read_from(&dir.0.join("receipts"), fail_from);
    let result =
        GuardedMutation::recover_pending_async::<(), _, _>(&ctx, &store, key.clone(), |_| async {
            entered.store(true, SeqCst);
            IssueResult::Uncertain {
                what: "pending".into(),
                inspection: "check receipt".into(),
            }
        })
        .await;
    let hits = fault.hits();
    drop(guard);
    assert!(matches!(
        result.kind(),
        DispositionKind::PendingRecovery { key: Some(pending), .. } if pending == &key
    ));
    assert!(hits > 0, "recovery skipped identity verification");
    // A two-read pass ends before the third fault. It must behave exactly
    // like a clean recovery. Any actual read failure must block the callback.
    let clean = fail_from == 0 || (fail_from == 3 && hits == 2);
    assert_eq!(fault.triggered(), !clean, "identity reads: {hits}");
    let request = match &key {
        ReceiptKey::Create { request_id, .. } => request_id,
        ReceiptKey::Stop {
            delete_request_id, ..
        } => delete_request_id,
    };
    let called = entered.load(SeqCst);
    for reader in [before, store.snapshot()] {
        let lookup = reader.lookup(&missing_q).0;
        let readback = reader.readback(&missing);
        if clean {
            assert_eq!(reader.lookup(request).0, "admitted");
            assert_eq!(
                reader.readback(&key).unwrap(),
                ReadbackEvidence::PendingAdmitted
            );
            assert_eq!(fault.failures(), 0);
            assert!(called);
            assert_eq!(lookup, "absent");
            assert_eq!(readback.unwrap(), ReadbackEvidence::Absent);
        } else {
            assert!(hits >= fail_from, "only {hits} identity reads");
            assert_eq!(
                (called, lookup, readback.is_err()),
                (false, "unknown", true),
                "recovery after identity read {fail_from} failed: {readback:?}"
            );
            let pending = reader.readback(&key);
            assert_eq!(
                (reader.lookup(request).0, pending.is_err()),
                ("unknown", true),
                "pending key after identity read {fail_from} failed: {pending:?}"
            );
        }
    }
}

#[tokio::test]
async fn r2_02_recovery_identity_controls() {
    if run_in_child() {
        return;
    }
    for key in [create(), stop()] {
        check_recovery_identity(key, 0).await;
    }
}

#[tokio::test]
async fn r2_02_recovery_identity_read_1_covers_pending_create() {
    if run_in_child() {
        return;
    }
    check_recovery_identity(create(), 1).await;
}

#[tokio::test]
async fn r2_02_recovery_identity_read_1_covers_pending_stop() {
    if run_in_child() {
        return;
    }
    check_recovery_identity(stop(), 1).await;
}

#[tokio::test]
async fn r2_02_recovery_identity_read_2_blocks_create() {
    if run_in_child() {
        return;
    }
    check_recovery_identity(create(), 2).await;
}

#[tokio::test]
async fn r2_02_recovery_identity_read_2_blocks_stop() {
    if run_in_child() {
        return;
    }
    check_recovery_identity(stop(), 2).await;
}

#[tokio::test]
async fn r2_02_recovery_identity_create_never_ignores_a_third_read_error() {
    if run_in_child() {
        return;
    }
    check_recovery_identity(create(), 3).await;
}

#[tokio::test]
async fn r2_02_recovery_identity_stop_never_ignores_a_third_read_error() {
    if run_in_child() {
        return;
    }
    check_recovery_identity(stop(), 3).await;
}

#[derive(Clone, Copy, Debug)]
enum RecoveryReread {
    Unchanged,
    Settled,
    OtherOwner,
}

// The first read finds an admitted key. Only a matching pending receipt on
// the writer's final read can give the caller permission to run recovery.
async fn check_recovery_reread(key: ReceiptKey, change: RecoveryReread) {
    use crate::boundary_tests::host_u3_cases_a_tests::OTHER;
    use serde_json::{Value, json};
    use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

    let dir = root("recovery-reread");
    let store = writer(&dir);
    let (ctx, _cancel, _clock) = context();
    admit_without_settlement(&ctx, &store, key.clone()).await;
    store.check_identity().unwrap();
    let request = match &key {
        ReceiptKey::Create { request_id, .. } => request_id,
        ReceiptKey::Stop {
            delete_request_id, ..
        } => delete_request_id,
    };
    let reader = store.snapshot();
    assert_eq!(reader.lookup(request).0, "admitted");
    assert_eq!(
        reader.readback(&key).unwrap(),
        ReadbackEvidence::PendingAdmitted
    );
    let path = dir.0.join("receipts").join(format!("{request}.json"));
    let entered = AtomicBool::new(false);
    let (_guard, pause) = points::arm_pause_before_second_record_read(&path);
    let recover =
        GuardedMutation::recover_pending_async::<(), _, _>(&ctx, &store, key.clone(), |_| async {
            entered.store(true, SeqCst);
            IssueResult::Uncertain {
                what: "pending".into(),
                inspection: "check receipt".into(),
            }
        });
    let change_on_disk = async {
        timeout(LIMIT, pause.wait_arrived())
            .await
            .expect("second receipt read");
        assert_eq!(pause.hits(), 2);
        let mut record: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert!(record["outcome"].is_null());
        assert_eq!(record["incarnationId"], ID);
        match change {
            RecoveryReread::Unchanged => {}
            RecoveryReread::Settled => {
                record["outcome"] = json!({
                    "kind": "created",
                    "outcomeDigest": format!("sha256:{}", "c".repeat(64)),
                });
                if matches!(key, ReceiptKey::Stop { .. }) {
                    record["storageRef"] = json!("storage-one");
                    record["extensions"]["scopeDigest"] =
                        json!(format!("sha256:{}", "b".repeat(64)));
                }
            }
            RecoveryReread::OtherOwner => {
                record["incarnationId"] = json!(OTHER);
                if matches!(key, ReceiptKey::Stop { .. }) {
                    record["attemptId"] = json!(OTHER);
                }
            }
        }
        if !matches!(change, RecoveryReread::Unchanged) {
            std::fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
        }
        pause.release();
    };
    let (result, ()) = tokio::join!(recover, change_on_disk);
    let state = reader.lookup(request).0;
    let read = reader.readback(&key);
    assert_eq!(
        entered.load(SeqCst),
        matches!(change, RecoveryReread::Unchanged),
        "callback for {change:?} on {key:?}, lookup {state}, readback {read:?}"
    );
    if matches!(change, RecoveryReread::Unchanged) {
        assert_eq!(state, "admitted");
        assert_eq!(read.unwrap(), ReadbackEvidence::PendingAdmitted);
        assert!(matches!(
            result.kind(),
            DispositionKind::PendingRecovery { .. }
        ));
    }
}

#[tokio::test]
async fn r2_02_recovery_reread_unchanged_pending_allows_recovery() {
    if run_in_child() {
        return;
    }
    for key in [create(), stop()] {
        check_recovery_reread(key, RecoveryReread::Unchanged).await;
    }
}

#[tokio::test]
async fn r2_02_recovery_reread_settled_blocks_create() {
    if run_in_child() {
        return;
    }
    check_recovery_reread(create(), RecoveryReread::Settled).await;
}

#[tokio::test]
async fn r2_02_recovery_reread_settled_blocks_stop() {
    if run_in_child() {
        return;
    }
    check_recovery_reread(stop(), RecoveryReread::Settled).await;
}

#[tokio::test]
async fn r2_02_recovery_reread_other_owner_blocks_create() {
    if run_in_child() {
        return;
    }
    check_recovery_reread(create(), RecoveryReread::OtherOwner).await;
}

#[tokio::test]
async fn r2_02_recovery_reread_other_owner_blocks_stop() {
    if run_in_child() {
        return;
    }
    check_recovery_reread(stop(), RecoveryReread::OtherOwner).await;
}

#[path = "host_receipt_sweep_tests.rs"]
mod sweep;
