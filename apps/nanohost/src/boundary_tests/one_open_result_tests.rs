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
    open_session, sandbox, sandbox_with_polling_worker, second_sandbox, status,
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
        while gateway.calls_for("GetSandbox", &open_name) == 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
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
