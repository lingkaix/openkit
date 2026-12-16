//! Host fix delta A. Internal regression tests at the production control/runtime seams.
//! Install as a sibling of host_acceptance_a_tests in the nanohost binary test crate.
use crate::SessionControlLoop;
use crate::boundary_tests::create_receipt_witness_tests::{
    admit, collection_facts, desired, open_session, resident,
};
use crate::boundary_tests::release_recut_tests::{sandbox, transfer};
use crate::boundary_tests::session_test_peer::FixtureRoot;
use crate::contract::{
    HostDesiredObject, HostDesiredSet,
    HostObjectWant::{Absent, Forget, Run},
    HostSessionRef, OBJECT_SCHEMA_VERSION, canonical_json_string,
};
use crate::epoch_runtime::EpochCoordinator;
use crate::epoch_runtime::OpenSandboxBridge;
use crate::exec_core::Clock;
use crate::exec_core::ExecutorOutcome;
use crate::exec_core::{
    AttemptGrant, AttemptOp, AttemptResidue, AttemptReturns, ControlAction, ControlEvent,
    PublicationDecision, PublicationProposal,
};
use crate::exec_core::{AttemptWorkResult, SpawnOutcome};
use serde_json::{Value, json};
use std::os::unix::fs::PermissionsExt;
use std::time::Duration;

const ID: &str = EpochCoordinator::COLLECTION_FIXTURE_ID;
const OTHER: &str = "sbxi_00000000-0000-7000-8000-000000000002";
const EPOCH: &str = "hepoch_019af584-0000-7abc-8123-456789abcdef";
const PRIOR: &str = "hepoch_019af583-ffff-7abc-8123-456789abcdef";

fn setup(tag: &str) -> (FixtureRoot, EpochCoordinator, SessionControlLoop) {
    let path = std::env::temp_dir().join(format!("delta-a-{}-{tag}", std::process::id()));
    std::fs::create_dir(&path).unwrap();
    let root = FixtureRoot(path);
    let (mut host, _) = EpochCoordinator::collection_fixture(&root.0);
    host.fixture_invalidation_reports(&root.0);
    let session = open_session(&root.0, &root.0.join("receipts"), &host);
    (root, host, session)
}

fn send(
    s: &mut SessionControlLoop,
    generation: u64,
    revision: u64,
    objects: Vec<HostDesiredObject>,
) -> Vec<ControlAction> {
    let desired = HostDesiredSet {
        schema_version: OBJECT_SCHEMA_VERSION,
        session: HostSessionRef {
            physical_epoch: EPOCH.into(),
            connection_generation: generation,
        },
        revision,
        objects,
    };
    let canonical_bytes = canonical_json_string(&json!(desired));
    s.control.step(
        ControlEvent::DesiredReceived {
            desired,
            canonical_bytes,
            core_remaining_ms: Default::default(),
        },
        s.clock.now(),
    )
}

