//! An open result of one Sandbox holds that Sandbox only: the Host keeps its Epoch, and the other
//! Sandboxes and their Workers go on.

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use serde_json::json;
use tokio::time::Instant;

use super::core_connection_loss_tests::on_a_wide_stack;
use super::session_test_peer::FixtureRoot;
use super::test_support::session_fixture::{
    CorePeer, CreateFault, HealthMode, Reply, StockGatewayPeer, admit, desired, exchange,
    join_fixture_create, next_exit, open_session, post_docker_container_create, sandbox,
    sandbox_with_polling_worker, second_sandbox, status, storage_two_target_dir,
    third_sandbox_on_storage_two,
};
use crate::contract::{HostDesiredObject, HostObjectKind, HostObjectWant};
use crate::epoch_runtime::{EpochCoordinator, GatewayHealthSignals, GatewayHealthWatchConfig};
use crate::exec_core::{
    AttemptExitNotice, AttemptResidue, AttemptReturns, Clock, ControlAction, ControlEvent,
    ExecutorOutcome, ManualClock,
};

fn inventory_entry(session: &mut crate::SessionControlLoop, id: &str) -> serde_json::Value {
    let now_ms = session.clock.now_ms();
    let inventory = session.control.snapshot_inventory(now_ms).unwrap();
    inventory
        .objects
        .into_iter()
        .map(|entry| json!(entry))
        .find(|entry| entry["id"] == id)
        .unwrap()
}

/// When Core withdraws the Sandbox whose Create stays open.
#[derive(Clone, Copy)]
enum Withdrawal {
    AfterTheReport,
    DuringTheCreate,
}

/// The Gateway created the Sandbox, and the Host never got the answer.
#[test]
fn a_create_without_an_answer_leaves_the_other_sandbox_at_work() {
    leave_one_create_open(CreateFault::AnswerLost, Withdrawal::AfterTheReport);
}

#[test]
fn a_sandbox_that_fails_in_creation_leaves_the_other_sandbox_at_work() {
    leave_one_create_open(CreateFault::SandboxError, Withdrawal::AfterTheReport);
}

/// Core does this for each Sandbox in creation when it restarts, and when a person ends the Turn.
#[test]
fn a_withdrawal_during_the_create_leaves_the_other_sandbox_at_work() {
    leave_one_create_open(CreateFault::NeverReady, Withdrawal::DuringTheCreate);
}

/// The stop proves again that the refused Create left nothing. The Gateway cannot answer at first.
#[test]
fn a_stop_after_a_refused_create_waits_for_its_proof_beside_the_other_sandbox() {
    leave_one_create_open(CreateFault::RefusedThenUnlisted, Withdrawal::AfterTheReport);
}

