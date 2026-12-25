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
    CorePeer, CreateFault, Reply, admit, desired, exchange, join_fixture_create, next_exit,
    open_session, post_docker_container_create, sandbox, sandbox_with_polling_worker,
    second_sandbox, status, third_sandbox_on_storage_two,
};
use crate::contract::{HostDesiredObject, HostObjectKind, HostObjectWant};
use crate::epoch_runtime::EpochCoordinator;
use crate::exec_core::{
    AttemptExitNotice, AttemptResidue, AttemptReturns, Clock, ControlAction, ControlEvent,
    ExecutorOutcome,
};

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
        let (key, deadline) = (grant.key.clone(), grant.deadline_at);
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
            let now_ms = session.clock.now_ms();
            let inventory = json!(session.control.snapshot_inventory(now_ms).unwrap());
            let objects = inventory["objects"].as_array().unwrap();
            let entry = objects.iter().find(|entry| entry["id"] == id).unwrap();
            entry["phase"].as_str().unwrap().to_owned()
        };
        let ingress = coordinator.docker_ingress_handle().unwrap();
        assert!(ingress.closed_mutations(&name).is_err());
        let bound = Duration::from_millis(crate::contract::Contract::DEADLINE_SANDBOX_RELEASE_MS);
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
        let assoc_dir = std::fs::read_dir(&volumes_root)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .find(|dir| {
                std::fs::read_to_string(dir.join("identity.json"))
                    .ok()
                    .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
                    .is_some_and(|meta| meta["storageRef"] == "storage-two")
            })
            .expect("storage-two association directory");
        let target_dir = std::fs::read_dir(assoc_dir.join("volumes"))
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .find(|path| path.is_dir())
            .expect("storage-two mounted target directory");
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
                Duration::from_millis(crate::contract::Contract::DEADLINE_SANDBOX_RELEASE_MS);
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
            assert!(session.control.is_epoch_healthy());
            assert!(!root.0.join("fence-started").exists());
        });
    }
}