fn status(s: &mut SessionControlLoop, id: &str) -> Value {
    let i = json!(s.control.snapshot_inventory(s.clock.now_ms()).unwrap());
    i["objects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["id"] == id)
        .unwrap()
        .clone()
}

fn stop(s: &mut SessionControlLoop) -> AttemptGrant {
    let actions = desired(s, sandbox(ID, Absent), s.clock.now());
    actions
        .into_iter()
        .find_map(|a| match a {
            ControlAction::SpawnAttempt { grant, .. } if grant.op == AttemptOp::StopObject => {
                Some(grant)
            }
            _ => None,
        })
        .expect("resident must enter Stop")
}

// H-P1: no Tick or completion at the elapsed time. Only a refused input arrived.
#[tokio::test(start_paused = true)]
async fn stale_snapshot_cannot_run_t24() {
    let (_root, _host, mut s) = setup("t24");
    let _busy = admit(&mut s, sandbox(ID, Run));
    send(&mut s, 1, 2, vec![sandbox(ID, Run), transfer("queued", ID)]);
    assert_eq!(status(&mut s, "queued")["phase"], "queued");
    s.control.step(
        ControlEvent::SessionConnected {
            physical_epoch: EPOCH.into(),
            connection_generation: 2,
            receipt_store_id: s.shared_receipts.instance_id().unwrap(),
        },
        s.clock.now(),
    );
    tokio::time::advance(Duration::from_secs(301)).await;
    let actions = send(&mut s, 1, 3, vec![sandbox(ID, Absent)]);
    let phase = status(&mut s, "queued")["phase"].clone();
    s.control.step(ControlEvent::Tick, s.clock.now());
    assert_eq!(status(&mut s, "queued")["phase"], "failed");
    assert_eq!(
        (phase, actions.len()),
        (json!("queued"), 0),
        "refused input ran T24 before Tick"
    );
}

#[tokio::test]
async fn disconnected_session_cannot_withdraw() {
    let (_root, _host, mut s) = setup("offline");
    let (grant, _) = admit(&mut s, sandbox(ID, Run));
    s.control
        .step(ControlEvent::SessionDisconnected, s.clock.now());
    assert!(grant.ctx.check().is_ok());
    send(&mut s, 1, 2, vec![sandbox(ID, Absent)]);
    let revision = s
        .control
        .snapshot_inventory(s.clock.now_ms())
        .unwrap()
        .applied_revision;
    assert_eq!(
        (revision, grant.ctx.check().is_ok()),
        (1, true),
        "offline withdrawal committed"
    );
}

// H-P2. Keep generation, scope, and both IDs correct. Observe the actual reconnect input.
#[tokio::test]
async fn wrong_layout_must_not_replace_admitted_layout() {
    let (_root, _host, mut s) = setup("layout");
    let (grant, _) = admit(&mut s, sandbox(ID, Run));
    let mut facts = collection_facts("native-a".into());
    assert_eq!(
        grant.spec["storage"]["layoutDigest"],
        facts.storage.layout_digest
    );
    facts.storage.layout_digest = format!("sha256:{}", "d".repeat(64));
    assert_ne!(
        grant.spec["storage"]["layoutDigest"],
        facts.storage.layout_digest
    );
    let decision = s.control.publish(
        grant.key,
        PublicationProposal::NewSandboxFacts {
            sandbox_id: ID.into(),
            facts,
            carrier: None,
        },
        s.clock.now(),
    );
    let known = s.control.readiness_known_sandboxes();
    assert!(
        matches!(decision, PublicationDecision::Revoked(_)) && known.is_empty(),
        "wrong layout: {decision:?}, readiness layouts {:?}",
        known
            .iter()
            .map(|k| &k.storage.layout_digest)
            .collect::<Vec<_>>()
    );
}

fn bridge(target: &str) -> OpenSandboxBridge {
    OpenSandboxBridge::new(
        tokio::spawn(std::future::pending()),
        String::new(),
        target.into(),
        true,
    )
}

#[tokio::test]
async fn bootstrap_cannot_cross_targets() {
    let (_root, _host, mut s) = setup("bootstrap");
    resident(&mut s, "native-a".into());
    let (other, _) = admit(&mut s, sandbox(OTHER, Run));
    let route = bridge(OTHER);
    let monitor = crate::epoch_runtime::WorkerBootstrapMonitor::from_test_task(
        tokio::spawn(std::future::pending()),
        route.task_handle(),
    );
    let decision = s.control.attach_standing_bootstrap(
        &other.key,
        ID,
        s.sandbox_deps.vault.store_bootstrap(monitor),
        s.clock.now(),
    );
    // A Stop is the only operation that can retrieve A's monitor.
    let _release = stop(&mut s);
    let wrong_owner = crate::exec_core::test_points::observe_standing_monitor_alive(&s.control, ID);
    assert!(
        matches!(decision, PublicationDecision::Revoked(_)) && !wrong_owner,
        "another Create installed a monitor: {decision:?}, attached={wrong_owner}"
    );
}

// Exercise a real joined exit. The grant and key name B, the return names A.
#[tokio::test]
async fn joined_return_cannot_install_another_targets_bridge() {
    let (_root, _host, mut s) = setup("return");
    resident(&mut s, "native-a".into());
    let (other, loans) = admit(&mut s, sandbox(OTHER, Run));
    let vault_for_other = s.sandbox_deps.vault.clone();
    let spawn = s
        .attempt_runtime
        .spawn(other, loans, move |_, _, _| async move {
            AttemptWorkResult {
                outcome: ExecutorOutcome::Unknown {
                    what: "unproved".into(),
                    inspection: "required".into(),
                    detail: None,
                },
                returns: AttemptReturns {
                    sandbox_id: Some(ID.into()),
                    bridge: Some(vault_for_other.store_bridge(bridge(OTHER))),
                    ..Default::default()
                },
                residue: AttemptResidue::Unknown,
                proof: None,
            }
        });
    assert!(matches!(spawn, SpawnOutcome::Registered { .. }));
    let notice = s.attempt_done_rx.recv().await.unwrap();
    assert_eq!(notice.key().object_id, OTHER);
    assert!(s.handle_attempt_exit(notice, None, None).is_ok());
    let now = s.clock.now();
    let actions = desired(&mut s, sandbox(ID, Absent), now);
    let loans = actions
        .into_iter()
        .find_map(|a| match a {
            ControlAction::SpawnAttempt { grant, loans } if grant.op == AttemptOp::StopObject => {
                Some(loans)
            }
            _ => None,
        })
        .unwrap();
    assert!(
        loans.bridge.is_none(),
        "A Stop borrowed B's returned bridge"
    );
}

// T03 for an unrelated object has no authority to retire a live owner's record.
#[tokio::test]
async fn forget_cannot_retire_by_another_objects_sandbox_id() {
    let (_root, _host, mut s) = setup("retire");
    let mut live = sandbox(ID, Run);
    // The unrelated object id collides with the live Sandbox id, while
    // both object ids still identify their own incarnations.
    live.id = OTHER.into();
    live.spec["incarnationId"] = json!(OTHER);
    let (grant, _) = admit(&mut s, live.clone());
    let mut facts = collection_facts("native-a".into());
    facts.incarnation_id = OTHER.into();
    crate::boundary_tests::create_receipt_witness_tests::join_fixture_create(
        &mut s,
        grant.key,
        json!({"state":"created"}),
        Some(facts),
    );
    assert!(s.control.sandbox_facts(ID).is_some());
    let mut unrelated = sandbox(OTHER, Forget);
    unrelated.id = ID.into();
    unrelated.spec["incarnationId"] = json!(ID);
    send(&mut s, 1, 2, vec![live, unrelated]);
    assert_eq!(status(&mut s, OTHER)["phase"], "running");
    assert!(
        s.control.sandbox_facts(ID).is_some(),
        "T03 removed another live target"
    );
}

// T02 cannot infer a physical fence solely from two unequal epoch strings.
#[tokio::test]
async fn first_absent_does_not_invent_a_fence() {
    let (_root, _host, mut s) = setup("prior");
    let mut old = sandbox(ID, Absent);
    old.spec["originPhysicalEpoch"] = json!(PRIOR);
    assert!(
        s.shared_receipts
            .lookup_receipt(&"ab".repeat(32))
            .1
            .is_none()
    );
    send(&mut s, 1, 1, vec![old]);
    let obj = status(&mut s, ID);
    assert_ne!(
        obj["proof"]["kind"], "epoch_replacement",
        "no fence supplied: {obj}"
    );
}

async fn stop_with_observation(tag: &str, expected: &str, observation: Value) {
    let (_root, _host, mut s) = setup(tag);
    resident(&mut s, "native-a".into());
    let grant = stop(&mut s);
    let spec = crate::contract::parse_sandbox_spec(&grant.spec).unwrap();
    let refusal = crate::epoch_runtime::StopContainers::mint_exact_stop_proof(
        &spec,
        EPOCH,
        observation,
        None,
    )
    .expect_err("invalid writer observation minted an ExactStop proof");
    assert_eq!(refusal, expected);
    let loans = crate::exec_core::test_points::empty_loans_for_test();
    let spawn = s
        .attempt_runtime
        .spawn(grant, loans, move |_, _, _| async move {
            AttemptWorkResult::simple(
                ExecutorOutcome::Unknown {
                    what: refusal.into(),
                    inspection: "required".into(),
                    detail: None,
                },
                AttemptResidue::Unknown,
            )
        });
    assert!(matches!(spawn, SpawnOutcome::Registered { .. }));
    let notice = s.attempt_done_rx.recv().await.unwrap();
    assert!(s.handle_attempt_exit(notice, None, None).is_ok());
    let obj = status(&mut s, ID);
    let mut next = sandbox(OTHER, Run);
    next.spec["storage"] = sandbox(ID, Run).spec["storage"].clone();
    let admitted = send(&mut s, 1, 3, vec![next])
        .iter()
        .any(|a| matches!(a, ControlAction::SpawnAttempt { .. }));
    assert!(
        obj["phase"] == "unknown" && !admitted,
        "expected T21 with claims pinned, got {obj}, same volume admitted={admitted}"
    );
}

// A full snapshot can omit a same-Epoch object without proving its absence.
#[tokio::test]
async fn same_epoch_omission_keeps_unknown_sandbox_and_volume() {
    let (_root, _host, mut s) = setup("same-epoch-omission");
    resident(&mut s, "native-a".into());
    let grant = stop(&mut s);
    let loans = crate::exec_core::test_points::empty_loans_for_test();
    let spawn = s.attempt_runtime.spawn(grant, loans, |_, _, _| async move {
        AttemptWorkResult::simple(
            ExecutorOutcome::Unknown {
                what: "sandbox_stop_epoch_fault".into(),
                inspection: "epoch_replacement_required".into(),
                detail: None,
            },
            AttemptResidue::Unknown,
        )
    });
    assert!(matches!(spawn, SpawnOutcome::Registered { .. }));
    let notice = s.attempt_done_rx.recv().await.unwrap();
    assert!(s.handle_attempt_exit(notice, None, None).is_ok());
    assert_eq!(status(&mut s, ID)["phase"], "unknown");

    let mut next = sandbox(OTHER, Run);
    next.spec["storage"] = sandbox(ID, Run).spec["storage"].clone();
    let actions = send(&mut s, 1, 3, vec![next]);
    assert!(
        !actions
            .iter()
            .any(|a| matches!(a, ControlAction::SpawnAttempt { .. }))
    );
    let held = status(&mut s, ID);
    assert_eq!(held["phase"], "unknown");
    assert_eq!(held["inspection"], "epoch_replacement_required");
    let waiting = status(&mut s, OTHER);
    assert_eq!(waiting["phase"], "queued");
    assert!(
        waiting["waitsFor"]
            .as_array()
            .unwrap()
            .contains(&json!("vol:storage-one"))
    );
}

#[tokio::test]
async fn t20_requires_generation() {
    stop_with_observation(
        "writer-gen",
        "exact_stop_attachment_generation_missing_or_mismatch",
        json!({
            "state":"detached", "storageRef":"storage-one",
            "scopeDigest":format!("sha256:{}", "b".repeat(64))
        }),
    )
    .await;
}

#[tokio::test]
async fn t20_requires_detached_writer() {
    stop_with_observation(
        "writer-state",
        "exact_stop_writer_not_detached",
        json!({
            "state":"attached", "storageRef":"storage-one", "attachmentGeneration":1,
            "scopeDigest":format!("sha256:{}", "b".repeat(64))
        }),
    )
    .await;
}

// Ruling 8. The owner has the only copy of the message before withdrawal.
// No second LatePhysicalEvidence message and no duplicate ID in the worker return.
#[tokio::test]
async fn queued_mark_running_preserves_native_for_cleanup() {
    let (_root, _host, mut s) = setup("late-mark");
    let (grant, loans) = admit(&mut s, sandbox(ID, Run));
    let owner = s.owner_bridge.clone();
    let spawn = s
        .attempt_runtime
        .spawn(grant, loans, move |g, _, _| async move {
            let facts = collection_facts("late-a".into());
            let decision = owner
                .publish(
                    g.key,
                    PublicationProposal::TransitionRunning {
                        facts: json!({"state":"open"}),
                    },
                    &g.ctx,
                )
                .await;
            assert!(matches!(decision, PublicationDecision::Revoked(_)));
            let mut result = AttemptWorkResult::simple(
                ExecutorOutcome::Unknown {
                    what: "cancelled".into(),
                    inspection: "required".into(),
                    detail: None,
                },
                AttemptResidue::Unknown,
            );
            // The worker returns late native identity at join after publication is refused.
            result.returns.sandbox_id = Some(facts.sandbox_id);
            result.returns.late_native_id = facts.native_id;
            result
        });
    assert!(matches!(spawn, SpawnOutcome::Registered { .. }));
    let pending = s.owner_rx.recv().await.unwrap();
    send(&mut s, 1, 2, vec![sandbox(ID, Absent)]);
    assert!(s.handle_owner_msg(pending, None, None).is_ok());
    assert!(s.control.sandbox_facts(ID).is_none());
    let notice = s.attempt_done_rx.recv().await.unwrap();
    let actions = s.control.step(
        crate::exec_core::ControlEvent::AttemptExited(notice),
        s.clock.now(),
    );
    let release = actions
        .into_iter()
        .find_map(|a| match a {
            ControlAction::SpawnAttempt { grant, .. } if grant.op == AttemptOp::StopObject => {
                Some(grant)
            }
            _ => None,
        })
        .expect("T19 dispatch");
    assert_eq!(
        release.sandbox_facts.unwrap().native_id.as_deref(),
        Some("late-a")
    );
}

// H-P3. Same metadata helper as Stop and credential mount observation.
// A local fixture closes its pipes and exits while a descendant waits for the actual exit notice.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn metadata_descendant_cannot_write_after_join() {
    let (root, _host, mut s) = setup("metadata");
    let binary = root.0.join("metadata");
    std::fs::write(
        &binary,
        r#"#!/usr/bin/env python3
import os, time
os.chdir(os.path.dirname(__file__))
if os.fork() == 0:
    for fd in (0, 1, 2):
        os.close(fd)
    open('ready', 'w').close()
    for _ in range(200):
        if os.path.exists('exit'):
            open('late', 'w').close()
            break
        time.sleep(.01)
    os._exit(0)
for _ in range(100):
    if os.path.exists('ready'): break
    time.sleep(.01)
"#,
    )
    .unwrap();
    std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
    let (grant, loans) = admit(&mut s, transfer("metadata", ID));
    let dir = root.0.clone();
    let spawn = s
        .attempt_runtime
        .spawn(grant, loans, move |grant, _, handle| async move {
            let _ = crate::observe::observe_from_sources_with_handle(
                Some(&handle),
                &grant.ctx,
                &dir.join("fixture.sock"),
                "native-a",
                "fixture",
                &binary,
                &dir,
                &dir,
            )
            .await;
            AttemptWorkResult::simple(
                ExecutorOutcome::Succeeded { result: json!({}) },
                AttemptResidue::None,
            )
        });
    assert!(matches!(spawn, SpawnOutcome::Registered { .. }));
    let _notice = tokio::time::timeout(Duration::from_secs(5), s.attempt_done_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(root.0.join("ready").exists(), "fixture child never started");
    std::fs::write(root.0.join("exit"), b"").unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !root.0.join("late").exists(),
        "metadata descendant acted after AttemptExited"
    );
}

