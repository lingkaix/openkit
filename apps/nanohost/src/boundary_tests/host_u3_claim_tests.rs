//! R2-3: capacity is not permission to start. Exercise the actual Stop ingress
//! callback and the three workers whose exit distinguishes no issue from unknown.
use super::create_receipt_witness_tests as fixture;
use super::host_u3_cases_a_tests::{
    ID, LIMIT, frame, metadata_session, root, run_in_child, send, session, status,
};
use super::release_recut_tests::sandbox;
use super::test_support::collect::{CollectResultScript, collect_request_id, collect_transport};
use crate::SessionControlLoop;
use crate::contract::{
    CANCEL_JOIN_GRACE_MS, DEADLINE_SANDBOX_RELEASE_MS, FailureResidue, HostDesiredObject,
    HostObjectKind,
    HostObjectWant::{Absent, Run},
};
use crate::epoch_runtime::EpochCoordinator;
use crate::exec_core::{
    AttemptResidue, Clock, ControlAction, ControlEvent, ExecAbortReason, ExecCtx, ExecutorOutcome,
    test_points as points,
};
use serde_json::json;
use std::sync::atomic::Ordering::SeqCst;
use std::time::Duration;
use tokio::time::timeout;

const INGRESS: &str = "sandbox-stop-close-ingress";

#[derive(Clone, Copy, PartialEq)]
enum Fact {
    Cancel,
    Deadline,
    EpochEnd,
}
use Fact::*;

enum Window {
    FullPool,
    BeforeClaim,
    RunnableWaiter,
    InCallback,
}
use Window::*;

async fn start_stop(s: &mut SessionControlLoop, facts: &[Fact]) -> ExecCtx {
    let event = frame(s, 2, vec![sandbox(ID, Absent)]).await;
    s.drain_receipt_index_updates();
    // Like fixture::start_stop, account for time already spent on release.
    // Let the real entry deadline expire without Tick also sending Cancel.
    let spent = if facts.contains(&Deadline) {
        Duration::from_millis(DEADLINE_SANDBOX_RELEASE_MS - 1_000)
    } else {
        Duration::ZERO
    };
    let actions = s.control.step(event, s.clock.now() - spent);
    let ctx = actions
        .iter()
        .find_map(|action| match action {
            ControlAction::SpawnAttempt { grant, .. } if grant.key.object_id == ID => {
                Some(grant.ctx.clone())
            }
            _ => None,
        })
        .expect("Stop admission");
    s.apply_control_actions(actions, None, None).unwrap();
    ctx
}

fn tick(s: &mut SessionControlLoop, after_ms: u64) {
    let now = s.clock.now() + Duration::from_millis(after_ms);
    let actions = s.control.step(ControlEvent::Tick, now);
    s.apply_control_actions(actions, None, None).unwrap();
}

fn apply_facts(s: &mut SessionControlLoop, ctx: &ExecCtx, facts: &[Fact]) {
    // Observe the latches separately: check() reports just one reason.
    for (i, fact) in facts.iter().enumerate() {
        match fact {
            Cancel => tick(s, DEADLINE_SANDBOX_RELEASE_MS + 1),
            Deadline => std::thread::sleep(ctx.remaining()),
            EpochEnd => s.close_epoch_off_loop("outer_session_terminal"),
        }
        let applied = &facts[..=i];
        assert_eq!(
            ctx.attempt_material_revoked_flag().load(SeqCst),
            applied.contains(&Cancel)
        );
        assert_eq!(
            ctx.epoch_material_revoked_flag().load(SeqCst),
            applied.contains(&EpochEnd)
        );
        assert_eq!(ctx.remaining().is_zero(), applied.contains(&Deadline));
    }
}

fn resume_and_check(label: &str, pause: &points::PauseController, runs: bool) {
    pause.release();
    // Do not yield this current-thread runtime to the waiter. The barrier is
    // the return of this job, including its abort path, not a queue sentinel.
    assert!(
        points::wait_blocking_label_worker_returned_blocking(label, 1, LIMIT),
        "{label} stalled"
    );
    assert_eq!(
        points::blocking_label_callback_entered_count(label),
        usize::from(runs),
        "{label}"
    );
}

