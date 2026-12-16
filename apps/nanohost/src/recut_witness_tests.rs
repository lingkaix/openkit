//! Host execution re-cut D10, including Delta 1. Exercise the owner, runtime, and mutation seams together.
//! Manual time controls execution deadlines. Wall time bounds the driver and measures owner service and wipe latency.

use crate::boundary_tests::witness_harness::{
    BarrierPoint, Harness, ReceiptTraceEntry, WitnessBackend, WitnessReceiptIo,
};
use crate::contract::StaticProviderBinding;
use crate::contract::{
    FailureResidue, HostDesiredObject, HostDesiredSet, HostObjectAbsenceProof, HostObjectKind,
    HostObjectStatus as Status, HostObjectWant, HostSessionRef, canonical_json_string,
    parse_sandbox_spec, parse_transfer_spec,
};
use crate::exec_core::ExecutorOutcome;
use crate::exec_core::{
    AttemptExitNotice, AttemptWorkResult, ChildResource, LaneConfig, SpawnOutcome,
};
use crate::exec_core::{
    AttemptGrant, AttemptKey, AttemptLoans, AttemptOp, AttemptResidue, AttemptReturns,
    ControlAction, ControlEvent, EpochHealth, PublicationDecision, PublicationProposal,
    SandboxFacts, SandboxStorageTuple, StandingServiceKind, StandingServiceRecord,
};
use crate::exec_core::{Clock, ExecAbortReason, ExecCtx, ManualClock};
use crate::exec_core::{CreateOutcome, StorageEvidence};
use crate::exec_core::{
    DispositionKind, GuardedMutation, GuardedReceiptAdmission, GuardedReceiptSettlement,
    IssueResult, ReadbackEvidence, ReceiptKey, SettledReceiptEvidence, ValidateDecision,
};
use crate::exec_core::{SecretBuf, StagedTempDir};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{Notify, mpsc};
use tokio::time::timeout;

const EPOCH: &str = "witness-epoch";
const WATCHDOG: Duration = Duration::from_secs(5);
const DIGEST: &str = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

fn object(id: &str, kind: HostObjectKind, spec: Value) -> HostDesiredObject {
    HostDesiredObject {
        id: id.into(),
        kind,
        want: HostObjectWant::Run,
        spec,
    }
}

fn sandbox(id: &str) -> HostDesiredObject {
    let spec = json!({
        "incarnationId": id, "sandboxId": id, "attemptId": format!("attempt-{id}"), "leaseId": "lease",
        "packageSnapshotId": "pkg", "backendSessionId": id, "originPhysicalEpoch": EPOCH,
        "createRequestId": format!("create-{id}"), "deleteRequestId": format!("delete-{id}"),
        "imageDigest": DIGEST, "sandboxBindingRef": "binding", "sandboxIntegrationBindingRef": "integration",
        "policyIntent": {}, "storage": {"attachmentGeneration": 1, "layoutDigest": DIGEST,
        "scopeDigest": DIGEST, "storageRef": format!("storage-{id}"),
        "targets": [{"target": "/openkit/threads", "volumeRef": format!("volume-{id}")}]}
    });
    parse_sandbox_spec(&spec).unwrap();
    object(id, HostObjectKind::Sandbox, spec)
}

fn collect(id: &str, target: &str) -> HostDesiredObject {
    let spec = json!({"operation": "collect", "incarnationId": target, "sandboxId": target,
        "mode": "capture", "storageRef": format!("storage-{target}"), "scopeDigest": DIGEST,
        "attachmentGeneration": 1, "workSlot": "work", "collectionId": id, "acceptedBase": null,
        "lastCaptured": null, "hasCredentialChecks": true, "attemptNonce": id});
    parse_transfer_spec(&spec).unwrap();
    object(id, HostObjectKind::Transfer, spec)
}

fn import(id: &str, target: &str) -> HostDesiredObject {
    let spec = json!({"operation": "import", "incarnationId": target, "sandboxId": target,
        "attachmentGeneration": 1, "slot": "credentials", "relativePath": "fixture", "entryKind": "file",
        "credentialSlot": true, "hasProviderBinding": true, "byteLength": 4,
        "sha256": "sha256:9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a"});
    parse_transfer_spec(&spec).unwrap();
    object(id, HostObjectKind::Transfer, spec)
}

fn success() -> ExecutorOutcome {
    ExecutorOutcome::Succeeded {
        result: json!({"ok": true}),
    }
}

fn failed(cause: String, residue: FailureResidue) -> AttemptWorkResult {
    assert_eq!(residue, FailureResidue::None);
    AttemptWorkResult::simple(
        ExecutorOutcome::Failed {
            cause,
            residue,
            detail: None,
        },
        AttemptResidue::None,
    )
}

fn absence(id: &str) -> HostObjectAbsenceProof {
    HostObjectAbsenceProof::ExactStop {
        incarnation_id: id.into(),
        sandbox_id: id.into(),
        origin_physical_epoch: EPOCH.into(),
        observing_physical_epoch: EPOCH.into(),
        writer_observation: json!({
            "state": "detached",
            "storageRef": format!("storage-{id}"),
            "scopeDigest": DIGEST,
            "attachmentGeneration": 1,
        }),
        resource_summary: None,
    }
}

fn stop_proof(id: &str) -> crate::exec_core::ExactStopProof {
    let spec = parse_sandbox_spec(&sandbox(id).spec).unwrap();
    let writer = crate::workers::stopped_writer_projection(&format!("storage-{id}"), DIGEST, 1);
    let proof =
        crate::epoch_runtime::StopContainers::mint_exact_stop_proof(&spec, EPOCH, writer, None)
            .unwrap();
    assert_eq!(proof.as_wire_proof(), &absence(id));
    proof
}

fn stopped(id: &str) -> AttemptWorkResult {
    let proof = stop_proof(id);
    AttemptWorkResult {
        outcome: ExecutorOutcome::Absent { proof },
        returns: AttemptReturns::default(),
        residue: AttemptResidue::None,
        proof: None,
    }
}

// A synchronous effect seam. A paused syscall cannot observe cancellation or release its own claims.
#[derive(Default)]
struct Stall {
    state: Mutex<(bool, usize)>,
    release: Condvar,
    arrived: Notify,
}

impl Stall {
    fn pause(&self) {
        self.state.lock().unwrap().0 = true;
    }

