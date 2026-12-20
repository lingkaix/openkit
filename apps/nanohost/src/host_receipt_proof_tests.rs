//! A successful identity proof restores the shared frame. A new generation
//! on disk alone is insufficient when its final identity read fails.
use super::*;
use crate::contract::HostObjectWant::Run;
use crate::exec_core::{
    ReadbackEvidence, SharedReceiptStore, StorageEvidence, test_points as points,
};
use std::path::Path;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Proof {
    Check,
    Same,
    Advance,
}

const PROOFS: [Proof; 3] = [Proof::Check, Proof::Same, Proof::Advance];

fn identity_read(c: &Call) -> bool {
    c.op == Op::ReadFile && c.path.ends_with(".store-identity.json")
}

async fn prove(store: &SharedReceiptStore, op: Proof, generation: u64) -> std::io::Result<()> {
    match op {
        Proof::Check => store.check_identity(),
        Proof::Same => store.record_readiness_async(generation).await,
        Proof::Advance => store.record_readiness_async(generation + 1).await,
    }
}

fn disk_generation(files: &Path) -> u64 {
    let bytes = fs::read(files.join(".store-identity.json")).unwrap();
    let identity: Value = serde_json::from_slice(&bytes).unwrap();
    identity["lastReadinessGeneration"].as_u64().unwrap()
}

async fn lose_identity(files: &Path, store: &SharedReceiptStore, op: Proof) -> u64 {
    let reader = store.snapshot();
    let other = super::super::stop();
    assert_eq!(receipt_answers(store, &other), ("absent", "absent"));
    let generation = disk_generation(files);
    let renamed = AtomicBool::new(false);
    let (guard, trace) = arm_receipt_fs_sweep(files, move |c| {
        if c.op == Op::Rename && c.path.ends_with(".store-identity.json") {
            renamed.store(true, SeqCst);
        }
        if identity_read(c) && (op != Proof::Advance || renamed.load(SeqCst)) {
            Action::FailEio
        } else {
            Action::Proceed
        }
    });
    assert!(prove(store, op, generation).await.is_err());
    drop(guard);
    assert_eq!(trace.fault_hits(), 1);
    let expected = generation + u64::from(op == Proof::Advance);
    assert_eq!(disk_generation(files), expected);
    assert!(
        uncertain(&reader, &other),
        "{op:?} did not mask an absent key"
    );
    expected
}

async fn check_readers(retry: Proof) {
    if run_in_child() {
        return;
    }
    let mut failed = Vec::new();
    for fault in PROOFS {
        for (role, key, empty) in [
            ("Create", original(), t18_stop_key()),
            ("Stop", t18_stop_key(), original()),
        ] {
            let dir = root("proof-readers");
            let files = dir.0.join("receipts");
            let store = super::super::writer(&dir);
            let (ctx, _cancel, _clock) = context();
            admit_without_settlement(&ctx, &store, key.clone()).await;
            store.record_readiness_async(1).await.unwrap();
            let reader = store.snapshot();
            assert_eq!(receipt_answers(&store, &key), ("admitted", "admitted"));
            assert_eq!(receipt_answers(&store, &empty), ("absent", "absent"));
            let generation = lose_identity(&files, &store, fault).await;
            assert!(uncertain(&reader, &key) && uncertain(&reader, &empty));
            let (guard, trace) = arm_receipt_fs_sweep(&files, |_| Action::Proceed);
            prove(&store, retry, generation).await.unwrap();
            drop(guard);
            assert!(trace.calls().iter().any(identity_read));
            assert_eq!(
                disk_generation(&files),
                generation + u64::from(retry == Proof::Advance)
            );
            let present = receipt_answers(&store, &key);
            let absent = receipt_answers(&store, &empty);
            if present != ("admitted", "admitted")
                || absent != ("absent", "absent")
                || reader.lookup(request(&key)).0 != "admitted"
                || reader.lookup(request(&empty)).0 != "absent"
                || reader.readback(&key).is_err()
                || reader.readback(&empty).is_err()
            {
                failed.push((fault, role, present, absent));
            }
        }
    }
    assert!(
        failed.is_empty(),
        "{retry:?} succeeded but answers stayed masked: {failed:?}"
    );
}

#[tokio::test]
async fn r3_fix2_check_restores_readers() {
    check_readers(Proof::Check).await;
}

#[tokio::test]
async fn r3_fix2_same_generation_restores_readers() {
    check_readers(Proof::Same).await;
}

#[tokio::test]
async fn r3_fix2_advance_restores_readers_after_proof() {
    check_readers(Proof::Advance).await;
}