// H-P3. A separate test parent delays waitpid on one short-lived member of the managed
// group. It is already a zombie, so the test observes the ESRCH requirement precisely.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn unproved_group_must_keep_responsibility_until_esrch() {
    use std::process::Command;
    let (root, _host, mut s) = setup("esrch");
    let (grant, loans) = admit(&mut s, transfer("group", ID));
    let dir = root.0.clone();
    let (started, ready) = tokio::sync::oneshot::channel();
    let spawn = s
        .attempt_runtime
        .spawn(grant, loans, move |g, _, h| async move {
            let result = h
                .run_blocking("group", move || {
                    let mut cmd = Command::new("python3");
                    cmd.current_dir(dir).args([
                        "-c",
                        r#"
import os,time
for _ in range(500):
    if os.path.exists("member"): break
    time.sleep(.01)
"#,
                    ]);
                    let child = g.ctx.spawn_pgid(&mut cmd).unwrap().unwrap();
                    started.send(child.pid()).unwrap();
                    child.wait_blocking()
                })
                .await
                .unwrap();
            match result {
                Ok(_) => AttemptWorkResult::simple(
                    ExecutorOutcome::Succeeded { result: json!({}) },
                    AttemptResidue::None,
                ),
                Err(_) => AttemptWorkResult::simple(
                    ExecutorOutcome::Unknown {
                        what: "group unproved".into(),
                        inspection: "required".into(),
                        detail: None,
                    },
                    AttemptResidue::Unknown,
                ),
            }
        });
    assert!(matches!(spawn, SpawnOutcome::Registered { .. }));
    let group = ready.await.unwrap();
    let mut fixture = Command::new("python3")
        .current_dir(&root.0)
        .arg("-c")
        .arg(
            r#"
import os,sys,time
pid = os.fork()
if pid == 0:
    os.setpgid(0, int(sys.argv[1]))
    os._exit(0)
os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT)
assert os.getpgid(pid) == int(sys.argv[1])
open('member','w').close()
for _ in range(1000):
    if os.path.exists('reap'): break
    time.sleep(.01)
