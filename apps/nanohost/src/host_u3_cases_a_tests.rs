//! NanoHost object contract T03, T17, T20, T24. The peer supplies whole
//! desired snapshots. Only the production H2 client decodes their contents.
use crate::SessionControlLoop;
use crate::boundary_tests::create_receipt_witness_tests as fixture;
use crate::boundary_tests::release_recut_tests::{sandbox, transfer};
use crate::boundary_tests::session_test_peer::FixtureRoot;
use crate::contract::{
    HostDesiredObject,
    HostObjectWant::{Absent, Forget, Run},
};
use crate::epoch_runtime::EpochCoordinator;
use crate::exec_core::Clock;
use crate::exec_core::ControlEvent;
use crate::exec_core::{GuardedReceiptSettlement, ReceiptKey};
use crate::exec_core::{ReceiptStore, SharedReceiptStore, StorageEvidence};
use bytes::Bytes;
use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;
use tokio::time::timeout;

pub(super) const ID: &str = EpochCoordinator::COLLECTION_FIXTURE_ID;
pub(super) const OTHER: &str = "sbxi_00000000-0000-7000-8000-000000000002";
const PRIOR: &str = "hepoch_019af583-ffff-7abc-8123-456789abcdef";
pub(super) const LIMIT: Duration = Duration::from_secs(5);

