//! GuardedMutation ports from u3_pending_port_tests. Use the real writer in all cases.
use crate::exec_core::{
    AttemptCancelHandle, AttemptId, Clock, CreateOutcome, DispositionKind, EpochCancelToken,
    ExecAbortReason, ExecCtx, GuardedMutation, GuardedReceiptAdmission, GuardedReceiptSettlement,
    IssueResult, ManualClock, MutationDisposition, OwnerBudget, ReadbackEvidence, ReceiptKey,
    SettledReceiptEvidence, SharedReceiptStore, StorageEvidence, ValidateDecision, outcome_digest,
    test_points as points,
};
use crate::boundary_tests::host_u3_cases_a_tests::{ID, LIMIT, open, root, run_in_child};
use crate::contract::FailureResidue;
use crate::boundary_tests::session_test_peer::FixtureRoot;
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
    store.ack_verified_for_test(&create(), "hepoch_019af584-0000-7abc-8123-456789abcdef").unwrap();
    assert!(GuardedMutation::readback(&store, &create()).is_err());
    assert!(store.seed_admitted_for_test(&create()).is_err());
}