os.waitpid(pid, 0)
"#,
        )
        .arg(group.to_string())
        .spawn()
        .unwrap();
    let early = tokio::time::timeout(Duration::from_secs(7), s.attempt_done_rx.recv()).await;
    let group_present = unsafe { libc::kill(-group, 0) } == 0;
    let active = s.attempt_runtime.active_attempt_count();
    let healthy = s.control.is_epoch_healthy();
    std::fs::write(root.0.join("reap"), b"").unwrap();
    assert!(fixture.wait().unwrap().success() && root.0.join("member").exists());
    assert!(
        early.is_err() || !group_present || !healthy,
        "AttemptExited while group present, active={active}, healthy={healthy}"
    );
}

// H-P1/H-P3: a legitimately finished success can wait in the channel across T12.
// The kernel and control must agree about whether there is a Running object to monitor.
#[tokio::test(start_paused = true)]
async fn t12_before_join_cannot_disable_t16() {
    let (_root, _host, mut s) = setup("t16");
    let (grant, loans) = admit(&mut s, sandbox(ID, Run));
    let key = grant.key.clone();
    let facts = json!({"state":"open"});
    let route = bridge(ID);
    let response = tokio::spawn(std::future::pending());
    let lost = response.abort_handle();
    let monitor =
        crate::epoch_runtime::WorkerBootstrapMonitor::from_test_task(response, route.task_handle());
    assert_eq!(
        s.control.publish(
            key.clone(),
            PublicationProposal::NewSandboxFacts {
                sandbox_id: ID.into(),
                facts: collection_facts("native-a".into()),
                carrier: None,
            },
            s.clock.now()
        ),
        PublicationDecision::Accepted
    );
    assert_eq!(
        s.control.publish(
            key.clone(),
            PublicationProposal::AdoptStandingService {
                sandbox_id: ID.into(),
                service: crate::exec_core::StandingServiceRecord {
                    kind: crate::exec_core::StandingServiceKind::Bridge,
                    incarnation_id: ID.into(),
                    service_id: "fixture".into(),
                },
                bridge: Some(s.sandbox_deps.vault.store_bridge(route)),
            },
            s.clock.now()
        ),
        PublicationDecision::Accepted
    );
    assert_eq!(
        s.control.attach_standing_bootstrap(
            &key,
            ID,
            s.sandbox_deps.vault.store_bootstrap(monitor),
            s.clock.now()
        ),
        PublicationDecision::Accepted
    );
    assert_eq!(
        s.control.publish(
            key,
            PublicationProposal::TransitionRunning {
                facts: facts.clone(),
            },
            s.clock.now()
        ),
        PublicationDecision::Accepted
    );
    assert!(s.control.poll_standing_health_losses().is_empty());
    let spawn = s
        .attempt_runtime
        .spawn(grant, loans, move |_, _, _| async move {
            AttemptWorkResult::simple(
                ExecutorOutcome::Succeeded { result: facts },
                AttemptResidue::None,
            )
        });
    assert!(matches!(spawn, SpawnOutcome::Registered { .. }));
    let notice = s.attempt_done_rx.recv().await.unwrap();
    tokio::time::advance(Duration::from_secs(301)).await;
    assert!(s.handle_tick(None, None).is_ok());
    assert_eq!(status(&mut s, ID)["step"], "deadline_exceeded");
    assert!(s.handle_attempt_exit(notice, None, None).is_ok());
    lost.abort();
    tokio::task::yield_now().await;
    assert_eq!(s.control.poll_standing_health_losses().len(), 1);
    assert!(s.handle_tick(None, None).is_ok());
    let after = status(&mut s, ID);
    assert_ne!(
        after["phase"], "running",
        "lost monitor ignored by T16: {after}"
    );
}

