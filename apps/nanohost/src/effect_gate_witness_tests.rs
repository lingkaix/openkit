//! Effect gate: T10–T23, G1–G8. The oracles are dispatched work, inventory,
//! actual Worker joins and the external peers, not private reducer state.
use super::*;
#[cfg(target_os = "linux")]
#[path = "r5_effect_tests.rs"]
mod r5;

const STOP_AT: u64 = 100;
const DEADLINE: u64 = STOP_AT + 120_000;
const JOIN_WINDOW: Duration = Duration::from_millis(crate::object_contract::CANCEL_JOIN_GRACE_MS);
const GRACE: u64 = DEADLINE + 15_000;

fn health_lost(exec: u64) -> KernelEvent {
    KernelEvent::StandingHealthLost {
        id: ORIGINAL.into(),
        attempt: exec,
        what: "standing health lost".into(),
        inspection: "inspect_sandbox_state".into(),
        detail: None,
    }
}

fn release(health_first: bool) -> (HostKernel, u64, KernelAction) {
    let mut kernel = connected();
    let create = dispatched(
        &sync(&mut kernel, 0, vec![sandbox(ORIGINAL, Run)]),
        ORIGINAL,
    );
    let running = KernelEvent::ExecutorRunning {
        id: ORIGINAL.into(),
        attempt: create,
        facts: json!({}),
    };
    assert!(work(&mut kernel, running, 1).is_empty());
    assert_eq!(status(&mut kernel, 1, ORIGINAL)["phase"], "running");
    if health_first {
        assert!(work(&mut kernel, health_lost(create), 2).is_empty());
        assert_eq!(status(&mut kernel, 2, ORIGINAL)["phase"], "unknown");
    }
    let mut actions = sync(&mut kernel, STOP_AT, vec![sandbox(ORIGINAL, Absent)]);
    assert!(stop_attempt(&actions, DEADLINE) > create);
    (kernel, create, actions.remove(0))
}

fn before_tick(kernel: &mut HostKernel, from: u64, at: u64) {
    review_until(kernel, from, at - 1);
    assert!(work(kernel, KernelEvent::Tick, at - 1).is_empty());
}

fn t22(kernel: &mut HostKernel) -> KernelAction {
    before_tick(kernel, STOP_AT, DEADLINE);
    let mut actions = work(kernel, KernelEvent::Tick, DEADLINE);
    assert_eq!(actions, [cancel()]);
    assert_eq!(status(kernel, DEADLINE, ORIGINAL)["deadlineMs"], GRACE);
    actions.remove(0)
}

fn t20(kernel: &mut HostKernel, exec: u64, at: u64) {
    assert!(work(kernel, proof(exec), at).is_empty());
    assert_eq!(status(kernel, at, ORIGINAL)["phase"], "absent");
    assert!(work(kernel, KernelEvent::Tick, at).is_empty());
    let next = sync(kernel, at + 1, contenders(Absent));
    let mut admitted = starts(&next);
    admitted.sort_unstable();
    assert_eq!(admitted, ["purge", OTHER], "T20 must release both claims");
}

#[test]
fn gs_03b_completed_absence_proof_beats_cancellation_before_grace() {
    let (mut kernel, _, action) = release(false);
    let exec = stop_attempt(&[action], DEADLINE);
    t22(&mut kernel);
    t20(&mut kernel, exec, DEADLINE + 20);
}

// SUP-HOST-X2-1213 supersedes the old OQ-3 generation end. Neither a
// returning slot nor elapsed grace can stand in for an actual Stop proof.
fn queued_stop(capacity_returns: bool) {
    let (mut kernel, free) = saturated();
    let deadline = 121_000;
    assert!(work(&mut kernel, KernelEvent::Tick, deadline - 1).is_empty());
    let actions = work(&mut kernel, KernelEvent::Tick, deadline);
    assert!(actions.is_empty() || actions == [cancel()]);
    if capacity_returns {
        assert!(work(&mut kernel, free, deadline + 4_000).is_empty());
    }
    releasing_after_grace(&mut kernel);
}

#[test]
fn gs_05a_expired_queued_stop_stays_releasing_when_capacity_returns() {
    queued_stop(true);
}

#[test]
fn gs_05b_expired_queued_stop_stays_releasing_without_capacity() {
    queued_stop(false);
}

fn late_create(exec: u64) -> KernelEvent {
    finished(ORIGINAL, exec, failure(FailureResidue::Present))
}

// G5: check ALL actions, including SendExchange. Do not use work() here.
fn inert(kernel: &mut HostKernel, event: KernelEvent, at: u64) {
    let before = status(kernel, at, ORIGINAL);
    let actions = kernel.decide(event, at);
    assert_eq!((actions, status(kernel, at, ORIGINAL)), (vec![], before));
}

#[test]
fn gs_12_late_create_cannot_cancel_stop_before_queued_proof() {
    let (mut kernel, create, action) = release(false);
    let stop = stop_attempt(&[action], DEADLINE);
    before_tick(&mut kernel, STOP_AT, DEADLINE);
    inert(&mut kernel, late_create(create), DEADLINE + 50);
    t20(&mut kernel, stop, DEADLINE + 50);
}

fn sibling(name: &str) -> HostDesiredObject {
    HostDesiredObject {
        id: name.into(),
        kind: HostObjectKind::Image,
        want: Run,
        spec: json!({"operation":"acquire", "imageReference":format!("ghcr.io/openkit/worker@sha256:{}", "c".repeat(64))}),
    }
}

#[test]
fn gs_13a_stale_event_cannot_end_generation_before_queued_proof() {
    let (mut kernel, create, action) = release(false);
    let stop = stop_attempt(&[action], DEADLINE);
    t22(&mut kernel);
    before_tick(&mut kernel, DEADLINE, GRACE);
    inert(&mut kernel, late_create(create), GRACE + 10);
    t20(&mut kernel, stop, GRACE + 10);
}

#[test]
fn gs_13b_sibling_completion_schedules_without_sweeping_grace() {
    let (mut kernel, _, action) = release(false);
    let stop = stop_attempt(&[action], DEADLINE);
    let actions = sync(
        &mut kernel,
        STOP_AT,
        vec![
            sandbox(ORIGINAL, Absent),
            sibling("img-2"),
            sibling("img-3"),
        ],
    );
    assert_eq!(starts(&actions), ["img-2"]);
    let sibling_done = finished(
        "img-2",
        dispatched(&actions, "img-2"),
        ExecutorOutcome::Succeeded { result: json!({}) },
    );
    t22(&mut kernel);
    before_tick(&mut kernel, DEADLINE, GRACE);
    let at = GRACE + 10;
    let actions = work(&mut kernel, sibling_done, at);
    assert_eq!(status(&mut kernel, at, "img-2")["phase"], "succeeded");
    assert_eq!(starts(&actions), ["img-3"], "G6: {actions:?}");
    assert_eq!(actions.len(), 1);
    t20(&mut kernel, stop, at);
}

#[test]
fn gs_14_tick_before_join_keeps_claims_until_the_matching_stop_proof() {
    let (mut kernel, create, action) = release(false);
    let stop = stop_attempt(&[action], DEADLINE);
    t22(&mut kernel);
    before_tick(&mut kernel, DEADLINE, GRACE);
    unjoined_stop(&mut kernel, GRACE + 10);
    let mut requests = contenders(Absent);
    requests.push(sibling("unrelated"));
    let actions = sync(&mut kernel, GRACE + 20, requests);
    assert_eq!(starts(&actions), ["unrelated"]);
    assert_eq!(actions.len(), 1);
    assert_eq!(
        status(&mut kernel, GRACE + 20, OTHER)["waitsFor"],
        json!(["slot:sandbox"])
    );
    assert_eq!(
        status(&mut kernel, GRACE + 20, "purge")["waitsFor"],
        json!(["vol:storage-one"])
    );
    inert(&mut kernel, proof(create), GRACE + 30);
    let grants = work(&mut kernel, proof(stop), GRACE + 500);
    let mut admitted = starts(&grants);
    admitted.sort_unstable();
    assert_eq!(admitted, ["purge", OTHER]);
    assert_eq!(
        status(&mut kernel, GRACE + 500, ORIGINAL)["phase"],
        "absent"
    );
    inert(&mut kernel, proof(stop), GRACE + 501);
}