    fn enter(&self) {
        let mut state = self.state.lock().unwrap();
        state.1 += 1;
        self.arrived.notify_one();
        let (_state, timed) = self
            .release
            .wait_timeout_while(state, WATCHDOG * 2, |s| s.0)
            .unwrap();
        assert!(!timed.timed_out(), "driver failed to release effect");
    }

    async fn reached(&self, count: usize) {
        timeout(WATCHDOG, async {
            while self.state.lock().unwrap().1 < count {
                self.arrived.notified().await;
            }
        })
        .await
        .expect("effect not reached");
    }

    fn resume(&self) {
        self.state.lock().unwrap().0 = false;
        self.release.notify_all();
    }
}

impl WitnessBackend for Stall {
    fn execute_attempt(&self, grant: &AttemptGrant, ctx: &ExecCtx) -> Result<Value, String> {
        self.enter();
        ctx.check().map_err(|e| e.to_string())?;
        Ok(json!({"id": grant.key.object_id}))
    }
}

use crate::boundary_tests::host_u3_cases_a_tests::run_in_child;
use crate::exec_core::{SharedReceiptStore, test_points as points};

struct Receipts {
    store: SharedReceiptStore,
    _dir: crate::boundary_tests::session_test_peer::FixtureRoot,
}

impl Default for Receipts {
    fn default() -> Self {
        let dir = crate::boundary_tests::host_u3_cases_a_tests::root("owner-receipts");
        let disk = crate::boundary_tests::host_u3_cases_a_tests::open(
            &dir.0,
            "hepoch_019af584-0000-7abc-8123-456789abcdef",
        );
        Self {
            store: SharedReceiptStore::try_new(disk).unwrap(),
            _dir: dir,
        }
    }
}

impl WitnessReceiptIo for Receipts {
    fn snapshot_receipts(&self) -> Vec<ReceiptTraceEntry> {
        ["a", "seed"]
            .into_iter()
            .filter_map(|id| {
                let key = receipt_key(id);
                let state = GuardedMutation::readback(&self.store, &key).unwrap();
                (state != ReadbackEvidence::Absent).then_some(ReceiptTraceEntry { key, state })
            })
            .collect()
    }
}

type Work = (AttemptGrant, AttemptLoans);

struct Driver {
    h: Harness<Stall, Receipts>,
    desired: HostDesiredSet,
    work: Vec<Work>,
    exchange_requested: bool,
}

impl Driver {
    fn new(slots: usize) -> Self {
        let mut d = Self {
            h: Harness::new(
                Arc::new(ManualClock::new(1000)),
                Stall::default(),
                Receipts::default(),
                LaneConfig::new(slots, 1),
            ),
            desired: HostDesiredSet {
                schema_version: 1,
                session: HostSessionRef {
                    physical_epoch: EPOCH.into(),
                    connection_generation: 1,
                },
                revision: 0,
                objects: vec![],
            },
            work: vec![],
            exchange_requested: false,
        };
        d.step(ControlEvent::SessionConnected {
            physical_epoch: EPOCH.into(),
            connection_generation: 1,
            receipt_store_id: "store".into(),
        });
        d.step(ControlEvent::ReadinessUpdated { ready: true });
        d
    }

    fn step(&mut self, event: ControlEvent) {
        let now = self.h.clock().now();
        for action in self.h.control_mut().step(event, now) {
            match action {
                ControlAction::SpawnAttempt { grant, loans } => self.work.push((grant, loans)),
                ControlAction::SendExchange => self.exchange_requested = true,
                _ => {}
            }
        }
    }

    fn exchange(&mut self, core_remaining_ms: BTreeMap<String, u64>) -> ControlEvent {
        self.desired.revision += 1;
        ControlEvent::DesiredReceived {
            desired: self.desired.clone(),
            canonical_bytes: canonical_json_string(&serde_json::to_value(&self.desired).unwrap()),
            core_remaining_ms,
        }
    }

    fn send(&mut self) {
        let event = self.exchange(BTreeMap::new());
        self.step(event);
    }

    fn add(&mut self, obj: HostDesiredObject) {
        self.desired.objects.push(obj);
        self.send();
    }

    fn want(&mut self, id: &str, want: HostObjectWant) {
        self.desired
            .objects
            .iter_mut()
            .find(|o| o.id == id)
            .unwrap()
            .want = want;
        self.send();
        if want == HostObjectWant::Forget {
            self.desired.objects.retain(|o| o.id != id);
        }
    }

    fn advance(&mut self, ms: u64) {
        self.h.clock().advance_ms(ms);
        self.step(ControlEvent::Tick);
    }

    fn status(&mut self, id: &str) -> Option<Status> {
        let now = self.h.clock().now_ms();
        self.h
            .control_mut()
            .snapshot_inventory(now)
            .unwrap()
            .objects
            .into_iter()
            .find(|s| serde_json::to_value(s).unwrap()["id"] == id)
    }

    fn take(&mut self, id: &str) -> Work {
        let index = self
            .work
            .iter()
            .position(|(g, _)| g.key.object_id == id)
            .unwrap_or_else(|| panic!("no grant for {id}: {:?}", self.status(id)));
        self.work.remove(index)
    }

    fn waiting(&mut self, id: &str, pool: &str) {
        let status = self.status(id);
        assert!(
            matches!(&status, Some(Status::Queued { waits_for, .. }) if waits_for.iter().any(|p| p == pool)),
            "{id} should wait for {pool}: {status:?}"
        );
        assert!(
            !self.work.iter().any(|(g, _)| g.key.object_id == id),
            "premature grant for {id}"
        );
    }

    fn apply(&mut self, exit: AttemptExitNotice) {
        self.step(ControlEvent::AttemptExited(exit));
    }

    fn finish(&mut self, key: AttemptKey, result: AttemptWorkResult) {
        self.apply(AttemptExitNotice::for_unit_test(
            key,
            result.outcome,
            result.returns,
            result.residue,
            result.proof,
        ));
    }

    fn succeed(&mut self, key: AttemptKey) {
        self.finish(
            key,
            AttemptWorkResult::simple(success(), AttemptResidue::None),
        );
    }

    async fn exit(&mut self) -> AttemptExitNotice {
        timeout(WATCHDOG, self.h.done_rx_mut().recv())
            .await
            .expect("attempt never joined")
            .unwrap()
    }

