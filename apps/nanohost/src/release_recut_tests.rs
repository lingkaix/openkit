//! Release by proof (nanohost-object-contract T06, T10–T23; fault-tolerance).
//! Exercise the reducer through events and inventory. Use real executors to
//! produce pre-contact Transfer completion and observe Stop cancellation.

#[path = "effect_gate_witness_tests.rs"]
mod effect_gate_witness_tests;

use crate::SessionControlLoop;
use crate::boundary_tests::create_receipt_witness_tests::DispatchedAttempt;
use crate::boundary_tests::create_receipt_witness_tests::{
    admit, completion, resident, start, start_stop, test_session, withdraw as cancel_attempt,
};
use crate::boundary_tests::session_test_peer::FixtureRoot;
use crate::contract::{
    FailureResidue, HostDesiredObject, HostDesiredSet, HostObjectAbsenceProof, HostObjectKind,
    HostObjectWant::{self, Absent, Forget, Run},
    HostSessionRef, OBJECT_SCHEMA_VERSION, canonical_json_string,
};
use crate::epoch_runtime::EpochCoordinator;
use crate::exec_core::Clock;
use crate::exec_core::CredentialSelectionContext;
use crate::exec_core::ExecutorOutcome;
use crate::exec_core::ReceiptStore;
use crate::exec_core::{AttemptGrant, ControlEvent, PublicationDecision, PublicationProposal};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;

const EPOCH: &str = "hepoch_019af584-0000-7abc-8123-456789abcdef";
const ORIGINAL: &str = EpochCoordinator::COLLECTION_FIXTURE_ID;
const OTHER: &str = "sbxi_00000000-0000-7000-8000-000000000002";

// The I/O tests pair a real worker with a separate, manually timed owner.
// These records carry observations between the two. Only HostControl schedules.
use crate::exec_core::{
    AttemptExitNotice, AttemptOp, AttemptResidue, ControlAction, EpochCancelToken, HostControl,
    ManualClock,
};

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Dispatch {
    StartObject {
        id: String,
        kind: HostObjectKind,
        spec: Value,
        attempt: u64,
        deadline_ms: u64,
    },
    StopObject {
        id: String,
        kind: HostObjectKind,
        spec: Value,
        attempt: u64,
        deadline_ms: u64,
    },
    CancelAttempt {
        id: String,
        kind: HostObjectKind,
    },
}

#[derive(Debug)]
pub(crate) enum Observation {
    DesiredReceived {
        desired: HostDesiredSet,
        canonical_bytes: String,
    },
    ExecutorFinished {
        id: String,
        attempt: u64,
        outcome: ExecutorOutcome,
    },
    ExecutorRunning {
        id: String,
        attempt: u64,
        facts: Value,
    },
    StandingHealthLost {
        id: String,
        attempt: u64,
        what: String,
        inspection: String,
        detail: Option<Value>,
    },
    Tick,
}

struct Scenario {
    control: HostControl,
    clock: Arc<ManualClock>,
    grants: Vec<(u64, AttemptGrant, bool)>,
}

fn connected() -> Scenario {
    let clock = Arc::new(ManualClock::new(0));
    let mut control = HostControl::new(1, clock.clone(), EpochCancelToken::new());
    control.step(
        ControlEvent::SessionConnected {
            physical_epoch: EPOCH.into(),
            connection_generation: 1,
            receipt_store_id: "ab".repeat(32),
        },
        clock.now(),
    );
    control.step(ControlEvent::ReadinessUpdated { ready: true }, clock.now());
    control.note_exchange_sent(0);
    Scenario {
        control,
        clock,
        grants: Vec::new(),
    }
}