#[tokio::test]
async fn r3_fix2_run_after_identity_retry() {
    if run_in_child() {
        return;
    }
    let mut delayed = Vec::new();
    for fault in [
        None,
        Some(Proof::Check),
        Some(Proof::Same),
        Some(Proof::Advance),
    ] {
        for retry in [
            None,
            Some(Proof::Check),
            Some(Proof::Same),
            Some(Proof::Advance),
        ] {
            let dir = root("readiness-run");
            let files = dir.0.join("receipts");
            let (_host, mut s) = session(&dir.0);
            let store = &s.shared_receipts;
            store.record_readiness_async(1).await.unwrap();
            let generation = match fault {
                Some(op) => lose_identity(&files, store, op).await,
                None => 1,
            };
            if let Some(op) = retry {
                let (_guard, trace) = arm_receipt_fs_sweep(&files, |_| Action::Proceed);
                prove(store, op, generation).await.unwrap();
                assert!(trace.calls().iter().any(identity_read));
            }
            let answers = receipt_answers(store, &original());
            let event = frame(&mut s, 1, vec![sandbox(ID, Run)]).await;
            let actions = s.control.step(event, s.clock.now());
            let grants = actions
                .iter()
                .filter(|a| {
                    matches!(a,
                        ControlAction::SpawnAttempt { grant, .. } if grant.key.object_id == ID
                    )
                })
                .count();
            if fault.is_some() && retry.is_none() {
                assert_eq!(answers, ("unknown", "unknown"));
                assert_eq!(grants, 0);
                let queued = status(&mut s, ID);
                assert_eq!(queued["phase"], "queued");
                assert_eq!(queued["waitsFor"], json!(["receipt_index"]));
            } else if grants != 1 || answers != ("absent", "absent") {
                delayed.push((
                    fault,
                    retry,
                    grants,
                    answers,
                    status(&mut s, ID)["phase"].clone(),
                ));
            }
        }
    }
    assert!(
        delayed.is_empty(),
        "Run delayed after identity proof: {delayed:?}"
    );
}

// Retire and ReleaseOwner have no caller reply. Cancel the next command
// while it is paused before admission. It cannot perform an identity check.
async fn wait_for_writer(store: &SharedReceiptStore, key: &ReceiptKey) {
    let (_guard, pause) = points::arm_writer_before_admission();
    let (ctx, cancel, _clock) = context();
    let (result, ()) = tokio::join!(no_issue(&ctx, store, key.clone()), async {
        timeout(LIMIT, pause.wait_arrived()).await.unwrap();
        cancel.cancel();
        pause.release();
    });
    assert!(matches!(result.kind(), DispositionKind::NoIssue { .. }));
}

async fn key_command(cmd: Command, key: &ReceiptKey, fault: Proof, release_only: bool) {
    let dir = root("proof-command");
    let files = dir.0.join("receipts");
    let (_host, mut s) = session(&dir.0);
    let store = s.shared_receipts.clone();
    let reader = store.snapshot();
    let (ctx, _cancel, _clock) = context();
    let other = super::super::stop();
    store.record_readiness_async(1).await.unwrap();
    if matches!(cmd, Command::Recover | Command::RecoveredSettle) {
        admit_without_settlement(&ctx, &store, key.clone()).await;
        store.check_identity().unwrap();
    }
    let armed = OnceLock::new();
    let mask = || async {
        lose_identity(&files, &store, fault).await;
        assert!(uncertain(&reader, key));
        assert!(
            armed
                .set(arm_receipt_fs_sweep(&files, |_| Action::Proceed))
                .is_ok()
        );
    };
    let finish = || async {
        // Acquire the real permit while healthy, then lose identity before
        // the writer receives the settlement or the permit is dropped.
        mask().await;
        if release_only {
            pending()
        } else {
            IssueResult::Proved {
                value: (),
                settlement: Some(memory::settlement(key)),
            }
        }
    };
    let expected = match cmd {
        Command::Admit => {
            mask().await;
            admit_without_settlement(&ctx, &store, key.clone()).await;
            ("admitted", "admitted")
        }
        Command::Recover => {
            mask().await;
            let mut calls = 0;
            let _ = GuardedMutation::recover_pending_async(&ctx, &store, key.clone(), |_| {
                calls += 1;
                ready(pending())
            })
            .await;
            assert_eq!(calls, 1);
            ("admitted", "admitted")
        }
        Command::Retire => {
            let permit = retirement(&mut s, matches!(key, ReceiptKey::Stop { .. })).await;
            mask().await;
            store.enqueue_retire(permit);
            wait_for_writer(&store, key).await;
            ("retired", "unknown")
        }
        Command::Settle | Command::RecoveredSettle => {
            let result = if cmd == Command::Settle {
                GuardedMutation::guarded_with_receipt(
                    &ctx,
                    &store,
                    key.clone(),
                    |_| ready(ValidateDecision::Proceed(())),
                    |_, _| finish(),
                )
                .await
            } else {
                GuardedMutation::recover_pending_async(&ctx, &store, key.clone(), |_| finish())
                    .await
            };
            if release_only {
                assert!(matches!(
                    result.kind(),
                    DispositionKind::PendingRecovery { .. }
                ));
                wait_for_writer(&store, key).await;
                ("unknown", "unknown")
            } else {
                assert!(matches!(
                    result.kind(),
                    DispositionKind::ProvedOutcome {
                        value: Some(()),
                        ..
                    }
                ));
                ("settled", "settled")
            }
        }
    };
    let (guard, trace) = armed
        .into_inner()
        .expect("command did not reach identity fault");
    drop(guard);
    assert_eq!(
        receipt_answers(&store, key),
        expected,
        "{cmd:?} after {fault:?}"
    );
    if release_only {
        // ReleaseOwner has no identity proof, even if generation increased.
        assert_eq!(trace.call_count(), 0);
        assert!(uncertain(&reader, &other));
        let mut calls = 0;
        let _ = GuardedMutation::recover_pending_async(&ctx, &store, key.clone(), |_| {
            calls += 1;
            ready(pending())
        })
        .await;
        assert_eq!(calls, 1, "released permit still held");
    } else {
        assert!(
            trace.calls().iter().any(identity_read),
            "{cmd:?} after {fault:?}"
        );
    }
    assert_eq!(receipt_answers(&store, &other), ("absent", "absent"));
    assert_eq!(reader.lookup(request(&other)).0, "absent");
}

