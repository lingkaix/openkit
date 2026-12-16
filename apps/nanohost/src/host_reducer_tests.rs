//! Pure reducer unit tests. I/O scenarios remain in release_recut_tests.
use super::{ExactStopProof, ExecutorOutcome, HostKernel, KernelAction, KernelEvent};
use crate::contract::{
    FailureResidue, HostDesiredObject, HostDesiredSet, HostObjectAbsenceProof, HostObjectKind,
    HostObjectWant::{self, Absent, Forget, Run},
    HostSessionRef, OBJECT_SCHEMA_VERSION, canonical_json_string,
};
use serde_json::{Value, json};
const EPOCH: &str = "hepoch_019af584-0000-7abc-8123-456789abcdef";
const ORIGINAL: &str = "sbxi_00000000-0000-7000-8000-000000000001";
const OTHER: &str = "sbxi_00000000-0000-7000-8000-000000000002";

// Reducer inputs use a fixed layout digest and require no volume store.
fn sandbox(id: &str, want: HostObjectWant) -> HostDesiredObject {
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
                "layoutDigest": format!("sha256:{}", "c".repeat(64)),
                "scopeDigest": format!("sha256:{}", "b".repeat(64)),
                "storageRef": if first { "storage-one" } else { "storage-two" },
                "targets": [{"target": "/workspace", "volumeRef": if first { "storage-one-volume" } else { "storage-two-volume" }}]
            }
        }),
    }
}

