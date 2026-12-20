//! Old readers must stop giving definite answers while the old writer still
//! owns the directory lock, including unwinding from a receipt operation.
use super::lifetime::{admit_successor, reopen, try_open};
use super::*;
use crate::exec_core::{ReadbackEvidence, SharedReceiptStore, test_points as points};
use std::io;

const EPOCH: &str = "hepoch_019af584-0000-7abc-8123-456789abcdef";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum End {
    Close,
    StopAfterAdmit,
    Unwind,
}

async fn wait_stopped(reader: &ReceiptIndexSnapshot, key: &ReceiptKey) {
    timeout(LIMIT, async {
        while !uncertain(reader, key) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("stopped frame not published");
}

async fn check_exit(end: End, after_publish: bool) {
    if run_in_child() {
        return;
    }
    let mut failed = Vec::new();
    for (role, key) in [("Create", original()), ("Stop", t18_stop_key())] {
        let dir = root("exit-order");
        let old = super::super::writer(&dir);
        let reader = old.snapshot();
        assert_eq!(receipt_answers(&old, &key), ("absent", "absent"));
        assert_eq!(
            try_open(&dir.0, EPOCH).err().unwrap().kind(),
            io::ErrorKind::WouldBlock
        );
        let (pause_guard, pause) = if after_publish {
            points::arm_writer_after_stopped_publish()
        } else {
            points::arm_writer_before_stopped_publish()
        };
        let stop = (end == End::StopAfterAdmit).then(points::arm_stop_writer_after_admit_once);
        let unwind = (end == End::Unwind).then(|| {
            arm_receipt_fs_sweep(&dir.0.join("receipts"), |_| {
                std::panic::resume_unwind(Box::new("receipt writer exit order"))
            })
        });
        let work = if end == End::Close {
            drop(old);
            None
        } else {
            // The command's reply can close on either side of the pause.
            Some(tokio::spawn(async move {
                let (ctx, _cancel, _clock) = context();
                admit_without_settlement(&ctx, &old, super::super::stop()).await;
            }))
        };
        timeout(LIMIT, pause.wait_arrived()).await.unwrap();
        if let Some((_guard, hit)) = stop {
            assert_eq!(hit.hits(), 1);
        }
        if let Some((_guard, trace)) = unwind {
            assert_eq!(trace.call_count(), 1);
        }

        let early = match try_open(&dir.0, EPOCH) {
            Ok(disk) => {
                let next = SharedReceiptStore::try_new(disk).unwrap();
                admit_successor(&dir.0, &reader, &next, &key).await;
                Some(next)
            }
            Err(e) => {
                assert_eq!(e.kind(), io::ErrorKind::WouldBlock);
                None
            }
        };
        if early.is_some() || (after_publish && !uncertain(&reader, &key)) {
            failed.push((
                role,
                early.is_some(),
                reader.lookup(request(&key)).0,
                reader.readback(&key),
            ));
        }
        assert_eq!(pause.arrived_count(), 1);
        pause.release();
        drop(pause_guard);
        if let Some(work) = work {
            timeout(LIMIT, work).await.unwrap().unwrap();
        }
        wait_stopped(&reader, &key).await;
        let next = match early {
            Some(next) => next,
            None => {
                let next = reopen(&dir.0, EPOCH).await;
                admit_successor(&dir.0, &reader, &next, &key).await;
                next
            }
        };
        assert!(uncertain(&reader, &key));
        assert_eq!(receipt_answers(&next, &key), ("admitted", "admitted"));
        // Finish this successor before arming the next global pause.
        let next_reader = next.snapshot();
        drop(next);
        wait_stopped(&next_reader, &key).await;
    }
    assert!(
        failed.is_empty(),
        "{end:?} after_publish={after_publish} (role, early admission, old lookup, old readback): {failed:?}"
    );
}

#[tokio::test]
async fn r3_fix2_close_before_publish() {
    check_exit(End::Close, false).await;
}

#[tokio::test]
async fn r3_fix2_close_after_publish() {
    check_exit(End::Close, true).await;
}

#[tokio::test]
async fn r3_fix2_stop_after_admit_before_publish() {
    check_exit(End::StopAfterAdmit, false).await;
}

#[tokio::test]
async fn r3_fix2_stop_after_admit_after_publish() {
    check_exit(End::StopAfterAdmit, true).await;
}

#[tokio::test]
async fn r3_fix2_unwind_before_publish() {
    check_exit(End::Unwind, false).await;
}

#[tokio::test]
async fn r3_fix2_unwind_after_publish() {
    check_exit(End::Unwind, true).await;
}

async fn check_readiness_advance_unwind(after_publish: bool) {
    if run_in_child() {
        return;
    }
    let mut failed = Vec::new();
    for (role, key) in [("Create", original()), ("Stop", t18_stop_key())] {
        let dir = root("readiness-exit-order");
        let files = dir.0.join("receipts");
        let old = super::super::writer(&dir);
        let reader = old.snapshot();
        old.record_readiness_async(1).await.unwrap();
        assert_eq!(receipt_answers(&old, &key), ("absent", "absent"));
        assert_eq!(
            try_open(&dir.0, EPOCH).err().unwrap().kind(),
            io::ErrorKind::WouldBlock
        );
        let (pause_guard, pause) = if after_publish {
            points::arm_writer_after_stopped_publish()
        } else {
            points::arm_writer_before_stopped_publish()
        };
        let renamed = AtomicBool::new(false);
        let (sweep_guard, trace) = arm_receipt_fs_sweep(&files, move |c| {
            if c.op == Op::Rename && c.path.ends_with(".store-identity.json") {
                renamed.store(true, SeqCst);
            }
            if c.op == Op::ReadFile
                && c.path.ends_with(".store-identity.json")
                && renamed.load(SeqCst)
            {
                std::panic::resume_unwind(Box::new("readiness advance unwind"));
            }
            Action::Proceed
        });
        let work = tokio::spawn(async move { old.record_readiness_async(2).await });
        timeout(LIMIT, pause.wait_arrived()).await.unwrap();
        drop(sweep_guard);
        assert!(trace.call_count() >= 2);

        let early = match try_open(&dir.0, EPOCH) {
            Ok(disk) => {
                let next = SharedReceiptStore::try_new(disk).unwrap();
                admit_successor(&dir.0, &reader, &next, &key).await;
                Some(next)
            }
            Err(e) => {
                assert_eq!(e.kind(), io::ErrorKind::WouldBlock);
                None
            }
        };
        let reader_ok = if after_publish {
            uncertain(&reader, &key)
        } else {
            reader.lookup(request(&key)).0 == "absent"
                && reader.readback(&key) == Ok(ReadbackEvidence::Absent)
        };
        if early.is_some() || !reader_ok {
            failed.push((
                role,
                early.is_some(),
                reader.lookup(request(&key)).0,
                reader.readback(&key),
            ));
        }
        assert_eq!(pause.arrived_count(), 1);
        pause.release();
        drop(pause_guard);
        let advance_res = timeout(LIMIT, work).await.unwrap().unwrap();
        assert!(
            advance_res.is_err(),
            "post-rename unwind must not acknowledge generation 2"
        );
        wait_stopped(&reader, &key).await;
        let next = match early {
            Some(next) => next,
            None => {
                let next = reopen(&dir.0, EPOCH).await;
                admit_successor(&dir.0, &reader, &next, &key).await;
                next
            }
        };
        assert!(uncertain(&reader, &key));
        assert_eq!(receipt_answers(&next, &key), ("admitted", "admitted"));
        let next_reader = next.snapshot();
        drop(next);
        wait_stopped(&next_reader, &key).await;
    }
    assert!(
        failed.is_empty(),
        "ReadinessAdvanceUnwind after_publish={after_publish} (role, early admission, old lookup, old readback): {failed:?}"
    );
}

#[tokio::test]
async fn r3_readiness_advance_unwind_before_publish() {
    check_readiness_advance_unwind(false).await;
}

#[tokio::test]
async fn r3_readiness_advance_unwind_after_publish() {
    check_readiness_advance_unwind(true).await;
}