fn work(s: &mut Scenario, event: Observation, at: u64) -> Vec<Dispatch> {
    s.clock
        .advance_ms(at.checked_sub(s.clock.now_ms()).unwrap());
    let key = |id: &str, attempt: u64| {
        s.grants
            .iter()
            .find(|(exec, grant, _)| *exec == attempt && grant.key.object_id == id)
            .expect("missing dispatch")
            .1
            .key
            .clone()
    };
    let event = match event {
        Observation::DesiredReceived {
            desired,
            canonical_bytes,
        } => ControlEvent::DesiredReceived {
            desired,
            canonical_bytes,
            core_remaining_ms: Default::default(),
        },
        Observation::ExecutorFinished {
            id,
            attempt,
            outcome,
        } => {
            let residue = match &outcome {
                ExecutorOutcome::Failed { residue, .. } => {
                    crate::exec_core::attempt_residue_from_failure(*residue)
                }
                ExecutorOutcome::Unknown { .. } => AttemptResidue::Unknown,
                _ => AttemptResidue::None,
            };
            ControlEvent::AttemptExited(AttemptExitNotice::for_unit_test(
                key(&id, attempt),
                outcome,
                Default::default(),
                residue,
                None,
            ))
        }
        Observation::ExecutorRunning { id, attempt, facts } => {
            let key = key(&id, attempt);
            let attached = s.control.publish(
                key.clone(),
                PublicationProposal::TransitionRunning { facts },
                s.clock.now(),
            );
            assert_eq!(attached, PublicationDecision::Accepted);
            assert!(s.control.running_attempt_key(&key.object_id).is_none());
            assert_eq!(s.control.kernel_exec_id_for(&key), Some(attempt));
            ControlEvent::AttemptExited(AttemptExitNotice::for_unit_test(
                key,
                ExecutorOutcome::Succeeded {
                    result: Value::Null,
                },
                Default::default(),
                AttemptResidue::None,
                None,
            ))
        }
        Observation::StandingHealthLost {
            id,
            attempt,
            what,
            inspection,
            detail,
        } => ControlEvent::StandingHealthLost {
            key: key(&id, attempt),
            what,
            inspection,
            detail,
        },
        Observation::Tick => ControlEvent::Tick,
    };
    let actions = s.control.step(event, s.clock.now());
    let mut observations = Vec::new();
    for (_, grant, observed) in &mut s.grants {
        // Joining an attempt also clears its material. Only live grants can receive cancellation.
        if !*observed
            && s.control.kernel_exec_id_for(&grant.key).is_some()
            && grant
                .ctx
                .attempt_material_revoked_flag()
                .load(std::sync::atomic::Ordering::Acquire)
        {
            *observed = true;
            observations.push(Dispatch::CancelAttempt {
                id: grant.key.object_id.clone(),
                kind: grant.kind,
            });
        }
    }
    for action in actions {
        match action {
            ControlAction::SendExchange => continue,
            ControlAction::SpawnAttempt { grant, .. } => {
                let attempt = s.control.kernel_exec_id_for(&grant.key).unwrap();
                let id = grant.key.object_id.clone();
                let kind = grant.kind;
                let spec = grant.spec.clone();
                let deadline_ms =
                    at + grant.deadline_at.duration_since(s.clock.now()).as_millis() as u64;
                observations.push(match grant.op {
                    AttemptOp::StartObject => Dispatch::StartObject {
                        id,
                        kind,
                        spec,
                        attempt,
                        deadline_ms,
                    },
                    AttemptOp::StopObject => Dispatch::StopObject {
                        id,
                        kind,
                        spec,
                        attempt,
                        deadline_ms,
                    },
                });
                s.grants.push((attempt, grant, false));
            }
            _ => panic!("unexpected owner response"),
        }
    }
    observations
}

fn sync(kernel: &mut Scenario, at: u64, objects: Vec<HostDesiredObject>) -> Vec<Dispatch> {
    let desired = HostDesiredSet {
        schema_version: OBJECT_SCHEMA_VERSION,
        session: HostSessionRef {
            physical_epoch: EPOCH.into(),
            connection_generation: 1,
        },
        revision: kernel
            .control
            .snapshot_inventory(at)
            .unwrap()
            .applied_revision
            + 1,
        objects,
    };
    let canonical_bytes = canonical_json_string(&serde_json::to_value(&desired).unwrap());
    work(
        kernel,
        Observation::DesiredReceived {
            desired,
            canonical_bytes,
        },
        at,
    )
}