async fn stop(window: Window, facts: &[Fact]) {
    if run_in_child() {
        return;
    }
    let dir = root("claim");
    let (_host, mut s, _peer, _gate) = metadata_session(&dir.0, None).await;
    let pool = matches!(window, FullPool | RunnableWaiter).then(points::arm_release_worker_startup);
    let job = match window {
        BeforeClaim => Some(points::arm_blocking_worker_before_claim(INGRESS)),
        InCallback => Some(points::arm_blocking_callback_entry(INGRESS)),
        _ => None,
    };
    let ctx = start_stop(&mut s, facts).await;
    let (pause, count) = match (&pool, &job) {
        (Some((_, pause)), _) => (pause, points::release_worker_count(&s.attempt_runtime)),
        (_, Some((_, pause))) => (pause, 1),
        _ => unreachable!(),
    };
    timeout(LIMIT, async {
        points::wait_blocking_label_queued(INGRESS, 1).await;
        pause.wait_arrived_n(count).await;
    })
    .await
    .expect("Stop ingress did not reach the gate");
    assert!(ctx.check().is_ok());
    let claimed = matches!(window, InCallback);
    assert_eq!(
        points::blocking_label_callback_entered_count(INGRESS),
        usize::from(claimed)
    );
    apply_facts(&mut s, &ctx, facts);

    let runs = claimed || facts.is_empty();
    let exit = if matches!(window, RunnableWaiter) && !runs {
        let early = timeout(LIMIT, fixture::next_exit(&mut s)).await;
        assert_eq!(points::blocking_label_worker_returned_count(INGRESS), 0);
        let exit = early.expect("unclaimed Stop waited for release capacity");
        resume_and_check(INGRESS, pause, false);
        exit
    } else {
        if claimed && !facts.is_empty() {
            tick(
                &mut s,
                DEADLINE_SANDBOX_RELEASE_MS + CANCEL_JOIN_GRACE_MS + 2,
            );
            assert_eq!(status(&mut s, ID)["step"], "cancel_unjoined");
        }
        if claimed || matches!(window, RunnableWaiter) {
            assert!(
                timeout(Duration::from_millis(100), fixture::next_exit(&mut s))
                    .await
                    .is_err(),
                "attempt exited before its job joined"
            );
            assert_eq!(s.attempt_runtime.active_attempt_count(), 1);
        }
        resume_and_check(INGRESS, pause, runs);
        timeout(LIMIT, fixture::next_exit(&mut s))
            .await
            .expect("Stop did not join")
    };
    assert_eq!(exit.key().object_id, ID);
    let key = exit.key().clone();
    assert_eq!(key.attempt_id, ctx.attempt_id());
    assert!(s.control.kernel_exec_id_for(&key).is_some());
    s.handle_attempt_exit(exit, None, None).unwrap();
    assert!(s.control.kernel_exec_id_for(&key).is_none());
    assert_eq!(s.attempt_runtime.active_attempt_count(), 0);
    assert_eq!(
        points::blocking_label_callback_entered_count(INGRESS),
        usize::from(runs)
    );
    assert!(s.attempt_done_rx.try_recv().is_err(), "duplicate exit");
}

macro_rules! stop_case {
    ($name:ident, $window:ident $(, $fact:ident)*) => {
        #[tokio::test(flavor = "current_thread")]
        async fn $name() {
            stop($window, &[$($fact),*]).await;
        }
    };
}

stop_case!(
    review_23_stop_withdrawn_before_claim_cancel_epoch,
    FullPool,
    Cancel,
    EpochEnd
);
stop_case!(
    review_23_stop_withdrawn_before_claim_epoch_cancel,
    FullPool,
    EpochEnd,
    Cancel
);
stop_case!(full_pool_no_stop, FullPool);