#[tokio::test]
async fn r3_fix2_key_commands_restore_identity() {
    if run_in_child() {
        return;
    }
    for cmd in [
        Command::Admit,
        Command::Settle,
        Command::Recover,
        Command::RecoveredSettle,
        Command::Retire,
    ] {
        for key in [original(), t18_stop_key()] {
            for fault in PROOFS {
                key_command(cmd, &key, fault, false).await;
            }
        }
        eprintln!("U3 case=identity_restore command={cmd:?} roles=2 errors=3");
    }
}

#[tokio::test]
async fn r3_fix2_owner_release_is_not_an_identity_proof() {
    if run_in_child() {
        return;
    }
    for cmd in [Command::Settle, Command::RecoveredSettle] {
        for key in [original(), t18_stop_key()] {
            for fault in PROOFS {
                key_command(cmd, &key, fault, true).await;
            }
        }
    }
}

#[tokio::test]
async fn r3_healthy_advance_keeps_concurrent_readers_live() {
    if run_in_child() {
        return;
    }
    const EPOCH: &str = "hepoch_019af584-0000-7abc-8123-456789abcdef";
    let dir = root("healthy-advance");
    let files = dir.0.join("receipts");
    let store = super::super::writer(&dir);
    let reader = store.snapshot();
    let (ctx, _cancel, _clock) = context();
    let create_key = original();
    let stop_key = t18_stop_key();

    store.seed_admitted_for_test(&create_key).unwrap();
    store
        .seed_settled_for_test(
            &create_key,
            GuardedReceiptSettlement::CreatePreDispatchFailed {
                storage_evidence: StorageEvidence::DetachedAvailable,
                outcome_digest: digest(),
            },
        )
        .unwrap();
    admit_without_settlement(&ctx, &store, stop_key.clone()).await;
    store.record_readiness_async(1).await.unwrap();

    assert_eq!(
        reader.readback(&stop_key),
        Ok(ReadbackEvidence::PendingAdmitted)
    );
    assert_eq!(store.lookup_receipt(request(&create_key)).0, "settled");
    assert_eq!(
        store.settled_unmaterialized_create_evidence(
            request(&create_key),
            EPOCH,
            "collection-fixture",
            ID,
            ID,
            "storage-one",
            1,
        ),
        Ok(Some(StorageEvidence::DetachedAvailable))
    );

    let (_pause_guard, pause) =
        points::arm_pause_before_second_record_read(&files.join(".store-identity.json"));
    let (advance_res, observed) = tokio::join!(store.record_readiness_async(2), async {
        timeout(LIMIT, pause.wait_arrived())
            .await
            .expect("second identity read");
        let hits = pause.hits();
        let stop_readback = reader.readback(&stop_key);
        let create_lookup = store.lookup_receipt(request(&create_key)).0;
        let create_evidence = store.settled_unmaterialized_create_evidence(
            request(&create_key),
            EPOCH,
            "collection-fixture",
            ID,
            ID,
            "storage-one",
            1,
        );
        pause.release();
        (hits, stop_readback, create_lookup, create_evidence)
    });
    drop(_pause_guard);
    advance_res.unwrap();

    let (hits, stop_readback, create_lookup, create_evidence) = observed;
    assert_eq!(hits, 2);
    assert_eq!(
        stop_readback,
        Ok(ReadbackEvidence::PendingAdmitted),
        "healthy RecordReadiness(2) masked Stop readback mid-guard; lookup={create_lookup}, create_evidence={create_evidence:?}"
    );
    assert_eq!(
        create_lookup, "settled",
        "healthy RecordReadiness(2) masked Create lookup mid-guard"
    );
    assert_eq!(
        create_evidence,
        Ok(Some(StorageEvidence::DetachedAvailable)),
        "healthy RecordReadiness(2) dropped Create DetachedAvailable evidence mid-guard"
    );

    // Negative control: real post-rename EIO on generation 3 MUST mask readers.
    let generation = lose_identity(&files, &store, Proof::Advance).await;
    assert_eq!(generation, 3);
    assert!(reader.readback(&stop_key).is_err());
    assert_eq!(store.lookup_receipt(request(&create_key)).0, "unknown");
    assert!(
        store
            .settled_unmaterialized_create_evidence(
                request(&create_key),
                EPOCH,
                "collection-fixture",
                ID,
                ID,
                "storage-one",
                1,
            )
            .is_err()
    );
}