#[test]
fn x2_t14_unjoined_transfer_is_unknown_and_keeps_only_its_own_lane_busy() {
    let mut kernel = connected();
    let transfer_a = transfer("held", ORIGINAL);
    let launch = sync(&mut kernel, 0, vec![transfer_a.clone()]);
    let exec = dispatched(&launch, "held");
    before_tick(&mut kernel, 0, 300_000);
    let actions = work(&mut kernel, KernelEvent::Tick, 300_000);
    assert!(
        matches!(actions.as_slice(), [KernelAction::CancelAttempt {id, kind: HostObjectKind::Transfer}] if id == "held")
    );
    before_tick(&mut kernel, 300_000, 315_000);
    let expired = work(&mut kernel, KernelEvent::Tick, 315_000);
    assert!(expired.is_empty(), "T14: {expired:?}");
    assert_eq!(status(&mut kernel, 315_000, "held")["phase"], "unknown");
    let requests = vec![
        transfer_a,
        transfer("same", ORIGINAL),
        transfer("other", OTHER),
    ];
    let grants = sync(&mut kernel, 315_001, requests);
    assert_eq!(starts(&grants), ["other"]);
    assert_eq!(grants.len(), 1);
    let exit = finished("held", exec, failure(FailureResidue::None));
    let released = work(&mut kernel, exit, 315_002);
    assert_eq!(starts(&released), ["same"]);
    assert_eq!(released.len(), 1);
}

#[test]
fn gs_15a_standing_loss_before_withdrawal_still_requires_stop() {
    let (mut kernel, _, action) = release(true);
    let stop = stop_attempt(&[action], DEADLINE);
    t20(&mut kernel, stop, STOP_AT + 1);
}

#[test]
fn gs_15b_standing_loss_after_withdrawal_is_a_total_noop() {
    let (mut kernel, create, action) = release(false);
    let stop = stop_attempt(&[action], DEADLINE);
    before_tick(&mut kernel, STOP_AT, DEADLINE);
    inert(&mut kernel, health_lost(create), DEADLINE + 50);
    t20(&mut kernel, stop, DEADLINE + 50);
}

#[tokio::test]
async fn oq_01_read_only_inspection_with_unproved_attachment_has_no_residue() {
    // Same stored attachment, with and without its live admission. A valid
    // inspection must reach the stored name before identity can be resolved.
    for admitted in [true, false] {
        let root = root(if admitted { "bound" } else { "unbound" });
        let name = EpochCoordinator::COLLECTION_FIXTURE_NAME;
        let (host, _) = if admitted {
            EpochCoordinator::admitted_collection_fixture(&root.0).await
        } else {
            EpochCoordinator::collection_fixture_for(&root.0, name)
        };
        assert_eq!(
            host.inspect_storage("storage-one", 1)["attachment"]["sandboxId"],
            name
        );
        let mut runtime = runtime(&root, &host);
        if admitted {
            resident(&mut runtime, host.fixture_native_id(ORIGINAL));
        }
        let mut kernel = connected();
        let mut inspect = HostDesiredObject {
            id: "inspection".into(),
            kind: HostObjectKind::Storage,
            want: Run,
            spec: json!({"operation":"inspect","storageRef":"storage-one","attachmentGeneration":1}),
        };
        let mut actions = sync(&mut kernel, 0, vec![inspect.clone()]);
        let exec = dispatched(&actions, &inspect.id);
        start(&mut runtime, actions.remove(0), None, None);
        let event = joined(&mut runtime).await;
        assert!(
            matches!(&event, KernelEvent::ExecutorFinished {id, attempt, ..} if id == &inspect.id && *attempt == exec)
        );
        assert!(work(&mut kernel, event, 1).is_empty());
        let result = status(&mut kernel, 1, &inspect.id);
        if admitted {
            assert_eq!(result["phase"], "succeeded", "{result}");
            assert_eq!(result["result"]["attachment"]["sandboxId"], ORIGINAL);
        } else {
            assert_eq!(result["phase"], "failed", "{result}");
            assert_eq!(result["residue"], "none");
            inspect.want = Absent;
            assert!(sync(&mut kernel, 2, vec![inspect]).is_empty());
            assert_eq!(status(&mut kernel, 2, "inspection")["phase"], "absent");
        }
    }
}

#[test]
fn oq_02_completion_during_transfer_withdrawal_is_absent() {
    let mut kernel = connected();
    let mut object = transfer("xf", ORIGINAL);
    let exec = dispatched(&sync(&mut kernel, 0, vec![object.clone()]), "xf");
    object.want = Absent;
    let actions = sync(&mut kernel, 1, vec![object]);
    assert!(matches!(actions.as_slice(), [KernelAction::CancelAttempt { id, .. }] if id == "xf"));
    let done = finished("xf", exec, ExecutorOutcome::Succeeded { result: json!({}) });
    assert!(work(&mut kernel, done, 2).is_empty());
    assert_eq!(status(&mut kernel, 2, "xf")["phase"], "absent");
}

#[test]
fn oq_04_bridge_failure_after_create_holds_both_claims_until_stop() {
    let mut kernel = connected();
    let create = dispatched(&sync(&mut kernel, 0, contenders(Run)), ORIGINAL);
    let bridge_failed = ExecutorOutcome::Failed {
        cause: "bridge.open failed".into(),
        residue: FailureResidue::Present,
        detail: None,
    };
    assert!(work(&mut kernel, finished(ORIGINAL, create, bridge_failed), 1).is_empty());
    assert_eq!(status(&mut kernel, 1, ORIGINAL)["phase"], "failed");
    let actions = sync(&mut kernel, STOP_AT, contenders(Absent));
    let exec = stop_attempt(&actions, DEADLINE);
    let released = work(&mut kernel, proof(exec), STOP_AT + 1);
    let mut admitted = starts(&released);
    admitted.sort_unstable();
    assert_eq!(admitted, ["purge", OTHER]);
}

use std::time::Instant;
use tokio::net::{UnixListener, UnixStream};
use tokio::time::{sleep, timeout};

// Retain the fixture's admitted native identity until Stop proves physical absence.
fn stop_session(root: &FixtureRoot, host: &EpochCoordinator, native: String) -> SessionControlLoop {
    let mut session = runtime(root, host);
    resident(&mut session, native);
    session
}

// Delay the worker's first owner reply without taking a product lock.
async fn hold_owner_reply(session: &mut SessionControlLoop) -> crate::sandbox_worker::OwnerControlMsg {
    let msg = timeout(Duration::from_secs(3), session.owner_rx.recv()).await.unwrap().unwrap();
    assert!(matches!(msg, crate::sandbox_worker::OwnerControlMsg::StaticProviderBindings { .. }));
    msg
}