    fn attach_running_facts(&mut self, key: &AttemptKey) {
        let id = key.object_id.clone();
        let facts = SandboxFacts {
            incarnation_id: id.clone(),
            sandbox_id: id.clone(),
            sandbox_binding_ref: "binding".into(),
            sandbox_integration_binding_ref: "integration".into(),
            origin_physical_epoch: EPOCH.into(),
            native_id: Some(format!("native-{id}")),
            storage: SandboxStorageTuple {
                storage_ref: format!("storage-{id}"),
                attachment_generation: 1,
                scope_digest: DIGEST.into(),
                layout_digest: DIGEST.into(),
            },
            credential_view_custody: None,
            bridge_open: true,
            static_provider_names: vec![],
            cleanup_facts: None,
            standing_services: vec![StandingServiceRecord {
                kind: StandingServiceKind::Bridge,
                incarnation_id: id.clone(),
                service_id: format!("bridge-{id}"),
            }],
        };
        let before = self.status(&id);
        assert!(matches!(before, Some(Status::Attempting { .. })));
        let exec = self.h.control_mut().kernel_exec_id_for(key).unwrap();
        let now = self.h.clock().now();
        assert_eq!(
            self.h.control_mut().publish(
                key.clone(),
                PublicationProposal::NewSandboxFacts {
                    sandbox_id: id.clone(),
                    facts,
                    carrier: None,
                },
                now
            ),
            PublicationDecision::Accepted
        );
        assert_eq!(
            self.h.control_mut().publish(
                key.clone(),
                PublicationProposal::TransitionRunning {
                    facts: json!({"bridgeOpen": true}),
                },
                now
            ),
            PublicationDecision::Accepted
        );
        assert_eq!(self.status(&id), before, "facts alone triggered T08");
        assert_eq!(self.h.control_mut().kernel_exec_id_for(key), Some(exec));
        assert_eq!(self.h.control_mut().running_attempt_key(&id), None);
        assert!(self.h.control_mut().sandbox_facts(&id).unwrap().bridge_open);
    }

    fn resident(&mut self, id: &str) {
        self.add(sandbox(id));
        let (create, _) = self.take(id);
        self.attach_running_facts(&create.key);
        self.succeed(create.key);
        assert!(matches!(self.status(id), Some(Status::Running { .. })));
    }
}

fn registered(spawn: SpawnOutcome) {
    if let SpawnOutcome::Failed { reason, .. } = spawn {
        panic!("runtime refused work: {reason}");
    }
}

fn receipt_key(id: &str) -> ReceiptKey {
    // The real receipt writer requires a canonical incarnation for each fixture.
    let identity = match id {
        "a" => "sbxi_00000000-0000-7000-8000-000000000001",
        "seed" => "sbxi_00000000-0000-7000-8000-000000000002",
        _ => panic!("unknown receipt fixture"),
    };
    ReceiptKey::Create {
        request_id: format!(
            "{:x}",
            <sha2::Sha256 as sha2::Digest>::digest(id.as_bytes())
        ),
        attempt_id: format!("attempt-{id}"),
        sandbox_id: identity.into(),
        incarnation_id: identity.into(),
        storage_ref: format!("storage-{id}"),
        attachment_generation: 1,
    }
}

// Exercise the real guarded path with controllable validation, durable admission, and dispatch.
fn start_create(d: &mut Driver, validation: Arc<Stall>) -> AttemptKey {
    d.add(sandbox("a"));
    let (grant, loans) = d.take("a");
    let key = grant.key.clone();
    let store = d.h.receipt_io().clone();
    let backend = d.h.backend().clone();
    registered(
        d.h.runtime()
            .spawn(grant, loans, move |g, _, _| async move {
                let result = GuardedMutation::guarded_with_receipt(
                    &g.ctx,
                    &store.store,
                    receipt_key("a"),
                    |_| async {
                        validation.enter();
                        ValidateDecision::Proceed(())
                    },
                    |_, ()| async {
                        match backend.execute_attempt(&g, &g.ctx) {
                            Ok(value) => IssueResult::Proved {
                                value,
                                settlement: Some(GuardedReceiptSettlement::CreateCreated {
                                    outcome_digest: DIGEST.into(),
                                }),
                            },
                            Err(what) => IssueResult::Uncertain {
                                what,
                                inspection: "inspect".into(),
                            },
                        }
                    },
                )
                .await;
                match result.into_kind() {
                    DispositionKind::NoIssue { cause, residue, .. } => failed(cause, residue),
                    DispositionKind::PendingRecovery {
                        key,
                        what,
                        inspection,
                        ..
                    } => {
                        assert_eq!(key, Some(receipt_key("a")));
                        AttemptWorkResult::simple(
                            ExecutorOutcome::Unknown {
                                what,
                                inspection,
                                detail: None,
                            },
                            AttemptResidue::Unknown,
                        )
                    }
                    DispositionKind::ProvedOutcome {
                        value: Some(result),
                        ..
                    } => AttemptWorkResult::simple(
                        ExecutorOutcome::Succeeded { result },
                        AttemptResidue::None,
                    ),
                    other => panic!("unexpected Create disposition: {other:?}"),
                }
            }),
    );
    key
}

// Stamp events at enqueue on a different task. Include time waiting for the owner, not a network round trip.
async fn syncs(d: &mut Driver, count: usize) {
    let events: Vec<_> = (0..count).map(|_| d.exchange(BTreeMap::new())).collect();
    let (tx, mut rx) = mpsc::channel(1);
    let producer = tokio::task::spawn_blocking(move || {
        for event in events {
            tx.blocking_send((Instant::now(), event)).unwrap();
        }
    });
    for _ in 0..count {
        let (queued, event) = timeout(WATCHDOG, rx.recv()).await.unwrap().unwrap();
        d.step(event);
        assert!(d.status("a").is_some());
        d.h.record_loop_delay_us(queued.elapsed().as_micros() as u64);
    }
    timeout(WATCHDOG, producer).await.unwrap().unwrap();
}