fn transfer(id: &str, sandbox_id: &str) -> HostDesiredObject {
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


fn connected() -> HostKernel {
    let mut kernel = HostKernel::new(1, 0);
    kernel.decide(
        KernelEvent::SessionConnected {
            physical_epoch: EPOCH.into(),
            connection_generation: 1,
            receipt_store_id: "ab".repeat(32),
        },
        0,
    );
    kernel.note_exchange_sent(0);
    kernel
}

fn work(kernel: &mut HostKernel, event: KernelEvent, at: u64) -> Vec<KernelAction> {
    let mut actions = kernel.decide(event, at);
    actions.retain(|a| !matches!(a, KernelAction::SendExchange));
    actions
}

fn sync(kernel: &mut HostKernel, at: u64, objects: Vec<HostDesiredObject>) -> Vec<KernelAction> {
    let desired = HostDesiredSet {
        schema_version: OBJECT_SCHEMA_VERSION,
        session: HostSessionRef {
            physical_epoch: EPOCH.into(),
            connection_generation: 1,
        },
        revision: kernel.applied_revision() + 1,
        objects,
    };
    let canonical_bytes = canonical_json_string(&serde_json::to_value(&desired).unwrap());
    work(
        kernel,
        KernelEvent::DesiredReceived {
            desired,
            canonical_bytes,
        },
        at,
    )
}

fn status(kernel: &mut HostKernel, at: u64, id: &str) -> Value {
    let report = kernel.snapshot_inventory(at).unwrap();
    report
        .objects
        .into_iter()
        .map(|o| serde_json::to_value(o).unwrap())
        .find(|o| o["id"] == id)
        .unwrap_or(Value::Null)
}

fn starts(actions: &[KernelAction]) -> Vec<&str> {
    actions
        .iter()
        .filter_map(|action| match action {
            KernelAction::StartObject { id, .. } => Some(id.as_str()),
            _ => None,
        })
        .collect()
}

fn dispatched(actions: &[KernelAction], id: &str) -> u64 {
    actions
        .iter()
        .find_map(|action| match action {
            KernelAction::StartObject {
                id: key, attempt, ..
            } if key == id => Some(*attempt),
            _ => None,
        })
        .expect("expected an admitted start")
}

fn finished(id: &str, attempt: u64, outcome: ExecutorOutcome) -> KernelEvent {
    KernelEvent::ExecutorFinished {
        id: id.into(),
        attempt,
        outcome,
    }
}

fn failure(residue: FailureResidue) -> ExecutorOutcome {
    ExecutorOutcome::Failed {
        cause: "effect_failed".into(),
        residue,
        detail: None,
    }
}

fn proof(attempt: u64) -> KernelEvent {
    finished(
        ORIGINAL,
        attempt,
        ExecutorOutcome::Absent {
            proof: ExactStopProof::for_kernel_test(HostObjectAbsenceProof::ExactStop {
                incarnation_id: ORIGINAL.into(),
                sandbox_id: ORIGINAL.into(),
                origin_physical_epoch: EPOCH.into(),
                observing_physical_epoch: EPOCH.into(),
                writer_observation: json!({
                    "state": "detached",
                    "storageRef": "storage-one",
                    "scopeDigest": format!("sha256:{}", "b".repeat(64)),
                    "attachmentGeneration": 1,
                }),
                resource_summary: None,
            }),
        },
    )
}

fn running() -> HostKernel {
    let mut kernel = connected();
    let attempt = dispatched(
        &sync(&mut kernel, 0, vec![sandbox(ORIGINAL, Run)]),
        ORIGINAL,
    );
    let actions = work(
        &mut kernel,
        KernelEvent::ExecutorRunning {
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
fn review_until(kernel: &mut HostKernel, from: u64, until: u64) {
    for at in (from + 5_000..until).step_by(5_000) {
        assert!(
            work(kernel, KernelEvent::Tick, at).is_empty(),
            "early work at {at}"
        );
    }
}

fn stop_attempt(actions: &[KernelAction], deadline: u64) -> u64 {
    match actions {
        [
            KernelAction::StopObject {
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

fn cancel() -> KernelAction {
    KernelAction::CancelAttempt {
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

fn pre_contact(withdraw_first: bool) {
    let mut kernel = connected();
    let initial = sync(&mut kernel, 0, contenders(Run));
    assert_eq!(starts(&initial), [ORIGINAL]);
    let create = dispatched(&initial, ORIGINAL);
    let withdrawn_at = if withdraw_first { 49 } else { 100 };
    if withdraw_first {
        assert_eq!(
            sync(&mut kernel, withdrawn_at, contenders(Absent)),
            [cancel()]
        );
    }
    let mut actions = work(
        &mut kernel,
        finished(ORIGINAL, create, failure(FailureResidue::None)),
        50,
    );
    let at = if withdraw_first {
        50
    } else {
        assert_eq!(status(&mut kernel, 50, ORIGINAL)["phase"], "failed");
        actions.extend(sync(&mut kernel, withdrawn_at, contenders(Absent)));
        withdrawn_at
    };
    let forget = sync(&mut kernel, at + 1, contenders(Forget));
    let retained = status(&mut kernel, at + 1, ORIGINAL);
    assert_eq!(
        (
            actions
                .iter()
                .filter(|a| matches!(a, KernelAction::StopObject { .. }))
                .count(),
            starts(&actions),
            forget.is_empty(),
            retained["phase"].as_str()
        ),
        (1, Vec::new(), true, Some("releasing")),
        "T17/T19: residue None is not Stop proof; no reuse or retirement before T20"
    );
    let stop = stop_attempt(&actions, withdrawn_at + 120_000);
    assert_eq!(
        status(&mut kernel, at + 1, OTHER)["waitsFor"],
        json!(["slot:sandbox"])
    );
    assert_eq!(
        status(&mut kernel, at + 1, "purge")["waitsFor"],
        json!(["vol:storage-one"])
    );

    let released = work(&mut kernel, proof(stop), at + 50);
    let mut admitted = starts(&released);
    admitted.sort_unstable();
    assert_eq!(admitted, ["purge", OTHER]);
    assert!(status(&mut kernel, at + 50, ORIGINAL).is_null());
    assert_eq!(released.len(), 3);
    assert!(
        released
            .iter()
            .any(|a| matches!(a, KernelAction::RetireSandboxReceipts { id, .. } if id == ORIGINAL))
    );
}

#[test]
fn as04_failed_create_then_withdraw_requires_stop_before_reuse_or_forget() {
    pre_contact(false);
}

#[test]
fn as05_withdraw_then_failed_create_requires_stop_before_reuse_or_forget() {
    pre_contact(true);
}

fn saturated() -> (HostKernel, KernelEvent) {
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
fn unjoined_stop(kernel: &mut HostKernel, at: u64) {
    let actions = work(kernel, KernelEvent::Tick, at);
    assert!(actions.is_empty(), "T23: {actions:?}");
    let report = status(kernel, at, ORIGINAL);
    assert_eq!(report["phase"], "releasing");
    assert_eq!(report["step"], "cancel_unjoined");
}

fn releasing_after_grace(kernel: &mut HostKernel) {
    let report = status(kernel, 125_000, ORIGINAL);
    assert_eq!(report["phase"], "releasing");
    assert_eq!(report["deadlineMs"], 136_000);
    assert!(work(kernel, KernelEvent::Tick, 125_000).is_empty());
    review_until(kernel, 125_000, 135_999);
    assert!(work(kernel, KernelEvent::Tick, 135_999).is_empty());
    unjoined_stop(kernel, 136_000);
}

#[test]
fn as10_expired_queued_stop_cannot_launch_when_capacity_returns() {
    let (mut kernel, free) = saturated();
    assert!(work(&mut kernel, KernelEvent::Tick, 120_999).is_empty());
    // T22 may signal cancellation even though the queued Stop has no executor.
    let deadline = work(&mut kernel, KernelEvent::Tick, 121_000);
    assert!(
        deadline.is_empty() || deadline == [cancel()],
        "T22 queued: no launch or generation end before grace: {deadline:?}"
    );
    assert!(work(&mut kernel, KernelEvent::Tick, 121_001).is_empty());
    assert!(work(&mut kernel, free, 125_000).is_empty());

    releasing_after_grace(&mut kernel);
}

#[test]
fn as11_promoted_stop_cancels_at_original_deadline_then_gets_grace() {
    let (mut kernel, free) = saturated();
    stop_attempt(&work(&mut kernel, free, 120_000), 121_000);
    assert!(work(&mut kernel, KernelEvent::Tick, 120_999).is_empty());
    assert_eq!(
        work(&mut kernel, KernelEvent::Tick, 121_000),
        [cancel()],
        "T22 running: cancel before generation end"
    );
    assert!(work(&mut kernel, KernelEvent::Tick, 121_001).is_empty());
    releasing_after_grace(&mut kernel);
}

fn after_join() -> (HostKernel, u64, u64) {
    let mut kernel = connected();
    let create = dispatched(
        &sync(&mut kernel, 0, vec![sandbox(ORIGINAL, Run)]),
        ORIGINAL,
    );
    let withdrawn_at = 100;
    assert_eq!(
        sync(&mut kernel, withdrawn_at, vec![sandbox(ORIGINAL, Absent)]),
        [cancel()]
    );
    let joined = finished(ORIGINAL, create, failure(FailureResidue::Present));
    let stop = stop_attempt(&work(&mut kernel, joined, 120), withdrawn_at + 120_000);
    (kernel, create, stop)
}

#[test]
fn as16_late_create_cannot_finish_the_stop() {
    let (mut kernel, create, stop) = after_join();
    let before = status(&mut kernel, 120, ORIGINAL);
    assert_eq!(before["phase"], "releasing");
    let progress = KernelEvent::ExecutorProgress {
        id: ORIGINAL.into(),
        attempt: create,
        step: Some("creating".into()),
        progress: None,
        facts: None,
    };
    assert!(work(&mut kernel, progress, 130).is_empty());
    let duplicate = finished(ORIGINAL, create, failure(FailureResidue::Present));
    assert!(work(&mut kernel, duplicate, 130).is_empty());
    assert_eq!(
        status(&mut kernel, 130, ORIGINAL),
        before,
        "AS16: stale Create changed the active Stop"
    );
    assert!(work(&mut kernel, proof(stop), 140).is_empty());
    assert_eq!(
        status(&mut kernel, 140, ORIGINAL)["proof"]["kind"],
        "exact_stop"
    );
}

#[test]
fn as16_failed_stop_is_unknown_and_keeps_claims() {
    let (mut kernel, _, stop) = after_join();
    let refused = finished(ORIGINAL, stop, failure(FailureResidue::Unknown));
    assert!(work(&mut kernel, refused, 130).is_empty());
    assert_eq!(
        status(&mut kernel, 130, ORIGINAL)["phase"],
        "unknown",
        "T21: a Stop failure cannot be a Create failure"
    );
    assert!(sync(&mut kernel, 131, contenders(Forget)).is_empty());
    assert_eq!(status(&mut kernel, 131, ORIGINAL)["phase"], "unknown");
    assert_eq!(status(&mut kernel, 131, OTHER)["phase"], "queued");
    assert_eq!(status(&mut kernel, 131, "purge")["phase"], "queued");
}

#[test]
fn as18_omission_revokes_a_queued_start_even_after_reappearance() {
    let mut kernel = connected();
    let both = || vec![transfer("first", ORIGINAL), transfer("queued", ORIGINAL)];
    let launched = sync(&mut kernel, 0, both());
    assert_eq!(starts(&launched), ["first"]);
    let attempt = dispatched(&launched, "first");
    assert_eq!(status(&mut kernel, 0, "queued")["phase"], "queued");
    assert!(sync(&mut kernel, 1, vec![]).is_empty());
    let done = finished(
        "first",
        attempt,
        ExecutorOutcome::Succeeded { result: json!({}) },
    );
    assert!(work(&mut kernel, done, 2).is_empty());
    let mut next = both();
    // A fresh ID on that same Sandbox must be eligible.
    next.push(transfer("fresh", ORIGINAL));
    let actions = sync(&mut kernel, 3, next);
    assert_eq!(
        starts(&actions),
        ["fresh"],
        "T06: omission permanently revoked queued"
    );
}

#[test]
fn review_r3_a3_capacity_return_after_deadline_cannot_launch_a_queued_stop() {
    let (mut kernel, free) = saturated();
    assert!(work(&mut kernel, KernelEvent::Tick, 120_999).is_empty());
    // A completion can be drained before the next owner Tick. The absolute
    // Stop deadline (121000) already passed, even on this scheduling edge.
    let actions = work(&mut kernel, free, 121_001);
    assert!(
        actions.is_empty() || actions == [cancel()],
        "T22: capacity returned after Stop expiry: {actions:?}"
    );
    // The capacity event must not launch late work before this Tick.
    let tick = work(&mut kernel, KernelEvent::Tick, 121_001);
    assert!(tick.is_empty() || (actions.is_empty() && tick == [cancel()]));
    let report = status(&mut kernel, 121_001, ORIGINAL);
    assert_eq!(report["phase"], "releasing");
    let grace = report["deadlineMs"].as_u64().unwrap();
    assert!((136_000..=136_001).contains(&grace), "{report}");
    review_until(&mut kernel, 121_001, grace);
    assert!(work(&mut kernel, KernelEvent::Tick, grace - 1).is_empty());
    unjoined_stop(&mut kernel, grace);
}

#[test]
fn review_r3_a5_old_create_unknown_is_not_health_loss_on_a_reused_id() {
    let mut kernel = connected();
    let launch = sync(&mut kernel, 0, vec![sandbox(ORIGINAL, Run)]);
    let old = dispatched(&launch, ORIGINAL);
    let running = |attempt| KernelEvent::ExecutorRunning {
        id: ORIGINAL.into(),
        attempt,
        facts: json!({}),
    };
    assert!(work(&mut kernel, running(old), 1).is_empty());
    assert_eq!(status(&mut kernel, 1, ORIGINAL)["phase"], "running");
    let release = sync(&mut kernel, 2, vec![sandbox(ORIGINAL, Absent)]);
    let stop = stop_attempt(&release, 120_002);
    assert!(stop > old);
    assert!(work(&mut kernel, proof(stop), 3).is_empty());
    assert_eq!(status(&mut kernel, 3, ORIGINAL)["phase"], "absent");
    let retired = sync(&mut kernel, 4, vec![sandbox(ORIGINAL, Forget)]);
    assert!(
        matches!(retired.as_slice(), [KernelAction::RetireSandboxReceipts { id, .. }] if id == ORIGINAL)
    );
    assert!(status(&mut kernel, 4, ORIGINAL).is_null());

    let again = sync(&mut kernel, 5, vec![sandbox(ORIGINAL, Run)]);
    let current = dispatched(&again, ORIGINAL);
    assert!(current > stop);
    assert!(work(&mut kernel, running(current), 6).is_empty());
    let before = status(&mut kernel, 6, ORIGINAL);
    assert_eq!(before["phase"], "running");
    let stale = finished(
        ORIGINAL,
        old,
        ExecutorOutcome::Unknown {
            what: "earlier Create".into(),
            inspection: "old execution".into(),
            detail: None,
        },
    );
    assert!(work(&mut kernel, stale, 7).is_empty());
    assert_eq!(
        status(&mut kernel, 7, ORIGINAL),
        before,
        "T16: stale Create replaced current health"
    );
}

mod effects {
    use super::*;
    #[cfg(target_os = "linux")]
    const STOP_AT: u64 = 100;
    const DEADLINE: u64 = STOP_AT + 120_000;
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

    #[test]
    fn oq_02_completion_during_transfer_withdrawal_is_absent() {
        let mut kernel = connected();
        let mut object = transfer("xf", ORIGINAL);
        let exec = dispatched(&sync(&mut kernel, 0, vec![object.clone()]), "xf");
        object.want = Absent;
        let actions = sync(&mut kernel, 1, vec![object]);
        assert!(
            matches!(actions.as_slice(), [KernelAction::CancelAttempt { id, .. }] if id == "xf")
        );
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
}
