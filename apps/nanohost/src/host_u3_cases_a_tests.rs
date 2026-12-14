//! NanoHost object contract T03, T17, T20, T24. The peer supplies whole
//! desired snapshots. Only the production H2 client decodes their contents.
use crate::SessionControlLoop;
use crate::create_receipt_witness_tests as fixture;
use crate::epoch_coordinator::EpochCoordinator;
use crate::exec_ctx::Clock;
use crate::guarded_mutation::{GuardedReceiptSettlement, ReceiptKey, ReceiptStoreAccess};
use crate::host_control::ControlEvent;
use crate::object_contract::{
    HostDesiredObject,
    HostObjectWant::{Absent, Forget, Run},
};
use crate::receipt_store::{ReceiptStore, SharedReceiptStore, StorageEvidence};
use crate::release_recut_tests::{sandbox, transfer};
use crate::session_test_peer::FixtureRoot;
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
    let dir = std::env::temp_dir().join(format!("u3-{}-{tag}", std::process::id()));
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
        crate::nanocore_session::exchange_objects("http://core:80", &mut tx, &inventory),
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

fn original() -> ReceiptKey {
    ReceiptKey::Create {
        request_id: "ab".repeat(32),
        attempt_id: "collection-fixture".into(),
        sandbox_id: ID.into(),
        storage_ref: "storage-one".into(),
        attachment_generation: 1,
    }
}

async fn prior_failure(tag: &str) -> Value {
    let dir = root(tag);
    {
        let store = SharedReceiptStore::try_new(open(&dir.0, PRIOR)).unwrap();
        store.write_admitted(&original()).unwrap();
        store
            .write_settled(
                &original(),
                GuardedReceiptSettlement::CreatePreDispatchFailed {
                    storage_evidence: StorageEvidence::NotTouched,
                    outcome_digest: format!("sha256:{}", "a".repeat(64)),
                },
            )
            .unwrap();
    }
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
    s.shared_receipts.write_admitted(&original()).unwrap();
    s.shared_receipts
        .write_settled(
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
        .args(["--exact", name, "--test-threads=1"])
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
    assert!(status.success() && output.contains("1 passed"), "{output}");
    true
}