async fn stop_peer(root: &FixtureRoot) -> (EpochCoordinator, UnixListener, String) {
    // As in AS14, recovery has the original writer and no settled Stop receipt.
    // The first missing proof must be obtained from this private daemon.
    let (mut host, _) = EpochCoordinator::admitted_collection_fixture(&root.0).await;
    host.fixture_sibling_stop(&root.0);
    host.fixture_invalidation_reports(&root.0);
    let native = host.fixture_native_id(ORIGINAL);
    let deleted = host
        .stop_incarnation(ORIGINAL, EPOCH, EpochCoordinator::COLLECTION_FIXTURE_NAME)
        .unwrap();
    assert_eq!(deleted.state, "deleted");
    let socket = root.0.join("d.sock");
    std::fs::remove_file(&socket).unwrap();
    (host, UnixListener::bind(socket).unwrap(), native)
}

// The runtime's clock starts at construction. Translate the reducer's original
// absolute deadline into this domain, without giving promotion a new allowance.
fn remaining(mut stop: KernelAction, budget_ms: u64) -> KernelAction {
    let KernelAction::StopObject { deadline_ms, .. } = &mut stop else {
        panic!("not Stop")
    };
    *deadline_ms = budget_ms;
    stop
}

async fn contact(peer: &UnixListener) -> UnixStream {
    timeout(Duration::from_secs(3), peer.accept())
        .await
        .expect("Stop did not reach the daemon")
        .unwrap()
        .0
}

async fn joined(runtime: &mut SessionControlLoop) -> KernelEvent {
    timeout(Duration::from_secs(3), completion(runtime))
        .await
        .expect("executor did not join")
}

fn unproved(kernel: &mut HostKernel, event: KernelEvent, exec: u64, at: u64) {
    assert!(
        matches!(&event, KernelEvent::ExecutorFinished { id, attempt, outcome: ExecutorOutcome::Unknown { .. } } if id == ORIGINAL && *attempt == exec),
        "{event:?}"
    );
    assert!(work(kernel, event, at).is_empty());
    assert_eq!(status(kernel, at, ORIGINAL)["phase"], "unknown");
}

