//! Recovery must agree with the last committed record, even after a read fault.
use super::*;
use crate::exec_core::SharedReceiptStore;
use std::path::Path;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Memory {
    Pending,
    Settled,
    Quarantined,
    IdentityUncertain,
}

fn identity_read(call: &Call) -> bool {
    call.op == Op::ReadFile && call.path.ends_with(".store-identity.json")
}

fn identity_error(files: &Path, store: &SharedReceiptStore) {
    let (_guard, trace) = arm_receipt_fs_sweep(files, |call| {
        if identity_read(call) {
            Action::FailEio
        } else {
            Action::Proceed
        }
    });
    assert!(store.check_identity().is_err());
    assert_eq!(trace.fault_hits(), 1);
}

async fn quarantine(files: &Path, store: &SharedReceiptStore, key: &ReceiptKey, epoch: &str) {
    let target = files.join(format!(".{}.tmp", request(key)));
    let (_guard, trace) = arm_receipt_fs_sweep(files, move |call| {
        if call.op == Op::IsMissing && call.path == target {
            Action::FailEio
        } else {
            Action::Proceed
        }
    });
    if receipt_answers(store, key).0 == "settled" {
        assert!(store.ack_verified_for_test(key, epoch).is_err());
    } else {
        let (ctx, _cancel, _clock) = context();
        let _ = GuardedMutation::recover_pending_async::<(), _, _>(
            &ctx,
            store,
            key.clone(),
            |_| async { panic!("recovery despite staging error") },
        )
        .await;
    }
    assert_eq!(trace.fault_hits(), 1);
    assert!(uncertain(&store.snapshot(), key));
    assert_eq!(
        receipt_answers(store, &super::super::stop()),
        ("absent", "absent")
    );
}

pub(super) fn settlement(key: &ReceiptKey) -> GuardedReceiptSettlement {
    match key {
        ReceiptKey::Create { .. } => GuardedReceiptSettlement::CreateCreated {
            outcome_digest: digest(),
        },
        ReceiptKey::Stop { .. } => GuardedReceiptSettlement::StopDeleted {
            storage_ref: "storage-one".into(),
            scope_digest: format!("sha256:{}", "b".repeat(64)),
            attachment_generation: 1,
            outcome_digest: digest(),
        },
    }
}