fn status(kernel: &mut Scenario, at: u64, id: &str) -> Value {
    let report = kernel.control.snapshot_inventory(at).unwrap();
    report
        .objects
        .into_iter()
        .map(|o| serde_json::to_value(o).unwrap())
        .find(|o| o["id"] == id)
        .unwrap_or(Value::Null)
}

pub(crate) fn sandbox(id: &str, want: HostObjectWant) -> HostDesiredObject {
    let first = id == ORIGINAL;
    HostDesiredObject {
        id: id.into(),
        kind: HostObjectKind::Sandbox,
        want,
        spec: json!({
            "incarnationId": id, "sandboxId": id, "backendSessionId": id,
            "attemptId": id, "leaseId": "collection-fixture", "packageSnapshotId": "pkg",
            "originPhysicalEpoch": EPOCH,
            "createRequestId": if first { "ab".repeat(32) } else { "cd".repeat(32) },
            "deleteRequestId": if first { "12".repeat(32) } else { "34".repeat(32) },
            "imageDigest": format!("sha256:{}", "a".repeat(64)),
            "sandboxBindingRef": format!("binding-{id}"), "sandboxIntegrationBindingRef": id,
            "policyIntent": {},
            "storage": {
                "attachmentGeneration": 1,
                "layoutDigest": crate::durable_store::tests::stored_layout().layout_digest(),
                "scopeDigest": format!("sha256:{}", "b".repeat(64)),
                "storageRef": if first { "storage-one" } else { "storage-two" },
                "targets": [{"target": "/workspace", "volumeRef": if first { "storage-one-volume" } else { "storage-two-volume" }}]
            }
        }),
    }
}

pub(crate) fn transfer(id: &str, sandbox_id: &str) -> HostDesiredObject {
    HostDesiredObject {
        id: id.into(),
        kind: HostObjectKind::Transfer,
        want: Run,
        spec: json!({
            "operation":"export", "incarnationId":sandbox_id, "sandboxId":sandbox_id,
            "slot":"session", "relativePath":"events.jsonl", "presence":"required",
            "purpose":"terminal", "maxByteLength":65536
        }),
    }
}

fn starts(actions: &[Dispatch]) -> Vec<&str> {
    actions
        .iter()
        .filter_map(|action| match action {
            Dispatch::StartObject { id, .. } => Some(id.as_str()),
            _ => None,
        })
        .collect()
}

fn dispatched(actions: &[Dispatch], id: &str) -> u64 {
    actions
        .iter()
        .find_map(|action| match action {
            Dispatch::StartObject {
                id: key, attempt, ..
            } if key == id => Some(*attempt),
            _ => None,
        })
        .expect("expected an admitted start")
}

fn finished(id: &str, attempt: u64, outcome: ExecutorOutcome) -> Observation {
    Observation::ExecutorFinished {
        id: id.into(),
        attempt,
        outcome,
    }
}

fn running() -> Scenario {
    let mut kernel = connected();
    let attempt = dispatched(
        &sync(&mut kernel, 0, vec![sandbox(ORIGINAL, Run)]),
        ORIGINAL,
    );
    let actions = work(
        &mut kernel,
        Observation::ExecutorRunning {
            id: ORIGINAL.into(),
            attempt,
            facts: json!({}),
        },
        1,
    );
    assert!(actions.is_empty());
    assert_eq!(status(&mut kernel, 1, ORIGINAL)["phase"], "running");
    kernel
}

// Keep owner reviews current so only the operation deadline can trigger escalation.
fn review_until(kernel: &mut Scenario, from: u64, until: u64) {
    for at in (from + 5_000..until).step_by(5_000) {
        assert!(
            work(kernel, Observation::Tick, at).is_empty(),
            "early work at {at}"
        );
    }
}

fn stop_attempt(actions: &[Dispatch], deadline: u64) -> u64 {
    match actions {
        [
            Dispatch::StopObject {
                id,
                kind: HostObjectKind::Sandbox,
                spec,
                attempt,
                deadline_ms,
            },
        ] if id == ORIGINAL
            && spec == &sandbox(ORIGINAL, Absent).spec
            && *deadline_ms == deadline =>
        {
            *attempt
        }
        _ => panic!("expected one exact Stop by {deadline}, got {actions:?}"),
    }
}