async fn sibling_lifecycle(d: &mut Driver) {
    d.add(sandbox("b"));
    let (create, loans) = d.take("b");
    let key = create.key.clone();
    let (attached, ready) = tokio::sync::oneshot::channel();
    let (finish, wait) = tokio::sync::oneshot::channel();
    registered(
        d.h.runtime()
            .spawn(create, loans, move |_, _, handle| async move {
                handle
                    .adopt_standing(StandingServiceRecord {
                        kind: StandingServiceKind::Bridge,
                        incarnation_id: "b".into(),
                        service_id: "bridge-b".into(),
                    })
                    .unwrap();
                attached.send(()).unwrap();
                wait.await.unwrap();
                AttemptWorkResult::simple(success(), AttemptResidue::None)
            }),
    );
    timeout(WATCHDOG, ready).await.unwrap().unwrap();
    d.attach_running_facts(&key);
    assert!(d.h.done_rx_mut().try_recv().is_err());
    finish.send(()).unwrap();
    let joined = d.exit().await;
    assert_eq!(joined.key(), &key);
    d.apply(joined);
    assert!(matches!(d.status("b"), Some(Status::Running { .. })));
    d.want("b", HostObjectWant::Absent);
    let (stop, loans) = d.take("b");
    assert_eq!(stop.op, AttemptOp::StopObject);
    registered(
        d.h.runtime()
            .spawn(stop, loans, |_, _, _| async { stopped("b") }),
    );
    let exit = d.exit().await;
    d.apply(exit);
    assert!(matches!(
        d.status("b"),
        Some(Status::Absent {
            proof: HostObjectAbsenceProof::ExactStop { .. },
            ..
        })
    ));
    d.want("b", HostObjectWant::Forget);
    assert_eq!(d.status("b"), None);
}

fn check_latency(d: &Driver) {
    let trace = d.h.observe();
    assert_eq!(trace.loop_delays_us.len(), 50);
    let p99 = trace.p99_loop_delay_ms();
    eprintln!(
        "{}: n=50 owner p99={p99} ms",
        std::thread::current().name().unwrap_or("witness")
    );
    assert!(p99 <= 20.0, "D10: owner p99 {p99} ms");
}

// L1: W1, D1/O1 — neither receipt sync nor a blocked syscall owns the control loop.
#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn w1_owner_service_during_receipt_sync_and_wedged_create() {
    if run_in_child() {
        return;
    }
    let mut d = Driver::new(2);
    let (_guard, sync) = points::arm_writer_before_index_publish();
    d.h.backend().pause();
    let a = start_create(&mut d, Arc::default());
    timeout(WATCHDOG, sync.wait_arrived()).await.unwrap();
    syncs(&mut d, 10).await;
    sync.release();
    d.h.backend().reached(1).await;
    d.advance(30_000);
    syncs(&mut d, 20).await;
    sibling_lifecycle(&mut d).await;
    syncs(&mut d, 20).await;
    assert_eq!(d.h.observe().active_attempts, 1);
    d.h.backend().resume();
    let joined = d.exit().await;
    assert_eq!(joined.key(), &a);
    assert!(matches!(
        joined.outcome(),
        ExecutorOutcome::Succeeded { .. }
    ));
    d.attach_running_facts(&a);
    d.apply(joined);
    assert!(matches!(d.status("a"), Some(Status::Running { .. })));
    check_latency(&d);
}

// L1: D10 two-Sandbox probe — T14 pins all claims; only T20 releases standing claims.
#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn two_sandbox_wedge_keeps_claims_through_grace_and_releases_once() {
    let mut d = Driver::new(2);
    d.h.backend().pause();
    let a = start_create(&mut d, Arc::default());
    d.h.backend().reached(1).await;
    syncs(&mut d, 25).await;
    sibling_lifecycle(&mut d).await;
    d.advance(300_000);
    d.advance(15_000);
    syncs(&mut d, 25).await;
    assert!(matches!(d.status("a"), Some(Status::Unknown { .. })));
    assert_eq!(d.h.observe().active_attempts, 1);
    assert!(d.h.done_rx_mut().try_recv().is_err());
    // Contenders make custody observable without inspecting the kernel's pool counters.
    d.add(sandbox("c"));
    d.add(sandbox("next"));
    d.add(object(
        "purge",
        HostObjectKind::Storage,
        json!({"operation": "purge", "storageRef": "storage-a", "attachmentGeneration": 1}),
    ));
    d.add(collect("io", "a"));
    d.waiting("next", "slot:sandbox");
    d.waiting("purge", "vol:storage-a");
    d.waiting("io", "sandbox-io:a");
    for id in ["read1", "read2", "read3"] {
        d.add(object(
            id,
            HostObjectKind::Image,
            json!({"operation": "inspect", "imageDigest": DIGEST}),
        ));
    }
    d.waiting("read3", "exec:aggregate");
    d.h.backend().resume();
    let exit = d.exit().await;
    assert_eq!(exit.key(), &a);
    assert!(matches!(exit.outcome(), ExecutorOutcome::Unknown { .. }));
    d.apply(exit);
    let (io, _) = d.take("io");
    d.waiting("read3", "exec:aggregate");
    d.waiting("purge", "vol:storage-a");
    d.waiting("next", "slot:sandbox");
    // A duplicate exit cannot free the aggregate slot now used by the transfer.
    d.succeed(a);
    d.waiting("read3", "exec:aggregate");
    d.succeed(io.key);
    let (read, _) = d.take("read3");
    d.succeed(read.key);
    d.want("a", HostObjectWant::Absent);
    let (stop, _) = d.take("a");
    assert_eq!(stop.op, AttemptOp::StopObject);
    d.waiting("purge", "vol:storage-a");
    d.waiting("next", "slot:sandbox");
    d.finish(stop.key.clone(), stopped("a"));
    d.finish(stop.key, stopped("a"));
    assert!(matches!(d.status("a"), Some(Status::Absent { .. })));
    d.take("next");
    let (read, _) = d.take("read1");
    d.succeed(read.key);
    d.take("purge");
    d.add(sandbox("overflow"));
    d.waiting("overflow", "slot:sandbox");
    assert_eq!(d.h.observe().active_attempts, 0);
    assert!(d.h.done_rx_mut().try_recv().is_err());
    check_latency(&d);
}

fn intact(d: &Driver) {
    let facts =
        d.h.control()
            .sandbox_facts("s")
            .expect("Sandbox facts lost");
    assert_eq!(facts.native_id.as_deref(), Some("native-s"));
    assert_eq!(facts.storage.storage_ref, "storage-s");
    assert_eq!(facts.storage.attachment_generation, 1);
    assert!(facts.bridge_open);
    assert!(
        facts
            .standing_services
            .iter()
            .any(|s| s.service_id == "bridge-s")
    );
}