async fn wait_until(start: Instant, ms: u64) {
    sleep(Duration::from_millis(ms).saturating_sub(start.elapsed())).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gs_01_cancel_joins_while_a_sibling_still_owns_the_coordinator() {
    let root = root("gs01");
    let (host, peer, native) = stop_peer(&root).await;
    let (mut kernel, _, stop) = release(false);
    let exec = stop_attempt(std::slice::from_ref(&stop), DEADLINE);
    let mut runtime = stop_session(&root, &host, native);
    let grant = start_stop(&mut runtime, stop);
    let pending = hold_owner_reply(&mut runtime).await;
    assert!(
        timeout(Duration::from_millis(100), completion(&mut runtime))
            .await
            .is_err()
    );
    expire(&mut runtime, &grant, t22(&mut kernel));
    let early = timeout(Duration::from_millis(100), completion(&mut runtime)).await;
    let contact_while_held = timeout(Duration::from_millis(100), peer.accept())
        .await
        .is_ok();
    let _ = runtime.handle_owner_msg(pending, None, None);
    let timely = early.is_ok();
    let event = match early {
        Ok(event) => event,
        Err(_) => joined(&mut runtime).await,
    };
    unproved(&mut kernel, event, exec, DEADLINE + 200);
    assert!(sync(&mut kernel, DEADLINE + 201, contenders(Forget)).is_empty());
    assert_eq!(
        status(&mut kernel, DEADLINE + 201, OTHER)["waitsFor"],
        json!(["slot:sandbox"])
    );
    assert_eq!(
        status(&mut kernel, DEADLINE + 201, "purge")["waitsFor"],
        json!(["vol:storage-one"])
    );
    assert!(
        !contact_while_held
            && timeout(Duration::from_millis(50), peer.accept())
                .await
                .is_err()
    );
    assert!(
        timely,
        "G1: Stop joined only after the delayed owner reply"
    );
}

// Check the first grant separately from a grant between two physical polls.
// Deliver cancellation and unlock in one turn, or unlock after the absolute
// deadline without giving the reducer a Tick.
async fn first_grant(cancel: bool) {
    let root = root(if cancel { "gs02c" } else { "gs02d" });
    let (host, peer, native) = stop_peer(&root).await;
    let (mut kernel, _, stop) = release(false);
    let exec = stop_attempt(std::slice::from_ref(&stop), DEADLINE);
    let mut runtime = stop_session(&root, &host, native);
    let start = Instant::now();
    let budget = if cancel { DEADLINE } else { 250 };
    let grant = start_stop(&mut runtime, remaining(stop, budget));
    let pending = hold_owner_reply(&mut runtime).await;
    assert!(
        timeout(Duration::from_millis(100), completion(&mut runtime))
            .await
            .is_err()
    );
    if cancel {
        expire(&mut runtime, &grant, t22(&mut kernel));
    } else {
        wait_until(start, budget + 1).await;
    }
    let _ = runtime.handle_owner_msg(pending, None, None);
    let event = tokio::select! {
        biased;
        contact = peer.accept() => panic!("G2: first Stop after grant: {contact:?}"),
        event = joined(&mut runtime) => event,
    };
    unproved(&mut kernel, event, exec, DEADLINE + 10);
    assert!(runtime.attempt_done_rx.try_recv().is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gs_02c_cancel_on_first_grant_prevents_first_contact() {
    first_grant(true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gs_02d_no_tick_expiry_on_first_grant_prevents_first_contact() {
    first_grant(false).await;
}

// Hold the blocking lane across retry. This separates queued work from a
// provider RPC that is already in flight. The daemon counts new
// calls, not the time at which a previous call returned.
#[derive(Clone, Copy)]
enum RetryCut {
    CancelAtGrant,
    ExpiredAtGrant,
    LastPoll,
}

async fn retry_at_gate(suffix: &str, cut: RetryCut) {
    let root = root(suffix);
    let (host, peer, native) = stop_peer(&root).await;
    let (mut kernel, _, stop) = release(false);
    let exec = stop_attempt(std::slice::from_ref(&stop), DEADLINE);
    let mut runtime = stop_session(&root, &host, native);
    let start = Instant::now();
    let budget = if matches!(cut, RetryCut::CancelAtGrant) {
        DEADLINE
    } else {
        1000
    };
    let grant = start_stop(&mut runtime, remaining(stop, budget));
    let first = peer_while_serving(&mut runtime, contact(&peer)).await;
    if matches!(cut, RetryCut::LastPoll) {
        assert!(start.elapsed() < Duration::from_millis(700));
        wait_until(start, 700).await;
    }
    // Hold the next blocking ingress job across the retry, not the daemon response.
    let blocked = r5::Pause::held().await;
    drop(first);
    let cancel_at_grant = matches!(cut, RetryCut::CancelAtGrant);
    let release_at = if cancel_at_grant { 500 } else { budget + 5 };
    let early = tokio::select! {
        event = completion(&mut runtime) => Some(event),
        () = wait_until(start, release_at) => None,
    };
    if let Some(KernelEvent::ExecutorFinished { outcome: ExecutorOutcome::Unknown { what, .. }, .. }) = &early {
        assert_ne!(what, "sandbox_stop_epoch_fault", "Stop fenced the Epoch instead of retrying");
    }
    if cancel_at_grant {
        assert!(early.is_none(), "Stop ended before cancellation");
        expire(&mut runtime, &grant, t22(&mut kernel));
    }
    blocked.resume().await;
    let mut contacts = 1;
    let event = if let Some(event) = early {
        event
    } else {
        timeout(Duration::from_secs(2), async {
            loop {
                tokio::select! {
                    biased;
                    connection = peer.accept() => {
                        drop(connection.unwrap());
                        contacts += 1;
                    }
                    event = completion(&mut runtime) => break event,
                }
            }
        })
        .await
        .expect("Stop neither joined nor contacted daemon")
    };
    let elapsed = start.elapsed();
    unproved(&mut kernel, event, exec, DEADLINE + 10);
    assert_eq!(
        contacts, 1,
        "G2: new Stop after cancellation/deadline, elapsed={elapsed:?}"
    );
    assert!(
        elapsed <= Duration::from_millis(release_at + 100),
        "G4: {elapsed:?}"
    );
    assert!(runtime.attempt_done_rx.try_recv().is_err());
}

#[test]
#[ignore = "needs mount-namespace runner: physical lab"]
fn gs_02a_cancel_at_grant_prevents_a_second_stop() {
    r5::stop_worker(retry_at_gate("gs02a", RetryCut::CancelAtGrant));
}

#[test]
#[ignore = "needs mount-namespace runner: physical lab"]
fn gs_02b_deadline_alone_fences_the_late_grant_before_tick() {
    r5::stop_worker(retry_at_gate("gs02b", RetryCut::ExpiredAtGrant));
}

#[test]
#[ignore = "needs mount-namespace runner: physical lab"]
fn gs_16_last_poll_with_300ms_remaining_cannot_restart_after_expiry() {
    r5::stop_worker(retry_at_gate("gs16", RetryCut::LastPoll));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "needs mount-namespace runner: physical lab"]
async fn gs_03_cancel_during_backoff_joins_without_a_second_contact() {
    let root = root("gs03");
    let (host, peer, native) = stop_peer(&root).await;
    let (mut kernel, _, stop) = release(false);
    let exec = stop_attempt(std::slice::from_ref(&stop), DEADLINE);
    let mut runtime = stop_session(&root, &host, native);
    let grant = start_stop(&mut runtime, stop);
    drop(peer_while_serving(&mut runtime, contact(&peer)).await);
    tokio::task::yield_now().await;
    sleep(Duration::from_millis(50)).await;
    assert!(runtime.attempt_done_rx.try_recv().is_err());
    let cancellation = t22(&mut kernel);
    expire(&mut runtime, &grant, cancellation);
    let event = timeout(Duration::from_millis(50), completion(&mut runtime))
        .await
        .expect("G8: backoff not interrupted");
    unproved(&mut kernel, event, exec, DEADLINE + 50);
    assert!(
        timeout(Duration::from_millis(260), peer.accept())
            .await
            .is_err()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gs_04_promoted_stop_interrupts_active_daemon_io_at_its_original_deadline() {
    use tokio::io::AsyncReadExt;
    let root = root("gs04");
    let (host, peer, native) = stop_peer(&root).await;
    let (mut kernel, free) = saturated();
    let mut actions = work(&mut kernel, free, 120_000);
    let exec = stop_attempt(&actions, 121_000);
    assert!(work(&mut kernel, KernelEvent::Tick, 120_999).is_empty());
    let mut runtime = stop_session(&root, &host, native);
    let start = Instant::now();
    let grant = start_stop(&mut runtime, remaining(actions.remove(0), 990));
    let mut stream = peer_while_serving(&mut runtime, contact(&peer)).await;
    let mut first = [0; 1];
    stream.read_exact(&mut first).await.unwrap();
    assert!(start.elapsed() < Duration::from_millis(990));
    wait_until(start, 990).await;
    let mut expired = work(&mut kernel, KernelEvent::Tick, 121_000);
    assert_eq!(expired, [cancel()]);
    expire(&mut runtime, &grant, expired.remove(0));
    let closed = timeout(Duration::from_millis(100), async {
        let mut request = Vec::new();
        tokio::join!(stream.read_to_end(&mut request), completion(&mut runtime))
    })
    .await;
    // Never strand a real blocking worker on a failing test.
    drop(stream);
    let event = match closed {
        Ok((_, event)) => event,
        Err(_) => {
            let late = joined(&mut runtime).await;
            panic!("G4/G8: original 990 ms expired but I/O needed peer release: {late:?}");
        }
    };
    unproved(&mut kernel, event, exec, 121_100);
    assert!(runtime.attempt_done_rx.try_recv().is_err());
}

#[cfg(target_os = "linux")]
mod image {
    use super::*;
    use crate::image_acquisition::{oci_manifest_digest, test_oci_archive};
    use crate::image_store::StoreLineage;
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct Load {
        root: FixtureRoot,
        runtime: SessionControlLoop,
        grant: AttemptGrant,
        peer: UnixListener,
        kernel: HostKernel,
        request: HostDesiredObject,
        exec: u64,
    }

    impl Load {
        fn start(suffix: &str) -> Self {
            let root = root(suffix);
            let (mut host, _) = EpochCoordinator::collection_fixture(&root.0);
            let bytes = test_oci_archive(b"effect-gate");
            let digest = oci_manifest_digest(&bytes).unwrap();
            let archive = root.0.join("image.tar");
            std::fs::write(&archive, bytes).unwrap();
            host.worker_env()
                .image_store
                .admit_oci_file(
                    &digest,
                    std::fs::File::open(archive).unwrap(),
                    StoreLineage::Registry(format!("ghcr.io/openkit/worker@{digest}")),
                    10,
                )
                .unwrap();
            // Only the external program is substituted. Distinguish a real
            // read-only probe from the first mutating load by their argv.
            let peer = UnixListener::bind(root.0.join("backend.sock")).unwrap();
            let backend = root.0.join("backend");
            std::fs::write(
                &backend,
                r#"#!/usr/bin/env python3
import os, socket, sys
with socket.socket(socket.AF_UNIX) as c:
    c.connect(os.path.join(os.path.dirname(__file__), 'backend.sock'))
    c.sendall({('image','inspect'): b'I', ('image','load'): b'L'}[tuple(sys.argv[1:3])])
    c.recv(1)
sys.exit(1)
"#,
            )
            .unwrap();
            std::fs::set_permissions(&backend, std::fs::Permissions::from_mode(0o700)).unwrap();
            host.fixture_image_probe(backend);
            let mut runtime = runtime(&root, &host);
            let mut kernel = connected();
            let request = HostDesiredObject {
                id: "acquire".into(),
                kind: HostObjectKind::Image,
                want: Run,
                spec: json!({"operation":"acquire","imageReference":digest}),
            };
            let mut launch = sync(&mut kernel, 0, vec![request.clone()]);
            let exec = dispatched(&launch, &request.id);
            let grant = super::start(&mut runtime, launch.remove(0), None, None);
            Self {
                root,
                runtime,
                grant,
                kernel,
                request,
                exec,
                peer,
            }
        }

        async fn next(&self, command: u8) -> UnixStream {
            let mut stream = timeout(Duration::from_secs(3), self.peer.accept())
                .await
                .expect("backend never started")
                .unwrap()
                .0;
            assert_eq!(stream.read_u8().await.unwrap(), command);
            stream
        }

        fn withdraw(&mut self, at: u64) -> Vec<KernelAction> {
            self.request.want = Absent;
            sync(&mut self.kernel, at, vec![self.request.clone()])
        }

        fn cancel(&mut self, deadline: bool) {
            let mut actions = if deadline {
                review_until(&mut self.kernel, 0, 900_000);
                work(&mut self.kernel, KernelEvent::Tick, 900_000)
            } else {
                self.withdraw(50)
            };
            assert!(
                matches!(actions.as_slice(), [KernelAction::CancelAttempt {id, ..}] if id == "acquire")
            );
            if deadline {
                expire(&mut self.runtime, &self.grant, actions.remove(0));
            } else {
                cancel_attempt(&mut self.runtime, &self.grant, actions.remove(0));
            }
        }

        fn settle(&mut self, event: KernelEvent, at: u64) -> Value {
            assert!(
                matches!(&event, KernelEvent::ExecutorFinished {id, attempt, ..} if id == "acquire" && *attempt == self.exec)
            );
            assert!(work(&mut self.kernel, event, at).is_empty());
            assert!(self.runtime.attempt_done_rx.try_recv().is_err());
            status(&mut self.kernel, at, "acquire")
        }

        async fn no_load(&self) {
            assert!(
                timeout(Duration::from_millis(50), self.peer.accept())
                    .await
                    .is_err(),
                "unexpected backend load"
            );
        }
    }

    #[tokio::test]
    async fn gs_09_local_spawn_failure_after_read_only_probe_is_not_contact() {
        let mut f = Load::start("gs09");
        let mut inspect = f.next(b'I').await;
        // The already-running probe can still report a miss; load cannot spawn.
        std::fs::remove_file(f.root.0.join("backend")).unwrap();
        inspect.write_all(b"x").await.unwrap();
        let done = joined(&mut f.runtime).await;
        f.no_load().await;
        let result = f.settle(done, 30);
        assert_eq!(result["phase"], "failed", "G3: {result}");
        assert_eq!(result["residue"], "none");
        assert!(
            !result["cause"]
                .as_str()
                .unwrap()
                .contains("after backend contact")
        );
        assert!(f.withdraw(100).is_empty());
        assert_eq!(status(&mut f.kernel, 100, "acquire")["phase"], "absent");
    }

    async fn before_load(deadline: bool) {
        let mut f = Load::start(if deadline { "gs10d" } else { "gs10w" });
        let inspect = f.next(b'I').await;
        // OQ-1: contact with the read-only probe is not contact with load.
        f.cancel(deadline);
        drop(inspect);
        let done = joined(&mut f.runtime).await;
        f.no_load().await;
        let result = f.settle(done, if deadline { 900_001 } else { 51 });
        if deadline {
            assert_eq!(result["phase"], "failed", "{result}");
            assert_eq!(result["residue"], "none");
            let cause = result["cause"].as_str().unwrap();
            assert!(
                cause.contains("cancel") && !cause.contains("after backend contact"),
                "{cause}"
            );
        } else {
            assert_eq!(result["phase"], "absent", "{result}");
        }
    }

    #[tokio::test]
    async fn gs_10a_withdraw_before_load_is_absent() {
        before_load(false).await;
    }

    #[tokio::test]
    async fn gs_10b_t12_before_load_is_clean_failure() {
        before_load(true).await;
    }

    async fn after_load(withdraw: bool) {
        let mut f = Load::start(if withdraw { "gs11w" } else { "gs11d" });
        drop(f.next(b'I').await);
        let stream = f.next(b'L').await;
        let pid = stream.peer_cred().unwrap().pid().unwrap();
        let mut timely = true;
        let done = if withdraw {
            f.cancel(false);
            let early = timeout(JOIN_WINDOW, completion(&mut f.runtime)).await;
            match early {
                Ok(event) => event,
                Err(_) => {
                    timely = false;
                    drop(stream);
                    joined(&mut f.runtime).await
                }
            }
        } else {
            drop(stream);
            joined(&mut f.runtime).await
        };
        assert!(
            !std::path::Path::new(&format!("/proc/{pid}"))
                .try_exists()
                .unwrap(),
            "load child not collected at join"
        );
        let result = f.settle(done, 90);
        assert_eq!(result["phase"], "unknown", "{result}");
        assert!(
            result["what"]
                .as_str()
                .unwrap()
                .contains("after backend contact"),
            "{result}"
        );
        assert!(f.withdraw(100).is_empty());
        assert_eq!(status(&mut f.kernel, 100, "acquire")["phase"], "unknown");
        assert!(
            timely,
            "G8: load only joined after explicit release by the test peer"
        );
    }

    #[tokio::test]
    async fn gs_11a_withdraw_reaps_the_active_load_before_join() {
        after_load(true).await;
    }

    #[tokio::test]
    async fn gs_11b_disconnect_during_load_preserves_unknown() {
        after_load(false).await;
    }
}

#[cfg(target_os = "linux")]
mod transfer_gate {
    include!("r5_transfer_tests.rs");

    use super::*;
    use bytes::Bytes;
    use sha2::{Digest, Sha256};
    use std::future::poll_fn;
    use std::os::unix::fs::MetadataExt;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::mpsc;

    // Wire peer for the real OpenShell SDK, using the same pinned SandboxResponse
    // fields as openshell_client's ready-collection fixture.
    fn ready_response() -> Bytes {
        fn field(tag: u8, data: &[u8]) -> Vec<u8> {
            let mut len = data.len();
            let mut out = vec![tag];
            while len >= 128 {
                out.push((len as u8 & 127) | 128);
                len >>= 7;
            }
            out.push(len as u8);
            out.extend_from_slice(data);
            out
        }
        let mut metadata = field(0x0a, b"native-id");
        metadata.extend(field(
            0x12,
            EpochCoordinator::COLLECTION_FIXTURE_NAME.as_bytes(),
        ));
        for (key, value) in [
            (crate::openshell_address::INCARNATION_LABEL, ORIGINAL),
            (crate::openshell_address::EPOCH_LABEL, EPOCH),
        ] {
            let entry = [field(0x0a, key.as_bytes()), field(0x12, value.as_bytes())].concat();
            metadata.extend(field(0x22, &entry));
        }
        metadata.extend(field(0x3a, b"default"));
        let sandbox = [field(0x0a, &metadata), field(0x1a, &[0x30, 2])].concat();
        let payload = field(0x0a, &sandbox);
        let mut frame = vec![0];
        frame.extend((payload.len() as u32).to_be_bytes());
        frame.extend(payload);
        Bytes::from(frame)
    }

    type Write = (h2::RecvStream, h2::SendStream<Bytes>);

    // Refuse unexpected calls promptly so even a failing witness can join.
    async fn gateway(
        host: &mut EpochCoordinator,
        allow_write: bool,
    ) -> (Arc<AtomicUsize>, mpsc::UnboundedReceiver<Write>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        let (tx, rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut conn = h2::server::handshake(socket).await.unwrap();
            while let Some(Ok((request, mut reply))) = conn.accept().await {
                let ordinal = count.fetch_add(1, Ordering::SeqCst);
                let method = request.uri().path().rsplit('/').next().unwrap();
                let headers = http::Response::builder().header("content-type", "application/grpc");
                if allow_write && ordinal == 0 && method == "GetSandbox" {
                    let mut send = reply
                        .send_response(headers.body(()).unwrap(), false)
                        .unwrap();
                    send.send_data(ready_response(), false).unwrap();
                    let mut trailers = http::HeaderMap::new();
                    trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
                    send.send_trailers(trailers).unwrap();
                } else if allow_write && ordinal == 1 && method == "ExecSandboxInteractive" {
                    let send = reply
                        .send_response(headers.body(()).unwrap(), false)
                        .unwrap();
                    tx.send((request.into_body(), send)).unwrap();
                } else {
                    let _ = reply
                        .send_response(headers.header("grpc-status", "14").body(()).unwrap(), true);
                }
            }
        });
        let channel = tonic::transport::Endpoint::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        host.fixture_gateway(openshell_sdk::OpenShellClient::from_parts(
            channel,
            openshell_sdk::EdgeAuthInterceptor::noop(),
        ));
        (calls, rx)
    }

    // Pause after the real H2 body is fully verified. On cancellation still hand
    // the successful fetch to the worker; only the production proof gate can refuse it.
    struct HeldImport {
        fetcher: crate::file_transfer::H2TransferImportFetcher,
        release: Arc<tokio::sync::Notify>,
        staged: Arc<tokio::sync::Notify>,
    }

    impl crate::file_transfer::TransferImportFetcher for HeldImport {
        fn fetch_import<'a>(
            &'a self,
            ctx: &'a crate::exec_ctx::ExecCtx,
            id: &'a str,
            root: &'a std::path::Path,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<
            (crate::nanocore_session::RawImportEntry, Option<Value>), &'static str,
        >> + Send + 'a>> {
            Box::pin(async move {
                let body = self.fetcher.fetch_import(ctx, id, root).await?;
                self.staged.notify_one();
                tokio::select! {
                    _ = self.release.notified() => {}
                    _ = ctx.wait_until_aborted() => {}
                }
                Ok(body)
            })
        }
    }

    struct Import {
        runtime: SessionControlLoop,
        grant: AttemptGrant,
        release: Arc<tokio::sync::Notify>,
        kernel: HostKernel,
        object: HostDesiredObject,
        exec: u64,
    }

    impl Import {
        async fn start(
            mut runtime: SessionControlLoop,
            data: &'static [u8],
            private: bool,
        ) -> Self {
            let slot = if private {
                "runtime-credential"
            } else {
                "turn-inputs"
            };
            let digest = format!("sha256:{:x}", Sha256::digest(data));
            let object = HostDesiredObject {
                id: "8".repeat(64),
                kind: HostObjectKind::Transfer,
                want: Run,
                spec: json!({
                    "operation":"import","incarnationId":ORIGINAL,"sandboxId":ORIGINAL,
                    "attachmentGeneration":1,"slot":slot,"relativePath":"private/input",
                    "entryKind":"file","executable":false,"credentialSlot":private,
                    "byteLength":data.len(),"sha256":digest
                }),
            };
            let mut kernel = connected();
            let mut launch = sync(&mut kernel, 0, vec![object.clone()]);
            let exec = dispatched(&launch, &object.id);
            let (client, server) = tokio::io::duplex(8192);
            let (sender, connection) = h2::client::handshake(client).await.unwrap();
            tokio::spawn(connection);
            resident(&mut runtime, "native-id".into());
            let release = Arc::new(tokio::sync::Notify::new());
            let staged = Arc::new(tokio::sync::Notify::new());
            let grant = if private {
                use crate::file_transfer::{
                    H2TransferImportFetcher, OpenShellTransferClient, TransferImportWorkerDeps,
                    run_transfer_import_attempt,
                };
                let (grant, loans) = admit(&mut runtime, object.clone());
                assert_eq!(runtime.control.kernel_exec_id_for(&grant.key), Some(exec));
                let env = &runtime.worker_env;
                let deps = TransferImportWorkerDeps {
                    sandbox_client: Arc::new(OpenShellTransferClient {
                        client: env.client.clone(), physical_epoch: env.physical_epoch.clone(),
                        docker_socket: env.docker_socket.clone(),
                    }),
                    fetcher: Some(Arc::new(HeldImport {
                        fetcher: H2TransferImportFetcher { authority: "http://core:80".into(), sender },
                        release: release.clone(), staged: staged.clone(),
                    })),
                    provider_publisher: Some(Arc::new(runtime.owner_bridge.clone())),
                    secret_registrar: Some(Arc::new(runtime.owner_bridge.clone())),
                    prior_static_providers: runtime.control.static_provider_bindings(ORIGINAL),
                    file_staging_root: env.file_staging_root.clone(),
                };
                let spawn = runtime.attempt_runtime.spawn(grant.clone(), loans,
                    move |g, l, h| run_transfer_import_attempt(deps, g, l, h));
                assert!(matches!(spawn, crate::attempt_runtime::SpawnOutcome::Registered { .. }));
                grant
            } else {
                super::start(&mut runtime, launch.remove(0), Some("http://core:80"), Some(&sender))
            };
            let mut server = h2::server::handshake(server).await.unwrap();
            let (request, mut respond) = timeout(Duration::from_secs(3), server.accept())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert_eq!(
                request.uri().path(),
                "/api/nanohost/transport/objects/bytes/import"
            );
            tokio::spawn(async move {
                let _ = server.accept().await;
            });
            let mut request = request.into_body();
            while let Some(chunk) = request.data().await {
                chunk.unwrap();
            }
            let headers = http::Response::builder()
                .header("content-type", "application/octet-stream")
                .header("content-length", data.len())
                .header("x-openkit-object-id", &object.id)
                .header("x-openkit-request-id", &object.id)
                .header("x-openkit-incarnation-id", ORIGINAL)
                .header("x-openkit-attachment-generation", "1")
                .header("x-openkit-slot", slot)
                .header("x-openkit-relative-path", "private/input")
                .header("x-openkit-entry-kind", "file")
                .header("x-openkit-executable", "false")
                .header("x-openkit-sha256", digest)
                .header("x-openkit-byte-length", data.len())
                .body(())
                .unwrap();
            let mut body = respond.send_response(headers, false).unwrap();
            body.send_data(Bytes::from_static(data), true).unwrap();
            if private {
                timeout(Duration::from_secs(3), staged.notified()).await.expect("private import not staged");
            }
            Self {
                runtime,
                grant,
                release,
                kernel,
                object,
                exec,
            }
        }

        fn withdraw(&mut self) {
            assert!(self.runtime.attempt_done_rx.try_recv().is_err());
            self.object.want = Absent;
            let mut actions = sync(&mut self.kernel, 1000, vec![self.object.clone()]);
            assert!(
                matches!(actions.as_slice(), [KernelAction::CancelAttempt {id, ..}] if id == &self.object.id)
            );
            cancel_attempt(&mut self.runtime, &self.grant, actions.remove(0));
        }

        fn settle(&mut self, event: KernelEvent) -> Value {
            assert!(
                matches!(&event, KernelEvent::ExecutorFinished { id, attempt, .. } if id == &self.object.id && *attempt == self.exec)
            );
            assert!(work(&mut self.kernel, event, 1050).is_empty());
            assert!(self.runtime.attempt_done_rx.try_recv().is_err());
            status(&mut self.kernel, 1050, &self.object.id)
        }
    }

    // Only this test's synthetic stage. Observe size and lifetime, never payload.
    // A duplicate is an independent witness to scrubbing, not just fd closure.
    fn stage(size: usize) -> Option<std::fs::File> {
        std::fs::read_dir("/proc/self/fd")
            .unwrap()
            .flatten()
            .find_map(|entry| {
                let path = entry.path();
                if !std::fs::read_link(&path)
                    .ok()?
                    .to_string_lossy()
                    .starts_with("/memfd:openkit-private-import ")
                {
                    return None;
                }
                let file = std::fs::File::open(path).ok()?;
                (file.metadata().ok()?.len() == size as u64).then_some(file)
            })
    }

    fn released(file: &std::fs::File) -> bool {
        let meta = file.metadata().unwrap();
        meta.len() == 0
            && std::fs::read_dir("/proc/self/fd")
                .unwrap()
                .flatten()
                .filter_map(|entry| std::fs::metadata(entry.path()).ok())
                .filter(|other| other.dev() == meta.dev() && other.ino() == meta.ino())
                .count()
                == 1
    }

    async fn staged_withdrawal(tie: bool) {
        let root = root(if tie { "gs07" } else { "gs06" });
        let (mut host, _) = EpochCoordinator::admitted_collection_fixture(&root.0).await;
        let (calls, _writes) = gateway(&mut host, false).await;
        let runtime = runtime(&root, &host);
        let data: &[u8] = if tie {
            b"synthetic-stage-for-gs07-tie"
        } else {
            b"synthetic-stage-for-gs06"
        };
        assert!(stage(data.len()).is_none());
        let mut f = Import::start(runtime, data, true).await;
        // Current-thread peer: the complete END_STREAM body must reach staging
        // before this task can resume. There is no partial receive left to cancel.
        let file = timeout(Duration::from_secs(3), async {
            loop {
                if let Some(file) = stage(data.len()) {
                    break file;
                }
                assert!(
                    f.runtime.attempt_done_rx.try_recv().is_err(),
                    "import ended before staging"
                );
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("missing complete private stage");
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        f.withdraw();
        let (event, timely, scrubbed) = if tie {
            f.release.notify_one();
            let event = joined(&mut f.runtime).await;
            (event, true, released(&file))
        } else {
            let result = timeout(Duration::from_millis(50), completion(&mut f.runtime)).await;
            let timely = result.is_ok();
            let scrubbed = released(&file);
            f.release.notify_one();
            let event = match result {
                Ok(event) => event,
                Err(_) => joined(&mut f.runtime).await,
            };
            (event, timely, scrubbed)
        };
        // Absent alone cannot distinguish a clean join from a discarded failure.
        let clean_join = matches!(
            &event,
            KernelEvent::ExecutorFinished {
                outcome: ExecutorOutcome::Failed {
                    residue: FailureResidue::None,
                    ..
                },
                ..
            }
        );
        let report = f.settle(event);
        let count = calls.load(Ordering::SeqCst);
        assert_eq!(
            (timely, scrubbed, count, report["phase"].as_str()),
            (true, true, 0, Some("absent")),
            "join, stage cleanup, proof calls, phase: {report}"
        );
        assert!(
            clean_join,
            "pre-write cancellation must join without residue"
        );
        // Two independent transfers can start: neither transient slot is leaked.
        let next = sync(
            &mut f.kernel,
            1099,
            vec![f.object, transfer("one", ORIGINAL), transfer("two", OTHER)],
        );
        assert_eq!(starts(&next).len(), 2);
    }

    #[tokio::test]
    async fn gs_06_private_stage_is_scrubbed_and_joined_while_lock_is_held() {
        staged_withdrawal(false).await;
    }

    #[tokio::test]
    async fn gs_07_withdraw_on_lock_grant_cannot_start_an_import_or_proof() {
        staged_withdrawal(true).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn gs_08_withdraw_after_sandbox_write_aborts_stream_and_preserves_unknown() {
        let root = root("gs08");
        let (mut host, _) = EpochCoordinator::admitted_collection_fixture(&root.0).await;
        let (calls, mut writes) = gateway(&mut host, true).await;
        let staging = host.worker_env().file_staging_root;
        let data = b"gs08-synthetic-file-content";
        let mut f = Import::start(runtime(&root, &host), data, false).await;
        let (mut input, mut response) = timeout(Duration::from_secs(4), async {
            tokio::select! {
                call = writes.recv() => call.expect("gateway closed before write"),
                event = completion(&mut f.runtime) => panic!("missed write: {event:?}"),
            }
        })
        .await
        .expect("no interactive import");
        // A request header or command alone is not proof of a mutating write.
        timeout(Duration::from_secs(2), async {
            let mut written = Vec::new();
            while !written.windows(data.len()).any(|bytes| bytes == data) {
                let chunk = input.data().await.unwrap().unwrap();
                input.flow_control().release_capacity(chunk.len()).unwrap();
                written.extend_from_slice(&chunk);
            }
        })
        .await
        .expect("SDK never sent the file bytes");
        f.withdraw();
        let deadline = tokio::time::Instant::now() + JOIN_WINDOW;
        let reset = matches!(
            tokio::time::timeout_at(deadline, poll_fn(|cx| response.poll_reset(cx))).await,
            Ok(Ok(_))
        );
        let event = if reset {
            tokio::time::timeout_at(deadline, completion(&mut f.runtime))
                .await
                .expect("write did not join in grace")
        } else {
            response.send_reset(h2::Reason::CANCEL);
            joined(&mut f.runtime).await
        };
        let report = f.settle(event);
        let clean = std::fs::read_dir(staging).unwrap().next().is_none();
        assert_eq!(
            (
                reset,
                clean,
                calls.load(Ordering::SeqCst),
                report["phase"].as_str()
            ),
            (true, true, 2, Some("unknown")),
            "peer reset, staging removed, calls, phase: {report}"
        );
    }
}

#[cfg(target_os = "linux")]
mod sibling_progress {
    include!("r5_create_tests.rs");

    use super::*;
    use crate::persistent_volume::tests::{stored_association, stored_layout, test_store};
    use sha2::{Digest, Sha256};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Operation {
        Create,
        Transfer,
        Stop,
    }

    // Distinct incarnation, storage, lease and command identities. Use the same
    // real policy and request-digest envelope as the Core receipt witnesses.
    fn second_sandbox(root: &FixtureRoot) -> Value {
        let name = crate::openshell_address::sandbox_name(OTHER).unwrap();
        let store = test_store(&root.0.join("volumes"));
        stored_association(&store, "storage-two", &name, 1);
        let fixtures: Vec<Value> =
            serde_json::from_str(include_str!("core-effect-command-fixture.json")).unwrap();
        let mut input = fixtures
            .into_iter()
            .find(|v| v["kind"] == "sandbox.create")
            .unwrap()["command"]
            .clone();
        input.as_object_mut().unwrap().remove("requestId");
        for key in ["incarnationId", "sandboxId", "backendSessionId"] {
            input[key] = json!(OTHER);
        }
        input["leaseId"] = json!("attempt_00000000-0000-7000-8000-000000000002");
        input["storage"] = sandbox(OTHER, Run).spec["storage"].clone();
        let identity = json!({
            "backendSessionId": OTHER, "input": input, "leaseId":input["leaseId"],
            "operation":"sandbox.create","packageSnapshotId":input["packageSnapshotId"]
        });
        input["requestId"] = json!(format!(
            "{:x}",
            Sha256::digest(canonical_json_string(&identity))
        ));
        crate::create_receipt_witness_tests::sandbox_object(input, EPOCH)["spec"].clone()
    }

    async fn create(runtime: &mut SessionControlLoop, spec: &Value) {
        let grant = start(runtime,
            KernelAction::StartObject {
                id: OTHER.into(),
                kind: HostObjectKind::Sandbox,
                spec: spec.clone(),
                attempt: 1,
                deadline_ms: 300_000,
            },
            None,
            None,
        );
        // Process the real owner queue; a final exit cannot substitute for settled Create progress.
        let (progress, exit) = timeout(Duration::from_secs(5), async {
            let mut created = false;
            loop {
                tokio::select! {
                    biased;
                    Some(msg) = runtime.owner_rx.recv() => {
                        if let crate::sandbox_worker::OwnerControlMsg::AttemptProgress {
                            key, facts: Some(facts), ..
                        } = &msg {
                            created |= key == &grant.key && facts["state"] == "created"
                                && facts["incarnationId"] == OTHER;
                        }
                        let _ = runtime.handle_owner_msg(msg, None, None);
                    }
                    Some(exit) = runtime.attempt_done_rx.recv() => break (created, exit),
                }
            }
        }).await.expect("B Create did not join");
        assert_eq!(exit.key, grant.key);
        assert!(progress, "B did not reach a settled Create: {:?}", exit.outcome);
        // This Gateway supplies a native Sandbox, not a Worker Shim.
        assert!(
            runtime.control.running_attempt_key(OTHER).is_some()
                || matches!(exit.outcome, ExecutorOutcome::Failed { residue: FailureResidue::Present, .. }),
            "B bridge result: {:?}", exit.outcome
        );
        let _ = runtime.handle_attempt_exit(exit, None, None);
    }

    async fn transfer_file(runtime: &mut SessionControlLoop, spec: &Value) {
        let (client, server) = tokio::io::duplex(65536);
        let (sender, connection) = h2::client::handshake(client).await.unwrap();
        tokio::spawn(connection);
        let id = "7".repeat(64);
        let upload = tokio::spawn(async move {
            let mut peer = h2::server::handshake(server).await.unwrap();
            let (request, mut response) = peer.accept().await.unwrap().unwrap();
            assert_eq!(
                request.uri().path(),
                "/api/nanohost/transport/objects/bytes/export"
            );
            assert_eq!(request.headers()["x-openkit-object-id"], "7".repeat(64));
            let mut body = request.into_body();
            let mut bytes = Vec::new();
            let read = async {
                while let Some(chunk) = body.data().await {
                    let chunk = chunk.unwrap();
                    body.flow_control().release_capacity(chunk.len()).unwrap();
                    bytes.extend_from_slice(&chunk);
                }
            };
            tokio::select! {
                () = read => {},
                _ = peer.accept() => panic!("export upload lost or duplicated"),
            }
            response
                .send_response(
                    http::Response::builder().status(204).body(()).unwrap(),
                    true,
                )
                .unwrap();
            drop(response);
            drop(body);
            assert!(peer.accept().await.is_none());
            bytes
        });
        start(runtime, KernelAction::StartObject {
            id: id.clone(), kind: HostObjectKind::Transfer, attempt: 1, deadline_ms: 300_000,
            spec: json!({
                "operation":"export","purpose":"terminal","incarnationId":OTHER,"sandboxId":OTHER,
                "slot":"outputs","relativePath":"report.txt","presence":"required",
                "maxByteLength":crate::sandbox_bridge::FILE_EFFECT_MAX_BYTES,
                "packageSnapshotId":spec["packageSnapshotId"],"leaseId":spec["leaseId"],
                "backendSessionId":OTHER,"terminalBarrierProved":true,"finalStatusAccepted":true
            }),
        }, Some("http://core"), Some(&sender));
        let event = joined(runtime).await;
        assert!(
            matches!(&event, KernelEvent::ExecutorFinished {id: returned, outcome:ExecutorOutcome::Succeeded {result},..}
            if returned == &id && result["state"] == "exported"),
            "B transfer: {event:?}"
        );
        drop(sender);
        assert_eq!(upload.await.unwrap(), b"proof\n");
    }

    async fn stop(runtime: &mut SessionControlLoop, spec: &Value) {
        start_stop(runtime,
            KernelAction::StopObject {
                id: OTHER.into(),
                kind: HostObjectKind::Sandbox,
                spec: spec.clone(),
                attempt: 2,
                deadline_ms: 120_000,
            },
        );
        let event = joined(runtime).await;
        assert!(
            matches!(&event, KernelEvent::ExecutorFinished {
                id, attempt: 2, outcome: ExecutorOutcome::Absent {
                    proof: HostObjectAbsenceProof::ExactStop { incarnation_id, .. }
                }
            } if id == OTHER && incarnation_id == OTHER),
            "B Stop: {event:?}"
        );
    }

    // Only A's first connection is held. The peer continues to accept and
    // answer all other requests, including B's independent absence checks.
    async fn answer_others(peer: UnixListener) {
        while let Ok((mut stream, _)) = peer.accept().await {
            tokio::spawn(async move {
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") {
                    request.push(stream.read_u8().await.unwrap());
                    assert!(request.len() < 16384);
                }
                let body = if request.starts_with(b"HEAD /_ping ") {
                    ""
                } else {
                    assert!(
                        request.starts_with(b"GET ")
                            && request.windows(16).any(|p| p == b"/containers/json")
                    );
                    "[]"
                };
                let reply = format!(
                    "HTTP/1.1 200 OK\r\nApi-Version: 1.44\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(reply.as_bytes()).await.unwrap();
            });
        }
    }

    async fn while_stalled(op: Operation) -> bool {
        let root = root(match op {
            Operation::Create => "x2c",
            Operation::Transfer => "x2t",
            Operation::Stop => "x2s",
        });
        let (mut host, peer, native) = stop_peer(&root).await;
        let spec = second_sandbox(&root);
        let name = crate::openshell_address::sandbox_name(OTHER).unwrap();
        // The Create peer returns Ready, then declines the Worker Shim RPC.
        // No delete is sent to this peer. Use a fresh peer for the subsequent
        // file/Stop phase, keeping the same native ID, name and Epoch.
        let (client, mut gateway) = crate::openshell_client::tests::create_gateway_fixture_for(
            "foreign-delete-completed",
            &name,
            Some((OTHER, EPOCH)),
        )
        .await;
        host.fixture_gateway(client);
        host.fixture_storage_layout = Some(stored_layout());
        host.fixture_image_probe("/usr/bin/true".into());
        let mut runtime = stop_session(&root, &host, native);
        if op != Operation::Create {
            create(&mut runtime, &spec).await;
            let (client, next) = crate::openshell_client::tests::create_gateway_fixture_for(
                "ready-export",
                &name,
                Some((OTHER, EPOCH)),
            )
            .await;
            assert_eq!(host.inspect_storage("storage-two", 1)["state"], "attached");
            host.fixture_gateway(client);
            runtime.worker_env = host.worker_env();
            runtime.sandbox_deps = host.sandbox_worker_deps(
                runtime.shared_receipts.clone(), runtime.owner_bridge.clone(),
            );
            gateway.peer.abort();
            gateway = next;
        }

        let (_, _, a) = release(false);
        let grant = start_stop(&mut runtime, a);
        let mut held = peer_while_serving(&mut runtime, contact(&peer)).await;
        held.read_u8().await.unwrap();
        let daemon = tokio::spawn(answer_others(peer));
        let mut operation = Box::pin(async {
            match op {
                Operation::Create => create(&mut runtime, &spec).await,
                Operation::Transfer => transfer_file(&mut runtime, &spec).await,
                Operation::Stop => stop(&mut runtime, &spec).await,
            }
        });
        // Preserve the very same operation on timeout. A red requires that it
        // actually completes after releasing A, not a failed setup or retry.
        let independent = timeout(Duration::from_secs(1), &mut operation)
            .await
            .is_ok();
        drop(held);
        if !independent {
            operation.as_mut().await;
        }
        drop(operation);
        if op != Operation::Stop {
            let method = match op {
                Operation::Create => "CreateSandbox",
                Operation::Transfer => "ExecSandboxInteractive",
                Operation::Stop => unreachable!(),
            };
            let calls = gateway.calls.lock().unwrap();
            assert!(
                calls.iter().any(|(rpc, _)| rpc == method),
                "missing B {method}"
            );
        }
        expire(&mut runtime, &grant, cancel());
        let done = joined(&mut runtime).await;
        assert!(
            matches!(&done, KernelEvent::ExecutorFinished { id, .. } if id == ORIGINAL),
            "A cleanup: {done:?}"
        );
        if op == Operation::Stop {
            // The exact Stop proof must match actual release of B's writer.
            assert_eq!(host.inspect_storage("storage-two", 1)["state"], "available");
        }
        daemon.abort();
        gateway.peer.abort();
        independent
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn x2_stalled_sandbox_a_does_not_block_b_create_transfer_or_stop() {
        let mut blocked = Vec::new();
        for op in [Operation::Create, Operation::Transfer, Operation::Stop] {
            if !while_stalled(op).await {
                blocked.push(op);
            }
        }
        assert!(blocked.is_empty(), "B needed A to return: {blocked:?}");
    }
}
