//! Clean room 3. Record each command's actual file calls, then repeat the
//! command in a fresh store with one intervention at each recorded position.
use super::{
    ID, LIMIT, admit_without_settlement, context, no_issue, receipt_answers, root, run_in_child,
};
use crate::SessionControlLoop;
use crate::boundary_tests::{
    create_receipt_witness_tests::resident,
    host_u3_cases_a_tests::{OTHER, frame, original, send, session, status, t18_stop_key},
    host_u3_cases_b_tests::seed_stop,
    release_recut_tests::sandbox,
};
use crate::contract::HostObjectWant::{Absent, Forget};
use crate::exec_core::{
    Clock, ControlAction, DispositionKind, GuardedMutation, GuardedReceiptSettlement, IssueResult,
    ReceiptIndexSnapshot, ReceiptKey, ReceiptRetirePermit, ValidateDecision,
    test_points::{
        ReceiptFsAction as Action, ReceiptFsCall as Call, ReceiptFsOp as Op, arm_receipt_fs_sweep,
    },
};
use serde_json::{Value, json};
use std::fs;
use std::future::ready;
use std::sync::{
    Arc, OnceLock,
    atomic::{AtomicBool, Ordering::SeqCst},
};
use tokio::time::timeout;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Command {
    Admit,
    Settle,
    Recover,
    RecoveredSettle,
    Retire,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Fault {
    Eio,
    Staging,
    Identity,
    State,
    Owner,
    Kind,
    Scope,
    Digest,
}

fn request(key: &ReceiptKey) -> &str {
    match key {
        ReceiptKey::Create { request_id, .. } => request_id,
        ReceiptKey::Stop {
            delete_request_id, ..
        } => delete_request_id,
    }
}

fn digest() -> String {
    format!("sha256:{}", "c".repeat(64))
}

fn change_record(record: &mut Value, fault: Fault) {
    let stop = record["operation"] == "sandbox.delete";
    let pending = record["outcome"].is_null();
    // Pending records have no kind or digest. For those two probes, supply
    // a settled record with a different kind or digest than the state probe.
    if pending && matches!(fault, Fault::State | Fault::Kind | Fault::Digest) {
        record["outcome"] = json!({"kind": "created", "outcomeDigest": digest()});
        if stop {
            record["storageRef"] = json!("storage-one");
            record["extensions"] = json!({"scopeDigest": format!("sha256:{}", "b".repeat(64))});
        }
    }
    match fault {
        Fault::State if pending => {}
        Fault::State => record["outcome"] = Value::Null,
        Fault::Owner => {
            record["incarnationId"] = json!(OTHER);
            if stop {
                record["attemptId"] = json!(OTHER);
            }
        }
        Fault::Kind => {
            record["outcome"]["kind"] = json!("effect_failed");
            record["outcome"]["storageEvidence"] = json!({"kind": "not_touched"});
        }
        Fault::Scope => {
            record["extensions"]["scopeDigest"] = json!(format!("sha256:{}", "f".repeat(64)));
        }
        Fault::Digest => {
            record["outcome"]["outcomeDigest"] = json!(format!("sha256:{}", "d".repeat(64)));
        }
        Fault::Identity => {
            let generation = record["lastReadinessGeneration"].as_u64().unwrap();
            record["lastReadinessGeneration"] = json!(generation + 1);
        }
        Fault::Eio | Fault::Staging => unreachable!(),
    }
}

fn inject(call: &Call, fault: Fault, changed: &OnceLock<Vec<u8>>) -> Action {
    match fault {
        Fault::Eio => Action::FailEio,
        Fault::Staging => {
            assert_eq!(call.op, Op::IsMissing);
            fs::write(&call.path, b"uncommitted").unwrap();
            Action::ReturnPresent
        }
        _ => {
            assert_eq!(call.op, Op::ReadFile);
            let original: Value = serde_json::from_slice(&fs::read(&call.path).unwrap()).unwrap();
            let mut record = original.clone();
            change_record(&mut record, fault);
            assert_ne!(record, original);
            let bytes = serde_json::to_vec(&record).unwrap();
            if fault != Fault::Identity {
                // Change the actual file too so a later overwrite or unlink is observable.
                fs::write(&call.path, &bytes).unwrap();
                changed.set(bytes.clone()).unwrap();
            }
            Action::ReturnBytes(bytes)
        }
    }
}

fn uncertain(reader: &ReceiptIndexSnapshot, key: &ReceiptKey) -> bool {
    reader.lookup(request(key)).0 == "unknown" && reader.readback(key).is_err()
}

// Use both real T18 permits from a single Forget. Submit just the selected
// command, so the other receipt cannot add file calls to this trace.
async fn retirement(s: &mut SessionControlLoop, stop: bool) -> ReceiptRetirePermit {
    let store = &s.shared_receipts;
    seed_stop(store, ID);
    store.seed_admitted_for_test(&original()).unwrap();
    store
        .seed_settled_for_test(
            &original(),
            GuardedReceiptSettlement::CreateCreated {
                outcome_digest: digest(),
            },
        )
        .unwrap();
    resident(s, "native-id".into());
    send(s, 2, vec![sandbox(ID, Absent)]).await;
    assert_eq!(status(s, ID)["phase"], "absent");
    let event = frame(s, 3, vec![sandbox(ID, Forget)]).await;
    let mut permits = s
        .control
        .step(event, s.clock.now())
        .into_iter()
        .find_map(|action| match action {
            ControlAction::RetireSandboxReceipts { permits, .. } => Some(permits),
            _ => None,
        })
        .expect("T18 retirement");
    assert_eq!(permits.len(), 2);
    // T18 emits Create first and Stop second. The clean run checks which key retired.
    permits.remove(usize::from(stop))
}

fn pending() -> IssueResult<()> {
    IssueResult::Uncertain {
        what: "pending".into(),
        inspection: "check receipt".into(),
    }
}

async fn exercise(cmd: Command, key: &ReceiptKey, faults: &[(usize, Fault)]) -> Vec<Call> {
    run_command(cmd, key, faults, None).await.0
}

// Reuse the same command and trace for the writer exit sweep. The second
// result records whether the old reader stopped giving definite answers.
async fn run_command(
    cmd: Command,
    key: &ReceiptKey,
    faults: &[(usize, Fault)],
    end_at: Option<usize>,
) -> (Vec<Call>, bool) {
    let dir = root("receipt-sweep");
    let files = dir.0.join("receipts");
    let (_host, mut s) = session(&dir.0);
    let store = s.shared_receipts.clone();
    let (ctx, _cancel, _clock) = context();
    let stop = matches!(key, ReceiptKey::Stop { .. });
    let permit = if cmd == Command::Retire {
        Some(retirement(&mut s, stop).await)
    } else {
        None
    };
    if matches!(cmd, Command::Recover | Command::RecoveredSettle) {
        admit_without_settlement(&ctx, &store, key.clone()).await;
        store.check_identity().unwrap();
    }
    let other = super::stop();
    assert_eq!(receipt_answers(&store, &other), ("absent", "absent"));
    let identity = files.join(".store-identity.json");
    let initial_identity = fs::read(&identity).unwrap();
    let reader = store.snapshot();
    let exposed = Arc::new(AtomicBool::new(false));
    let changed = Arc::new(OnceLock::new());
    let arm = || {
        let reader = reader.clone();
        let key = key.clone();
        let exposed = exposed.clone();
        let changed = changed.clone();
        let plan = faults.to_vec();
        arm_receipt_fs_sweep(&files, move |call| {
            if !uncertain(&reader, &key) {
                exposed.store(true, SeqCst);
            }
            if end_at == Some(call.seq) {
                // End only this test's dedicated writer. Its normal stack
                // cleanup releases the store lock and closes the reply.
                std::panic::resume_unwind(Box::new("receipt writer test exit"));
            }
            match plan.iter().find(|(seq, _)| *seq == call.seq) {
                Some((_, fault)) => inject(call, *fault, &changed),
                None => Action::Proceed,
            }
        })
    };

    let mut armed = (!matches!(cmd, Command::Settle | Command::RecoveredSettle)).then(arm);
    let mut callbacks = 0;
    let result = match cmd {
        Command::Admit | Command::Settle => Some(
            GuardedMutation::guarded_with_receipt(
                &ctx,
                &store,
                key.clone(),
                |_| ready(ValidateDecision::Proceed(())),
                |_, _| {
                    if cmd == Command::Admit {
                        callbacks += 1;
                        return ready(pending());
                    }
                    // Isolate settlement from its prerequisite admission. The
                    // backend returns a fixed outcome without performing any I/O.
                    assert_eq!(receipt_answers(&store, key), ("admitted", "admitted"));
                    armed = Some(arm());
                    ready(if stop {
                        IssueResult::proved_stop_settled(
                            (),
                            "storage-one".into(),
                            format!("sha256:{}", "b".repeat(64)),
                            1,
                            digest(),
                        )
                    } else {
                        IssueResult::proved_create_settled((), digest())
                    })
                },
            )
            .await,
        ),
        Command::Recover | Command::RecoveredSettle => Some(
            GuardedMutation::recover_pending_async(&ctx, &store, key.clone(), |_| {
                if cmd == Command::RecoveredSettle {
                    armed = Some(arm());
                    return ready(IssueResult::Proved {
                        value: (),
                        settlement: Some(memory::settlement(key)),
                    });
                }
                callbacks += 1;
                ready(pending())
            })
            .await,
        ),
        Command::Retire => {
            let version = reader.version();
            store.enqueue_retire(permit.unwrap());
            if end_at.is_some() {
                assert!(store.check_identity().is_err());
            } else {
                timeout(LIMIT, async {
                    while reader.version() == version {
                        tokio::task::yield_now().await;
                    }
                })
                .await
                .expect("T18 did not publish a decision");
            }
            None
        }
    };
    let (guard, handle) = armed.expect("settlement not reached");
    drop(guard);
    let mut calls = handle.calls();
    assert_eq!(handle.call_count(), calls.len());
    assert!(!calls.is_empty(), "{cmd:?} made no disk calls");
    assert_eq!(handle.fault_hits(), faults.len());
    assert!(
        !exposed.load(SeqCst),
        "{cmd:?} exposed a definite answer during I/O"
    );
    for call in &mut calls {
        call.path = call.path.strip_prefix(&files).unwrap().to_owned();
    }
    let result = result.map(|r| r.into_kind());
    let answers = receipt_answers(&store, key);
    if let Some(seq) = end_at {
        assert_eq!(calls.len(), seq);
        assert!(store.check_identity().is_err());
        assert_eq!(callbacks, 0);
        assert!(!matches!(
            result,
            Some(DispositionKind::ProvedOutcome { .. })
        ));
        let ended = uncertain(&reader, key) && uncertain(&reader, &other);
        let successor =
            lifetime::successor_admits(&dir.0, &s.worker_env.physical_epoch, &reader, &other).await;
        let closed = ended
            && successor
            && uncertain(&reader, key)
            && receipt_answers(&store, &other) == ("unknown", "unknown");
        return (calls, closed);
    }
    let path = files.join(format!("{}.json", request(key)));
    if let Some(&(seq, fault)) = faults.last() {
        let call = &calls[seq - 1];
        let context = format!("{cmd:?} {key:?} {faults:?} {call:?}");
        assert_eq!(callbacks, 0, "{context}");
        assert!(
            !matches!(result, Some(DispositionKind::ProvedOutcome { .. })),
            "{context}"
        );
        assert!(uncertain(&reader, key), "{context}: {answers:?}");
        assert_eq!(answers, ("unknown", "unknown"), "{context}");
        if identity_step(&calls, seq) && !uncertain(&reader, &other) {
            // SUP-HOST-R3-IDENTITY-1215: only a successful recheck in the
            // same command can preserve the unrelated key's earlier answer.
            assert_eq!(fault, Fault::Eio, "{context}");
            assert!(rechecked(&calls[seq..]), "{context}: no identity recheck");
            assert!(
                !files.join(".store-identity.tmp").try_exists().unwrap(),
                "{context}"
            );
            assert_eq!(fs::read(identity).unwrap(), initial_identity, "{context}");
            assert_eq!(
                receipt_answers(&store, &other),
                ("absent", "absent"),
                "{context}"
            );
        }
        let retry = no_issue(&ctx, &store, key.clone()).await;
        assert!(
            !matches!(retry.kind(), DispositionKind::ProvedOutcome { .. }),
            "{context}"
        );
        if let Some(bytes) = changed.get() {
            assert!(
                !calls[seq..]
                    .iter()
                    .any(|next| next.op == Op::RemoveFile && next.path == call.path),
                "{context}: attempted to unlink a changed receipt"
            );
            assert!(path.is_file(), "{context}: changed receipt removed");
            assert_eq!(fs::read(path).unwrap(), *bytes, "{context}");
        }
    } else {
        assert_eq!(receipt_answers(&store, &other), ("absent", "absent"));
        match cmd {
            Command::Admit | Command::Recover => {
                assert_eq!(callbacks, 1);
                assert!(matches!(
                    result,
                    Some(DispositionKind::PendingRecovery { .. })
                ));
                assert_eq!(answers, ("admitted", "admitted"));
            }
            Command::Settle | Command::RecoveredSettle => {
                assert!(matches!(
                    result,
                    Some(DispositionKind::ProvedOutcome {
                        value: Some(()),
                        replayed: None
                    })
                ));
                assert_eq!(answers, ("settled", "settled"));
                let retry = no_issue(&ctx, &store, key.clone()).await;
                assert!(matches!(
                    retry.kind(),
                    DispositionKind::ProvedOutcome {
                        replayed: Some(_),
                        ..
                    }
                ));
            }
            Command::Retire => {
                assert_eq!(answers, ("retired", "unknown"));
                assert!(!path.exists());
            }
        }
    }
    (calls, true)
}

// A directory sync immediately after the identity rename commits that identity.
fn identity_step(calls: &[Call], seq: usize) -> bool {
    let call = &calls[seq - 1];
    call.path.ends_with(".store-identity.json")
        || call.path.ends_with(".store-identity.tmp")
        || (call.op == Op::SyncDir
            && seq > 1
            && calls[seq - 2].op == Op::Rename
            && calls[seq - 2].path.ends_with(".store-identity.json"))
}

fn rechecked(after_fault: &[Call]) -> bool {
    matches!(after_fault, [stat, read]
        if stat.op == Op::IsMissing && stat.path.ends_with(".store-identity.tmp")
        && read.op == Op::ReadFile && read.path.ends_with(".store-identity.json"))
}

fn mutations(call: &Call) -> &'static [Fault] {
    match call.op {
        Op::IsMissing if call.path.extension().is_some_and(|ext| ext == "tmp") => &[Fault::Staging],
        Op::ReadFile if call.path.ends_with(".store-identity.json") => &[Fault::Identity],
        Op::ReadFile => &[
            Fault::State,
            Fault::Owner,
            Fault::Kind,
            Fault::Scope,
            Fault::Digest,
        ],
        _ => &[],
    }
}