pub(super) fn root(tag: &str) -> FixtureRoot {
    static SERIAL: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = SERIAL.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("u3-{}-{tag}-{n}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    FixtureRoot(dir)
}

pub(super) fn open(dir: &Path, epoch: &str) -> ReceiptStore {
    let inputs = crate::tests::loopback_session_inputs(dir, "http://127.0.0.1:1");
    ReceiptStore::open(
        &dir.join("receipts"),
        &dir.join("volume"),
        &inputs.rebuild_marker,
        &inputs.selection_context,
        epoch,
    )
    .unwrap()
}

pub(super) fn session(dir: &Path) -> (EpochCoordinator, SessionControlLoop) {
    let (mut host, _) = EpochCoordinator::collection_fixture(dir);
    host.fixture_invalidation_reports(dir);
    let receipts = SharedReceiptStore::try_new(open(dir, host.physical_epoch())).unwrap();
    let s = fixture::session_with_store(&host, receipts);
    (host, s)
}

pub(super) fn status(s: &mut SessionControlLoop, id: &str) -> Value {
    let report = json!(s.control.snapshot_inventory(s.clock.now_ms()).unwrap());
    report["objects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["id"] == id)
        .unwrap()
        .clone()
}

pub(super) async fn frame(
    s: &mut SessionControlLoop,
    revision: u64,
    objects: Vec<HostDesiredObject>,
) -> ControlEvent {
    let inventory = s.control.snapshot_inventory(s.clock.now_ms()).unwrap();
    let body = json!({"schemaVersion":1,"session":{
        "physicalEpoch": s.worker_env.physical_epoch, "connectionGeneration":1
    }, "revision":revision,"objects":objects});
    let (client, server) = tokio::io::duplex(65536);
    let (mut tx, connection) = h2::client::handshake(client).await.unwrap();
    let driver = tokio::spawn(connection);
    let peer = tokio::spawn(async move {
        let mut h2 = h2::server::handshake(server).await.unwrap();
        let (request, mut reply) = h2.accept().await.unwrap().unwrap();
        assert_eq!(
            request.uri().path(),
            "/api/nanohost/transport/objects/exchange"
        );
        let mut input = request.into_body();
        loop {
            tokio::select! {
                data = input.data() => match data { Some(d) => { d.unwrap(); }, None => break },
                _ = h2.accept() => panic!("peer closed during inventory"),
            }
        }
        let mut stream = reply.send_response(http::Response::new(()), false).unwrap();
        stream
            .send_data(Bytes::from(serde_json::to_vec(&body).unwrap()), true)
            .unwrap();
        let _ = h2.accept().await;
    });
    let (desired, canonical_bytes) = timeout(
        LIMIT,
        crate::session::exchange_objects("http://core:80", &mut tx, &inventory),
    )
    .await
    .unwrap()
    .unwrap();
    driver.abort();
    peer.abort();
    ControlEvent::DesiredReceived {
        desired,
        canonical_bytes,
        core_remaining_ms: Default::default(),
    }
}

pub(super) async fn send(
    s: &mut SessionControlLoop,
    revision: u64,
    objects: Vec<HostDesiredObject>,
) {
    let event = frame(s, revision, objects).await;
    s.drain_receipt_index_updates();
    let actions = s.control.step(event, s.clock.now());
    s.apply_control_actions(actions, None, None).unwrap();
}

pub(super) async fn join(s: &mut SessionControlLoop) {
    let notice = timeout(LIMIT, fixture::next_exit(s)).await.unwrap();
    s.handle_attempt_exit(notice, None, None).unwrap();
}

#[tokio::test(start_paused = true)]
async fn equal_revision_conflict_cannot_expire_queued_work() {
    let dir = root("revision");
    let (_host, mut s) = session(&dir.0);
    send(&mut s, 1, vec![sandbox(ID, Run), transfer("queued", ID)]).await;
    assert_eq!(status(&mut s, "queued")["phase"], "queued");
    let conflict = frame(&mut s, 1, vec![sandbox(ID, Absent)]).await;
    tokio::time::advance(Duration::from_secs(301)).await;
    let actions = s.control.step(conflict, s.clock.now());
    s.apply_control_actions(actions, None, None).unwrap();
    let before = status(&mut s, "queued");
    let report = json!(s.control.snapshot_inventory(s.clock.now_ms()).unwrap());
    assert_eq!(report["health"]["cause"], "desired_revision_conflict");
    s.handle_tick(None, None).unwrap();
    assert_eq!(status(&mut s, "queued")["phase"], "failed");
    assert_eq!(before["phase"], "queued", "conflict ran T24 before Tick");
}

pub(super) fn original() -> ReceiptKey {
    ReceiptKey::Create {
        request_id: "ab".repeat(32),
        attempt_id: "collection-fixture".into(),
        sandbox_id: ID.into(),
        incarnation_id: ID.into(),
        storage_ref: "storage-one".into(),
        attachment_generation: 1,
    }
}

fn prior_receipt(tag: &str) -> FixtureRoot {
    let dir = root(tag);
    {
        let store = SharedReceiptStore::try_new(open(&dir.0, PRIOR)).unwrap();
        store.seed_admitted_for_test(&original()).unwrap();
        store
            .seed_settled_for_test(
                &original(),
                GuardedReceiptSettlement::CreatePreDispatchFailed {
                    storage_evidence: StorageEvidence::NotTouched,
                    outcome_digest: format!("sha256:{}", "a".repeat(64)),
                },
            )
            .unwrap();
    }
    dir
}

async fn prior_failure(tag: &str) -> Value {
    let dir = prior_receipt(tag);
    let (_host, mut s) = session(&dir.0);
    assert_eq!(
        s.shared_receipts.lookup_receipt(&"ab".repeat(32)).0,
        "settled"
    );
    let mut old = sandbox(ID, Run);
    old.spec["originPhysicalEpoch"] = json!(PRIOR);
    send(&mut s, 1, vec![old.clone()]).await;
    join(&mut s).await;
    let failed = status(&mut s, ID);
    assert_eq!(failed["phase"], "failed", "{failed}");
    assert_eq!(failed["cause"], "prior_epoch_receipt", "{failed}");
    old.want = Absent;
    send(&mut s, 2, vec![old]).await;
    join(&mut s).await;
    status(&mut s, ID)
}

#[tokio::test]
async fn epoch_name_is_not_a_fence_reference() {
    let stop = prior_failure("validator").await;
    assert_eq!(
        stop["phase"], "unknown",
        "local T20 from an Epoch name: {stop}"
    );
}

#[tokio::test]
async fn prior_create_failure_does_not_issue_a_fence() {
    let stop = prior_failure("producer").await;
    assert!(
        stop["proof"].is_null(),
        "prior NotTouched receipt produced proof: {stop}"
    );
}

#[tokio::test]
async fn unrelated_forget_cannot_retire_a_live_create_receipt() {
    let dir = root("forget");
    let (_host, mut s) = session(&dir.0);
    s.shared_receipts
        .seed_admitted_for_test(&original())
        .unwrap();
    s.shared_receipts
        .seed_settled_for_test(
            &original(),
            GuardedReceiptSettlement::CreateCreated {
                outcome_digest: format!("sha256:{}", "a".repeat(64)),
            },
        )
        .unwrap();
    fixture::resident(&mut s, "native-a".into());
    let request = "ab".repeat(32);
    assert_eq!(s.shared_receipts.lookup_receipt(&request).0, "settled");
    let mut unrelated = sandbox(OTHER, Forget);
    unrelated.spec["createRequestId"] = json!(request);
    send(&mut s, 2, vec![sandbox(ID, Run), unrelated]).await;
    // FIFO barrier behind any retirements on the production writer.
    s.shared_receipts.check_identity().unwrap();
    assert_eq!(status(&mut s, ID)["phase"], "running");
    assert_eq!(
        s.shared_receipts.lookup_receipt(&request).0,
        "settled",
        "T03 retired A's receipt"
    );
}

// Global test points and process-wide size counters must belong to one scenario.
pub(super) fn run_in_child() -> bool {
    const MARKER: &str = "NANOHOST_U3_TEST";
    let thread = std::thread::current();
    let name = thread.name().expect("libtest case name");
    if std::env::var(MARKER).as_deref() == Ok(name) {
        return false;
    }
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .env(MARKER, name)
        .args(["--exact", name, "--test-threads=1", "--show-output"])
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let reader = std::thread::spawn(move || std::io::read_to_string(&mut stdout).unwrap());
    let start = std::time::Instant::now();
    while child.try_wait().unwrap().is_none() {
        if start.elapsed() > 6 * LIMIT {
            let _ = child.kill();
            let _ = child.wait();
            panic!("{name} exceeded its cleanup deadline");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let status = child.wait().unwrap();
    let output = reader.join().unwrap();
    for line in output.lines().filter(|line| line.starts_with("U3 case=")) {
        eprintln!("{line}");
    }
    assert!(status.success() && output.contains("1 passed"), "{output}");
    true
}

pub(super) fn record_hits(case: u8, point: &str, hits: usize) {
    assert!(hits > 0, "case {case} did not reach {point}");
    eprintln!("U3 case={case} point={point} hits={hits}");
}

use crate::boundary_tests::host_u3_cases_b_tests::{import, seed_resident, seed_stop};
use crate::exec_core::test_points as points;

#[tokio::test]
async fn stale_generation_receives_no_standing_bindings() {
    let dir = root("stale-generation");
    let (_host, mut s) = session(&dir.0);
    seed_resident(&mut s, None, true, None);
    assert_eq!(s.control.static_provider_bindings(ID).len(), 1);
    let mut newer = import(Run, true);
    newer.spec["attachmentGeneration"] = json!(2);
    let id = newer.id.clone();
    send(&mut s, 2, vec![sandbox(ID, Run), newer]).await;
    let admitted = points::observe_admitted_bindings_for_object(&s.control, &id);
    record_hits(
        12,
        "admitted_bindings_for_object",
        usize::from(admitted.is_some()),
    );
    assert_eq!(admitted, Some(0));
}

fn monitor_fixture() -> (
    crate::epoch_runtime::OpenSandboxBridge,
    crate::epoch_runtime::WorkerBootstrapMonitor,
    tokio::task::AbortHandle,
) {
    let bridge = crate::epoch_runtime::OpenSandboxBridge::new(
        tokio::spawn(std::future::pending()),
        String::new(),
        ID.into(),
        true,
    );
    let task = tokio::spawn(std::future::pending());
    let probe = task.abort_handle();
    let monitor =
        crate::epoch_runtime::WorkerBootstrapMonitor::from_test_task(task, bridge.task_handle());
    (bridge, monitor, probe)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn standing_monitor_owned_until_proved_stop() {
    if run_in_child() {
        return;
    }
    let dir = root("monitor-stop");
    let (_host, mut s) = session(&dir.0);
    seed_stop(&s.shared_receipts, ID);
    let bridge = crate::epoch_runtime::OpenSandboxBridge::new(
        tokio::spawn(std::future::pending()),
        String::new(),
        ID.into(),
        true,
    );
    let (end, wait) = std::sync::mpsc::channel::<()>();
    let (started, ready) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move {
        started.send(()).unwrap();
        let _ = wait.recv_timeout(2 * LIMIT);
        std::future::pending().await
    });
    let probe = task.abort_handle();
    let monitor =
        crate::epoch_runtime::WorkerBootstrapMonitor::from_test_task(task, bridge.task_handle());
    timeout(LIMIT, ready).await.unwrap().unwrap();
    seed_resident(&mut s, Some(monitor), false, None);
    assert!(points::observe_standing_monitor_alive(&s.control, ID));
    let (_guard, pause) = points::arm_standing_monitor_custody();
    let check = std::thread::spawn(move || {
        let arrived = pause.wait_arrived_blocking(LIMIT);
        let live = !probe.is_finished();
        pause.release();
        (arrived, live, probe, pause.arrived_count())
    });
    send(&mut s, 2, vec![sandbox(ID, Absent)]).await;
    let (arrived, live, probe, hits) = check.join().unwrap();
    record_hits(2, "standing_monitor_custody", hits);
    assert!(arrived && live, "monitor ended before Stop confirmation");
    crate::drain_object_events(&mut s, None, None).unwrap();
    assert!(!probe.is_finished());
    assert_eq!(status(&mut s, ID)["phase"], "releasing");
    end.send(()).expect("monitor exit gate expired");
    timeout(LIMIT, async {
        while status(&mut s, ID)["phase"] != "absent" {
            crate::drain_object_events(&mut s, None, None).unwrap();
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("Stop after monitor exit");
    assert!(probe.is_finished());
    assert_eq!(points::observe_standing_monitor_count(&s.control), 0);
    assert_eq!(s.sandbox_deps.vault.standing_counts(), (0, 0, 0));
    drop(_guard);

    // Also exercise T22 on an outstanding Stop. The reply handoff is gone.
    let dir = root("monitor-deadline");
    let (_bridge, monitor, probe) = monitor_fixture();
    let (_host, mut s, _peer, _gate) = metadata_session(&dir.0, Some(monitor)).await;
    let (_guard, pause) = points::arm_worker_metadata_dispatch();
    send(&mut s, 2, vec![sandbox(ID, Absent)]).await;
    timeout(LIMIT, pause.wait_arrived())
        .await
        .expect("active Stop");
    let before = status(&mut s, ID);
    assert_eq!(before["phase"], "releasing");
    assert!(points::observe_standing_monitor_alive(&s.control, ID));
    let due =
        s.clock.now() + Duration::from_millis(crate::contract::DEADLINE_SANDBOX_RELEASE_MS + 1);
    let actions = s.control.step(ControlEvent::Tick, due);
    s.apply_control_actions(actions, None, None).unwrap();
    let after = status(&mut s, ID);
    assert_eq!(after["phase"], "releasing");
    assert!(after["deadlineMs"].as_u64().unwrap() > before["deadlineMs"].as_u64().unwrap());
    let owned = points::observe_standing_monitor_alive(&s.control, ID);
    pause.release();
    assert!(owned || probe.is_finished(), "T22 lost a live monitor");
    timeout(LIMIT, fixture::next_exit(&mut s))
        .await
        .expect("cancelled Stop joined");
    probe.abort();
}

pub(super) async fn metadata_session(
    dir: &Path,
    monitor: Option<crate::epoch_runtime::WorkerBootstrapMonitor>,
) -> (
    EpochCoordinator,
    SessionControlLoop,
    tokio::sync::mpsc::UnboundedReceiver<String>,
    crate::epoch_runtime::DockerIngress,
) {
    let (mut host, _) = EpochCoordinator::collection_fixture(dir);
    host.fixture_invalidation_reports(dir);
    host.fixture_empty_stop_daemon(dir);
    let peer = crate::boundary_tests::host_u3_cases_b_tests::gateway(&mut host, false).await;
    let mut s = fixture::open_session(dir, &dir.join("receipts"), &host);
    if let Some(monitor) = monitor {
        let monitor = s.sandbox_deps.vault.store_bootstrap(monitor);
        let (grant, _) = fixture::admit(&mut s, sandbox(ID, Run));
        assert_eq!(
            s.control
                .attach_standing_bootstrap(&grant.key, ID, monitor, s.clock.now()),
            crate::exec_core::PublicationDecision::Accepted,
        );
        fixture::join_fixture_create(
            &mut s,
            grant.key,
            json!({"state":"created"}),
            Some(fixture::collection_facts("native-id".into())),
        );
    } else {
        fixture::resident(&mut s, "native-id".into());
    }
    let gate =
        crate::epoch_runtime::DockerIngress::start(&dir.join("admitted"), &dir.join("d.sock"))
            .unwrap();
    gate.finish_startup().unwrap();
    gate.admit(&crate::contract::sandbox_name(ID).unwrap())
        .unwrap();
    s.sandbox_deps.docker_ingress = Some(gate.handle());
    (host, s, peer, gate)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn metadata_cannot_start_after_deadline() {
    if run_in_child() {
        return;
    }
    let dir = root("metadata");
    let (_host, mut s, _peer, _gate) = metadata_session(&dir.0, None).await;
    points::reset_worker_metadata_started();
    let (_guard, pause) = points::arm_worker_metadata_dispatch();
    send(&mut s, 2, vec![sandbox(ID, Absent)]).await;
    timeout(LIMIT, pause.wait_arrived())
        .await
        .expect("queued metadata");
    record_hits(13, "worker_metadata_dispatch", pause.arrived_count());
    // The resource observation has a one-second budget.
    tokio::time::sleep(Duration::from_millis(1100)).await;
    pause.release();
    let exit = timeout(LIMIT, fixture::next_exit(&mut s))
        .await
        .expect("Stop joined");
    assert_eq!(exit.key().object_id, ID);
    assert_eq!(points::observe_worker_metadata_started(), 0);
}

#[tokio::test]
async fn r1_h01_create_ack_keeps_other_incarnation_stop() {
    let dir = root("ack-b");
    let (_host, mut s) = session(&dir.0);
    let req = crate::boundary_tests::host_u3_cases_b_tests::seed_stop(&s.shared_receipts, ID);
    let mut other = sandbox(OTHER, Absent);
    other.spec["sandboxId"] = json!(ID);
    other.spec["createRequestId"] = json!(&req);
    send(&mut s, 1, vec![other.clone()]).await;
    assert_eq!(status(&mut s, OTHER)["phase"], "absent");
    other.want = Forget;
    send(&mut s, 2, vec![other]).await;
    s.shared_receipts.check_identity().unwrap();
    let path = dir.0.join("receipts").join(format!("{req}.json"));
    assert_eq!(s.shared_receipts.lookup_receipt(&req).0, "settled");
    assert!(
        path.exists(),
        "a Create ACK retired another incarnation's Stop"
    );
}

#[tokio::test]
async fn r1_h02_queued_prior_withdrawal_preserves_receipt() {
    prior_withdrawal(false).await;
}

#[tokio::test(start_paused = true)]
async fn r1_h02_expired_prior_withdrawal_preserves_receipt() {
    prior_withdrawal(true).await;
}

async fn prior_withdrawal(expire: bool) {
    let dir = prior_receipt("prior-queued");
    let (_host, mut s) = session(&dir.0);
    let mut old = sandbox(ID, Run);
    old.spec["originPhysicalEpoch"] = json!(PRIOR);
    let mut ahead = sandbox(OTHER, Run);
    ahead.spec["originPhysicalEpoch"] = json!(PRIOR);
    ahead.spec["storage"] = old.spec["storage"].clone();
    send(&mut s, 1, vec![ahead.clone(), old.clone()]).await;
    join(&mut s).await;
    assert_eq!(status(&mut s, ID)["phase"], "queued");
    let req = "ab".repeat(32);
    assert_eq!(s.shared_receipts.lookup_receipt(&req).0, "settled");
    if expire {
        tokio::time::advance(Duration::from_secs(301)).await;
        s.handle_tick(None, None).unwrap();
        let failed = status(&mut s, ID);
        assert_eq!(failed["phase"], "failed");
        assert_eq!(failed["cause"], "deadline_exceeded_before_start");
    }
    old.want = Forget;
    send(&mut s, 2, vec![ahead.clone(), old]).await;
    s.shared_receipts.check_identity().unwrap();
    let path = dir.0.join("receipts").join(format!("{req}.json"));
    assert!(path.exists(), "prior receipt retired");
    assert_eq!(status(&mut s, ID)["phase"], "unknown");
    // T26 removes the object only on reconciled omission and keeps its receipt.
    send(&mut s, 3, vec![ahead]).await;
    let inventory = json!(s.control.snapshot_inventory(s.clock.now_ms()).unwrap());
    assert!(
        inventory["objects"]
            .as_array()
            .unwrap()
            .iter()
            .all(|o| o["id"] != ID)
    );
    s.shared_receipts.check_identity().unwrap();
    assert!(path.is_file());
    assert_eq!(s.shared_receipts.lookup_receipt(&req).0, "settled");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r1_h03_pending_stop_does_not_admit_concurrent_recovery() {
    if run_in_child() {
        return;
    }
    use crate::exec_core::{ControlAction, GuardedMutation, IssueResult};
    let dir = root("h03-recovery");
    let (_host, mut s, _peer, _gate) = metadata_session(&dir.0, None).await;
    let object = sandbox(ID, Absent);
    let q = object.spec["deleteRequestId"].as_str().unwrap().to_string();
    let key = ReceiptStore::stop_key(q.clone(), ID.into(), ID.into());
    let (_guard, pause) = points::arm_worker_metadata_dispatch();
    let event = frame(&mut s, 2, vec![object]).await;
    let actions = s.control.step(event, s.clock.now());
    let ctx = actions
        .iter()
        .find_map(|a| match a {
            ControlAction::SpawnAttempt { grant, .. } => Some(grant.ctx.clone()),
            _ => None,
        })
        .unwrap();
    s.apply_control_actions(actions, None, None).unwrap();
    timeout(LIMIT, pause.wait_arrived()).await.unwrap();
    let state = s.shared_receipts.lookup_receipt(&q).0;
    assert!(ctx.check().is_ok());
    let mut called = false;
    let result = timeout(
        LIMIT,
        GuardedMutation::recover_pending_async(&ctx, &s.shared_receipts, key, |_| async {
            called = true;
            IssueResult::<()>::Uncertain {
                what: "check".into(),
                inspection: "check".into(),
            }
        }),
    )
    .await;
    pause.release();
    join(&mut s).await;
    assert_eq!(state, "admitted");
    assert!(
        result.is_ok(),
        "recovery did not decide while the owner was active"
    );
    assert!(!called, "recovery started before original Stop ended");
}

#[tokio::test]
async fn r1_h05_omission_releases_target() {
    let dir = root("h05-omit");
    let (_host, mut s) = session(&dir.0);
    let mut old = sandbox(ID, Run);
    old.spec["originPhysicalEpoch"] = json!(PRIOR);
    send(&mut s, 1, vec![old]).await;
    join(&mut s).await;
    assert_eq!(status(&mut s, ID)["cause"], "prior_epoch_receipt");
    assert_eq!(s.control.target_count_for_test(), 1);
    send(&mut s, 2, vec![]).await;
    let inventory = json!(s.control.snapshot_inventory(s.clock.now_ms()).unwrap());
    assert_eq!(inventory["objects"], json!([]));
    assert_eq!(
        s.control.target_count_for_test(),
        0,
        "T26 retained the T04 record"
    );
}

#[test]
fn r1_h07_withdrawn_unclaimed_job_exits_before_capacity_returns() {
    if run_in_child() {
        return;
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap();
    runtime.block_on(async {
        let dir = root("h07-returns");
        let (_host, mut s) = session(&dir.0);
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let (ready, wait) = tokio::sync::oneshot::channel();
        let holder = tokio::task::spawn_blocking(move || {
            ready.send(()).unwrap();
            let _ = rx.recv_timeout(Duration::from_secs(30));
        });
        timeout(LIMIT, wait).await.unwrap().unwrap();
        let mut obj = HostDesiredObject {
            id: "inspect-review".into(),
            kind: crate::contract::HostObjectKind::Image,
            want: Run,
            spec: json!({"operation":"inspect","imageDigest":format!("sha256:{}", "a".repeat(64))}),
        };
        let queued = points::blocking_jobs_queued();
        send(&mut s, 1, vec![obj.clone()]).await;
        timeout(LIMIT, async {
            while points::blocking_jobs_queued() == queued {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("ordinary job was never queued");
        assert_eq!(status(&mut s, &obj.id)["phase"], "attempting");
        obj.want = Absent;
        send(&mut s, 2, vec![obj.clone()]).await;
        // U5. Sample the inventory while the only blocking thread is still busy.
        let joined = tokio::select! {
            exit = fixture::next_exit(&mut s) => {
                s.handle_attempt_exit(exit, None, None).unwrap();
                true
            }
            _ = tokio::time::sleep(Duration::from_millis(400)) => false,
        };
        s.handle_tick(None, None).unwrap();
        let observed = status(&mut s, &obj.id);
        let active = s.attempt_runtime.active_attempt_count();
        tx.send(()).unwrap();
        holder.await.unwrap();
        if !joined {
            join(&mut s).await;
        }
        assert_eq!(s.attempt_runtime.active_attempt_count(), 0);
        assert_eq!(status(&mut s, &obj.id)["phase"], "absent");
        assert_eq!(active, 0, "unclaimed job retained the attempt: {observed}");
        assert_eq!(observed["phase"], "absent");
    });
}

#[tokio::test(start_paused = true)]
async fn r1_h08_accepted_revision_does_not_run_deadlines_until_tick() {
    let dir = root("h08-tick");
    let (_host, mut s) = session(&dir.0);
    let objects = vec![sandbox(ID, Run), transfer("queued", ID)];
    send(&mut s, 1, objects.clone()).await;
    assert_eq!(status(&mut s, "queued")["phase"], "queued");
    let event = frame(&mut s, 2, objects).await;
    tokio::time::advance(Duration::from_secs(301)).await;
    let actions = s.control.step(event, s.clock.now());
    s.apply_control_actions(actions, None, None).unwrap();
    let before = status(&mut s, "queued");
    s.handle_tick(None, None).unwrap();
    let expired = status(&mut s, "queued");
    assert_eq!(expired["phase"], "failed");
    assert_eq!(expired["cause"], "deadline_exceeded_before_start");
    assert_eq!(
        before["phase"], "queued",
        "accepted input ran T24 before Tick"
    );
}

#[tokio::test]
async fn r1_h11_move_does_not_report_wipe_before_delivery_ends() {
    use crate::exec_core::{MaterialRevocationScope, MaterialUnit};
    let dir = root("wipe");
    let (_host, mut s) = session(&dir.0);
    let e = frame(&mut s, 1, vec![sandbox(ID, Run)]).await;
    let ctx = s
        .control
        .step(e, s.clock.now())
        .into_iter()
        .find_map(|a| match a {
            crate::exec_core::ControlAction::SpawnAttempt { grant, .. } => Some(grant.ctx),
            _ => None,
        })
        .unwrap();
    let unit = MaterialUnit::new(
        MaterialRevocationScope::from_flags(
            ctx.epoch_material_revoked_flag(),
            ctx.attempt_material_revoked_flag(),
            Default::default(),
        ),
        8,
        "test-only",
    );
    unit.write_chunk(&[1]).unwrap();
    let observer = unit.wipe_observer();
    let source = unit.into_secret_buf().unwrap();
    assert!(!source.is_scrubbed());
    let delivery = source.seal_for_delivery().unwrap();
    ctx.invalidate_epoch("cancel");
    assert!(ctx.check().is_err());
    let early = (source.is_scrubbed(), observer.is_wiped());
    assert_eq!(delivery.as_bytes(), &[1]);
    drop(delivery);
    assert!(observer.is_wiped());
    assert!(source.is_scrubbed());
    assert_eq!(early, (false, false), "reported scrub before drop");
}

#[tokio::test]
async fn r1_h12_rejected_publication_cleans_up_off_loop() {
    if run_in_child() {
        return;
    }
    use crate::boundary_tests::host_u3_cases_b_tests as service;
    use crate::exec_core::PublicationProposal;
    use crate::workers::ControlPublicationMsg;
    let dir = root("h12-loop");
    let (_host, mut s, _calls) = service::gateway_session(&dir.0, false, true).await;
    service::start_import(&mut s, true, false).await;
    let msg = timeout(LIMIT, s.owner_rx.recv()).await.unwrap().unwrap();
    let ControlPublicationMsg::Publish {
        proposal: PublicationProposal::NewProviderMaterial { material, .. },
        ..
    } = &msg
    else {
        panic!("expected publication")
    };
    let observed = material.wipe_observer();
    assert!(!observed.is_read_denied());
    send(&mut s, 3, vec![sandbox(ID, Run), import(Absent, true)]).await;
    assert!(observed.is_read_denied());
    let before = observed.is_wiped();
    assert!(!before, "queued material unit already cleaned up");
    s.handle_owner_msg(msg, None, None).unwrap();
    let after = observed.is_wiped();
    join(&mut s).await;
    timeout(LIMIT, async {
        while s.cleanup_tasks.join_next().await.is_some() {}
    })
    .await
    .expect("off-loop scrub task joined");
    assert!(observed.is_wiped());
    assert_eq!(s.control.provider_material_count(ID), 0);
    assert_eq!(
        before, after,
        "cleanup inside the control handler with no worker poll"
    );
}

#[test]
fn r2_03_withdrawal_precedes_queued_image_claim() {
    if run_in_child() {
        return;
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap();
    runtime.block_on(async {
        let dir = root("withdraw-claim");
        let (_host, mut s) = session(&dir.0);
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let (ready, wait) = tokio::sync::oneshot::channel();
        let holder = tokio::task::spawn_blocking(move || {
            ready.send(()).unwrap();
            let _ = rx.recv_timeout(Duration::from_secs(30));
        });
        timeout(LIMIT, wait).await.unwrap().unwrap();
        let mut obj = HostDesiredObject {
            id: "inspect-review".into(),
            kind: crate::contract::HostObjectKind::Image,
            want: Run,
            spec: json!({"operation":"inspect","imageDigest":format!("sha256:{}", "a".repeat(64))}),
        };
        points::reset_image_inspect_callback_entered_count();
        let queued = points::blocking_jobs_queued();
        send(&mut s, 1, vec![obj.clone()]).await;
        timeout(LIMIT, async {
            while points::blocking_jobs_queued() == queued {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("ordinary job was never queued");
        assert_eq!(status(&mut s, &obj.id)["phase"], "attempting");
        obj.want = Absent;
        send(&mut s, 2, vec![obj.clone()]).await;
        assert_eq!(status(&mut s, &obj.id)["phase"], "releasing");

        // Free the only blocking thread and let it pass the queued job
        // before the current-thread runtime can poll the waiter again.
        let (done, passed) = std::sync::mpsc::channel();
        let after = tokio::task::spawn_blocking(move || done.send(()).unwrap());
        tx.send(()).unwrap();
        passed.recv_timeout(LIMIT).expect("blocking queue stalled");
        let entered = points::image_inspect_callback_entered_count();
        holder.await.unwrap();
        after.await.unwrap();
        join(&mut s).await;
        assert_eq!(entered, 0, "withdrawn job entered the image callback");
        assert_eq!(points::image_inspect_callback_entered_count(), 0);
        assert_eq!(status(&mut s, &obj.id)["phase"], "absent");
    });
}

#[tokio::test]
async fn r2_07_stop_result_must_match_the_admitted_layout() {
    check_stop_layout(true).await;
}

#[tokio::test]
async fn r2_07_omitted_writer_layout_does_not_match_a_different_target() {
    check_stop_layout(false).await;
}

async fn check_stop_layout(include_layout: bool) {
    use crate::epoch_runtime::StopContainers;
    use crate::exec_core::{
        AttemptOp, AttemptResidue, AttemptWorkResult, ControlAction, ExecutorOutcome, SpawnOutcome,
    };

    for matching in [true, false] {
        let dir = root("stop-layout");
        let (_host, mut s) = session(&dir.0);
        fixture::resident(&mut s, "native-a".into());
        let desired = sandbox(ID, Absent);
        let mut source = desired.spec.clone();
        if !matching {
            source["storage"]["layoutDigest"] = json!(format!("sha256:{}", "d".repeat(64)));
        }
        let source = crate::contract::parse_sandbox_spec(&source).unwrap();
        let event = frame(&mut s, 2, vec![desired]).await;
        let (grant, loans) = s
            .control
            .step(event, s.clock.now())
            .into_iter()
            .find_map(|action| match action {
                ControlAction::SpawnAttempt { grant, loans } => Some((grant, loans)),
                _ => None,
            })
            .expect("Stop grant");
        assert_eq!(grant.op, AttemptOp::StopObject);
        assert_eq!(
            matching,
            grant.spec["storage"]["layoutDigest"] == source.storage.layout_digest
        );
        let epoch = s.worker_env.physical_epoch.clone();
        let mut observation = json!({
            "state": "detached",
            "storageRef": source.storage.storage_ref,
            "scopeDigest": source.storage.scope_digest,
            "attachmentGeneration": source.storage.attachment_generation,
        });
        if include_layout {
            observation["layoutDigest"] = json!(source.storage.layout_digest);
        }
        // Submit a genuine proof for its source layout through the normal
        // attempt result port. The recipient must check the admitted target.
        let result = s
            .attempt_runtime
            .spawn(grant, loans, move |grant, _, _| async move {
                if !matching && include_layout {
                    let target = crate::contract::parse_sandbox_spec(&grant.spec).unwrap();
                    assert_eq!(
                        StopContainers::mint_exact_stop_proof(
                            &target,
                            &epoch,
                            observation.clone(),
                            None
                        )
                        .unwrap_err(),
                        "exact_stop_layout_digest_mismatch"
                    );
                }
                let proof =
                    StopContainers::mint_exact_stop_proof(&source, &epoch, observation, None)
                        .expect("valid source observation");
                AttemptWorkResult::simple(ExecutorOutcome::Absent { proof }, AttemptResidue::None)
            });
        assert!(matches!(result, SpawnOutcome::Registered { .. }));
        join(&mut s).await;
        let report = status(&mut s, ID);
        assert_eq!(
            report["phase"] == "absent",
            matching,
            "Stop result released a different layout"
        );
    }
}

#[tokio::test]
async fn r2_05_stop_waits_for_carrier_and_view_in_held_vault() {
    if run_in_child() {
        return;
    }
    let dir = root("held-custody");
    let (_host, mut s) = session(&dir.0);
    seed_stop(&s.shared_receipts, ID);
    let (_bridge, monitor, probe) = monitor_fixture();
    seed_resident(&mut s, Some(monitor), false, Some(&dir.0));
    assert_eq!(s.sandbox_deps.vault.standing_counts(), (1, 1, 1));
    let guard = crate::epoch_runtime::hold_session_vault(Duration::from_secs(4));
    timeout(LIMIT, async {
        while !guard.held() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("vault hold");

    send(&mut s, 2, vec![sandbox(ID, Absent)]).await;
    let report = status(&mut s, ID);
    assert!(!guard.released() && !probe.is_finished());
    drop(guard);
    timeout(LIMIT, async {
        while !probe.is_finished() {
            crate::drain_object_events(&mut s, None, None).unwrap();
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("standing monitor did not end");
    let after = s.sandbox_deps.vault.standing_counts();
    assert_eq!(
        report["phase"], "releasing",
        "vault held during Stop, carrier/view/monitor counts after monitor ended: {after:?}"
    );
    timeout(LIMIT, async {
        while status(&mut s, ID)["phase"] != "absent" {
            crate::drain_object_events(&mut s, None, None).unwrap();
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("Stop did not release after vault cleanup");
    assert_eq!(s.sandbox_deps.vault.standing_counts(), (0, 0, 0));
}

// B4: Forget must retire exactly the settlement observed at Absent. Change the
// on-disk record only after the Host has accepted that settlement.
async fn check_t18_reread(key: ReceiptKey, change: impl FnOnce(&mut Value)) {
    check_t18_staging(key, false, change).await;
}

async fn check_t18_staging(key: ReceiptKey, fail_stat: bool, change: impl FnOnce(&mut Value)) {
    use crate::boundary_tests::host_u3_cases_b_tests::seed_stop;
    use crate::exec_core::ReadbackEvidence;

    let dir = root("t18-reread");
    let (_host, mut s) = session(&dir.0);
    let store = &s.shared_receipts;
    let stop_q = seed_stop(store, ID);
    store.seed_admitted_for_test(&original()).unwrap();
    store
        .seed_settled_for_test(
            &original(),
            GuardedReceiptSettlement::CreateCreated {
                outcome_digest: format!("sha256:{}", "e".repeat(64)),
            },
        )
        .unwrap();
    let q = match &key {
        ReceiptKey::Create { request_id, .. } => request_id,
        ReceiptKey::Stop {
            delete_request_id, ..
        } => {
            assert_eq!(*delete_request_id, stop_q);
            delete_request_id
        }
    };
    fixture::resident(&mut s, "native-id".into());
    send(&mut s, 2, vec![sandbox(ID, Absent)]).await;
    assert_eq!(status(&mut s, ID)["phase"], "absent");
    let before = s.shared_receipts.snapshot();
    assert_eq!(before.lookup(q).0, "settled");
    assert!(matches!(
        before.readback(&key),
        Ok(ReadbackEvidence::Settled(_))
    ));

    let path = dir.0.join("receipts").join(format!("{q}.json"));
    let mut record: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let original_record = record.clone();
    change(&mut record);
    let changed = record != original_record;
    let bytes = serde_json::to_vec(&record).unwrap();
    if changed {
        std::fs::write(&path, &bytes).unwrap();
    }
    let fault = fail_stat.then(|| {
        let staging = path.with_file_name(format!(".{q}.tmp"));
        crate::exec_core::test_points::arm_fail_staging_stat_once(&staging)
    });
    send(&mut s, 3, vec![sandbox(ID, Forget)]).await;
    s.shared_receipts.check_identity().unwrap();
    if let Some((_guard, handle)) = fault {
        assert_eq!(handle.hits(), 1);
    }
    let state = s.shared_receipts.lookup_receipt(q).0;
    let read = s.shared_receipts.snapshot().readback(&key);
    assert_eq!(before.lookup(q).0, state);
    if changed {
        assert_eq!(
            (path.is_file(), state, read.is_err()),
            (true, "unknown", true),
            "T18 reread of {key:?}: {read:?}"
        );
        assert_eq!(std::fs::read(path).unwrap(), bytes);
    } else {
        assert_eq!(state, "retired");
        assert!(!path.exists());
        assert!(read.is_err());
    }
}

pub(super) fn t18_stop_key() -> ReceiptKey {
    let q = sandbox(ID, Absent).spec["deleteRequestId"]
        .as_str()
        .unwrap()
        .to_owned();
    ReceiptStore::stop_key(q, ID.into(), ID.into())
}

#[tokio::test]
async fn r2_01_t18_unchanged_records_retire() {
    check_t18_reread(original(), |_| {}).await;
    check_t18_reread(t18_stop_key(), |_| {}).await;
}

#[tokio::test]
async fn r2_01_t18_changed_create_kind_preserves_digest_and_file() {
    check_t18_reread(original(), |record| {
        let outcome = &mut record["outcome"];
        assert_eq!(
            outcome["outcomeDigest"],
            format!("sha256:{}", "e".repeat(64))
        );
        assert_ne!(outcome["kind"], "effect_failed");
        outcome["kind"] = json!("effect_failed");
        outcome["storageEvidence"] = json!({"kind": "not_touched"});
    })
    .await;
}

#[tokio::test]
async fn r2_01_t18_changed_stop_scope_preserves_digest_and_file() {
    check_t18_reread(t18_stop_key(), |record| {
        assert_eq!(
            record["outcome"]["outcomeDigest"],
            format!("sha256:{}", "c".repeat(64))
        );
        let scope = &mut record["extensions"]["scopeDigest"];
        assert_eq!(*scope, format!("sha256:{}", "b".repeat(64)));
        *scope = json!(format!("sha256:{}", "d".repeat(64)));
    })
    .await;
}

fn make_pending(record: &mut Value) {
    assert!(record["outcome"].is_object());
    record["outcome"] = Value::Null;
}

#[tokio::test]
async fn r2_01_t18_pending_stop_cannot_report_settled() {
    check_t18_reread(t18_stop_key(), make_pending).await;
}

#[tokio::test]
async fn r2_01_t18_pending_create_cannot_report_settled() {
    check_t18_reread(original(), make_pending).await;
}

#[tokio::test]
async fn r2_01_t18_staging_stat_error_cannot_report_settled_create() {
    if run_in_child() {
        return;
    }
    check_t18_staging(original(), true, make_pending).await;
}

#[tokio::test]
async fn r2_01_t18_staging_stat_error_cannot_report_settled_stop() {
    if run_in_child() {
        return;
    }
    check_t18_staging(t18_stop_key(), true, make_pending).await;
}