// L1: W2, D2/D3 — before first poll, during a call, and on late unwind after T14.
#[tokio::test]
async fn w2_panic_is_not_exit_and_cannot_lose_sandbox_custody() {
    for phase in ["before-poll", "in-call", "late"] {
        let mut d = Driver::new(1);
        d.resident("s");
        d.add(collect("old", "s"));
        let (grant, loans) = d.take("old");
        let key = grant.key.clone();
        let ctx = grant.ctx.clone();
        let barriers = d.h.barriers();
        d.h.pause(BarrierPoint::Issue);
        let reader = Arc::new(Stall::default());
        reader.pause();
        let blocked = reader.clone();
        let (tx, rx) = tokio::sync::oneshot::channel();
        registered(
            d.h.runtime()
                .spawn(grant, loans, move |_, _, handle| async move {
                    if phase != "before-poll" {
                        let ticket = handle
                            .register_child(ChildResource::Reader {
                                label: "blocked reader".into(),
                            })
                            .unwrap();
                        let task = tokio::task::spawn_blocking(move || blocked.enter());
                        assert!(tx.send((ticket, task)).is_ok());
                        barriers.checkpoint(BarrierPoint::Issue).await;
                    }
                    panic!("injected worker panic at {phase}");
                }),
        );
        // The current-thread runtime cannot poll the new worker before the first await.
        let child = if phase == "before-poll" {
            None
        } else {
            timeout(
                WATCHDOG,
                d.h.barriers().wait_reached(BarrierPoint::Issue, 1),
            )
            .await
            .unwrap();
            reader.reached(1).await;
            Some(timeout(WATCHDOG, rx).await.unwrap().unwrap())
        };
        if phase == "late" {
            d.advance(300_000);
            d.advance(15_000);
            assert!(matches!(d.status("old"), Some(Status::Unknown { .. })));
        } else {
            d.want("old", HostObjectWant::Absent);
        }
        assert!(ctx.check().is_err());
        d.add(collect("new", "s"));
        d.waiting("new", "sandbox-io:s");
        d.h.resume(BarrierPoint::Issue);
        let signal = timeout(WATCHDOG, d.h.reaper_rx_mut().recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(signal.key, key);
        intact(&d);
        assert!(
            d.h.done_rx_mut().try_recv().is_err(),
            "unwind was treated as join"
        );
        assert_eq!(d.h.observe().active_attempts, 1);
        d.h.runtime()
            .confirm_reaped_after_panic(&key, signal.ticket_id);
        if let Some((ticket, task)) = child {
            assert!(
                d.h.done_rx_mut().try_recv().is_err(),
                "reader still owns a claim"
            );
            reader.resume();
            timeout(WATCHDOG, task).await.unwrap().unwrap();
            let child_id = ticket.ticket_id();
            drop(ticket);
            let child_signal = timeout(WATCHDOG, d.h.reaper_rx_mut().recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(child_signal.ticket_id, Some(child_id));
            d.h.runtime()
                .confirm_reaped_after_panic(&key, Some(child_id));
        }
        let exit = d.exit().await;
        assert_eq!(exit.key(), &key);
        d.waiting("new", "sandbox-io:s");
        d.apply(exit);
        intact(&d);
        let (next, _) = d.take("new");
        d.succeed(next.key);
        assert!(matches!(d.status("new"), Some(Status::Succeeded { .. })));
        d.want("s", HostObjectWant::Absent);
        let (stop, _) = d.take("s");
        assert_eq!(
            stop.sandbox_facts.as_ref().unwrap().native_id.as_deref(),
            Some("native-s")
        );
        d.finish(stop.key, stopped("s"));
        assert!(matches!(d.status("s"), Some(Status::Absent { .. })));
        d.resident("replacement");
    }
}

// L1: W3, D4 — A's completion, release, and progress cannot act on B's grant or its target.
#[tokio::test]
async fn w3_serial_transfers_ignore_stale_attempt_evidence() {
    let mut d = Driver::new(1);
    d.add(sandbox("s"));
    let (create, _) = d.take("s");
    d.add(collect("a", "s"));
    d.waiting("a", "sandbox-io:s");
    d.attach_running_facts(&create.key);
    d.send();
    d.waiting("a", "sandbox-io:s");
    d.succeed(create.key);
    assert!(matches!(d.status("s"), Some(Status::Running { .. })));
    let (first, loans) = d.take("a");
    let a = first.key.clone();
    let barriers = d.h.barriers();
    d.h.pause(BarrierPoint::Exit);
    registered(
        d.h.runtime()
            .spawn(first, loans, move |_, _, _| async move {
                barriers.checkpoint(BarrierPoint::Exit).await;
                AttemptWorkResult::simple(success(), AttemptResidue::None)
            }),
    );
    timeout(WATCHDOG, d.h.barriers().wait_reached(BarrierPoint::Exit, 1))
        .await
        .unwrap();
    d.add(collect("b", "s"));
    d.waiting("b", "sandbox-io:s");
    d.h.resume(BarrierPoint::Exit);
    let exit = d.exit().await;
    assert_eq!(exit.key(), &a);
    d.apply(exit);
    let (second, _) = d.take("b");
    assert!(a.attempt_id.as_u64() < second.key.attempt_id.as_u64());
    let before = d.status("b");
    assert!(matches!(before, Some(Status::Attempting { .. })));
    d.add(collect("c", "s"));
    for stale in [a.clone(), AttemptKey::new("b", a.attempt_id)] {
        d.step(ControlEvent::AttemptProgress {
            key: stale.clone(),
            step: Some("stale".into()),
            progress: Some(json!(1)),
            facts: None,
        });
        let now = d.h.clock().now();
        let decision = d.h.control_mut().publish(
            stale.clone(),
            PublicationProposal::LatePhysicalEvidence {
                sandbox_id: "s".into(),
                native_id: Some("stale".into()),
                cleanup_facts: None,
                release_proof: Some(stop_proof("s")),
            },
            now,
        );
        assert!(matches!(decision, PublicationDecision::Revoked(_)));
        let mut duplicate = AttemptWorkResult::simple(success(), AttemptResidue::None);
        duplicate.returns.sandbox_id = Some("s".into());
        duplicate.returns.late_native_id = Some("stale".into());
        d.finish(stale, duplicate);
        assert_eq!(d.status("b"), before);
        d.waiting("c", "sandbox-io:s");
        assert!(second.ctx.is_live());
        intact(&d);
    }
    d.succeed(second.key);
    assert!(matches!(d.status("b"), Some(Status::Succeeded { .. })));
    d.take("c");
}

fn binding() -> StaticProviderBinding {
    StaticProviderBinding {
        metadata: json!({}),
        profile: Default::default(),
        provider_name: "fixture".into(),
        deployment: "deployment".into(),
        workspace: "workspace".into(),
        grant: "grant".into(),
        base_policy: Default::default(),
        expires_at_ms: None,
        comparison_values: vec![],
    }
}

// L1: W4, D7/D8 — a positive pre-queue check grants no authority at delivery.
#[test]
fn w4_withdrawal_and_deadline_revoke_queued_credential_publication() {
    for point in ["live", "withdrawn", "expired"] {
        let mut d = Driver::new(1);
        d.resident("s");
        d.add(import("import", "s"));
        let (grant, _) = d.take("import");
        let key = grant.key;
        d.h.control()
            .check_publication_gate(&key, d.h.clock().now())
            .unwrap();
        let material = SecretBuf::new(vec![1, 2, 3, 4]);
        let view = material.revocable_view();
        d.h.track_secret_wipe(key.clone(), material.wipe_observer());
        let pending = PublicationProposal::NewProviderMaterial {
            sandbox_id: "s".into(),
            binding: binding(),
            material: crate::exec_core::DeferredSecret::from_secret_for_test(material),
        };
        assert!(!d.h.observe().secret_wipes[0].1);
        match point {
            "withdrawn" => d.want("import", HostObjectWant::Absent),
            "expired" => d.h.clock().advance_ms(300_000), // No intervening Tick.
            _ => {}
        }
        let now = d.h.clock().now();
        let decision = d.h.control_mut().publish(key.clone(), pending, now);
        if point == "live" {
            assert_eq!(decision, PublicationDecision::Accepted);
            assert_eq!(d.h.control().provider_material_count("s"), 1);
            continue;
        }
        assert!(matches!(decision, PublicationDecision::Revoked(_)));
        assert!(!d.h.observe().secret_wipes[0].1);
        assert!(view.byte_len().is_err());
        crate::boundary_tests::host_acceptance_a_tests::finish_provider_cleanup(d.h.control_mut());
        assert!(d.h.observe().secret_wipes[0].1);
        assert!(view.byte_len().is_err());
        assert_eq!(d.h.control().provider_material_count("s"), 0);
        d.finish(key, failed("revoked".into(), FailureResidue::None));
        d.add(collect("after", "s"));
        let (after, _) = d.take("after");
        assert!(after.ctx.is_live());
        let target = after.spec["sandboxId"].as_str().unwrap();
        assert!(
            d.h.control()
                .sandbox_facts(target)
                .unwrap()
                .static_provider_names
                .is_empty()
        );
        assert_eq!(d.h.control().provider_material_count(target), 0);
        if let Some(snapshot) = after.sandbox_facts {
            assert!(snapshot.static_provider_names.is_empty());
        }
        d.succeed(after.key);
        assert!(matches!(d.status("after"), Some(Status::Succeeded { .. })));
    }
}

// L1: W5, D5/T24 — an admission budget can expire without any worker ever starting.
#[test]
fn w5_queued_build_fails_before_the_image_slot_frees() {
    let mut d = Driver::new(1);
    d.add(object(
        "busy",
        HostObjectKind::Image,
        json!({"operation": "acquire", "imageReference": "example.invalid/busy"}),
    ));
    let (busy, _) = d.take("busy");
    d.add(object("build", HostObjectKind::Image, json!({
        "operation": "build", "contextRef": "empty", "contextDigest": DIGEST, "dockerfileDigest": DIGEST,
        "dockerfileByteLength": 16, "arguments": {}, "argumentsDigest": DIGEST, "egress": [],
        "layerLimit": 16, "outputLimitBytes": 1024, "timeLimitSeconds": 1
    })));
    d.advance(999);
    d.waiting("build", "exec:image");
    d.advance(1);
    let at_deadline = d.status("build");
    d.h.clock().advance_ms(500);
    d.succeed(busy.key);
    assert!(d.work.is_empty(), "a freed slot promoted an expired build");
    assert!(
        matches!(&at_deadline, Some(Status::Failed { cause, residue: FailureResidue::None, .. })
        if cause == "deadline_exceeded_before_start"),
        "T24 at 1 s: {at_deadline:?}"
    );
    assert_eq!(d.status("build"), at_deadline);
}

// L2: W5, D5 — exercise a blocked inner stream with both the client clock and the owner clock advancing.
#[tokio::test(start_paused = true)]
async fn w5_collect_stream_uses_only_the_remaining_owner_budget() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    for long in [true, false] {
        let mut d = Driver::new(1);
        d.resident("s");
        d.add(collect("prior", "s"));
        let (prior, _) = d.take("prior");
        d.desired.objects.push(collect("stream", "s"));
        let event = d.exchange(BTreeMap::from([("stream".into(), 200_000)]));
        d.step(event);
        d.waiting("stream", "sandbox-io:s");
        if !long {
            d.h.clock().advance_ms(199_800);
        }
        d.succeed(prior.key);
        let (stream, _) = d.take("stream");
        let (mut writer, mut reader) = tokio::io::duplex(8);
        writer.write_all(b"a").await.unwrap();
        let read = stream.ctx.run_cancellable(async move {
            let mut bytes = [0; 2];
            reader.read_exact(&mut bytes).await.unwrap();
            bytes
        });
        tokio::pin!(read);
        let mut elapsed = 0;
        for ms in if long { [120_001, 29_999] } else { [199, 51] } {
            tokio::select! {
                biased;
                result = &mut read => panic!("premature completion at {elapsed} ms: {result:?}"),
                () = tokio::task::yield_now() => {}
            }
            d.h.clock().advance_ms(ms);
            tokio::time::advance(Duration::from_millis(ms)).await;
            elapsed += ms;
        }
        if long {
            writer.write_all(b"b").await.unwrap();
            assert_eq!(timeout(WATCHDOG, read).await.unwrap().unwrap(), *b"ab");
            d.succeed(stream.key);
            assert!(matches!(d.status("stream"), Some(Status::Succeeded { .. })));
        } else {
            tokio::select! {
                biased;
                result = &mut read => assert_eq!(result, Err(ExecAbortReason::DeadlineExceeded)),
                () = tokio::task::yield_now() => panic!("inner read still pending at {elapsed} ms")
            }
        }
    }
}

// L3: W6, D6/T17b — a refused transfer has no effect, no receipt, and no uncertain residue.
#[tokio::test]
async fn w6_invalid_intent_and_empty_material_reach_absent() {
    for id in ["invalid", "empty"] {
        let mut d = Driver::new(1);
        d.resident("s");
        d.add(import(id, "s"));
        let (grant, _) = d.take(id);
        let mut intent = grant.spec;
        let material = if id == "invalid" {
            intent["attachmentGeneration"] = json!(0);
            SecretBuf::new(vec![1, 2, 3, 4])
        } else {
            SecretBuf::new(vec![])
        };
        let result = GuardedMutation::guarded_without_receipt::<_, (), _, _, _, _>(
            &grant.ctx,
            |_| async {
                match parse_transfer_spec(&intent) {
                    Err(cause) => ValidateDecision::Refused {
                        cause: cause.into(),
                    },
                    Ok(_) if material.is_empty() => ValidateDecision::Refused {
                        cause: "empty material".into(),
                    },
                    Ok(parsed) => ValidateDecision::Proceed(parsed),
                }
            },
            |_, _| async { panic!("issued a refused transfer") },
        )
        .await;
        let DispositionKind::NoIssue { cause, residue, .. } = result.into_kind() else {
            panic!("refusal was not a no-issue failure")
        };
        d.finish(grant.key, failed(cause, residue));
        assert!(matches!(
            d.status(id),
            Some(Status::Failed {
                residue: FailureResidue::None,
                ..
            })
        ));
        d.want(id, HostObjectWant::Absent);
        assert!(matches!(d.status(id), Some(Status::Absent { .. })));
        assert!(d.h.observe().receipts.is_empty());
        assert!(d.work.is_empty());
    }
}

// L3: W6, Delta 1 D6/D10 — cancellation before admission, inside the first sync, and after issue.
#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn w6_admission_boundary_and_dispatch_uncertainty_use_the_original_key() {
    if run_in_child() {
        return;
    }
    for point in ["before", "sync", "admitted", "issued"] {
        let mut d = Driver::new(1);
        let validation = Arc::new(Stall::default());
        let writer = match point {
            "before" => {
                validation.pause();
                None
            }
            "sync" => Some(points::arm_writer_before_index_publish()),
            "admitted" => Some(points::arm_writer_index_before_driver_copy()),
            _ => {
                d.h.backend().pause();
                None
            }
        };
        let key = start_create(&mut d, validation.clone());
        if let Some((_, pause)) = &writer {
            timeout(WATCHDOG, pause.wait_arrived()).await.unwrap();
        } else if point == "before" {
            validation.reached(1).await;
        } else {
            d.h.backend().reached(1).await;
        }
        let original = receipt_key("a");
        let store = &d.h.receipt_io().store;
        let at_cancel = GuardedMutation::readback(store, &original);
        match point {
            "before" => assert_eq!(at_cancel.unwrap(), ReadbackEvidence::Absent),
            "sync" => {
                // U8/U9. The disk commit is ahead of the published receipt index.
                assert!(points::observe_writer_commit_version(store) > store.snapshot().version());
                let ReceiptKey::Create { request_id, .. } = &original else {
                    unreachable!()
                };
                assert_eq!(store.lookup_receipt(request_id).0, "unknown");
                assert!(at_cancel.is_err(), "unconfirmed readback: {at_cancel:?}");
            }
            _ => assert_eq!(at_cancel.unwrap(), ReadbackEvidence::PendingAdmitted),
        }
        // T12 cancellation; hold the post-dispatch syscall past grace so the owner must publish Unknown.
        d.advance(300_000);
        if point == "issued" {
            d.advance(15_000);
            assert!(matches!(d.status("a"), Some(Status::Unknown { .. })));
        }
        validation.resume();
        if let Some((_, pause)) = &writer {
            pause.release();
        }
        d.h.backend().resume();
        let exit = d.exit().await;
        assert_eq!(&key, exit.key());
        d.apply(exit);
        let trace = d.h.observe();
        let evidence = GuardedMutation::readback(&d.h.receipt_io().store, &original).unwrap();
        assert_eq!(
            d.h.backend().state.lock().unwrap().1,
            usize::from(point == "issued")
        );
        if point == "issued" {
            assert_eq!(evidence, ReadbackEvidence::PendingAdmitted);
            assert!(matches!(d.status("a"), Some(Status::Unknown { .. })));
        } else {
            assert!(matches!(
                d.status("a"),
                Some(Status::Failed {
                    residue: FailureResidue::None,
                    ..
                })
            ));
            if point == "before" {
                assert_eq!(evidence, ReadbackEvidence::Absent);
                assert!(trace.receipts.is_empty());
                continue;
            }
            assert!(matches!(
                evidence,
                ReadbackEvidence::Settled(SettledReceiptEvidence::Create(
                    CreateOutcome::EffectFailed {
                        storage_evidence: StorageEvidence::NotTouched,
                        ..
                    }
                ))
            ));
        }
        assert_eq!(
            trace.receipts,
            vec![ReceiptTraceEntry {
                key: original,
                state: evidence
            }]
        );
    }
}