/// Runs one Sandbox with a Worker, and a second one whose Create stays open. The second one ends
/// with a proof, and after that the Worker of the first one still gets answers from Core.
fn leave_one_create_open(fault: CreateFault, withdrawal: Withdrawal) {
    on_a_wide_stack(move || async move {
        let root = FixtureRoot::new("open-result");
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        coordinator.fixture_empty_stop_daemon(&root.0);
        coordinator.fixture_invalidation_reports(&root.0);
        coordinator.fixture_image_probe("/usr/bin/true".into());
        let (working, _, gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
        let (open, open_name) = second_sandbox(&mut coordinator, &root.0);
        gateway.leave_create_open(&open_name, fault);
        let gateway = Arc::new(gateway);
        let working_id = working["id"].as_str().unwrap().to_owned();
        let open_id = open["id"].as_str().unwrap().to_owned();
        let mut withdrawn = open.clone();
        withdrawn["want"] = json!("absent");

        let (at_gateway, first, second) =
            (Arc::clone(&gateway), working_id.clone(), open_id.clone());
        let mut revision = 1;
        let mut peer = CorePeer::start(move |seen, _| {
            if seen.path.ends_with("/worker-control/harness/poll") {
                return Reply::Status(204);
            }
            let phase = |id| status(seen, id).and_then(|entry| entry["phase"].as_str());
            let is_open = match withdrawal {
                Withdrawal::AfterTheReport => {
                    matches!(phase(&second), Some("unknown" | "failed"))
                }
                Withdrawal::DuringTheCreate => at_gateway.calls_for("GetSandbox", &open_name) > 0,
            };
            if revision == 1 && phase(&first) == Some("running") {
                revision = 2;
            } else if revision == 2 && is_open {
                revision = 3;
            }
            // The stop of the refused Create asked in vain at least once.
            if at_gateway.calls_of("ListSandboxes") > 1 {
                at_gateway.end_fault();
            }
            match revision {
                1 => exchange(seen, 1, std::slice::from_ref(&working)),
                2 => exchange(seen, 2, &[working.clone(), open.clone()]),
                _ => exchange(seen, 3, &[working.clone(), withdrawn.clone()]),
            }
        })
        .await;
        let host = crate::run_sessions_fixture(
            crate::tests::loopback_session_inputs(&root.0, &peer.url),
            coordinator,
            None,
            Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
        );
        let ended_with_proof = async {
            let mut answered = None;
            loop {
                let seen = peer.seen();
                let last = seen
                    .iter()
                    .rfind(|request| request.body["objects"].is_array());
                let phase = |id: &str| {
                    let entry = last.and_then(|request| status(request, id));
                    entry.map(|entry| entry["phase"].clone())
                };
                if phase(&open_id) == Some(json!("absent")) {
                    let polls = gateway.answered_polls.load(Ordering::SeqCst);
                    if polls > *answered.get_or_insert(polls) {
                        assert_eq!(phase(&working_id), Some(json!("running")));
                        assert!(!gateway.forward_stream_closed.load(Ordering::SeqCst));
                        assert!(!root.0.join("fence-started").exists());
                        break;
                    }
                }
                peer.version.changed().await.unwrap();
            }
        };
        let settled = tokio::select! {
            biased;
            ended = host => panic!("the Host ended: {}", ended.unwrap_err()),
            settled = tokio::time::timeout(Duration::from_secs(40), ended_with_proof) => settled,
        };
        let last = peer
            .seen()
            .into_iter()
            .rfind(|request| request.body["objects"].is_array());
        assert!(settled.is_ok(), "the second Sandbox must end: {last:?}");
    });
}

/// The bound of the Create ends it while the Gateway still says that the Sandbox is in creation.
/// The Host then loses the connection. The volume of the open Create is mounted, and its container can
/// appear late. The Host must become ready again for its other Sandboxes.
#[test]
fn a_create_that_takes_too_long_keeps_the_epoch_and_the_next_connection() {
    on_a_wide_stack(|| async {
        let root = FixtureRoot::new("late-create");
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        coordinator.fixture_empty_stop_daemon(&root.0);
        coordinator.fixture_invalidation_reports(&root.0);
        coordinator.fixture_image_probe("/usr/bin/true".into());
        let (_, _, gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
        let (open, open_name) = second_sandbox(&mut coordinator, &root.0);
        gateway.leave_create_open(&open_name, CreateFault::NeverReady);
        let mut session = open_session(&root.0, &root.0.join("receipts"), &coordinator);
        let (grant, loans) = admit(&mut session, serde_json::from_value(open).unwrap());
        let (key, deadline) = (grant.key.clone(), grant.ctx.deadline_at());
        let spawn = ControlAction::SpawnAttempt { grant, loans };
        assert!(
            session
                .apply_control_actions(vec![spawn], None, None)
                .is_ok()
        );
        let asked = async {
            while gateway.calls_for("GetSandbox", &open_name) == 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        let asked = tokio::time::timeout(Duration::from_secs(15), asked).await;
        assert!(asked.is_ok(), "the Create must reach the Gateway");
        session.control.step(ControlEvent::Tick, deadline);
        let exit = next_exit(&mut session).await;
        assert_eq!(exit.key(), &key);
        assert!(matches!(exit.outcome(), ExecutorOutcome::Unknown { .. }));
        assert!(session.control.is_epoch_healthy());
        assert!(!root.0.join("fence-started").exists());

        let footprint = |mounted: &[&str], containers: &[(&str, &str)]| {
            coordinator.fixture_footprint(&session.control, mounted, containers)
        };
        let name = open_name.as_str();
        let in_use_and_not_live = Ok((vec!["storage-two".to_owned()], 0));
        assert_eq!(footprint(&[name], &[]), in_use_and_not_live);
        assert_eq!(footprint(&[name], &[(name, "late")]), in_use_and_not_live);
        assert!(footprint(&[name, "nh-other"], &[]).is_err());
        assert!(footprint(&[name], &[("nh-other", "late")]).is_err());
    });
}

/// A file transfer of the Sandbox does not end, so the stop of the Sandbox waits past its bound. The
/// Host closes the way into the Sandbox, and stops it when the transfer ends after all.
#[test]
fn a_stop_that_waits_past_its_bound_still_ends_its_sandbox_and_no_other() {
    on_a_wide_stack(|| async {
        let root = FixtureRoot::new("waiting-stop");
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        coordinator.fixture_empty_stop_daemon(&root.0);
        coordinator.fixture_image_probe("/usr/bin/true".into());
        let (_, _, gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
        let (stopping, name) = second_sandbox(&mut coordinator, &root.0);
        let kept_file =
            storage_two_target_dir(&root.0.join("volumes")).join("kept-across-stop.txt");
        std::fs::write(&kept_file, b"volume bytes kept across proved stop").unwrap();
        gateway.leave_create_open(&name, CreateFault::AnswerLost);
        let stopping: HostDesiredObject = serde_json::from_value(stopping).unwrap();
        let mut session = open_session(&root.0, &root.0.join("receipts"), &coordinator);

        let mut working = sandbox(
            "sbxi_00000000-0000-7000-8000-000000000002",
            HostObjectWant::Run,
        );
        working.spec["storage"]["storageRef"] = json!("storage-of-the-other-one");
        let working_id = working.id.clone();
        let (grant, _) = admit(&mut session, working);
        join_fixture_create(&mut session, grant.key, json!({"state": "created"}), None);
        let (grant, loans) = admit(&mut session, stopping.clone());
        let spawn = ControlAction::SpawnAttempt { grant, loans };
        let applied = session.apply_control_actions(vec![spawn], None, None);
        assert!(applied.is_ok());
        let exit = next_exit(&mut session).await;
        assert!(session.handle_attempt_exit(exit, None, None).is_ok());

        let transfer = HostDesiredObject {
            id: "ab".repeat(32),
            kind: HostObjectKind::Transfer,
            want: HostObjectWant::Run,
            spec: json!({
                "operation": "export", "incarnationId": stopping.id, "sandboxId": stopping.id,
                "slot": "session", "relativePath": "events.jsonl", "presence": "required",
                "purpose": "terminal", "maxByteLength": 65536
            }),
        };
        let (transfer, _) = admit(&mut session, transfer);

        let now = session.clock.now();
        let absent = HostDesiredObject {
            want: HostObjectWant::Absent,
            ..stopping.clone()
        };
        desired(&mut session, absent, now);
        let phase = |session: &mut crate::SessionControlLoop, id: &str| {
            assert!(
                session.control.is_epoch_healthy(),
                "one stop ended the Epoch"
            );
            let entry = inventory_entry(session, id);
            entry["phase"].as_str().unwrap().to_owned()
        };
        let ingress = coordinator.docker_ingress_handle().unwrap();
        assert!(ingress.closed_mutations(&name).is_err());
        let bound = Duration::from_millis(crate::contract::Contract::sandbox_release_deadline_ms());
        let mut late = now + bound;
        for _ in 0..2 {
            let actions = session.control.step(ControlEvent::Tick, late);
            assert!(session.apply_control_actions(actions, None, None).is_ok());
            assert_eq!(phase(&mut session, &stopping.id), "releasing");
            assert_eq!(phase(&mut session, &working_id), "running");
            late += Duration::from_secs(60);
        }
        let closed = async {
            while ingress.closed_mutations(&name).is_err() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        let closed = tokio::time::timeout(Duration::from_secs(5), closed).await;
        assert!(closed.is_ok(), "the way into the Sandbox is still open");

        let ended = AttemptExitNotice::for_unit_test(
            transfer.key,
            ExecutorOutcome::Unknown {
                what: "transfer".into(),
                inspection: "required".into(),
                detail: None,
            },
            AttemptReturns::default(),
            AttemptResidue::Unknown,
            None,
        );
        let actions = session
            .control
            .step(ControlEvent::AttemptExited(ended), late);
        assert!(session.apply_control_actions(actions, None, None).is_ok());
        let stopped = tokio::time::timeout(Duration::from_secs(10), next_exit(&mut session)).await;
        let stopped = stopped.expect("the stop must run after the transfer");
        assert!(matches!(stopped.outcome(), ExecutorOutcome::Absent { .. }));
        assert!(session.handle_attempt_exit(stopped, None, None).is_ok());
        assert_eq!(phase(&mut session, &stopping.id), "absent");
        // A-FLT-35 and A-SBX-43 require exact absence for this Sandbox and writer.
        let entry = inventory_entry(&mut session, &stopping.id);
        let proof = &entry["proof"];
        assert_eq!(proof["kind"], "exact_stop");
        for field in ["sandboxId", "incarnationId", "originPhysicalEpoch"] {
            assert_eq!(proof[field], stopping.spec[field]);
        }
        assert_eq!(
            proof["observingPhysicalEpoch"],
            stopping.spec["originPhysicalEpoch"]
        );
        let writer = &proof["writerObservation"];
        assert_eq!(writer["state"], "detached");
        for field in ["storageRef", "scopeDigest", "attachmentGeneration"] {
            assert_eq!(writer[field], stopping.spec["storage"][field]);
        }
        let store = crate::durable_store::tests::test_store(&root.0.join("volumes"));
        assert_eq!(store.inspect("storage-two", 2)["state"], "available");
        assert_eq!(
            std::fs::read(&kept_file).unwrap(),
            b"volume bytes kept across proved stop"
        );
        assert_eq!(phase(&mut session, &working_id), "running");
    });
}

/// An open Create that the Gateway never shows (`GetSandbox` NotFound) with zero containers frees
/// its place and Volume, lets the next Sandbox write on that same Volume, and ignores a late
/// Gateway metadata record without ending the Epoch or reporting an unknown Sandbox.
#[test]
fn an_open_create_that_the_gateway_never_shows_frees_its_place_and_volume_for_the_next_writer() {
    on_a_wide_stack(|| async {
        let root = FixtureRoot::new("never-shown-frees-volume");
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        let daemon = coordinator.fixture_stateful_stop_daemon(&root.0, false);
        coordinator.fixture_invalidation_reports(&root.0);
        coordinator.fixture_image_probe("/usr/bin/true".into());
        let (working, _, gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
        let (open, open_name) = second_sandbox(&mut coordinator, &root.0);
        let kept_before_stop =
            storage_two_target_dir(&root.0.join("volumes")).join("kept-before-stop.txt");
        std::fs::write(&kept_before_stop, b"volume bytes kept across proved stop").unwrap();
        let (third, third_name) = third_sandbox_on_storage_two(&coordinator);
        gateway.leave_create_open(&open_name, CreateFault::NeverShown);
        let gateway = Arc::new(gateway);
        let client_for_list = coordinator.openshell_client_handle();
        let epoch_for_list = coordinator.physical_epoch().to_owned();
        let volumes_root = root.0.join("volumes");

        let working_id = working["id"].as_str().unwrap().to_owned();
        let open_id = open["id"].as_str().unwrap().to_owned();
        let third_id = third["id"].as_str().unwrap().to_owned();
        let mut withdrawn = open.clone();
        withdrawn["want"] = json!("absent");
        let mut forgotten = open.clone();
        forgotten["want"] = json!("forget");

        let (first, second, next_sbx) = (working_id.clone(), open_id.clone(), third_id.clone());
        let at_gw = Arc::clone(&gateway);
        let ghost_name = open_name.clone();
        let mut revision = 1;
        let mut dropped_for_late_record = false;
        let mut peer = CorePeer::start(move |seen, _| {
            if seen.path.ends_with("/worker-control/harness/poll") {
                return Reply::Status(204);
            }
            let phase = |id| status(seen, id).and_then(|entry| entry["phase"].as_str());
            if revision == 1 && phase(&first) == Some("running") {
                revision = 2;
            } else if revision == 2 && matches!(phase(&second), Some("unknown" | "failed")) {
                revision = 3;
            } else if revision == 3 && phase(&second) == Some("absent") {
                revision = 4;
            } else if revision == 4
                && !dropped_for_late_record
                && seen.connection == 0
                && phase(&next_sbx) == Some("running")
            {
                // Point 1: insert a late Gateway record (without a container) after the place is
                // free, then drop the Core connection so the live Host runs reconnect readiness.
                at_gw.insert_late_sandbox(
                    &ghost_name,
                    "late-ghost-1",
                    std::collections::HashMap::new(),
                );
                dropped_for_late_record = true;
                return Reply::Close;
            }
            match revision {
                1 => exchange(seen, 1, std::slice::from_ref(&working)),
                2 => exchange(seen, 2, &[working.clone(), open.clone()]),
                3 => exchange(seen, 3, &[working.clone(), withdrawn.clone()]),
                _ => exchange(
                    seen,
                    4,
                    &[working.clone(), forgotten.clone(), third.clone()],
                ),
            }
        })
        .await;
        let host = crate::run_sessions_fixture(
            crate::tests::loopback_session_inputs(&root.0, &peer.url),
            coordinator,
            None,
            Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
        );
        let settled_third = async {
            let mut answered = None;
            loop {
                let seen = peer.seen();
                let reconnect_readiness = seen.iter().find(|request| {
                    request.connection >= 1
                        && request
                            .path
                            .ends_with("/api/nanohost/transport/session/readiness")
                });
                let last_after_reconnect = seen
                    .iter()
                    .rfind(|request| request.connection >= 1 && request.body["objects"].is_array());
                let phase = |id: &str| {
                    last_after_reconnect
                        .and_then(|request| status(request, id))
                        .map(|entry| entry["phase"].clone())
                };
                if let Some(readiness) = reconnect_readiness
                    && phase(&third_id) == Some(json!("running"))
                {
                    let live = readiness.body["liveSandboxes"].as_array().unwrap();
                    assert!(
                        !live
                            .iter()
                            .any(|entry| entry.as_str() == Some(open_id.as_str())),
                        "late Gateway record must not appear in reconnect liveSandboxes: {live:?}"
                    );
                    let polls = gateway.answered_polls.load(Ordering::SeqCst);
                    if polls > *answered.get_or_insert(polls) {
                        assert_eq!(phase(&working_id), Some(json!("running")));
                        assert!(!gateway.forward_stream_closed.load(Ordering::SeqCst));
                        assert!(!root.0.join("fence-started").exists());
                        break;
                    }
                }
                peer.version.changed().await.unwrap();
            }
        };
        let done = tokio::select! {
            biased;
            ended = host => panic!("the Host ended: {}", ended.unwrap_err()),
            done = tokio::time::timeout(Duration::from_secs(15), settled_third) => done,
        };
        assert!(
            done.is_ok(),
            "open Create never shown by Gateway must settle to absent, free the place + Volume, and survive reconnect with a late Gateway record"
        );

        // Point 3: verify the third Sandbox owns `storage-two` (generation 3) and can write on it.
        let store = crate::durable_store::tests::test_store(&volumes_root);
        let inspected = store.inspect("storage-two", 3);
        assert_eq!(inspected["state"], "attached");
        assert_eq!(inspected["attachment"]["sandboxId"], third_name);
        let target_dir = storage_two_target_dir(&volumes_root);
        assert_eq!(
            std::fs::read(&kept_before_stop).unwrap(),
            b"volume bytes kept across proved stop"
        );
        let written = target_dir.join("written-by-third.txt");
        std::fs::write(&written, b"new writer on freed volume").unwrap();
        assert_eq!(
            std::fs::read(&written).unwrap(),
            b"new writer on freed volume"
        );

        // Point 1: a late Gateway record without a container does not break later Gateway listings.
        let scope = crate::contract::ProviderScope {
            gateway: client_for_list.endpoint(),
            workspace: crate::contract::Contract::GATEWAY_WORKSPACE,
            host_epoch: &epoch_for_list,
        };
        let other_inc = "sbxi_019af584-0000-7abc-8123-000000000099";
        let mut rows = [crate::contract::IncarnationRow {
            scope,
            incarnation: other_inc,
            mapping_version: 1,
            create_intent: "create-req-99",
            native_id: None,
            attachment_generation: 1,
            stopped: true,
        }];
        let addr = crate::contract::BoundAddress::from_rows(scope, &mut rows, other_inc).unwrap();
        let clock: Arc<dyn Clock> = Arc::new(crate::exec_core::SystemClock::new());
        let ctx = crate::exec_core::ExecCtx::bind_deadline(
            crate::exec_core::AttemptId::for_test(99),
            clock.now() + Duration::from_secs(5),
            clock,
            crate::exec_core::AttemptCancelHandle::new(),
            crate::exec_core::EpochCancelToken::new(),
        );
        let listing = client_for_list
            .observe_create_rejection_scope_with_ctx(&ctx, &addr)
            .await;
        assert!(matches!(listing, Ok(None)));
        assert!(daemon.containers.lock().unwrap().is_empty());
        assert_eq!(daemon.create_calls.load(Ordering::SeqCst), 0);
    });
}

/// Point 4: a Stop arriving while Create still runs in the Gateway closes DockerIngress for that
/// name, frees the place, and refuses a container create that arrives later.
#[test]
fn a_stop_during_create_closes_ingress_and_refuses_a_late_container() {
    on_a_wide_stack(|| async {
        let root = FixtureRoot::new("stop-during-create-late-ctr");
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        let daemon = coordinator.fixture_stateful_stop_daemon(&root.0, false);
        coordinator.fixture_invalidation_reports(&root.0);
        coordinator.fixture_image_probe("/usr/bin/true".into());
        let (working, _, gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
        let (open, open_name) = second_sandbox(&mut coordinator, &root.0);
        gateway.leave_create_open(&open_name, CreateFault::HangCreate);
        let gateway = Arc::new(gateway);
        let working_id = working["id"].as_str().unwrap().to_owned();
        let open_id = open["id"].as_str().unwrap().to_owned();
        let mut withdrawn = open.clone();
        withdrawn["want"] = json!("absent");

        let (at_gw, first, second, watch_name) = (
            Arc::clone(&gateway),
            working_id.clone(),
            open_id.clone(),
            open_name.clone(),
        );
        let mut revision = 1;
        let mut peer = CorePeer::start(move |seen, _| {
            if seen.path.ends_with("/worker-control/harness/poll") {
                return Reply::Status(204);
            }
            let phase = |id| status(seen, id).and_then(|entry| entry["phase"].as_str());
            if revision == 1 && phase(&first) == Some("running") {
                revision = 2;
            } else if revision == 2 && at_gw.calls_for("CreateSandbox", &watch_name) > 0 {
                revision = 3;
            }
            let _ = &second;
            match revision {
                1 => exchange(seen, 1, std::slice::from_ref(&working)),
                2 => exchange(seen, 2, &[working.clone(), open.clone()]),
                _ => exchange(seen, 3, &[working.clone(), withdrawn.clone()]),
            }
        })
        .await;
        let host = crate::run_sessions_fixture(
            crate::tests::loopback_session_inputs(&root.0, &peer.url),
            coordinator,
            None,
            Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
        );
        let settled = async {
            loop {
                let seen = peer.seen();
                let last = seen
                    .iter()
                    .rfind(|request| request.body["objects"].is_array());
                let phase = |id: &str| {
                    last.and_then(|request| status(request, id))
                        .map(|entry| entry["phase"].clone())
                };
                if phase(&open_id) == Some(json!("absent")) {
                    assert_eq!(phase(&working_id), Some(json!("running")));
                    assert!(!root.0.join("fence-started").exists());
                    // Late container create arriving at live DockerIngress after Stop closed the name is refused.
                    let late_status = post_docker_container_create(
                        &daemon.ingress_socket,
                        "late-container",
                        &open_name,
                        "late-native-1",
                    )
                    .await;
                    assert_eq!(late_status, http::StatusCode::CONFLICT);
                    break;
                }
                peer.version.changed().await.unwrap();
            }
        };
        let done = tokio::select! {
            biased;
            ended = host => panic!("the Host ended: {}", ended.unwrap_err()),
            done = tokio::time::timeout(Duration::from_secs(15), settled) => done,
        };
        assert!(done.is_ok(), "Stop during hanging Create must prove absent");
        assert_eq!(daemon.create_calls.load(Ordering::SeqCst), 0);
        assert!(daemon.containers.lock().unwrap().is_empty());
    });
}

/// An open Create whose container was created through DockerIngress, even though the Gateway never
/// shows the Sandbox (`GetSandbox` NotFound), is killed/removed via ClosedIngress.native_id.
#[test]
fn an_open_create_with_an_ingress_container_is_stopped_without_gateway_visibility() {
    on_a_wide_stack(|| async {
        let root = FixtureRoot::new("ingress-container-stop");
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        let daemon = coordinator.fixture_stateful_stop_daemon(&root.0, false);
        coordinator.fixture_invalidation_reports(&root.0);
        coordinator.fixture_image_probe("/usr/bin/true".into());
        let (working, _, gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
        let (open, open_name) = second_sandbox(&mut coordinator, &root.0);
        gateway.leave_create_open(
            &open_name,
            CreateFault::NeverShownWithContainer {
                ingress_socket: daemon.ingress_socket.clone(),
                native_id: "ingress-native-1".to_owned(),
            },
        );
        let gateway = Arc::new(gateway);
        let working_id = working["id"].as_str().unwrap().to_owned();
        let open_id = open["id"].as_str().unwrap().to_owned();
        let mut withdrawn = open.clone();
        withdrawn["want"] = json!("absent");

        let (first, second) = (working_id.clone(), open_id.clone());
        let mut revision = 1;
        let mut peer = CorePeer::start(move |seen, _| {
            if seen.path.ends_with("/worker-control/harness/poll") {
                return Reply::Status(204);
            }
            let phase = |id| status(seen, id).and_then(|entry| entry["phase"].as_str());
            if revision == 1 && phase(&first) == Some("running") {
                revision = 2;
            } else if revision == 2 && matches!(phase(&second), Some("unknown" | "failed")) {
                revision = 3;
            }
            match revision {
                1 => exchange(seen, 1, std::slice::from_ref(&working)),
                2 => exchange(seen, 2, &[working.clone(), open.clone()]),
                _ => exchange(seen, 3, &[working.clone(), withdrawn.clone()]),
            }
        })
        .await;
        let host = crate::run_sessions_fixture(
            crate::tests::loopback_session_inputs(&root.0, &peer.url),
            coordinator,
            None,
            Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
        );
        let settled = async {
            let mut answered = None;
            loop {
                let seen = peer.seen();
                let last = seen
                    .iter()
                    .rfind(|request| request.body["objects"].is_array());
                let phase = |id: &str| {
                    last.and_then(|request| status(request, id))
                        .map(|entry| entry["phase"].clone())
                };
                if phase(&open_id) == Some(json!("absent")) {
                    let polls = gateway.answered_polls.load(Ordering::SeqCst);
                    if polls > *answered.get_or_insert(polls) {
                        assert_eq!(phase(&working_id), Some(json!("running")));
                        assert!(!gateway.forward_stream_closed.load(Ordering::SeqCst));
                        assert!(!root.0.join("fence-started").exists());
                        break;
                    }
                }
                peer.version.changed().await.unwrap();
            }
        };
        let done = tokio::select! {
            biased;
            ended = host => panic!("the Host ended: {}", ended.unwrap_err()),
            done = tokio::time::timeout(Duration::from_secs(15), settled) => done,
        };
        assert!(
            done.is_ok(),
            "Stop must remove container via ClosedIngress.native_id and prove absent"
        );
        assert_eq!(daemon.create_calls.load(Ordering::SeqCst), 1);
        assert_eq!(daemon.delete_calls.load(Ordering::SeqCst), 1);
        assert!(daemon.containers.lock().unwrap().is_empty());
    });
}

/// Negative controls: Stop fails closed (never releases the place or ends the Epoch) when an
/// unattributed container exists on dockerd, when DockerIngress is uncertain, or when Gateway and
/// DockerIngress disagree on native_id.
#[test]
fn unprovable_stops_fail_closed_and_keep_the_epoch_healthy() {
    #[derive(Clone, Copy)]
    enum UnprovableKind {
        UnattributedContainer,
        UncertainIngress,
        ConflictingNativeId,
    }

    for kind in [
        UnprovableKind::UnattributedContainer,
        UnprovableKind::UncertainIngress,
        UnprovableKind::ConflictingNativeId,
    ] {
        on_a_wide_stack(move || async move {
            let root = FixtureRoot::new("unprovable-stop");
            let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
            let daemon = coordinator.fixture_stateful_stop_daemon(
                &root.0,
                matches!(kind, UnprovableKind::UncertainIngress),
            );
            coordinator.fixture_invalidation_reports(&root.0);
            coordinator.fixture_image_probe("/usr/bin/true".into());
            let (_, _, gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
            let (open, open_name) = second_sandbox(&mut coordinator, &root.0);
            match kind {
                UnprovableKind::UnattributedContainer => {
                    // Seed an unattributed container carrying this Sandbox's name directly in dockerd.
                    daemon.containers.lock().unwrap().insert(
                        "f".repeat(64),
                        std::collections::BTreeMap::from([
                            ("openshell.ai/managed-by".into(), "openshell".into()),
                            ("openshell.ai/sandbox-name".into(), open_name.clone()),
                            ("openshell.ai/sandbox-id".into(), "mystery-native".into()),
                            ("openshell.ai/isolation-role".into(), "sandbox".into()),
                        ]),
                    );
                    gateway.leave_create_open(&open_name, CreateFault::NeverShown);
                }
                UnprovableKind::UncertainIngress => {
                    gateway.leave_create_open(
                        &open_name,
                        CreateFault::NeverShownWithContainer {
                            ingress_socket: daemon.ingress_socket.clone(),
                            native_id: "uncertain-native".to_owned(),
                        },
                    );
                }
                UnprovableKind::ConflictingNativeId => {
                    gateway.leave_create_open(
                        &open_name,
                        CreateFault::ConflictingNativeId {
                            ingress_socket: daemon.ingress_socket.clone(),
                            ingress_native_id: "ingress-native-1".to_owned(),
                            gateway_native_id: "gateway-native-2".to_owned(),
                        },
                    );
                }
            }
            let open_obj: HostDesiredObject = serde_json::from_value(open).unwrap();
            let mut session = open_session(&root.0, &root.0.join("receipts"), &coordinator);
            let (grant, loans) = admit(&mut session, open_obj.clone());
            assert!(
                session
                    .apply_control_actions(
                        vec![ControlAction::SpawnAttempt { grant, loans }],
                        None,
                        None
                    )
                    .is_ok()
            );
            let exit = next_exit(&mut session).await;
            assert!(session.handle_attempt_exit(exit, None, None).is_ok());

            let now = session.clock.now();
            let stop_actions = desired(
                &mut session,
                HostDesiredObject {
                    want: HostObjectWant::Absent,
                    ..open_obj.clone()
                },
                now,
            );
            assert!(
                session
                    .apply_control_actions(stop_actions, None, None)
                    .is_ok()
            );
            // Wait until Stop actually ran Step A (`ingress.close`) before expiring its deadline.
            let ingress = coordinator.docker_ingress_handle().unwrap();
            let closed = tokio::time::timeout(Duration::from_secs(5), async {
                while ingress.closed_mutations(&open_name).is_err() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await;
            assert!(
                closed.is_ok(),
                "Stop must close DockerIngress on its deciding path"
            );
            // Give the Stop loop at least one retry cycle to prove it keeps failing closed.
            tokio::time::sleep(Duration::from_millis(300)).await;
            let bound =
                Duration::from_millis(crate::contract::Contract::sandbox_release_deadline_ms());
            let actions = session.control.step(ControlEvent::Tick, now + bound);
            assert!(session.apply_control_actions(actions, None, None).is_ok());
            let stop_exit = tokio::time::timeout(Duration::from_secs(10), next_exit(&mut session))
                .await
                .expect("Stop must finish on deadline");
            assert!(
                matches!(stop_exit.outcome(), ExecutorOutcome::Unknown { .. }),
                "unprovable Stop must stay Unknown, got {:?}",
                stop_exit.outcome()
            );
            assert!(session.handle_attempt_exit(stop_exit, None, None).is_ok());
            let entry = inventory_entry(&mut session, &open_obj.id);
            assert_eq!(entry["phase"], "unknown");
            let store = crate::durable_store::tests::test_store(&root.0.join("volumes"));
            assert_eq!(store.inspect("storage-two", 2)["state"], "attached");
            assert!(session.control.is_epoch_healthy());
            assert!(!root.0.join("fence-started").exists());
        });
    }
}

/// Drives one silent `/Health` probe cycle on `ManualClock` (advance to cadence, await fresh RPC
/// arrival at `StockGatewayPeer`, advance 10 s timeout, await `on_probe` completion).
async fn step_silent_health_probe(
    clock: &ManualClock,
    gateway: &StockGatewayPeer,
    signals: &GatewayHealthSignals,
    probe_index: u64,
    advance_before_probe: Duration,
) {
    clock.advance(advance_before_probe);
    tokio::time::timeout(
        Duration::from_secs(5),
        gateway.wait_for_health_calls(probe_index as usize),
    )
    .await
    .expect("fresh /Health probe must arrive at Gateway");
    clock.advance(Duration::from_secs(10));
    tokio::time::timeout(
        Duration::from_secs(5),
        signals.wait_for_completed_probes(probe_index),
    )
    .await
    .expect("silent /Health probe must time out at 10 s");
}

/// Drives one replying `/Health` probe cycle on `ManualClock`.
async fn step_reply_health_probe(
    clock: &ManualClock,
    gateway: &StockGatewayPeer,
    signals: &GatewayHealthSignals,
    probe_index: u64,
    advance_before_probe: Duration,
) {
    clock.advance(advance_before_probe);
    tokio::time::timeout(
        Duration::from_secs(5),
        gateway.wait_for_health_calls(probe_index as usize),
    )
    .await
    .expect("fresh /Health probe must arrive at Gateway");
    tokio::time::timeout(
        Duration::from_secs(5),
        signals.wait_for_completed_probes(probe_index),
    )
    .await
    .expect("replying /Health probe must complete");
}

/// Case 1: Slow-disk silence (180 s, > 90 s idle bound and < 300 s active bound) suspends ONLY new
/// Sandbox starts (`waitsFor: ["gateway:health"]`, zero `CreateSandbox` sent while slot 2 is free),
/// keeps the running Worker polling Core with `health.status == "healthy"` and no `fence-started`,
/// and resumes normal starts as soon as `/Health` answers `Healthy`.
#[test]
fn a_silent_gateway_suspends_new_sandboxes_and_keeps_running_workers_through_slow_disk_writes() {
    on_a_wide_stack(|| async {
        let root = FixtureRoot::new("gw-silent-slow-disk");
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        coordinator.fixture_empty_stop_daemon(&root.0);
        coordinator.fixture_invalidation_reports(&root.0);
        coordinator.fixture_image_probe("/usr/bin/true".into());
        let (working, _, gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
        let (second, second_name) = second_sandbox(&mut coordinator, &root.0);
        let working_id = working["id"].as_str().unwrap().to_owned();
        let second_id = second["id"].as_str().unwrap().to_owned();

        let clock = Arc::new(ManualClock::new(0));
        let _watch_abort = coordinator.fixture_start_gateway_health_watch(
            gateway.endpoint.clone(),
            GatewayHealthWatchConfig::production(),
            Arc::clone(&clock) as Arc<dyn Clock>,
        );
        let signals = coordinator.gateway_health_signals();
        let send_second = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let send_second_peer = Arc::clone(&send_second);
        let working_peer = working.clone();
        let second_peer = second.clone();

        let mut peer = CorePeer::start(move |seen, _| {
            if seen.path.ends_with("/worker-control/harness/poll") {
                return Reply::Status(204);
            }
            if send_second_peer.load(Ordering::Acquire) {
                exchange(seen, 2, &[working_peer.clone(), second_peer.clone()])
            } else {
                exchange(seen, 1, std::slice::from_ref(&working_peer))
            }
        })
        .await;

        let host = crate::run_sessions_fixture(
            crate::tests::loopback_session_inputs(&root.0, &peer.url),
            coordinator,
            None,
            Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
        );
        let scenario = async {
            // Wait until Worker 1 is running and polling Core (slot 2 remains free).
            loop {
                let seen = peer.seen();
                let running = seen
                    .iter()
                    .rfind(|r| r.body["objects"].is_array())
                    .and_then(|r| status(r, &working_id))
                    .and_then(|e| e["phase"].as_str())
                    == Some("running");
                if running && gateway.answered_polls.load(Ordering::SeqCst) > 0 {
                    break;
                }
                peer.version.changed().await.unwrap();
            }
            // Wait until SessionControlLoop syncs active_work = true.
            tokio::time::timeout(Duration::from_secs(5), async {
                while !signals.has_active_work() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("active_work must be true while Worker 1 runs");

            // Gateway stops answering /Health.
            gateway.set_health_mode(HealthMode::Silent);
            // Probe 1 at t=15s -> timeout at t=25s (not yet suspected).
            step_silent_health_probe(&clock, &gateway, &signals, 1, Duration::from_secs(15)).await;
            assert!(!signals.is_suspected());
            // Probe 2 at t=30s -> timeout at t=40s -> suspicion engages.
            step_silent_health_probe(&clock, &gateway, &signals, 2, Duration::from_secs(5)).await;
            assert!(signals.is_suspected());

            // Now Core requests Sandbox 2 while slot 2 is FREE: Host must queue it with
            // waitsFor=["gateway:health"] and send ZERO CreateSandbox RPCs for it.
            send_second.store(true, Ordering::Release);
            let polls_before = gateway.answered_polls.load(Ordering::SeqCst);
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    let seen = peer.seen();
                    if let Some(last) = seen.iter().rfind(|r| r.body["objects"].is_array())
                        && let Some(entry) = status(last, &second_id)
                        && entry["phase"] == json!("queued")
                        && entry["waitsFor"] == json!(["gateway:health"])
                    {
                        assert_eq!(last.body["health"]["status"], json!("healthy"));
                        break;
                    }
                    peer.version.changed().await.unwrap();
                }
            })
            .await
            .expect("Sandbox 2 must report queued waiting on gateway:health");
            assert_eq!(
                gateway.calls_for("CreateSandbox", &second_name),
                0,
                "suspicion must not send CreateSandbox to a silent Gateway"
            );

            // Continue silent probes across 180 s (probes 3..13: t=55..205s, continuous 180 s
            // since first failure at t=25s; well past 90 s idle bound and below 300 s active).
            for probe in 3..=13_u64 {
                step_silent_health_probe(&clock, &gateway, &signals, probe, Duration::from_secs(5))
                    .await;
            }
            assert!(signals.is_suspected());
            assert!(!root.0.join("fence-started").exists());
            assert_eq!(gateway.calls_for("CreateSandbox", &second_name), 0);
            // Worker 1 kept polling Core throughout the 180 s silence.
            tokio::time::timeout(Duration::from_secs(5), async {
                while gateway.answered_polls.load(Ordering::SeqCst) <= polls_before {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("Worker 1 must keep polling Core during 180 s Gateway silence");

            // Gateway recovers: next fresh /Health probe clears suspicion and starts Sandbox 2.
            gateway.set_health_mode(HealthMode::Healthy);
            step_reply_health_probe(&clock, &gateway, &signals, 14, Duration::from_secs(5)).await;
            assert!(!signals.is_suspected());
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    let seen = peer.seen();
                    if let Some(last) = seen.iter().rfind(|r| r.body["objects"].is_array())
                        && status(last, &second_id).and_then(|e| e["phase"].as_str())
                            == Some("running")
                        && status(last, &working_id).and_then(|e| e["phase"].as_str())
                            == Some("running")
                    {
                        break;
                    }
                    peer.version.changed().await.unwrap();
                }
            })
            .await
            .expect("Sandbox 2 must start and reach running once Gateway health recovers");
            assert_eq!(gateway.calls_for("CreateSandbox", &second_name), 1);
            assert!(!root.0.join("fence-started").exists());
        };
        tokio::select! {
            result = host => panic!(
                "Host ended during survivable slow-disk silence: {}",
                result.unwrap_err()
            ),
            () = scenario => {}
        }
    });
}

/// Case 2a, 2b, 2c: Continuous not-healthy Gateway fences at 90 s while idle, fences at 300 s while
/// a Worker runs, and when the last Worker finishes after 90 s (>= 90 s, < 300 s) the same 90 s
/// idle rule fences immediately without waiting for 300 s.
#[test]
fn a_sustained_unhealthy_gateway_fences_at_90s_idle_and_300s_active_and_on_last_worker_end() {
    on_a_wide_stack(|| async {
        // Subcase 2a: Idle (0 Workers, 0 image writes) -> fences at 90 s with HealthCheckFailed.
        {
            let root = FixtureRoot::new("gw-fence-idle-90s");
            let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
            coordinator.fixture_empty_stop_daemon(&root.0);
            coordinator.fixture_invalidation_reports(&root.0);
            let (_, _, gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
            gateway.set_health_mode(HealthMode::Silent);
            let clock = Arc::new(ManualClock::new(0));
            let _watch_abort = coordinator.fixture_start_gateway_health_watch(
                gateway.endpoint.clone(),
                GatewayHealthWatchConfig::production(),
                Arc::clone(&clock) as Arc<dyn Clock>,
            );
            let signals = coordinator.gateway_health_signals();
            let mut peer = CorePeer::start(|seen, _| exchange(seen, 1, &[])).await;
            let host = crate::run_sessions_fixture(
                crate::tests::loopback_session_inputs(&root.0, &peer.url),
                coordinator,
                None,
                Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
            );
            tokio::pin!(host);
            // Wait for initial empty exchange and drive probes 1..6 while polling host.
            let drive_before_fence = async {
                loop {
                    if peer.seen().iter().any(|r| r.body["objects"].is_array()) {
                        break;
                    }
                    peer.version.changed().await.unwrap();
                }
                // Probe 1 at t=15s -> t=25s (elapsed 0s); probes 2..6 at t=40,55,70,85,100s (elapsed 75s).
                step_silent_health_probe(&clock, &gateway, &signals, 1, Duration::from_secs(15))
                    .await;
                for probe in 2..=6_u64 {
                    step_silent_health_probe(
                        &clock,
                        &gateway,
                        &signals,
                        probe,
                        Duration::from_secs(5),
                    )
                    .await;
                }
                assert!(!root.0.join("fence-started").exists());
            };
            tokio::select! {
                result = &mut host => panic!("Host ended before 90 s idle fence: {}", result.unwrap_err()),
                () = drive_before_fence => {}
            }
            // Probe 7 at t=105s -> timeout at t=115s (115 - 25 = 90 s >= 90 s) -> fences!
            let (host_res, ()) = tokio::join!(
                tokio::time::timeout(Duration::from_secs(5), &mut host),
                step_silent_health_probe(&clock, &gateway, &signals, 7, Duration::from_secs(5)),
            );
            let err = host_res
                .expect("idle 90 s fence must end Host")
                .expect_err("idle 90 s fence is terminal");
            assert!(root.0.join("fence-started").is_file());
            let crate::NanoHostRunFailure::OuterSession(failure) = err else {
                panic!("expected outer-session terminal failure, got {err}");
            };
            assert_eq!(
                failure.member_failure().map(|f| f.journal_tokens()),
                Some(
                    "subject=openshell-gateway observation=proof-unavailable proof=health-check-failed"
                        .to_owned()
                )
            );
        }

        // Subcase 2b: Active Worker -> stays alive past 90 s and up to 285 s, then fences at 300 s.
        {
            let root = FixtureRoot::new("gw-fence-active-300s");
            let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
            coordinator.fixture_empty_stop_daemon(&root.0);
            coordinator.fixture_invalidation_reports(&root.0);
            coordinator.fixture_image_probe("/usr/bin/true".into());
            let (working, _, gateway) =
                sandbox_with_polling_worker(&mut coordinator, &root.0).await;
            let working_id = working["id"].as_str().unwrap().to_owned();
            let clock = Arc::new(ManualClock::new(0));
            let _watch_abort = coordinator.fixture_start_gateway_health_watch(
                gateway.endpoint.clone(),
                GatewayHealthWatchConfig::production(),
                Arc::clone(&clock) as Arc<dyn Clock>,
            );
            let signals = coordinator.gateway_health_signals();
            let working_peer = working.clone();
            let mut peer = CorePeer::start(move |seen, _| {
                if seen.path.ends_with("/worker-control/harness/poll") {
                    return Reply::Status(204);
                }
                exchange(seen, 1, std::slice::from_ref(&working_peer))
            })
            .await;
            let host = crate::run_sessions_fixture(
                crate::tests::loopback_session_inputs(&root.0, &peer.url),
                coordinator,
                None,
                Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
            );
            tokio::pin!(host);
            let drive_active_to_300s = async {
                loop {
                    if peer
                        .seen()
                        .iter()
                        .rfind(|r| r.body["objects"].is_array())
                        .and_then(|r| status(r, &working_id))
                        .and_then(|e| e["phase"].as_str())
                        == Some("running")
                        && signals.has_active_work()
                    {
                        break;
                    }
                    peer.version.changed().await.unwrap();
                }
                gateway.set_health_mode(HealthMode::Silent);
                // Probe 1 -> t=25s (elapsed 0); probes 2..20 -> t=310s (elapsed 285s < 300s).
                step_silent_health_probe(&clock, &gateway, &signals, 1, Duration::from_secs(15))
                    .await;
                for probe in 2..=20_u64 {
                    step_silent_health_probe(
                        &clock,
                        &gateway,
                        &signals,
                        probe,
                        Duration::from_secs(5),
                    )
                    .await;
                }
                assert!(!root.0.join("fence-started").exists());
            };
            tokio::select! {
                result = &mut host => panic!("Host ended before 300 s active fence: {}", result.unwrap_err()),
                () = drive_active_to_300s => {}
            }
            // Probe 21 -> t=325s (elapsed 300s >= 300s) -> fences!
            let (host_res, ()) = tokio::join!(
                tokio::time::timeout(Duration::from_secs(5), &mut host),
                step_silent_health_probe(&clock, &gateway, &signals, 21, Duration::from_secs(5)),
            );
            let err = host_res
                .expect("active 300 s fence must end Host")
                .expect_err("active 300 s fence is terminal");
            assert!(root.0.join("fence-started").is_file());
            let crate::NanoHostRunFailure::OuterSession(failure) = err else {
                panic!("expected outer-session terminal failure, got {err}");
            };
            assert_eq!(
                failure.member_failure().map(|f| f.journal_tokens()),
                Some(
                    "subject=openshell-gateway observation=proof-unavailable proof=health-check-failed"
                        .to_owned()
                )
            );
        }

        // Subcase 2c: Worker runs past 90 s (to 120 s), then finishes cleanly -> same 90 s idle
        // rule fences immediately without advancing to 300 s.
        {
            let root = FixtureRoot::new("gw-fence-last-worker-end");
            let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
            coordinator.fixture_empty_stop_daemon(&root.0);
            coordinator.fixture_invalidation_reports(&root.0);
            coordinator.fixture_image_probe("/usr/bin/true".into());
            let (working, _, gateway) =
                sandbox_with_polling_worker(&mut coordinator, &root.0).await;
            let working_id = working["id"].as_str().unwrap().to_owned();
            let mut withdrawn = working.clone();
            withdrawn["want"] = json!("absent");
            let clock = Arc::new(ManualClock::new(0));
            let _watch_abort = coordinator.fixture_start_gateway_health_watch(
                gateway.endpoint.clone(),
                GatewayHealthWatchConfig::production(),
                Arc::clone(&clock) as Arc<dyn Clock>,
            );
            let signals = coordinator.gateway_health_signals();
            let stop_worker = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let stop_worker_peer = Arc::clone(&stop_worker);
            let working_peer = working.clone();
            let withdrawn_peer = withdrawn.clone();
            let mut peer = CorePeer::start(move |seen, _| {
                if seen.path.ends_with("/worker-control/harness/poll") {
                    return Reply::Status(204);
                }
                if stop_worker_peer.load(Ordering::Acquire) {
                    exchange(seen, 2, std::slice::from_ref(&withdrawn_peer))
                } else {
                    exchange(seen, 1, std::slice::from_ref(&working_peer))
                }
            })
            .await;
            let host = crate::run_sessions_fixture(
                crate::tests::loopback_session_inputs(&root.0, &peer.url),
                coordinator,
                None,
                Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
            );
            tokio::pin!(host);
            let drive_past_90s = async {
                loop {
                    if peer
                        .seen()
                        .iter()
                        .rfind(|r| r.body["objects"].is_array())
                        .and_then(|r| status(r, &working_id))
                        .and_then(|e| e["phase"].as_str())
                        == Some("running")
                        && signals.has_active_work()
                    {
                        break;
                    }
                    peer.version.changed().await.unwrap();
                }
                gateway.set_health_mode(HealthMode::Silent);
                // Probe 1 -> t=25s; probes 2..9 -> t=145s (elapsed 120s >= 90s, < 300s).
                step_silent_health_probe(&clock, &gateway, &signals, 1, Duration::from_secs(15))
                    .await;
                for probe in 2..=9_u64 {
                    step_silent_health_probe(
                        &clock,
                        &gateway,
                        &signals,
                        probe,
                        Duration::from_secs(5),
                    )
                    .await;
                }
                assert!(!root.0.join("fence-started").exists());
            };
            tokio::select! {
                result = &mut host => panic!("Host ended before last Worker stopped: {}", result.unwrap_err()),
                () = drive_past_90s => {}
            }
            // Withdraw Worker 1 -> once it stops cleanly, active_work flips false and the 90 s rule
            // fences IMMEDIATELY without advancing clock past 145 s.
            stop_worker.store(true, Ordering::Release);
            let err = tokio::time::timeout(Duration::from_secs(10), &mut host)
                .await
                .expect("finishing last Worker past 90 s unhealthy must fence immediately")
                .expect_err("fence is terminal");
            assert!(root.0.join("fence-started").is_file());
            let crate::NanoHostRunFailure::OuterSession(failure) = err else {
                panic!("expected outer-session terminal failure, got {err}");
            };
            assert_eq!(
                failure.member_failure().map(|f| f.journal_tokens()),
                Some(
                    "subject=openshell-gateway observation=proof-unavailable proof=health-check-failed"
                        .to_owned()
                )
            );
        }
    });
}

/// Case 3: A definite `/Health` reply carrying a wrong release version ends the Epoch immediately.
#[test]
fn a_gateway_health_wrong_release_fences_epoch_immediately() {
    on_a_wide_stack(|| async {
        let root = FixtureRoot::new("gw-health-wrong-release");
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        coordinator.fixture_empty_stop_daemon(&root.0);
        coordinator.fixture_invalidation_reports(&root.0);
        let (_, _, gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
        gateway.set_health_mode(HealthMode::WrongVersion("0.0.0-wrong-release".into()));
        let clock = Arc::new(ManualClock::new(0));
        let _watch_abort = coordinator.fixture_start_gateway_health_watch(
            gateway.endpoint.clone(),
            GatewayHealthWatchConfig::production(),
            Arc::clone(&clock) as Arc<dyn Clock>,
        );
        let signals = coordinator.gateway_health_signals();
        let mut peer = CorePeer::start(|seen, _| exchange(seen, 1, &[])).await;
        let host = crate::run_sessions_fixture(
            crate::tests::loopback_session_inputs(&root.0, &peer.url),
            coordinator,
            None,
            Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
        );
        tokio::pin!(host);
        let wait_ready = async {
            loop {
                if peer.seen().iter().any(|r| r.body["objects"].is_array()) {
                    break;
                }
                peer.version.changed().await.unwrap();
            }
        };
        tokio::select! {
            result = &mut host => panic!("Host ended before wrong-release probe: {}", result.unwrap_err()),
            () = wait_ready => {}
        }
        // Single first probe sees wrong version and fences immediately.
        let (host_res, ()) = tokio::join!(
            tokio::time::timeout(Duration::from_secs(5), &mut host),
            step_reply_health_probe(&clock, &gateway, &signals, 1, Duration::from_secs(15)),
        );
        let err = host_res
            .expect("wrong release version must fence immediately")
            .expect_err("wrong release fence is terminal");
        assert!(root.0.join("fence-started").is_file());
        let crate::NanoHostRunFailure::OuterSession(failure) = err else {
            panic!("expected outer-session terminal failure, got {err}");
        };
        assert_eq!(failure.reason(), "nanohost epoch member failed");
    });
}

/// Case 4: `NotServing` and gRPC refusal count identically toward the 2-probe suspicion rule,
/// while a single transient failure followed by `Healthy` resets without engaging suspicion.
#[test]
fn gateway_not_serving_and_refused_count_same_and_single_transient_resets() {
    on_a_wide_stack(|| async {
        let root = FixtureRoot::new("gw-health-not-serving-refused");
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        coordinator.fixture_empty_stop_daemon(&root.0);
        coordinator.fixture_invalidation_reports(&root.0);
        let (_, _, gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
        let clock = Arc::new(ManualClock::new(0));
        let _watch_abort = coordinator.fixture_start_gateway_health_watch(
            gateway.endpoint.clone(),
            GatewayHealthWatchConfig::production(),
            Arc::clone(&clock) as Arc<dyn Clock>,
        );
        let signals = coordinator.gateway_health_signals();

        // Single NotServing followed by Healthy resets cleanly (zero suspicion).
        gateway.set_health_mode(HealthMode::NotServing);
        step_reply_health_probe(&clock, &gateway, &signals, 1, Duration::from_secs(15)).await;
        assert!(!signals.is_suspected());
        gateway.set_health_mode(HealthMode::Healthy);
        step_reply_health_probe(&clock, &gateway, &signals, 2, Duration::from_secs(15)).await;
        assert!(!signals.is_suspected());

        // NotServing then Refused (2 consecutive non-healthy) engages suspicion, then Healthy clears.
        gateway.set_health_mode(HealthMode::NotServing);
        step_reply_health_probe(&clock, &gateway, &signals, 3, Duration::from_secs(15)).await;
        assert!(!signals.is_suspected());
        gateway.set_health_mode(HealthMode::Refused);
        step_reply_health_probe(&clock, &gateway, &signals, 4, Duration::from_secs(15)).await;
        assert!(signals.is_suspected());
        gateway.set_health_mode(HealthMode::Healthy);
        step_reply_health_probe(&clock, &gateway, &signals, 5, Duration::from_secs(15)).await;
        assert!(!signals.is_suspected());
        assert!(!root.0.join("fence-started").exists());
    });
}

/// Case 5: Unexpected termination of the Gateway health watch clears suspicion immediately and
/// fences the Epoch so new Sandboxes can never wait forever in `waitsFor: ["gateway:health"]`.
#[test]
fn gateway_health_watch_unexpected_exit_clears_suspicion_and_fences_epoch() {
    on_a_wide_stack(|| async {
        let root = FixtureRoot::new("gw-health-watch-exit");
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        coordinator.fixture_empty_stop_daemon(&root.0);
        coordinator.fixture_invalidation_reports(&root.0);
        let (_, _, gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
        gateway.set_health_mode(HealthMode::Refused);
        let clock = Arc::new(ManualClock::new(0));
        let watch_abort = coordinator.fixture_start_gateway_health_watch(
            gateway.endpoint.clone(),
            GatewayHealthWatchConfig::production(),
            Arc::clone(&clock) as Arc<dyn Clock>,
        );
        let signals = coordinator.gateway_health_signals();
        let mut peer = CorePeer::start(|seen, _| exchange(seen, 1, &[])).await;
        let host = crate::run_sessions_fixture(
            crate::tests::loopback_session_inputs(&root.0, &peer.url),
            coordinator,
            None,
            Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
        );
        tokio::pin!(host);
        let wait_and_suspect = async {
            loop {
                if peer.seen().iter().any(|r| r.body["objects"].is_array()) {
                    break;
                }
                peer.version.changed().await.unwrap();
            }
            // Engage suspicion via 2 refused probes.
            step_reply_health_probe(&clock, &gateway, &signals, 1, Duration::from_secs(15)).await;
            step_reply_health_probe(&clock, &gateway, &signals, 2, Duration::from_secs(15)).await;
            assert!(signals.is_suspected());
        };
        tokio::select! {
            result = &mut host => panic!("Host ended before unexpected watch abort: {}", result.unwrap_err()),
            () = wait_and_suspect => {}
        }

        // Unexpected watch exit: HealthWatchGuard clears suspicion AND fences the Epoch.
        watch_abort.abort();
        let err = tokio::time::timeout(Duration::from_secs(5), &mut host)
            .await
            .expect("unexpected watch exit must fence the Epoch")
            .expect_err("unexpected watch exit is terminal");
        assert!(
            !signals.is_suspected(),
            "suspicion must be cleared when health watch ends"
        );
        assert!(root.0.join("fence-started").is_file());
        let crate::NanoHostRunFailure::OuterSession(failure) = err else {
            panic!("expected outer-session terminal failure, got {err}");
        };
        assert_eq!(
            failure.member_failure().map(|f| f.journal_tokens()),
            Some(
                "subject=openshell-gateway observation=proof-unavailable proof=monitor-disconnected"
                    .to_owned()
            )
        );
    });
}