async fn sweep(cmd: Command) {
    if run_in_child() {
        return;
    }
    for (role, key) in [("Create", original()), ("Stop", t18_stop_key())] {
        let trace = exercise(cmd, &key, &[]).await;
        let mut changes = 0;
        let mut rechecks = 0;
        for call in &trace {
            let cases = mutations(call);
            for fault in std::iter::once(Fault::Eio).chain(cases.iter().copied()) {
                let first = (call.seq, fault);
                let observed = exercise(cmd, &key, &[first]).await;
                assert_eq!(
                    observed[..call.seq],
                    trace[..call.seq],
                    "{cmd:?} {role} {fault:?} did not reach the same disk call"
                );
                // Only a failed operation starts an error path. A changed
                // first record can still be followed by the normal second read.
                if fault == Fault::Eio {
                    for extra in &observed[call.seq..] {
                        assert!(
                            identity_step(&observed, extra.seq),
                            "unexpected I/O: {extra:?}"
                        );
                        let plan = [first, (extra.seq, Fault::Eio)];
                        let retry = exercise(cmd, &key, &plan).await;
                        assert_eq!(retry[..extra.seq], observed[..extra.seq]);
                        rechecks += 1;
                    }
                }
            }
            changes += cases.len();
        }
        let calls = trace.len();
        let passes = 1 + calls + changes + rechecks;
        eprintln!(
            "U3 case=receipt_sweep command={cmd:?} role={role} calls={calls} mutations={changes} rechecks={rechecks} passes={passes}"
        );
    }
}

#[tokio::test]
async fn r3_receipt_sweep_admit() {
    sweep(Command::Admit).await;
}

#[tokio::test]
async fn r3_receipt_sweep_settle() {
    sweep(Command::Settle).await;
}

#[tokio::test]
async fn r3_receipt_sweep_recover() {
    sweep(Command::Recover).await;
}

#[tokio::test]
async fn r3_receipt_sweep_retire() {
    sweep(Command::Retire).await;
}

#[path = "host_receipt_lifetime_tests.rs"]
mod lifetime;

#[path = "host_receipt_memory_tests.rs"]
mod memory;

#[path = "host_receipt_proof_tests.rs"]
mod proof;

#[path = "host_receipt_exit_order_tests.rs"]
mod exit_order;