// L3: W7, D3/D8 — withdrawal must not need a free execution lane to wipe or remove staging.
#[tokio::test(flavor = "multi_thread", worker_threads = 5)]
async fn w7_saturated_execution_cannot_delay_wipe_or_publish_absence_before_cleanup() {
    let mut d = Driver::new(2);
    d.resident("s");
    d.h.backend().pause();
    // A Sandbox has a standing slot cap below exec: aggregate. Fill the remaining lanes with its backend storage reads.
    for obj in [
        sandbox("peer"),
        object(
            "read-s",
            HostObjectKind::Storage,
            json!({"operation": "inspect", "storageRef": "storage-s", "attachmentGeneration": 1}),
        ),
        object(
            "read-peer",
            HostObjectKind::Storage,
            json!({"operation": "inspect", "storageRef": "storage-peer", "attachmentGeneration": 1}),
        ),
    ] {
        let id = obj.id.clone();
        d.add(obj);
        let (grant, loans) = d.take(&id);
        let backend = d.h.backend().clone();
        registered(
            d.h.runtime()
                .spawn(grant, loans, move |g, _, _| async move {
                    let result = backend.execute_attempt(&g, &g.ctx).unwrap();
                    AttemptWorkResult::simple(
                        ExecutorOutcome::Succeeded { result },
                        AttemptResidue::None,
                    )
                }),
        );
    }
    d.h.backend().reached(3).await;
    d.add(import("withdraw", "s"));
    let (grant, loans) = d.take("withdraw");
    let key = grant.key.clone();
    let secret = SecretBuf::new_scoped(vec![1, 2, 3, 4], grant.material_scope.clone());
    d.h.track_secret_wipe(key.clone(), secret.wipe_observer());
    let view = secret.revocable_view();
    let stage = StagedTempDir::create(&std::env::temp_dir(), "recut-w7").unwrap();
    let path = stage.path().to_owned();
    stage.stage_file("payload", b"non-secret").unwrap();
    let barriers = d.h.barriers();
    d.h.pause(BarrierPoint::Exit);
    registered(
        d.h.runtime()
            .spawn(grant, loans, move |g, _, handle| async move {
                g.ctx.wait_until_aborted().await;
                barriers.checkpoint(BarrierPoint::Exit).await;
                drop(secret);
                let watcher = handle.cleanup(stage).expect("cleanup was refused");
                drop(watcher);
                failed("withdrawn".into(), FailureResidue::None)
            }),
    );
    let before = d.h.observe();
    assert_eq!(before.active_attempts, 4);
    assert!(!before.secret_wipes[0].1);
    d.desired
        .objects
        .iter_mut()
        .find(|o| o.id == "withdraw")
        .unwrap()
        .want = HostObjectWant::Absent;
    let event = d.exchange(BTreeMap::new());
    let start = Instant::now();
    d.step(event);
    let revoked = view.is_revoked() && view.byte_len().is_err();
    let wipe_time = start.elapsed();
    timeout(WATCHDOG, d.h.barriers().wait_reached(BarrierPoint::Exit, 1))
        .await
        .unwrap();
    assert!(path.join("payload").is_file());
    assert!(matches!(
        d.status("withdraw"),
        Some(Status::Releasing { .. })
    ));
    assert!(d.h.done_rx_mut().try_recv().is_err());
    d.h.resume(BarrierPoint::Exit);
    let exit = d.exit().await;
    assert_eq!(exit.key(), &key);
    assert!(
        !path.try_exists().unwrap(),
        "AttemptExited preceded staging removal"
    );
    d.apply(exit);
    assert!(matches!(d.status("withdraw"), Some(Status::Absent { .. })));
    let cleanup_time = start.elapsed();
    d.h.backend().resume();
    for _ in 0..3 {
        d.exit().await;
    }
    assert!(revoked && view.is_scrubbed() && d.h.observe().secret_wipes[0].1);
    assert!(
        wipe_time < Duration::from_millis(1),
        "withdrawal to revoke: {wipe_time:?}"
    );
    assert!(cleanup_time < WATCHDOG, "cleanup took {cleanup_time:?}");
}

