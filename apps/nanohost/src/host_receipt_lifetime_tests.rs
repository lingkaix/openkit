//! Writer lifetime and restart checks at the shared reader boundary.
use super::*;
use crate::exec_core::{ReceiptStore, SharedReceiptStore, StorageEvidence};
use std::path::Path;

pub(super) fn try_open(dir: &Path, epoch: &str) -> std::io::Result<ReceiptStore> {
    let inputs = crate::tests::loopback_session_inputs(dir, "http://127.0.0.1:1");
    ReceiptStore::open(
        &dir.join("receipts"),
        &dir.join("volume"),
        &inputs.rebuild_marker,
        &inputs.selection_context,
        epoch,
    )
}

pub(super) async fn reopen(dir: &Path, epoch: &str) -> SharedReceiptStore {
    let disk = timeout(LIMIT, async {
        loop {
            match try_open(dir, epoch) {
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    tokio::task::yield_now().await;
                }
                result => break result.unwrap(),
            }
        }
    })
    .await
    .expect("writer did not release its store lock");
    SharedReceiptStore::try_new(disk).unwrap()
}

pub(super) async fn successor_admits(
    dir: &Path,
    epoch: &str,
    reader: &ReceiptIndexSnapshot,
    key: &ReceiptKey,
) -> bool {
    let next = reopen(dir, epoch).await;
    admit_successor(dir, reader, &next, key).await;
    uncertain(reader, key)
}

pub(super) async fn admit_successor(
    dir: &Path,
    reader: &ReceiptIndexSnapshot,
    next: &SharedReceiptStore,
    key: &ReceiptKey,
) {
    assert_eq!(reader.instance_id(), next.snapshot().instance_id());
    let (ctx, _cancel, _clock) = context();
    admit_without_settlement(&ctx, next, key.clone()).await;
    next.check_identity().unwrap();
    assert_eq!(receipt_answers(next, key), ("admitted", "admitted"));
    assert!(
        dir.join("receipts")
            .join(format!("{}.json", request(key)))
            .is_file()
    );
}

async fn old_reader_after_end(stop_after_admit: bool) {
    if run_in_child() {
        return;
    }
    let mut failures = Vec::new();
    for key in [original(), t18_stop_key()] {
        let dir = root("old-reader");
        let old = super::super::writer(&dir);
        let reader = old.snapshot();
        assert_eq!(receipt_answers(&old, &key), ("absent", "absent"));
        let held = if stop_after_admit {
            let (_guard, fault) = crate::exec_core::test_points::arm_stop_writer_after_admit_once();
            let (ctx, _cancel, _clock) = context();
            let other = super::super::stop();
            admit_without_settlement(&ctx, &old, other.clone()).await;
            assert_eq!(fault.hits(), 1);
            assert!(old.check_identity().is_err());
            assert!(uncertain(&reader, &other));
            Some(old)
        } else {
            drop(old);
            None
        };
        let epoch = "hepoch_019af584-0000-7abc-8123-456789abcdef";
        if !successor_admits(&dir.0, epoch, &reader, &key).await {
            failures.push((reader.lookup(request(&key)).0, reader.readback(&key), key));
        }
        drop(held);
    }
    assert!(
        failures.is_empty(),
        "old reader after successor admission: {failures:?}"
    );
}

#[tokio::test]
async fn r3_fix1_normal_close_ends_old_reader() {
    old_reader_after_end(false).await;
}

#[tokio::test]
async fn r3_fix1_stop_after_admit_ends_old_reader() {
    old_reader_after_end(true).await;
}

#[derive(Clone, Copy, Debug)]
enum Residual {
    Created,
    Failed(StorageEvidence),
    Pending,
    WrongId,
    InvalidDigest,
    InvalidKind,
    Unparsable,
}