stop_case!(paused_cancel, BeforeClaim, Cancel);
stop_case!(paused_deadline, BeforeClaim, Deadline);
stop_case!(paused_epoch, BeforeClaim, EpochEnd);
stop_case!(paused_cancel_deadline, BeforeClaim, Cancel, Deadline);
stop_case!(paused_deadline_cancel, BeforeClaim, Deadline, Cancel);
stop_case!(paused_cancel_epoch, BeforeClaim, Cancel, EpochEnd);
stop_case!(paused_epoch_cancel, BeforeClaim, EpochEnd, Cancel);
stop_case!(paused_deadline_epoch, BeforeClaim, Deadline, EpochEnd);
stop_case!(paused_epoch_deadline, BeforeClaim, EpochEnd, Deadline);
stop_case!(paused_no_stop, BeforeClaim);

stop_case!(runnable_cancel, RunnableWaiter, Cancel);
stop_case!(runnable_deadline, RunnableWaiter, Deadline);
stop_case!(runnable_epoch, RunnableWaiter, EpochEnd);
stop_case!(runnable_no_stop, RunnableWaiter);
stop_case!(claimed_cancel_past_grace, InCallback, Cancel);
stop_case!(claimed_no_stop, InCallback);

enum Effect {
    Purge,
    Acquire,
    Collect,
}