// L1: W8, O2/F129 — invalidate on uncertain seed cleanup; only an already proved Stop can report.
#[tokio::test]
async fn w8_epoch_failure_suppresses_unproved_stop_but_preserves_prior_proof() {
    for outcome in [
        ExecutorOutcome::Unknown {
            what: "unproved".into(),
            inspection: "required".into(),
            detail: None,
        },
        ExecutorOutcome::Failed {
            cause: "unproved".into(),
            residue: FailureResidue::Unknown,
            detail: None,
        },
    ] {
        // Keep a slot free so only the Epoch fence can refuse the next Sandbox.
        let mut d = Driver::new(4);
        d.resident("one");
        d.resident("two");
        d.want("one", HostObjectWant::Absent);
        d.want("two", HostObjectWant::Absent);
        let (one, _) = d.take("one");
        let (two, _) = d.take("two");
        assert_eq!(
            (one.op, two.op),
            (AttemptOp::StopObject, AttemptOp::StopObject)
        );
        let proved = stopped("two");
        assert!(matches!(d.status("one"), Some(Status::Releasing { .. })));
        d.add(sandbox("seed"));
        let (seed, _) = d.take("seed");
        let fault = GuardedMutation::guarded_with_receipt::<(), (), _, _, _, _>(
            &seed.ctx,
            &d.h.receipt_io().store,
            receipt_key("seed"),
            |_| async { ValidateDecision::Proceed(()) },
            |_, _| async {
                IssueResult::EpochFault {
                    reason: "unproved volume seed helper cleanup".into(),
                }
            },
        )
        .await;
        let DispositionKind::EpochFault { reason } = fault.into_kind() else {
            panic!("uncertain cleanup did not fence the Epoch")
        };
        let _ = d.h.control_mut().close_epoch(reason);
        assert!(matches!(
            d.h.control().epoch_health(),
            EpochHealth::Invalidated { .. }
        ));
        for ctx in [&one.ctx, &two.ctx, &seed.ctx] {
            assert_eq!(ctx.check(), Err(ExecAbortReason::EpochFailed));
        }
        d.add(sandbox("new"));
        assert!(d.work.is_empty(), "invalidated Epoch started new work");
        d.finish(
            one.key,
            AttemptWorkResult::simple(outcome, AttemptResidue::Unknown),
        );
        d.exchange_requested = false;
        d.finish(two.key, proved);
        assert!(
            d.exchange_requested,
            "no submission for the established proof"
        );
        let submitted = d.status("two");
        assert!(matches!(submitted, Some(Status::Absent { proof, .. }) if proof == absence("two")));
        let unproved = d.status("one");
        assert!(
            matches!(unproved, None | Some(Status::Releasing { .. })),
            "unproved Stop result escaped after Epoch failure: {unproved:?}"
        );
        assert!(d.work.is_empty());
    }
}

#[path = "host_fix_witness_tests.rs"]
mod host_fix_witness_tests;