async fn recovery_after_fault(state: Memory, settled: bool) {
    let mut failures = Vec::new();
    for key in [original(), t18_stop_key()] {
        for changed in [false, true] {
            let dir = root("memory-recovery");
            let files = dir.0.join("receipts");
            let path = files.join(format!("{}.json", request(&key)));
            let (_host, s) = session(&dir.0);
            let store = &s.shared_receipts;
            let (ctx, _cancel, _clock) = context();
            let mut admitted = Vec::new();
            let issued = GuardedMutation::guarded_with_receipt(
                &ctx,
                store,
                key.clone(),
                |_| ready(ValidateDecision::Proceed(())),
                |_, _| {
                    admitted = fs::read(&path).unwrap();
                    ready(if settled {
                        IssueResult::Proved {
                            value: (),
                            settlement: Some(settlement(&key)),
                        }
                    } else {
                        pending()
                    })
                },
            )
            .await;
            assert_eq!(
                matches!(issued.kind(), DispositionKind::ProvedOutcome { .. }),
                settled
            );
            store.check_identity().unwrap();
            let definite = if settled { "settled" } else { "admitted" };
            assert_eq!(receipt_answers(store, &key), (definite, definite));
            assert!(!admitted.is_empty());
            let before = store.snapshot();
            match state {
                Memory::IdentityUncertain => identity_error(&files, store),
                Memory::Quarantined => {
                    quarantine(&files, store, &key, &s.worker_env.physical_epoch).await;
                }
                Memory::Pending | Memory::Settled => {}
            }
            let hidden = matches!(state, Memory::IdentityUncertain | Memory::Quarantined);
            assert_eq!(uncertain(&before, &key), hidden);
            if !settled && changed {
                let mut record: Value = serde_json::from_slice(&admitted).unwrap();
                change_record(&mut record, Fault::Scope);
                fs::write(&path, serde_json::to_vec(&record).unwrap()).unwrap();
            }
            let disk = fs::read(&path).unwrap();
            assert_eq!(admitted != disk, settled || changed);
            let target = path.clone();
            let (guard, trace) = arm_receipt_fs_sweep(&files, move |call| {
                if settled && changed && call.op == Op::ReadFile && call.path == target {
                    Action::ReturnBytes(admitted.clone())
                } else {
                    Action::Proceed
                }
            });
            let mut callbacks = 0;
            let result = GuardedMutation::recover_pending_async(&ctx, store, key.clone(), |_| {
                callbacks += 1;
                ready(pending())
            })
            .await;
            drop(guard);
            assert_eq!(fs::read(&path).unwrap(), disk);
            let after = receipt_answers(store, &key);
            let replay = matches!(
                result.kind(),
                DispositionKind::ProvedOutcome {
                    replayed: Some(_),
                    ..
                }
            );
            let calls = trace.calls();
            let identity_reads = calls.iter().filter(|c| identity_read(c)).count();
            let reads = calls
                .iter()
                .filter(|c| c.op == Op::ReadFile && c.path == path)
                .count();
            let unknown = matches!(result.kind(), DispositionKind::PendingRecovery { .. })
                && after == ("unknown", "unknown")
                && uncertain(&before, &key);
            let correct = if state == Memory::Quarantined {
                // A per-key quarantine can only end on reopen.
                calls.is_empty() && callbacks == 0 && unknown
            } else if settled {
                // IdentityUncertain masks the committed frame. After the
                // recheck, replay from memory without consulting stale bytes.
                (state != Memory::IdentityUncertain || identity_reads > 0)
                    && reads == 0
                    && callbacks == 0
                    && replay
                    && after == ("settled", "settled")
            } else if changed {
                callbacks == 0 && unknown
            } else {
                reads == 2 && callbacks == 1 && !replay && after == ("admitted", "admitted")
            };
            if !correct {
                failures.push((
                    request(&key).to_owned(),
                    changed,
                    calls.len(),
                    reads,
                    trace.fault_hits(),
                    callbacks,
                    replay,
                    after,
                ));
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{state:?} settled={settled} inconsistent recovery: {failures:?}"
    );
}

#[tokio::test]
async fn r3_fix1_committed_recovery_controls() {
    if run_in_child() {
        return;
    }
    recovery_after_fault(Memory::Pending, false).await;
    recovery_after_fault(Memory::Settled, true).await;
}

#[tokio::test]
async fn r3_fix1_identity_uncertain_stale_pending() {
    if run_in_child() {
        return;
    }
    recovery_after_fault(Memory::IdentityUncertain, true).await;
}

#[tokio::test]
async fn r3_fix1_identity_uncertain_changed_scope() {
    if run_in_child() {
        return;
    }
    recovery_after_fault(Memory::IdentityUncertain, false).await;
}

#[tokio::test]
async fn r3_fix1_quarantined_stale_pending() {
    if run_in_child() {
        return;
    }
    recovery_after_fault(Memory::Quarantined, true).await;
}

#[tokio::test]
async fn r3_fix1_quarantined_changed_scope() {
    if run_in_child() {
        return;
    }
    recovery_after_fault(Memory::Quarantined, false).await;
}

// Each row first runs without a fault. Replay and refusal rows should not
// touch the disk, so arm a first-read fault in those rows and check zero hits.
async fn matrix_case(
    cmd: Command,
    key: &ReceiptKey,
    state: Memory,
    fail_at: Option<usize>,
) -> Vec<usize> {
    let dir = root("receipt-state");
    let files = dir.0.join("receipts");
    let (_host, mut s) = session(&dir.0);
    let store = s.shared_receipts.clone();
    let (ctx, _cancel, _clock) = context();
    let stop = matches!(key, ReceiptKey::Stop { .. });
    let permit = if cmd == Command::Retire && state != Memory::Pending {
        Some(retirement(&mut s, stop).await)
    } else {
        admit_without_settlement(&ctx, &store, key.clone()).await;
        store.check_identity().unwrap();
        if state == Memory::Settled {
            store.seed_settled_for_test(key, settlement(key)).unwrap();
        }
        None
    };
    let epoch = &s.worker_env.physical_epoch;
    let initial = match state {
        Memory::Pending => "admitted",
        Memory::Settled => "settled",
        Memory::Quarantined => {
            quarantine(&files, &store, key, epoch).await;
            "unknown"
        }
        Memory::IdentityUncertain => {
            identity_error(&files, &store);
            "unknown"
        }
    };
    let reader = store.snapshot();
    assert_eq!(receipt_answers(&store, key), (initial, initial));
    let path = files.join(format!("{}.json", request(key)));
    let before = fs::read(&path).unwrap();
    let (guard, trace) = arm_receipt_fs_sweep(&files, move |call| {
        if identity_read(call) && (fail_at == Some(call.seq) || fail_at == Some(0)) {
            Action::FailEio
        } else {
            Action::Proceed
        }
    });
    let mut callbacks = 0;
    let proved = match cmd {
        Command::Admit => {
            let result = no_issue(&ctx, &store, key.clone()).await;
            matches!(result.kind(), DispositionKind::ProvedOutcome { .. })
        }
        Command::RecoveredSettle => unreachable!("covered with a live RecoveryPermit"),
        Command::Settle => {
            // Submit WriteSettled even when a second live permit is impossible.
            store.seed_settled_for_test(key, settlement(key)).is_ok()
        }
        Command::Recover => {
            let result = GuardedMutation::recover_pending_async(&ctx, &store, key.clone(), |_| {
                callbacks += 1;
                ready(pending())
            })
            .await;
            matches!(result.kind(), DispositionKind::ProvedOutcome { .. })
        }
        Command::Retire => {
            if let Some(permit) = permit {
                // Wait for the next command on the same writer, cancelling it
                // before admission so it cannot restore identity health.
                let (_pause_guard, pause) =
                    crate::exec_core::test_points::arm_writer_before_admission();
                let (barrier, cancel, _clock) = context();
                store.enqueue_retire(permit);
                let (result, ()) = tokio::join!(no_issue(&barrier, &store, key.clone()), async {
                    timeout(LIMIT, pause.wait_arrived()).await.unwrap();
                    cancel.cancel();
                    pause.release();
                });
                assert!(matches!(result.kind(), DispositionKind::NoIssue { .. }));
                reader.lookup(request(key)).0 == "retired"
            } else {
                // Pending is ineligible for a T18 permit.
                store.ack_verified_for_test(key, epoch).is_ok()
            }
        }
    };
    drop(guard);
    let reads: Vec<_> = trace
        .calls()
        .into_iter()
        .filter(identity_read)
        .map(|c| c.seq)
        .collect();
    let after = receipt_answers(&store, key);
    let label = format!("{cmd:?} {state:?} stop={stop} fail_at={fail_at:?}");
    if let Some(seq) = fail_at.filter(|&seq| seq > 0) {
        assert_eq!(trace.fault_hits(), 1, "{label}");
        assert!(reads.contains(&seq));
        assert_eq!((callbacks, proved), (0, false), "{label}");
        assert!(uncertain(&reader, key), "{label}: {after:?}");
        assert!(uncertain(&reader, &super::super::stop()), "{label}");
        assert_eq!(after, ("unknown", "unknown"), "{label}");
        // A retry is a new command and can restore identity health.
        if reads.len() == 1 && state == Memory::IdentityUncertain {
            assert_eq!(fs::read(&path).unwrap(), before, "{label}");
        }
    } else {
        assert_eq!(trace.fault_hits(), 0, "{label}");
        if fail_at == Some(0) || state == Memory::Quarantined {
            assert_eq!(trace.call_count(), 0, "{label}");
        }
        if state == Memory::IdentityUncertain {
            assert!(!reads.is_empty(), "{label}: missing identity recheck");
            assert_eq!(
                receipt_answers(&store, &super::super::stop()),
                ("absent", "absent")
            );
        }
        let expected = match (cmd, state) {
            (Command::RecoveredSettle, _) => unreachable!(),
            (_, Memory::Quarantined) => (false, 0, ("unknown", "unknown")),
            (Command::Retire, Memory::Pending) => (false, 0, ("admitted", "admitted")),
            (Command::Retire, _) => (true, 0, ("retired", "unknown")),
            // Create rejects a duplicate settlement. An exact Stop is idempotent.
            (Command::Settle, Memory::Settled) => (stop, 0, ("settled", "settled")),
            (Command::Settle, _) | (_, Memory::Settled) => (true, 0, ("settled", "settled")),
            (Command::Recover, _) => (false, 1, ("admitted", "admitted")),
            (Command::Admit, _) => (false, 0, ("admitted", "admitted")),
        };
        assert_eq!((proved, callbacks, after), expected, "{label}");
        if after.0 == "retired" {
            assert!(!path.exists());
        } else if cmd != Command::Settle || state == Memory::Quarantined {
            assert_eq!(fs::read(path).unwrap(), before);
        }
    }
    reads
}

#[tokio::test]
async fn r3_fix1_command_memory_identity_matrix() {
    if run_in_child() {
        return;
    }
    for cmd in [
        Command::Admit,
        Command::Settle,
        Command::Recover,
        Command::Retire,
    ] {
        for (role, key) in [("Create", original()), ("Stop", t18_stop_key())] {
            let mut errors = 0;
            let mut no_io = 0;
            for state in [
                Memory::Pending,
                Memory::Settled,
                Memory::Quarantined,
                Memory::IdentityUncertain,
            ] {
                let reads = matrix_case(cmd, &key, state, None).await;
                if reads.is_empty() {
                    matrix_case(cmd, &key, state, Some(0)).await;
                    no_io += 1;
                } else {
                    for seq in reads {
                        matrix_case(cmd, &key, state, Some(seq)).await;
                        errors += 1;
                    }
                }
            }
            eprintln!(
                "U3 case=memory command={cmd:?} role={role} states=4 identity_errors={errors} no_io={no_io}"
            );
        }
    }
}

async fn recheck_nonpending(key: &ReceiptKey, retired: bool, fail_at: usize) -> usize {
    let dir = root("missing-retired");
    let files = dir.0.join("receipts");
    let (_host, mut s) = session(&dir.0);
    if retired {
        let permit = retirement(&mut s, matches!(key, ReceiptKey::Stop { .. })).await;
        s.shared_receipts.enqueue_retire(permit);
    }
    let store = &s.shared_receipts;
    store.check_identity().unwrap();
    let expected = if retired {
        ("retired", "unknown")
    } else {
        ("absent", "absent")
    };
    assert_eq!(receipt_answers(store, key), expected);
    identity_error(&files, store);
    assert!(uncertain(&store.snapshot(), key));

    let (ctx, _cancel, _clock) = context();
    let (guard, trace) = arm_receipt_fs_sweep(&files, move |call| {
        if call.seq == fail_at {
            Action::FailEio
        } else {
            Action::Proceed
        }
    });
    let result =
        GuardedMutation::recover_pending_async::<(), _, _>(&ctx, store, key.clone(), |_| async {
            panic!("no pending receipt for recovery")
        })
        .await;
    drop(guard);
    assert!(!matches!(
        result.kind(),
        DispositionKind::ProvedOutcome { .. }
    ));
    assert_eq!(trace.fault_hits(), usize::from(fail_at != 0));
    if fail_at == 0 {
        assert!(trace.call_count() > 0);
        assert_eq!(receipt_answers(store, key), expected);
    } else {
        assert!(
            uncertain(&store.snapshot(), key),
            "retired={retired} fail_at={fail_at}"
        );
    }
    trace.call_count()
}

#[tokio::test]
async fn r3_fix1_missing_and_retired_never_start_recovery() {
    if run_in_child() {
        return;
    }
    for (role, key) in [("Create", original()), ("Stop", t18_stop_key())] {
        for retired in [false, true] {
            let calls = recheck_nonpending(&key, retired, 0).await;
            for seq in 1..=calls {
                recheck_nonpending(&key, retired, seq).await;
            }
            eprintln!("U3 case=nonpending role={role} retired={retired} calls={calls}");
        }
    }
}

// Exercise the two live WriteSettled permits. Lose identity *after* the
// permit is issued, so only the settlement can restore it.
async fn live_settlement(key: &ReceiptKey, recovered: bool, fail_at: usize) -> Vec<usize> {
    let dir = root("live-settle");
    let files = dir.0.join("receipts");
    let store = super::super::writer(&dir);
    let (ctx, _cancel, _clock) = context();
    let mut armed = None;
    let mut complete = || {
        assert_eq!(receipt_answers(&store, key), ("admitted", "admitted"));
        identity_error(&files, &store);
        assert!(uncertain(&store.snapshot(), key));
        armed = Some(arm_receipt_fs_sweep(&files, move |call| {
            if call.seq == fail_at && identity_read(call) {
                Action::FailEio
            } else {
                Action::Proceed
            }
        }));
        ready(IssueResult::Proved {
            value: (),
            settlement: Some(settlement(key)),
        })
    };
    let result = if recovered {
        admit_without_settlement(&ctx, &store, key.clone()).await;
        store.check_identity().unwrap();
        GuardedMutation::recover_pending_async(&ctx, &store, key.clone(), |_| complete()).await
    } else {
        GuardedMutation::guarded_with_receipt(
            &ctx,
            &store,
            key.clone(),
            |_| ready(ValidateDecision::Proceed(())),
            |_, _| complete(),
        )
        .await
    };
    let (guard, trace) = armed.expect("live settlement did not run");
    drop(guard);
    let reads: Vec<_> = trace
        .calls()
        .into_iter()
        .filter(identity_read)
        .map(|c| c.seq)
        .collect();
    assert_eq!(trace.fault_hits(), usize::from(fail_at != 0));
    if fail_at == 0 {
        assert!(
            !reads.is_empty(),
            "no identity check on settlement recovered={recovered}"
        );
        assert!(matches!(
            result.kind(),
            DispositionKind::ProvedOutcome {
                value: Some(()),
                ..
            }
        ));
        assert_eq!(receipt_answers(&store, key), ("settled", "settled"));
    } else {
        assert!(matches!(
            result.kind(),
            DispositionKind::PendingRecovery { .. }
        ));
        assert!(uncertain(&store.snapshot(), key));
        assert!(uncertain(&store.snapshot(), &super::super::stop()));
    }
    reads
}

async fn check_live_settlement(recovered: bool) {
    if run_in_child() {
        return;
    }
    for (role, key) in [("Create", original()), ("Stop", t18_stop_key())] {
        let reads = live_settlement(&key, recovered, 0).await;
        for &seq in &reads {
            live_settlement(&key, recovered, seq).await;
        }
        eprintln!(
            "U3 case=live_settle role={role} recovered={recovered} identity_errors={}",
            reads.len()
        );
    }
}

#[tokio::test]
async fn r3_fix1_settle_rechecks_identity() {
    check_live_settlement(false).await;
}

#[tokio::test]
async fn r3_fix1_recovered_settle_rechecks_identity() {
    check_live_settlement(true).await;
}

#[tokio::test]
async fn r3_fix1_new_admission_after_identity_error() {
    if run_in_child() {
        return;
    }
    for key in [original(), t18_stop_key()] {
        let dir = root("new-admit");
        let store = super::super::writer(&dir);
        let (ctx, _cancel, _clock) = context();
        let other = super::super::stop();
        admit_without_settlement(&ctx, &store, other.clone()).await;
        store.check_identity().unwrap();
        let reader = store.snapshot();
        identity_error(&dir.0.join("receipts"), &store);
        assert!(uncertain(&reader, &key) && uncertain(&reader, &other));
        admit_without_settlement(&ctx, &store, key.clone()).await;
        for expected in [&key, &other] {
            assert_eq!(receipt_answers(&store, expected), ("admitted", "admitted"));
            assert_eq!(reader.lookup(request(expected)).0, "admitted");
        }
    }
}