async fn check_residuals(stop: bool) {
    if run_in_child() {
        return;
    }
    let key = if stop { t18_stop_key() } else { original() };
    let mut failures = Vec::new();
    for residual in [
        Residual::Created,
        Residual::Failed(StorageEvidence::NotTouched),
        Residual::Failed(StorageEvidence::PriorAvailable),
        Residual::Failed(StorageEvidence::DetachedAvailable),
        Residual::Failed(StorageEvidence::Unusable),
        Residual::Pending,
        Residual::WrongId,
        Residual::InvalidDigest,
        Residual::InvalidKind,
        Residual::Unparsable,
    ] {
        let dir = root("retired-residual");
        let files = dir.0.join("receipts");
        let q = request(&key);
        let path = files.join(format!("{q}.json"));
        let epoch;
        {
            let (_host, mut s) = session(&dir.0);
            epoch = s.worker_env.physical_epoch.clone();
            let permit = retirement(&mut s, stop).await;
            let target = path.clone();
            let (_guard, trace) = arm_receipt_fs_sweep(&files, move |call| {
                if call.op == Op::RemoveFile && call.path == target {
                    Action::FailEio
                } else {
                    Action::Proceed
                }
            });
            s.shared_receipts.enqueue_retire(permit);
            s.shared_receipts.check_identity().unwrap();
            assert_eq!(trace.fault_hits(), 1);
            assert!(uncertain(&s.shared_receipts.snapshot(), &key));
        }
        let mut record: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(record["outcome"]["kind"], "created");
        match residual {
            Residual::Created | Residual::Unparsable => {}
            Residual::Failed(evidence) => {
                change_record(&mut record, Fault::Kind);
                record["outcome"]["storageEvidence"] = json!(evidence);
            }
            Residual::Pending => record["outcome"] = Value::Null,
            Residual::WrongId => record["requestId"] = json!("ee".repeat(32)),
            Residual::InvalidDigest => record["outcome"]["outcomeDigest"] = json!("invalid"),
            Residual::InvalidKind => record["outcome"]["kind"] = json!("unexpected"),
        }
        let bytes = if matches!(residual, Residual::Unparsable) {
            b"{".to_vec()
        } else {
            serde_json::to_vec(&record).unwrap()
        };
        fs::write(&path, &bytes).unwrap();
        let store = reopen(&dir.0, &epoch).await;
        let valid = matches!(residual, Residual::Created)
            || (!stop && matches!(residual, Residual::Failed(_)));
        let answers = receipt_answers(&store, &key);
        if valid {
            assert!(!path.exists(), "{residual:?}");
            assert_eq!(answers, ("retired", "unknown"));
        } else if fs::read(&path).ok().as_ref() != Some(&bytes) || answers != ("unknown", "unknown")
        {
            failures.push((residual, path.exists(), answers));
        }
    }
    assert!(
        failures.is_empty(),
        "invalid residuals (variant, retained, readers): {failures:?}"
    );
}

#[tokio::test]
async fn r3_fix1_reopen_create_residuals() {
    check_residuals(false).await;
}

#[tokio::test]
async fn r3_fix1_reopen_stop_residuals() {
    check_residuals(true).await;
}

async fn writer_end_sweep(cmd: Command) {
    if run_in_child() {
        return;
    }
    let mut failures = Vec::new();
    for (role, key) in [("Create", original()), ("Stop", t18_stop_key())] {
        let clean = exercise(cmd, &key, &[]).await;
        let before = failures.len();
        for call in &clean {
            let (trace, closed) = run_command(cmd, &key, &[], Some(call.seq)).await;
            assert_eq!(trace, clean[..call.seq], "{cmd:?} {role}");
            if !closed {
                failures.push((role, call.seq));
            }
        }
        let calls = clean.len();
        let stale = failures.len() - before;
        eprintln!("U3 case=writer_end command={cmd:?} role={role} calls={calls} stale={stale}");
    }
    assert!(
        failures.is_empty(),
        "{cmd:?} old reader still definite at {failures:?}"
    );
}

#[tokio::test]
async fn r3_fix1_writer_end_admit() {
    writer_end_sweep(Command::Admit).await;
}

#[tokio::test]
async fn r3_fix1_writer_end_settle() {
    writer_end_sweep(Command::Settle).await;
}

#[tokio::test]
async fn r3_fix1_writer_end_recover() {
    writer_end_sweep(Command::Recover).await;
}

#[tokio::test]
async fn r3_fix1_writer_end_recovered_settle() {
    writer_end_sweep(Command::RecoveredSettle).await;
}

#[tokio::test]
async fn r3_fix1_writer_end_retire() {
    writer_end_sweep(Command::Retire).await;
}