// H-P2 / D2: T22 can cancel the receiver after the request was put on the owner queue.
#[tokio::test(start_paused = true)]
async fn lost_stop_reply_keeps_monitor_owned_or_aborted() {
    let (_root, _host, mut s) = setup("custody");
    let (grant, _) = admit(&mut s, sandbox(ID, Run));
    let route = bridge(ID);
    let response = tokio::spawn(std::future::pending());
    let probe = response.abort_handle();
    let monitor =
        crate::epoch_runtime::WorkerBootstrapMonitor::from_test_task(response, route.task_handle());
    assert_eq!(
        s.control.attach_standing_bootstrap(
            &grant.key,
            ID,
            s.sandbox_deps.vault.store_bootstrap(monitor),
            s.clock.now()
        ),
        PublicationDecision::Accepted
    );
    crate::boundary_tests::create_receipt_witness_tests::join_fixture_create(
        &mut s,
        grant.key,
        json!({"state":"created"}),
        Some(collection_facts("native-a".into())),
    );
    let _release = stop(&mut s);
    tokio::time::advance(Duration::from_secs(121)).await;
    let _ = s.handle_tick(None, None);
    tokio::task::yield_now().await;
    let retained = crate::exec_core::test_points::observe_standing_monitor_alive(&s.control, ID);
    let aborted = probe.is_finished();
    probe.abort();
    assert!(
        retained || aborted,
        "cancelled reply lost the only handle to a live monitor"
    );
}