async fn effect(case: Effect, withdraw: bool) {
    if run_in_child() {
        return;
    }
    let dir = root("no-issue");
    let (label, object) = match case {
        Effect::Purge => (
            "storage.purge",
            HostDesiredObject {
                id: "purge".into(),
                kind: HostObjectKind::Storage,
                want: Run,
                spec: json!({"operation":"purge", "storageRef":"storage-a", "attachmentGeneration":1}),
            },
        ),
        Effect::Acquire => (
            "image.acquire.import",
            HostDesiredObject {
                id: "acquire".into(),
                kind: HostObjectKind::Image,
                want: Run,
                spec: json!({
                    "operation":"acquire", "imageReference":format!("sha256:{}", "a".repeat(64)),
                }),
            },
        ),
        Effect::Collect => (
            "transfer.collect",
            HostDesiredObject {
                id: collect_request_id(),
                kind: HostObjectKind::Transfer,
                want: Run,
                spec: json!({
                    "operation":"collect", "incarnationId":ID, "sandboxId":ID,
                    "mode":"baseline", "storageRef":"storage-one",
                    "scopeDigest":format!("sha256:{}", "b".repeat(64)),
                    "attachmentGeneration":1, "workSlot":"slotA", "collectionId":"collect.1",
                    "acceptedBase":null, "lastCaptured":null, "hasCredentialChecks":true,
                    "attemptNonce":"baseline",
                }),
            },
        ),
    };
    let mut transport = None;
    let (_host, mut s, revision, mut desired) = if matches!(case, Effect::Collect) {
        transport =
            Some(collect_transport(CollectResultScript::ChecksOnly, 1024, 256 * 1024).await);
        let (host, _) = EpochCoordinator::admitted_collection_fixture(&dir.0).await;
        let mut s = fixture::open_session(&dir.0, &dir.0.join("receipts"), &host);
        fixture::resident(&mut s, host.fixture_native_id(ID));
        (host, s, 2, vec![sandbox(ID, Run)])
    } else {
        let (host, s) = session(&dir.0);
        (host, s, 1, Vec::new())
    };
    let (_guard, pause) = points::arm_blocking_worker_before_claim(label);
    let id = object.id.clone();
    desired.insert(0, object);
    if let Some((sender, _, _)) = &transport {
        let event = frame(&mut s, revision, desired.clone()).await;
        s.drain_receipt_index_updates();
        let actions = s.control.step(event, s.clock.now());
        let sender = crate::epoch_runtime::SessionSender::for_test(sender.clone());
        s.apply_control_actions(actions, Some("http://nanocore.test"), Some(&sender))
            .unwrap();
    } else {
        send(&mut s, revision, desired.clone()).await;
    }
    timeout(LIMIT, async {
        tokio::select! {
            () = pause.wait_arrived() => {}
            exit = fixture::next_exit(&mut s) => {
                panic!("{label} exited before claim: {:?}", exit.outcome());
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("{label} not queued: {}", status(&mut s, &id)));
    if withdraw {
        desired[0].want = Absent;
        send(&mut s, revision + 1, desired).await;
        assert_eq!(status(&mut s, &id)["phase"], "releasing");
    }
    resume_and_check(label, &pause, !withdraw);
    let exit = timeout(LIMIT, fixture::next_exit(&mut s))
        .await
        .expect("worker did not join");
    assert_eq!(exit.key().object_id, id);
    if let Some((sender, driver, server)) = transport {
        drop(sender);
        assert_eq!(
            timeout(LIMIT, server).await.unwrap().unwrap().paths,
            ["collect-checks"]
        );
        timeout(LIMIT, driver).await.unwrap().unwrap().unwrap();
    }
    if withdraw {
        assert!(
            matches!(
                exit.outcome(),
                ExecutorOutcome::Failed {
                    residue: FailureResidue::None,
                    ..
                }
            ),
            "{label} never started: {:?}",
            exit.outcome()
        );
        assert_eq!(exit.residue(), AttemptResidue::None);
        if matches!(case, Effect::Acquire) {
            // The final context check can mask an uncertain import disposition.
            assert_eq!(
                points::observed_image_acquire_dispositions(),
                [points::ImageAcquireDispositionKind::ProvedAbort(
                    ExecAbortReason::Cancelled
                )]
            );
        }
    }
    s.handle_attempt_exit(exit, None, None).unwrap();
}

#[tokio::test]
async fn purge_not_started() {
    effect(Effect::Purge, true).await;
}

#[tokio::test]
async fn acquire_not_started() {
    effect(Effect::Acquire, true).await;
}

#[tokio::test]
async fn collect_not_started() {
    effect(Effect::Collect, true).await;
}

#[tokio::test]
async fn purge_no_stop() {
    effect(Effect::Purge, false).await;
}

#[tokio::test]
async fn acquire_no_stop() {
    effect(Effect::Acquire, false).await;
}

#[tokio::test]
async fn collect_no_stop() {
    effect(Effect::Collect, false).await;
}

// The handoff is after the observation takes its one-second budget, before
// the runtime derives the context that will guard this particular callback.
async fn metadata_handoff(delay: Duration) {
    if run_in_child() {
        return;
    }
    const JOB: &str = "docker-metadata";
    let dir = root("cap");
    let (_host, mut s, _peer, _gate) = metadata_session(&dir.0, None).await;
    let (_cap_guard, cap) = points::arm_metadata_cap_handoff();
    let (_wait_guard, waiter) = points::arm_metadata_waiter();
    send(&mut s, 2, vec![sandbox(ID, Absent)]).await;
    timeout(LIMIT, cap.wait_arrived())
        .await
        .expect("Stop did not reach metadata handoff");
    assert_eq!(points::blocking_label_callback_entered_count(JOB), 0);
    std::thread::sleep(delay);
    cap.release();

    // An expired job may be rejected before queueing. If queued, keep the
    // waiter from winning by cancellation while the worker decides permission.
    let exit = timeout(LIMIT, async {
        tokio::select! {
            exit = fixture::next_exit(&mut s) => exit,
            () = waiter.wait_arrived() => {
                points::wait_blocking_label_worker_returned(JOB, 1).await;
                waiter.release();
                fixture::next_exit(&mut s).await
            }
        }
    })
    .await
    .expect("Stop did not join after metadata handoff");
    assert_eq!(exit.key().object_id, ID);
    let entries = points::blocking_label_callback_entered_count(JOB);
    if delay.is_zero() {
        assert!(entries > 0, "in-budget metadata never ran");
    } else {
        assert_eq!(
            entries, 0,
            "handoff renewed the original one-second metadata cap"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn review_23_cap_not_rebased() {
    metadata_handoff(Duration::from_millis(1150)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn metadata_before_cap_runs() {
    metadata_handoff(Duration::ZERO).await;
}