fn cancel() -> Dispatch {
    Dispatch::CancelAttempt {
        id: ORIGINAL.into(),
        kind: HostObjectKind::Sandbox,
    }
}

fn contenders(want: HostObjectWant) -> Vec<HostDesiredObject> {
    // Independent contenders distinguish slot conservation from writer conservation.
    vec![
        sandbox(ORIGINAL, want),
        sandbox(OTHER, Run),
        HostDesiredObject {
            id: "purge".into(),
            kind: HostObjectKind::Storage,
            want: Run,
            spec: json!({"operation":"purge", "storageRef":"storage-one", "attachmentGeneration":1}),
        },
    ]
}

fn saturated() -> (Scenario, Observation) {
    let mut kernel = running();
    let busy = |want| {
        vec![
            sandbox(ORIGINAL, want),
            HostDesiredObject {
                id: "img".into(),
                kind: HostObjectKind::Image,
                want: Run,
                spec: json!({"operation":"acquire", "imageReference": format!("ghcr.io/openkit/worker@sha256:{}", "f".repeat(64))}),
            },
            transfer("xf-1", ORIGINAL),
            transfer("xf-2", OTHER),
        ]
    };
    let launched = sync(&mut kernel, 2, busy(Run));
    assert_eq!(starts(&launched).len(), 3);
    let attempt = dispatched(&launched, "xf-1");
    assert!(sync(&mut kernel, 1_000, busy(Absent)).is_empty());
    assert_eq!(status(&mut kernel, 1_000, ORIGINAL)["deadlineMs"], 121_000);
    review_until(&mut kernel, 1_000, 120_000);
    (
        kernel,
        finished(
            "xf-1",
            attempt,
            ExecutorOutcome::Succeeded { result: json!({}) },
        ),
    )
}

// SUP-HOST-X2-1213: grace expiry reports the outstanding Stop, not a Host failure.
fn root(suffix: &str) -> FixtureRoot {
    let root =
        FixtureRoot(std::env::temp_dir().join(format!("recut-{}-{suffix}", std::process::id())));
    std::fs::create_dir(&root.0).unwrap();
    root
}

fn runtime(root: &FixtureRoot, host: &EpochCoordinator) -> SessionControlLoop {
    assert_eq!(host.physical_epoch(), EPOCH);
    let store = ReceiptStore::open(
        &root.0.join("receipts"),
        &root.0.join("unused-volumes"),
        &root.0.join("fence"),
        &CredentialSelectionContext {
            identity_id: "identity".into(),
            deployment_id: "deployment".into(),
        },
        EPOCH,
    )
    .unwrap();
    test_session(host, store)
}

// Waiting for an external effect must also service the worker's owner messages.
async fn peer_while_serving<T>(
    session: &mut SessionControlLoop,
    peer: impl std::future::Future<Output = T>,
) -> T {
    tokio::pin!(peer);
    loop {
        tokio::select! {
            result = &mut peer => return result,
            Some(msg) = session.owner_rx.recv() => {
                let _ = session.handle_owner_msg(msg, None, None);
            }
            Some(exit) = session.attempt_done_rx.recv() => {
                panic!("worker completed before peer contact: {:?}", exit.outcome())
            }
        }
    }
}

fn expire(session: &mut SessionControlLoop, grant: &DispatchedAttempt, cancel: Dispatch) {
    assert!(matches!(cancel, Dispatch::CancelAttempt { id, .. } if id == grant.key.object_id));
    // The owner and kernel sample wall time separately. Inject T12/T22 after both
    // deadlines, without changing the worker's real remaining I/O allowance.
    let tick = session.clock.now() + Duration::from_millis(grant.budget_ms + 1);
    session.control.step(ControlEvent::Tick, tick);
    assert!(
        grant.ctx.check().is_err(),
        "cancel did not reach {:?}",
        grant.key
    );
}