// R2-5 rule 6: acceptance of late evidence cannot turn an unknown
// joined exit into a successful stop. Only the joined result can prove it.
#[tokio::test]
async fn accepted_late_evidence_cannot_rewrite_unknown_stop_at_join() {
    let (_root, _host, mut s) = setup("proof");
    resident(&mut s, "native-a".into());
    let grant = stop(&mut s);
    let spec = crate::contract::parse_sandbox_spec(&grant.spec).unwrap();
    let writer = crate::workers::stopped_writer_projection(
        "storage-one",
        &format!("sha256:{}", "b".repeat(64)),
        1,
    );
    let proof =
        crate::epoch_runtime::StopContainers::mint_exact_stop_proof(&spec, EPOCH, writer, None)
            .unwrap();
    let owner = s.owner_bridge.clone();
    let spawn = s.attempt_runtime.spawn(
        grant,
        crate::exec_core::test_points::empty_loans_for_test(),
        move |g, _, _| async move {
            let accepted = owner
                .publish_late_evidence(g.key, ID.into(), None, None, Some(proof))
                .await;
            assert_eq!(accepted, PublicationDecision::Accepted);
            AttemptWorkResult::simple(
                ExecutorOutcome::Unknown {
                    what: "reply lost".into(),
                    inspection: "required".into(),
                    detail: None,
                },
                AttemptResidue::Unknown,
            )
        },
    );
    assert!(matches!(spawn, SpawnOutcome::Registered { .. }));
    let msg = s.owner_rx.recv().await.unwrap();
    assert!(s.handle_owner_msg(msg, None, None).is_ok());
    assert_eq!(status(&mut s, ID)["phase"], "releasing");
    let notice = s.attempt_done_rx.recv().await.unwrap();
    assert!(matches!(notice.outcome(), ExecutorOutcome::Unknown { .. }));
    assert!(s.handle_attempt_exit(notice, None, None).is_ok());
    let obj = status(&mut s, ID);
    assert_eq!(obj["phase"], "unknown");
    assert_eq!(obj["what"], "reply lost");
    assert_eq!(obj["inspection"], "required");
    assert!(obj.get("proof").is_none(), "unexpected stop proof: {obj}");
}
