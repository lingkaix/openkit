//! Every way to end an Epoch signals its failure before it closes or stops anything.
//!
//! A session that still sees a live Epoch after that could use members that are already gone.

use std::process::{Child, Command};

use super::*;
use crate::epoch_runtime::MemberFailureSignal;
use crate::exec_core::EpochCancelToken;
use crate::observe::InspectionState;

fn member() -> Child {
    Command::new("sleep").arg("60").spawn().expect("member")
}

/// A member that was killed and reaped has no process entry.
fn runs(pid: u32) -> bool {
    std::path::Path::new(&format!("/proc/{pid}")).exists()
}

/// Ends one Epoch through `end` and requires an untouched Epoch at the moment of the signal.
fn assert_signal_comes_first(name: &str, end: impl FnOnce(EpochMemberMonitor, u32)) {
    let root = std::env::temp_dir().join(format!("nanohost-order-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&root).expect("create fixture root");
    let (first, second) = (member(), member());
    let (first_pid, second_pid) = (first.id(), second.id());
    let inspection = InspectionState::new(
        "hepoch_019af584-1111-7abc-8123-456789abcdef".to_owned(),
        second_pid,
    )
    .expect("inspection state");
    let token = EpochCancelToken::new();
    let (seen_tx, seen_rx) = std::sync::mpsc::channel();
    let at_signal = Arc::clone(&inspection);
    token.set_session_end_hook(Arc::new(move || {
        let _ = seen_tx.send((at_signal.is_open(), runs(second_pid)));
    }));
    let monitor = EpochMemberMonitor::start_with_signal(
        vec![first, second],
        None,
        root.join("fence-started"),
        Some(Arc::clone(&inspection)),
        MemberFailureSignal::with_cancel_token(token),
    );
    end(monitor, first_pid);
    let seen = seen_rx
        .recv_timeout(Duration::from_secs(10))
        .expect("the Epoch signals its failure");
    assert_eq!(seen, (true, true), "{name}: (inspection open, member runs)");
    assert!(!inspection.is_open(), "{name}: inspection closes");
    assert!(!runs(second_pid), "{name}: member stops");
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn every_end_of_an_epoch_signals_failure_before_it_closes_or_stops_anything() {
    assert_signal_comes_first("member-exit", |mut monitor, first_pid| {
        let killed = Command::new("kill")
            .args(["-9", &first_pid.to_string()])
            .status()
            .expect("end one member");
        assert!(killed.success());
        // The monitor thread itself must observe the exit, so join it without asking for a stop.
        let worker = monitor.worker.take().expect("monitor thread");
        worker.join().expect("monitor thread ends");
    });
    assert_signal_comes_first("fence", |mut monitor, _| {
        monitor.fence(EpochFault::TerminalSession);
    });
    assert_signal_comes_first("stop", |mut monitor, _| monitor.stop());
    assert_signal_comes_first("drop", |monitor, _| drop(monitor));
}