// One schedule point per side. Neither side supplies the verdict: the peer
// must actually receive successor readiness and the matching ExactStop.
impl crate::exec_core::ReconnectGateHook for ReconnectGate {
    fn missing_stop(&self) {
        ReconnectGate::missing_stop_receipt(self);
    }
    fn successor(&self) {
        ReconnectGate::successor(self);
    }
}

pub(crate) struct ReconnectGate {
    close: std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    released: tokio::sync::Notify,
    resume: std::sync::mpsc::Sender<()>,
    wait: std::sync::Mutex<std::sync::mpsc::Receiver<()>>,
}

impl ReconnectGate {
    pub(crate) fn missing_stop_receipt(&self) {
        if let Some(close) = self.close.lock().unwrap().take() {
            drop(close); // Drop the exchange response, forcing a real reconnect.
            self.wait
                .lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(10))
                .expect("fixture: successor never entered readiness");
            self.released.notify_one();
        }
    }

    pub(crate) fn successor(&self) {
        self.resume.send(()).unwrap();
    }
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn review_r3_a6_reconnect_and_unreceipted_stop_both_finish() {
    use crate::boundary_tests::create_receipt_witness_tests::{
        CorePeer, Reply, exchange, reconnect_fixture, status,
    };
    use tokio::time::timeout;

    let root = root("reconnect");
    let receipts = root.0.join("receipts");
    let (host, _gateway, mut object) = reconnect_fixture(&receipts, &root.0).await;
    let (close, held) = tokio::sync::oneshot::channel();
    let mut lost_ack = Some(held);
    let mut peer = CorePeer::start(move |seen, _| {
        let observed = status(seen, ORIGINAL);
        if observed.is_some_and(|s| s["phase"] == "failed") {
            object["want"] = json!("absent");
        }
        if observed.is_some_and(|s| s["phase"] == "releasing")
            && let Some(held) = lost_ack.take()
        {
            return Reply::Held(held, Value::Null);
        }
        let revision = if object["want"] == "run" { 1 } else { 2 };
        exchange(seen, revision, std::slice::from_ref(&object))
    })
    .await;
    let inputs = crate::tests::loopback_session_inputs(&root.0, &peer.url);
    let mut store = ReceiptStore::open(
        &receipts,
        &root.0.join("unused-volumes"),
        &inputs.rebuild_marker,
        &inputs.selection_context,
        host.physical_epoch(),
    )
    .unwrap();
    let (resume, wait) = std::sync::mpsc::channel();
    let gate = Arc::new(ReconnectGate {
        close: std::sync::Mutex::new(Some(close)),
        released: tokio::sync::Notify::new(),
        resume,
        wait: std::sync::Mutex::new(wait),
    });
    store.reconnect_gate = Some(gate.clone());
    let session = crate::run_sessions(
        inputs,
        host,
        store,
        None,
        tokio::time::Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
    );
    tokio::pin!(session);
    let mut observe = async |successor: bool| {
        loop {
            let log = peer.seen();
            if !successor
                && log.iter().any(|s| {
                    s.connection == 0
                        && status(s, ORIGINAL).is_some_and(|e| e["phase"] == "releasing")
                })
            {
                return;
            }
            if successor
                && log
                    .iter()
                    .any(|s| s.connection == 1 && s.path.ends_with("/readiness"))
                && log.iter().any(|s| {
                    s.connection == 1
                        && status(s, ORIGINAL).is_some_and(|e| {
                            e["phase"] == "absent"
                                && e["proof"]["kind"] == "exact_stop"
                                && e["proof"]["incarnationId"] == ORIGINAL
                        })
                })
            {
                return;
            }
            tokio::select! {
                result = &mut session => panic!("session ended: {}", result.unwrap_err()),
                changed = peer.version.changed() => changed.unwrap(),
            }
        }
    };
    timeout(Duration::from_secs(8), observe(false))
        .await
        .expect("fixture: no running Stop");
    let result = timeout(Duration::from_secs(4), observe(true)).await;
    timeout(Duration::from_secs(1), gate.released.notified())
        .await
        .expect("fixture: Stop never resumed at successor readiness");
    let log = peer.seen();
    assert!(
        result.is_ok(),
        "A6: successor readiness={}, ExactStop={} during reconnect",
        log.iter()
            .any(|s| s.connection == 1 && s.path.ends_with("/readiness")),
        log.iter().any(|s| s.connection == 1
            && status(s, ORIGINAL).is_some_and(|e| e["proof"]["kind"] == "exact_stop"))
    );
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "current_thread")]
async fn review_r3_a7_withdrawal_drops_partial_private_import_before_byte_two() {
    use bytes::Bytes;
    use sha2::{Digest, Sha256};
    use std::future::poll_fn;
    use tokio::time::timeout;

    let root = root("partial");
    let (host, _) = EpochCoordinator::collection_fixture(&root.0);
    let mut runtime = runtime(&root, &host);
    let mut kernel = connected();
    let id = "8".repeat(64);
    let digest = format!("sha256:{:x}", Sha256::digest(b"xy"));
    let object = |want| HostDesiredObject {
        id: id.clone(),
        kind: HostObjectKind::Transfer,
        want,
        spec: json!({
            "operation":"import", "incarnationId":ORIGINAL, "sandboxId":ORIGINAL,
            "attachmentGeneration":1, "slot":"runtime-credential", "relativePath":"private/input",
            "entryKind":"file", "executable":false, "credentialSlot":true, "byteLength":2, "sha256":digest
        }),
    };
    let (client, server) = tokio::io::duplex(8192);
    // A one-byte window makes the peer's next credit a positive observation
    // that the first byte reached the staging writer, not just the transport.
    let (sender, connection) = h2::client::Builder::new()
        .initial_window_size(1)
        .handshake::<_, Bytes>(client)
        .await
        .unwrap();
    let driver = tokio::spawn(connection);
    let mut launch = sync(&mut kernel, 0, vec![object(Run)]);
    let exec = dispatched(&launch, &id);
    let grant = start(
        &mut runtime,
        launch.remove(0),
        Some("http://core:80"),
        Some(&sender),
    );
    let mut server = h2::server::handshake(server).await.unwrap();
    let (request, mut respond) = timeout(Duration::from_secs(2), server.accept())
        .await
        .expect("no H2 import")
        .unwrap()
        .unwrap();
    assert_eq!(
        request.uri().path(),
        "/api/nanohost/transport/objects/bytes/import"
    );
    let peer = tokio::spawn(async move {
        let _ = server.accept().await;
    });
    let mut request = request.into_body();
    while let Some(chunk) = request.data().await {
        chunk.unwrap();
    }
    let headers = http::Response::builder()
        .header("content-type", "application/octet-stream")
        .header("content-length", "2")
        .header("x-openkit-object-id", &id)
        .header("x-openkit-request-id", &id)
        .header("x-openkit-incarnation-id", ORIGINAL)
        .header("x-openkit-attachment-generation", "1")
        .header("x-openkit-slot", "runtime-credential")
        .header("x-openkit-relative-path", "private/input")
        .header("x-openkit-entry-kind", "file")
        .header("x-openkit-executable", "false")
        .header("x-openkit-sha256", &digest)
        .header("x-openkit-byte-length", "2")
        .body(())
        .unwrap();
    let mut body = respond.send_response(headers, false).unwrap();
    body.send_data(Bytes::from_static(b"x"), false).unwrap();
    body.reserve_capacity(1);
    let credit = timeout(Duration::from_secs(2), poll_fn(|cx| body.poll_capacity(cx)))
        .await
        .expect("first byte was not consumed")
        .unwrap()
        .unwrap();
    assert_eq!(credit, 1);
    let mut withdrawal = sync(&mut kernel, 1, vec![object(Absent)]);
    assert!(
        matches!(withdrawal.as_slice(), [Dispatch::CancelAttempt { id: key, .. }] if key == &id)
    );
    cancel_attempt(&mut runtime, &grant, withdrawal.remove(0));

    // The private stage belongs to the receiving future. Require its actual
    // join AND peer-visible stream closure while the connection stays up.
    let result = timeout(Duration::from_secs(2), async {
        tokio::join!(completion(&mut runtime), poll_fn(|cx| body.poll_reset(cx)))
    })
    .await;
    if result.is_err() {
        let sent = body.send_data(Bytes::from_static(b"y"), true).is_ok();
        let late = timeout(Duration::from_secs(2), completion(&mut runtime)).await;
        panic!(
            "T13: import still live before byte two; second accepted={sent}, join after send={late:?}"
        );
    }
    let (event, reset) = result.unwrap();
    reset.expect("peer must see the import reset");
    assert!(
        !driver.is_finished() && !peer.is_finished(),
        "cancelled the connection, not just the import"
    );
    assert!(
        matches!(&event, Observation::ExecutorFinished { id: key, attempt, .. } if key == &id && *attempt == exec)
    );
    assert!(work(&mut kernel, event, 2).is_empty());
    assert_eq!(status(&mut kernel, 2, &id)["phase"], "absent");
    peer.abort();
    driver.abort();
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn review_r3_a8_cancel_after_image_load_is_not_a_proved_clean_failure() {
    use crate::durable_store::StoreLineage;
    use crate::durable_store::{oci_manifest_digest, test_oci_archive};
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::AsyncWriteExt;

    let root = root("load");
    let (mut host, _) = EpochCoordinator::collection_fixture(&root.0);
    let bytes = test_oci_archive(b"review-import");
    let digest = oci_manifest_digest(&bytes).unwrap();
    let archive = root.0.join("image.tar");
    std::fs::write(&archive, bytes).unwrap();
    host.image_store_handle()
        .admit_oci_file(
            &digest,
            std::fs::File::open(archive).unwrap(),
            StoreLineage::Registry(format!("ghcr.io/openkit/worker@{digest}")),
            10,
        )
        .unwrap();

    // Only the actual load can open this socket. Hold it across T12, then
    // fail without certifying whether the backend committed the import.
    let listener = tokio::net::UnixListener::bind(root.0.join("load.sock")).unwrap();
    let backend = root.0.join("backend");
    std::fs::write(
        &backend,
        r#"#!/usr/bin/env python3
import os, socket, sys
if sys.argv[1:] != ['image', 'load']:
    sys.exit(1)
with socket.socket(socket.AF_UNIX) as channel:
    channel.settimeout(5)
    channel.connect(os.path.join(os.path.dirname(__file__), 'load.sock'))
    channel.recv(1)
sys.exit(1)
"#,
    )
    .unwrap();
    std::fs::set_permissions(&backend, std::fs::Permissions::from_mode(0o700)).unwrap();
    host.fixture_image_probe(backend);
    let mut runtime = runtime(&root, &host);
    let mut kernel = connected();
    let image = HostDesiredObject {
        id: "acquire".into(),
        kind: HostObjectKind::Image,
        want: Run,
        spec: json!({"operation":"acquire", "imageReference":digest}),
    };
    let mut launch = sync(&mut kernel, 0, vec![image]);
    let attempt = dispatched(&launch, "acquire");
    let grant = start(&mut runtime, launch.remove(0), None, None);
    let (mut load, _) = tokio::time::timeout(Duration::from_secs(3), listener.accept())
        .await
        .expect("backend did not enter image load")
        .unwrap();
    review_until(&mut kernel, 0, 900_000);
    let mut actions = work(&mut kernel, Observation::Tick, 900_000);
    assert!(matches!(actions.as_slice(), [Dispatch::CancelAttempt { id, .. }] if id == "acquire"));
    expire(&mut runtime, &grant, actions.remove(0));
    load.write_all(b"x")
        .await
        .unwrap_or_else(|e| assert_eq!(e.kind(), std::io::ErrorKind::BrokenPipe));
    let joined = tokio::time::timeout(Duration::from_secs(3), completion(&mut runtime))
        .await
        .unwrap();
    assert!(
        matches!(&joined, Observation::ExecutorFinished { id, attempt: got, .. } if id == "acquire" && *got == attempt)
    );
    assert!(work(&mut kernel, joined, 900_001).is_empty());
    let report = status(&mut kernel, 900_001, "acquire");
    assert_eq!(
        report["phase"], "unknown",
        "T12 after backend contact: {report}"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn t12_pre_contact_transfer_join_with_run_wanted_is_failed_not_absent() {
    let root = root("transfer");
    let (host, _) = EpochCoordinator::collection_fixture(&root.0);
    let mut runtime = runtime(&root, &host);
    let mut kernel = connected();
    let mut launch = sync(&mut kernel, 0, vec![transfer("xf", ORIGINAL)]);
    let attempt = dispatched(&launch, "xf");
    // No yield on this thread between spawn and T12. The real executor sees
    // cancellation before first contact; its own completion drives the reducer.
    let grant = start(&mut runtime, launch.remove(0), None, None);
    review_until(&mut kernel, 0, 300_000);
    let mut deadline = work(&mut kernel, Observation::Tick, 300_000);
    assert!(matches!(deadline.as_slice(), [Dispatch::CancelAttempt {id, ..}] if id == "xf"));
    expire(&mut runtime, &grant, deadline.remove(0));
    let join = tokio::time::timeout(Duration::from_secs(2), completion(&mut runtime))
        .await
        .unwrap();
    assert!(
        matches!(&join, Observation::ExecutorFinished {id, attempt: got, ..} if id == "xf" && *got == attempt)
    );
    assert!(work(&mut kernel, join, 300_001).is_empty());
    let report = status(&mut kernel, 300_001, "xf");
    assert_eq!(
        report["phase"], "failed",
        "T12: the desired transfer still has want=run"
    );
    assert_eq!(report["cause"], "cancelled");
    assert_eq!(report["residue"], "none");
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "needs mount-namespace runner: physical lab"]
async fn as14_cancel_reaches_the_running_stop_retry_loop() {
    use tokio::net::UnixListener;
    use tokio::time::timeout;

    let root = root("stop");
    let (mut host, _) = EpochCoordinator::admitted_collection_fixture(&root.0).await;
    host.fixture_sibling_stop(&root.0);
    host.fixture_invalidation_reports(&root.0);
    // Native deletion finished, but the receipt was not settled. A retry must
    // re-prove absence. Interrupt just that observation, not the Epoch.
    let native = EpochCoordinator::COLLECTION_FIXTURE_NAME;
    let native_id = host.fixture_native_id(ORIGINAL);
    let deleted = host.stop_incarnation(ORIGINAL, EPOCH, native).unwrap();
    assert_eq!(deleted.state, "deleted");
    let socket = root.0.join("d.sock");
    std::fs::remove_file(&socket).unwrap();
    let unavailable = UnixListener::bind(socket).unwrap();
    let mut runtime = runtime(&root, &host);
    resident(&mut runtime, native_id);
    let mut kernel = running();
    let mut actions = sync(&mut kernel, 2, vec![sandbox(ORIGINAL, Absent)]);
    let stop = stop_attempt(&actions, 120_002);
    let grant = start_stop(&mut runtime, actions.remove(0));
    // Repeated contact shows the live Stop retrying. Closing the connection
    // without a response leaves it pending, never a positive absence proof.
    for _ in 0..2 {
        let (stream, _) = timeout(
            Duration::from_secs(5),
            peer_while_serving(&mut runtime, unavailable.accept()),
        )
        .await
        .unwrap()
        .unwrap();
        drop(stream);
    }
    drop(unavailable);
    assert!(runtime.attempt_done_rx.try_recv().is_err());
    // Inject the T22 command independently of the reducer's escalation bug.
    expire(&mut runtime, &grant, cancel());
    let completion = timeout(Duration::from_secs(2), completion(&mut runtime))
        .await
        .expect("AS14: cancelled Stop did not join within 2 s of provider refusal");
    assert!(
        matches!(&completion, Observation::ExecutorFinished {
        id, attempt, outcome: ExecutorOutcome::Unknown { .. }
    } if id == ORIGINAL && *attempt == stop),
        "unproved Stop: {completion:?}"
    );
    assert!(work(&mut kernel, completion, 3).is_empty());
    assert_eq!(status(&mut kernel, 3, ORIGINAL)["phase"], "unknown");
}
