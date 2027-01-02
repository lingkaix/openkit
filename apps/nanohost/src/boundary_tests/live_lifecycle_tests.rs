//! The start, the run and the stop of a Sandbox on the path that the Host runs in production.

use std::collections::BTreeMap;
use std::fs::File;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::time::Instant;

use super::core_connection_loss_tests::on_a_wide_stack;
use super::session_test_peer::FixtureRoot;
use super::test_support::session_fixture::{
    BridgeTokenEvent, CorePeer, ForeignReady, ForwardFault, Reply, Seen, StandingStream,
    StockGatewayPeer, admit, bind_collect_poll_peer, desired, exchange, next_exit, open_session,
    run_live_collect_attempt, sandbox_with_polling_worker, second_sandbox, status,
    storage_two_target_dir, third_sandbox_on_storage_two,
};
use crate::contract::{HostDesiredObject, HostObjectAbsenceProof, HostObjectKind, HostObjectWant};
use crate::durable_store::{
    ImageBackendImportError, ImageBackendImportOutcome, ImageStore, StoreLineage,
    oci_manifest_digest, test_oci_archive,
};
use crate::epoch_runtime::{DockerImageBackend, EpochCoordinator};
use crate::exec_core::{
    AttemptCancelHandle, AttemptExitNotice, AttemptGrant, AttemptId, AttemptKey, AttemptOp,
    AttemptRuntime, Clock, ControlAction, ControlEvent, EpochCancelToken, ExecCtx, ExecutorOutcome,
    LaneConfig, OwnerBudget, SecretBuf, SpawnOutcome, SystemClock,
};

/// Starts one Sandbox against a Gateway with this fault and returns the end of the attempt. With
/// `until`, the time of the attempt runs out as soon as the Gateway has seen this.
async fn start_one(
    root: &FixtureRoot,
    fault: impl FnOnce(&StockGatewayPeer, &str),
    until: Option<fn(&StockGatewayPeer) -> bool>,
) -> (AttemptExitNotice, StockGatewayPeer, String) {
    let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
    coordinator.fixture_empty_stop_daemon(&root.0);
    coordinator.fixture_invalidation_reports(&root.0);
    coordinator.fixture_image_probe("/usr/bin/true".into());
    let (_, _, gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
    let (wanted, name) = second_sandbox(&mut coordinator, &root.0);
    fault(&gateway, &name);
    let mut session = open_session(&root.0, &root.0.join("receipts"), &coordinator);
    let (grant, loans) = admit(&mut session, serde_json::from_value(wanted).unwrap());
    let deadline = grant.ctx.deadline_at();
    let spawn = ControlAction::SpawnAttempt { grant, loans };
    let applied = session.apply_control_actions(vec![spawn], None, None);
    assert!(applied.is_ok());
    if let Some(seen) = until {
        let reached = async {
            while !seen(&gateway) {
                // The attempt waits until the control loop has taken its report.
                tokio::select! {
                    Some(msg) = session.owner_rx.recv() => {
                        let _ = session.handle_owner_msg(msg, None, None);
                    }
                    () = tokio::time::sleep(Duration::from_millis(10)) => {}
                }
            }
        };
        let reached = tokio::time::timeout(Duration::from_secs(15), reached).await;
        assert!(reached.is_ok(), "the attempt must reach the Gateway");
        session.control.step(ControlEvent::Tick, deadline);
    }
    let exit = tokio::time::timeout(Duration::from_secs(20), next_exit(&mut session))
        .await
        .expect("the attempt must end");
    assert!(session.control.is_epoch_healthy());
    assert!(!root.0.join("fence-started").exists());
    (exit, gateway, name)
}

/// The Gateway accepted the Create, and then shows another Sandbox as the ready one. The Host starts
/// no Worker in it and keeps the volume for the original.
#[test]
fn a_ready_sandbox_with_a_foreign_identity_gets_no_worker() {
    for foreign in [ForeignReady::NativeId, ForeignReady::Name] {
        on_a_wide_stack(move || async move {
            let root = FixtureRoot::new("foreign-ready");
            let (exit, gateway, name) = start_one(
                &root,
                |gateway, name| gateway.report_foreign_ready(name, foreign),
                None,
            )
            .await;
            assert!(
                matches!(
                    exit.outcome(),
                    ExecutorOutcome::Unknown { .. } | ExecutorOutcome::Failed { .. }
                ),
                "{foreign:?}: {:?}",
                exit.outcome()
            );
            assert_eq!(gateway.calls_for("CreateSandbox", &name), 1);
            assert!(gateway.calls_for("GetSandbox", &name) > 0);
            assert_eq!(gateway.calls_for("ExecSandbox", &name), 0);
            assert_eq!(gateway.calls_of("CreateSshSession"), 0);
            let store = crate::durable_store::tests::test_store(&root.0.join("volumes"));
            assert_eq!(store.inspect("storage-two", 2)["state"], "attached");
        });
    }
}

fn assert_failed_bridge_token_order(
    events: &[BridgeTokenEvent],
    sandbox: &str,
    fault: ForwardFault,
) {
    let issued: Vec<(usize, &str)> = events
        .iter()
        .enumerate()
        .filter_map(|(idx, event)| match event {
            BridgeTokenEvent::Issued { sandbox: s, token } if s == sandbox => {
                Some((idx, token.as_str()))
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        issued.len(),
        1,
        "expected exactly one issued token for {sandbox}: {events:?}"
    );
    let (issued_idx, token) = issued[0];
    let total_issued = events
        .iter()
        .filter(|event| matches!(event, BridgeTokenEvent::Issued { .. }))
        .count();
    assert_eq!(
        total_issued, 1,
        "unexpected extra token issuance: {events:?}"
    );

    let forwards: Vec<(usize, &str, Option<&str>)> = events
        .iter()
        .enumerate()
        .filter_map(|(idx, event)| match event {
            BridgeTokenEvent::Forward { sandbox: s, token } => {
                Some((idx, s.as_str(), token.as_deref()))
            }
            _ => None,
        })
        .collect();
    match fault {
        ForwardFault::Refused => assert!(
            forwards.len() > 2,
            "refused forward must retry with the same token: {events:?}"
        ),
        ForwardFault::Silent => assert_eq!(
            forwards.len(),
            1,
            "a second stream beside an open silent stream is forbidden: {events:?}"
        ),
    }
    for (idx, forward_sandbox, forward_token) in &forwards {
        assert_eq!(
            *forward_sandbox, sandbox,
            "forward targeted wrong Sandbox: {events:?}"
        );
        assert_eq!(
            *forward_token,
            Some(token),
            "forward did not reuse the issued token: {events:?}"
        );
        assert!(
            *idx > issued_idx,
            "forward occurred before token issuance: {events:?}"
        );
    }
    let last_forward_idx = forwards.last().unwrap().0;

    let revokes: Vec<(usize, &str)> = events
        .iter()
        .enumerate()
        .filter_map(|(idx, event)| match event {
            BridgeTokenEvent::Revoked { token } => Some((idx, token.as_str())),
            _ => None,
        })
        .collect();
    assert_eq!(
        revokes.len(),
        1,
        "expected exactly one token revocation: {events:?}"
    );
    let (revoked_idx, revoked_token) = revokes[0];
    assert_eq!(
        revoked_token, token,
        "revoked token must match the issued token: {events:?}"
    );
    assert!(
        revoked_idx > last_forward_idx,
        "token must stay active until after the last failed forward attempt: {events:?}"
    );
}

fn assert_two_sandbox_stop_token_order(
    events: &[BridgeTokenEvent],
    kept_sandbox: &str,
    stopped_sandbox: &str,
) {
    let issued_for = |target: &str| -> (usize, String) {
        let matches: Vec<(usize, String)> = events
            .iter()
            .enumerate()
            .filter_map(|(idx, event)| match event {
                BridgeTokenEvent::Issued { sandbox, token } if sandbox == target => {
                    Some((idx, token.clone()))
                }
                _ => None,
            })
            .collect();
        assert_eq!(
            matches.len(),
            1,
            "expected exactly one issued token for {target}: {events:?}"
        );
        matches.into_iter().next().unwrap()
    };
    let (kept_issued_idx, kept_token) = issued_for(kept_sandbox);
    let (stopped_issued_idx, stopped_token) = issued_for(stopped_sandbox);
    assert_ne!(
        kept_token, stopped_token,
        "each Sandbox must receive a distinct bridge token: {events:?}"
    );

    let mut kept_forwards = Vec::new();
    let mut stopped_forwards = Vec::new();
    for (idx, event) in events.iter().enumerate() {
        if let BridgeTokenEvent::Forward { sandbox, token } = event {
            if sandbox == kept_sandbox {
                assert_eq!(
                    token.as_deref(),
                    Some(kept_token.as_str()),
                    "kept Sandbox forward used wrong token: {events:?}"
                );
                assert!(
                    idx > kept_issued_idx,
                    "kept Sandbox forward preceded issuance: {events:?}"
                );
                kept_forwards.push(idx);
            } else if sandbox == stopped_sandbox {
                assert_eq!(
                    token.as_deref(),
                    Some(stopped_token.as_str()),
                    "stopped Sandbox forward used wrong token: {events:?}"
                );
                assert!(
                    idx > stopped_issued_idx,
                    "stopped Sandbox forward preceded issuance: {events:?}"
                );
                stopped_forwards.push(idx);
            } else {
                panic!("unexpected forward for unknown Sandbox {sandbox}: {events:?}");
            }
        }
    }
    assert_eq!(
        kept_forwards.len(),
        1,
        "expected one stream for kept Sandbox {kept_sandbox}: {events:?}"
    );
    assert_eq!(
        stopped_forwards.len(),
        1,
        "expected one stream for stopped Sandbox {stopped_sandbox}: {events:?}"
    );
    let last_stopped_forward_idx = *stopped_forwards.last().unwrap();

    let revokes: Vec<(usize, &str)> = events
        .iter()
        .enumerate()
        .filter_map(|(idx, event)| match event {
            BridgeTokenEvent::Revoked { token } => Some((idx, token.as_str())),
            _ => None,
        })
        .collect();
    assert_eq!(
        revokes.len(),
        1,
        "only the stopped Sandbox token may be revoked: {events:?}"
    );
    let (revoked_idx, revoked_token) = revokes[0];
    assert_eq!(
        revoked_token, stopped_token,
        "revoked token must belong to stopped Sandbox {stopped_sandbox}, not {kept_sandbox}: {events:?}"
    );
    assert!(
        revoked_idx > last_stopped_forward_idx,
        "stopped Sandbox token must be revoked after its forward: {events:?}"
    );
}

/// The stream into the Sandbox never works. The Host tries with the one token that it got, one stream
/// at a time, and revokes this token when its time is over.
#[test]
fn a_bridge_that_never_opens_uses_one_token_and_revokes_it() {
    for fault in [ForwardFault::Refused, ForwardFault::Silent] {
        on_a_wide_stack(move || async move {
            let root = FixtureRoot::new("bridge-never-opens");
            let seen: fn(&StockGatewayPeer) -> bool = match fault {
                ForwardFault::Refused => |gateway| gateway.forward_tokens().len() > 2,
                ForwardFault::Silent => |gateway| !gateway.forward_tokens().is_empty(),
            };
            let (exit, gateway, name) =
                start_one(&root, |gateway, _| gateway.fail_forwards(fault), Some(seen)).await;
            assert!(
                !matches!(exit.outcome(), ExecutorOutcome::Succeeded { .. }),
                "{fault:?}: {:?}",
                exit.outcome()
            );
            assert_eq!(gateway.calls_of("CreateSshSession"), 1);
            assert_failed_bridge_token_order(&gateway.bridge_events(), &name, fault);
        });
    }
}

/// Runs the Host with one Sandbox that works all the time and a second one; `change` happens at the Gateway when both run, `want` is what Core then wants for the second one, and the helper returns the Gateway, every phase reported by the second Sandbox upon reaching `end`, and both Sandbox names.
async fn run_two(
    root: &FixtureRoot,
    want: &str,
    end: &'static str,
    change: impl FnOnce(&StockGatewayPeer, &str),
) -> (StockGatewayPeer, Vec<String>, String, String) {
    let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
    coordinator.fixture_empty_stop_daemon(&root.0);
    coordinator.fixture_invalidation_reports(&root.0);
    coordinator.fixture_image_probe("/usr/bin/true".into());
    let (working, _, gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
    let working_name =
        crate::contract::sandbox_name(working["spec"]["sandboxId"].as_str().unwrap()).unwrap();
    let (second, name) = second_sandbox(&mut coordinator, &root.0);
    let working_id = working["id"].as_str().unwrap().to_owned();
    let second_id = second["id"].as_str().unwrap().to_owned();
    let mut later = second.clone();
    later["want"] = json!(want);

    let phase = |seen: &Seen, id: &str| {
        let entry = status(seen, id)?;
        entry["phase"].as_str().map(str::to_owned)
    };
    let (first_of_core, second_of_core) = (working_id.clone(), second_id.clone());
    let mut revision = 1;
    let mut peer = CorePeer::start(move |seen, _| {
        if seen.path.ends_with("/worker-control/harness/poll") {
            return Reply::Status(204);
        }
        let running = |id| phase(seen, id).as_deref() == Some("running");
        if revision == 1 && running(&first_of_core) {
            revision = 2;
        } else if revision == 2 && running(&second_of_core) {
            revision = 3;
        }
        match revision {
            1 => exchange(seen, 1, std::slice::from_ref(&working)),
            2 => exchange(seen, 2, &[working.clone(), second.clone()]),
            _ => exchange(seen, 3, &[working.clone(), later.clone()]),
        }
    })
    .await;
    let host = crate::run_sessions_fixture(
        crate::tests::loopback_session_inputs(&root.0, &peer.url),
        coordinator,
        None,
        Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
    );
    let watched = async {
        let mut change = Some(change);
        let mut answered = None;
        loop {
            let seen = peer.seen();
            let exchanges = || {
                seen.iter()
                    .filter(|request| request.body["objects"].is_array())
            };
            let phases: Vec<String> = exchanges()
                .filter_map(|request| phase(request, &second_id))
                .collect();
            let last = phases.last().map(String::as_str);
            if last == Some("running")
                && let Some(change) = change.take()
            {
                change(&gateway, &name);
            }
            if change.is_none() && last == Some(end) {
                let polls = gateway.answered_polls.load(Ordering::SeqCst);
                // The Worker of the first Sandbox still gets answers after that.
                if polls > *answered.get_or_insert(polls) {
                    let mut first = exchanges().filter_map(|request| phase(request, &working_id));
                    assert_eq!(first.next_back().as_deref(), Some("running"));
                    assert!(!root.0.join("fence-started").exists());
                    break phases;
                }
            }
            peer.version.changed().await.unwrap();
        }
    };
    let phases = tokio::select! {
        biased;
        ended = host => panic!("the Host ended: {}", ended.unwrap_err()),
        watched = tokio::time::timeout(Duration::from_secs(30), watched) => watched,
    };
    let last: Option<Value> = peer.seen().into_iter().rev().find_map(|request| {
        let objects = &request.body["objects"];
        objects.is_array().then(|| objects.clone())
    });
    let phases = phases.unwrap_or_else(|_| panic!("the second Sandbox must be {end}: {last:?}"));
    (gateway, phases, working_name, name)
}

/// A Sandbox whose Worker or whose way to Core is gone is unknown, and only this Sandbox.
#[test]
fn the_end_of_one_standing_stream_makes_only_its_sandbox_unknown() {
    for stream in [StandingStream::Response, StandingStream::Route] {
        on_a_wide_stack(move || async move {
            let root = FixtureRoot::new("standing-stream-ends");
            run_two(&root, "run", "unknown", |gateway, name| {
                gateway.end_stream(name, stream);
            })
            .await;
        });
    }
}

/// The stop closes the bridge itself. This is no loss of the Sandbox, and only the stopped Sandbox token is revoked after its forward.
#[test]
fn a_stop_closes_the_bridge_without_a_loss_and_revokes_its_token() {
    on_a_wide_stack(|| async {
        let root = FixtureRoot::new("stop-closes-bridge");
        let (gateway, phases, working_name, second_name) =
            run_two(&root, "absent", "absent", |_, _| {}).await;
        assert!(
            !phases.iter().any(|phase| phase == "unknown"),
            "a wanted stop was reported as a loss: {phases:?}"
        );
        assert_two_sandbox_stop_token_order(&gateway.bridge_events(), &working_name, &second_name);
    });
}

/// When a running Sandbox occupies a Volume place (`vol:storage-two`), a second Create targeting that occupied place waits in `queued` phase and sends zero requests to the Gateway.
#[test]
fn an_occupied_place_holds_a_second_create_without_calling_the_gateway() {
    on_a_wide_stack(|| async {
        let root = FixtureRoot::new("occupied-place-no-gateway");
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        coordinator.fixture_empty_stop_daemon(&root.0);
        coordinator.fixture_invalidation_reports(&root.0);
        coordinator.fixture_image_probe("/usr/bin/true".into());
        let (working, _, gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
        let (second, second_name) = second_sandbox(&mut coordinator, &root.0);
        let (third, third_name) = third_sandbox_on_storage_two(&coordinator);
        let working_id = working["id"].as_str().unwrap().to_owned();
        let second_id = second["id"].as_str().unwrap().to_owned();
        let third_id = third["id"].as_str().unwrap().to_owned();

        let (first_of_core, second_of_core) = (working_id.clone(), second_id.clone());
        let mut revision = 1;
        let mut peer = CorePeer::start(move |seen, _| {
            if seen.path.ends_with("/worker-control/harness/poll") {
                return Reply::Status(204);
            }
            let phase = |id| status(seen, id).and_then(|entry| entry["phase"].as_str());
            if revision == 1 && phase(&first_of_core) == Some("running") {
                revision = 2;
            } else if revision == 2 && phase(&second_of_core) == Some("running") {
                revision = 3;
            }
            match revision {
                1 => exchange(seen, 1, std::slice::from_ref(&working)),
                2 => exchange(seen, 2, &[working.clone(), second.clone()]),
                _ => exchange(seen, 3, &[working.clone(), second.clone(), third.clone()]),
            }
        })
        .await;
        let host = crate::run_sessions_fixture(
            crate::tests::loopback_session_inputs(&root.0, &peer.url),
            coordinator,
            None,
            Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
        );
        let observed = async {
            let mut polls_after_queued = None;
            loop {
                let seen = peer.seen();
                let last_exchange = seen
                    .iter()
                    .rfind(|request| request.body["objects"].is_array());
                if let Some(request) = last_exchange
                    && let Some(second_entry) = status(request, &second_id)
                    && let Some(third_entry) = status(request, &third_id)
                    && second_entry["phase"] == "running"
                {
                    assert_eq!(
                        third_entry["phase"], "queued",
                        "occupied place must hold the second Create in queued phase: {third_entry:?}"
                    );
                    assert_eq!(
                        third_entry["waitsFor"],
                        json!(["vol:storage-two"]),
                        "occupied place must report waitsFor=[vol:storage-two]: {third_entry:?}"
                    );
                    let polls = gateway.answered_polls.load(Ordering::SeqCst);
                    if polls >= polls_after_queued.get_or_insert(polls).saturating_add(2) {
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
            done = tokio::time::timeout(Duration::from_secs(20), observed) => done,
        };
        assert!(
            done.is_ok(),
            "occupied Volume place must keep the competing Create queued while running Workers keep polling"
        );
        assert_eq!(gateway.calls_for("CreateSandbox", &second_name), 1);
        assert_eq!(gateway.calls_for("CreateSandbox", &third_name), 0);
        assert_eq!(gateway.calls_for("GetSandbox", &third_name), 0);
        assert_eq!(gateway.calls_for("CreateSshSession", &third_name), 0);
    });
}

/// Minimal UNIX socket that records incoming Docker requests, answers `/_ping`, and holds `/containers/json` silently until the client closes.
struct SilentDockerSocket {
    socket: PathBuf,
    requests: Arc<Mutex<Vec<String>>>,
    entered: Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
    closed: tokio::sync::watch::Receiver<bool>,
    task: tokio::task::JoinHandle<()>,
}

impl SilentDockerSocket {
    fn start(socket: PathBuf) -> Self {
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        let requests = Arc::new(Mutex::new(Vec::<String>::new()));
        let requests_srv = Arc::clone(&requests);
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let entered_srv = Arc::new(Mutex::new(Some(entered_tx)));
        let (closed_tx, closed_rx) = tokio::sync::watch::channel(false);
        let task = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            while let Ok((mut stream, _)) = listener.accept().await {
                let requests_conn = Arc::clone(&requests_srv);
                let entered_conn = Arc::clone(&entered_srv);
                let closed_conn = closed_tx.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0_u8; 1024];
                    loop {
                        match stream.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => {
                                buf.extend_from_slice(&chunk[..n]);
                                if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() > 8192 {
                                    break;
                                }
                            }
                        }
                    }
                    let req_text = String::from_utf8_lossy(&buf);
                    let first_line = req_text.lines().next().unwrap_or("").to_owned();
                    requests_conn.lock().unwrap().push(first_line.clone());
                    if first_line.contains("/_ping") {
                        let _ = stream
                            .write_all(
                                b"HTTP/1.1 200 OK\r\napi-version: 1.44\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK",
                            )
                            .await;
                        return;
                    }
                    if first_line.contains("/containers/json") {
                        if let Some(tx) = entered_conn.lock().unwrap().take() {
                            let _ = tx.send(());
                        }
                        while matches!(stream.read(&mut chunk).await, Ok(n) if n > 0) {}
                        let _ = closed_conn.send(true);
                    }
                });
            }
        });
        Self {
            socket,
            requests,
            entered: Mutex::new(Some(entered_rx)),
            closed: closed_rx,
            task,
        }
    }

    fn take_entered(&self) -> tokio::sync::oneshot::Receiver<()> {
        self.entered.lock().unwrap().take().unwrap()
    }

    fn requests(&self) -> Vec<String> {
        self.requests.lock().unwrap().clone()
    }
}

impl Drop for SilentDockerSocket {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// On the live Stop path, resource numbers are observed through `/usr/bin/docker` before the container is removed, and the resulting ExactStop proof carries the observed summary.
#[test]
fn resource_summary_is_collected_before_container_removal_on_live_stop() {
    on_a_wide_stack(|| async {
        let root = FixtureRoot::new("resource-summary-order");
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        let daemon = coordinator.fixture_stateful_stop_daemon(&root.0, false);
        coordinator.fixture_invalidation_reports(&root.0);
        coordinator.fixture_image_probe("/usr/bin/true".into());
        let (_poll_peer, poll_driver, _session_sender) = bind_collect_poll_peer(
            &coordinator,
            json!({"runtimeEnv": [], "loopbackDigests": ["a".repeat(64), "b".repeat(64)]}),
        )
        .await;
        let (_, _, _gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
        let (second, name) = second_sandbox(&mut coordinator, &root.0);
        let second_obj: HostDesiredObject = serde_json::from_value(second).unwrap();
        let mut session = open_session(&root.0, &root.0.join("receipts"), &coordinator);
        let (grant, loans) = admit(&mut session, second_obj.clone());
        assert!(
            session
                .apply_control_actions(
                    vec![ControlAction::SpawnAttempt { grant, loans }],
                    None,
                    None
                )
                .is_ok()
        );
        let start_exit = tokio::time::timeout(Duration::from_secs(15), next_exit(&mut session))
            .await
            .expect("initial Sandbox create must finish");
        assert!(session.handle_attempt_exit(start_exit, None, None).is_ok());
        let native_id = session
            .control
            .sandbox_facts(&second_obj.id)
            .and_then(|facts| facts.native_id.clone())
            .expect("admitted Sandbox must carry a native_id");

        let cid = "a".repeat(64);
        daemon.containers.lock().unwrap().insert(
            cid,
            BTreeMap::from([
                ("openshell.ai/managed-by".into(), "openshell".into()),
                ("openshell.ai/sandbox-namespace".into(), "default".into()),
                ("openshell.ai/isolation-role".into(), "sandbox".into()),
                ("openshell.ai/sandbox-id".into(), native_id),
                ("openshell.ai/sandbox-name".into(), name),
            ]),
        );

        let now = session.clock.now();
        let stop_actions = desired(
            &mut session,
            HostDesiredObject {
                want: HostObjectWant::Absent,
                ..second_obj.clone()
            },
            now,
        );
        assert!(
            session
                .apply_control_actions(stop_actions, None, None)
                .is_ok()
        );
        let stop_exit = tokio::time::timeout(Duration::from_secs(15), next_exit(&mut session))
            .await
            .expect("live Stop must complete");
        let ExecutorOutcome::Absent { proof } = stop_exit.outcome() else {
            panic!(
                "expected Absent outcome with ExactStop proof, got {:?}",
                stop_exit.outcome()
            );
        };
        let HostObjectAbsenceProof::ExactStop {
            resource_summary, ..
        } = proof.as_wire_proof()
        else {
            panic!("expected ExactStop proof, got {proof:?}");
        };
        assert_eq!(
            resource_summary.as_ref(),
            Some(&json!({"backendOomKilled": false, "exitState": "exited"}))
        );
        let events = daemon.request_order.lock().unwrap().clone();
        let docker_ls_pos = events
            .iter()
            .position(|e| e == "docker-ls")
            .expect("stand-in must observe /usr/bin/docker container ls");
        let inspect_positions: Vec<usize> = events
            .iter()
            .enumerate()
            .filter_map(|(idx, e)| (e == "docker-inspect").then_some(idx))
            .collect();
        let delete_pos = events
            .iter()
            .position(|e| e == "delete")
            .expect("stand-in must observe container DELETE");
        assert!(
            inspect_positions.len() >= 2,
            "stand-in must see both /usr/bin/docker inspect calls before deletion: {events:?}"
        );
        assert!(
            docker_ls_pos < delete_pos && inspect_positions.iter().all(|&pos| pos < delete_pos),
            "every /usr/bin/docker observation call must finish before container DELETE: {events:?}"
        );
        assert!(daemon.containers.lock().unwrap().is_empty());
        poll_driver.abort();
    });
}

fn spawn_silent_resource_observation(
    label: &'static str,
    attempt_num: u64,
    budget_ms: u64,
    socket: PathBuf,
) -> (
    AttemptCancelHandle,
    tokio::sync::oneshot::Receiver<Option<Value>>,
    tokio::sync::mpsc::UnboundedReceiver<crate::exec_core::AttemptExitNotice>,
) {
    let clock: Arc<dyn Clock> = Arc::new(SystemClock::new());
    let cancel = AttemptCancelHandle::new();
    let ctx = ExecCtx::bind(
        AttemptId::for_test(attempt_num),
        OwnerBudget::new(budget_ms, None, None),
        clock.now(),
        clock,
        cancel.clone(),
        EpochCancelToken::new(),
    );
    let (runtime, done_rx, reaper_rx) = AttemptRuntime::new(LaneConfig::new(1, 1));
    runtime.spawn_reaper(reaper_rx);
    let grant = AttemptGrant::for_unit_test(
        AttemptKey::new(label, AttemptId::for_test(attempt_num)),
        HostObjectKind::Sandbox,
        AttemptOp::StopObject,
        Value::Null,
        ctx,
        None,
    );
    let (res_tx, res_rx) = tokio::sync::oneshot::channel();
    assert!(matches!(
        runtime.spawn(
            grant,
            crate::exec_core::test_points::empty_loans_for_test(),
            move |_g, _l, handle| async move {
                let value = crate::observe::Observation::before_delete(
                    &handle,
                    &socket,
                    label,
                    "nh-observe",
                )
                .await;
                let _ = res_tx.send(value);
                crate::exec_core::AttemptWorkResult::simple(
                    ExecutorOutcome::Succeeded {
                        result: Value::Null,
                    },
                    crate::exec_core::AttemptResidue::None,
                )
            },
        ),
        SpawnOutcome::Registered { .. }
    ));
    (cancel, res_rx, done_rx)
}

/// Live `Observation::before_delete` honors a shorter remaining attempt budget (< 1 s) instead of waiting out the full 1 s cap.
#[test]
fn resource_summary_honors_shorter_remaining_attempt_budget() {
    on_a_wide_stack(|| async {
        let root = FixtureRoot::new("resource-summary-short-budget");
        let stand_in = SilentDockerSocket::start(root.0.join("short.sock"));
        let entered_rx = stand_in.take_entered();
        let started = Instant::now();
        let (_cancel, res_rx, mut done_rx) =
            spawn_silent_resource_observation("obs-short", 1, 500, stand_in.socket.clone());
        let result = tokio::time::timeout(Duration::from_secs(3), res_rx)
            .await
            .expect("short-budget observation must finish")
            .unwrap();
        let elapsed = started.elapsed();
        let done = tokio::time::timeout(Duration::from_secs(3), done_rx.recv())
            .await
            .expect("short-budget attempt must emit a completion notice");
        assert!(
            done.is_some(),
            "short-budget attempt completion channel must not close without a notice"
        );
        assert!(result.is_none());
        let entered = tokio::time::timeout(Duration::from_millis(500), entered_rx)
            .await
            .expect("stand-in must observe /usr/bin/docker list request within timeout");
        assert!(
            entered.is_ok(),
            "stand-in must observe /usr/bin/docker list request: {:?}",
            stand_in.requests()
        );
        assert!(
            elapsed < Duration::from_millis(900),
            "observation must honor the 500 ms remaining budget instead of waiting 1 s: {elapsed:?}"
        );
    });
}

/// Live `Observation::before_delete` does not start `/usr/bin/docker` after the attempt deadline has already expired.
#[test]
fn resource_summary_does_not_start_after_expired_deadline() {
    on_a_wide_stack(|| async {
        let root = FixtureRoot::new("resource-summary-expired");
        let stand_in = SilentDockerSocket::start(root.0.join("expired.sock"));
        let (_cancel, res_rx, mut done_rx) =
            spawn_silent_resource_observation("obs-expired", 2, 0, stand_in.socket.clone());
        let result = tokio::time::timeout(Duration::from_secs(3), res_rx)
            .await
            .expect("expired observation must return immediately")
            .unwrap();
        let done = tokio::time::timeout(Duration::from_secs(3), done_rx.recv())
            .await
            .expect("expired attempt must emit a completion notice");
        assert!(
            done.is_some(),
            "expired attempt completion channel must not close without a notice"
        );
        assert!(result.is_none());
        assert!(
            stand_in.requests().is_empty(),
            "expired observation must not start /usr/bin/docker: {:?}",
            stand_in.requests()
        );
    });
}

/// Cancelling a live `Observation::before_delete` stops promptly before the 1 s cap and kills and reaps `/usr/bin/docker`.
#[test]
fn resource_summary_cancellation_kills_and_reaps_docker() {
    on_a_wide_stack(|| async {
        let root = FixtureRoot::new("resource-summary-cancel");
        let mut stand_in = SilentDockerSocket::start(root.0.join("cancel.sock"));
        let entered_rx = stand_in.take_entered();
        let (cancel, res_rx, mut done_rx) =
            spawn_silent_resource_observation("obs-cancel", 3, 10_000, stand_in.socket.clone());
        tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("stand-in must see /usr/bin/docker request before cancel")
            .unwrap();
        let cancelled_at = Instant::now();
        cancel.cancel();
        let result = tokio::time::timeout(Duration::from_secs(3), res_rx)
            .await
            .expect("cancelled observation must exit promptly")
            .unwrap();
        let elapsed = cancelled_at.elapsed();
        let done = tokio::time::timeout(Duration::from_secs(3), done_rx.recv())
            .await
            .expect("cancelled attempt must emit a completion notice");
        assert!(
            done.is_some(),
            "cancelled attempt completion channel must not close without a notice"
        );
        assert!(result.is_none());
        assert!(
            elapsed < Duration::from_millis(900),
            "cancelled observation must not wait out the 1 s cap: {elapsed:?}"
        );
        tokio::time::timeout(Duration::from_secs(3), stand_in.closed.wait_for(|v| *v))
            .await
            .expect("killed /usr/bin/docker child must close its stand-in socket")
            .unwrap();
    });
}

fn write_executable_script(path: &Path, body: &str) {
    std::fs::write(path, body).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

fn open_admitted_image_store(root: &Path, content: &[u8]) -> (ImageStore, String) {
    let archive = test_oci_archive(content);
    let digest = oci_manifest_digest(&archive).expect("fixture manifest digest");
    let archive_path = root.join("fixture.oci.tar");
    std::fs::write(&archive_path, archive).unwrap();
    let store = ImageStore::open(
        root.join("store"),
        root.join("epoch"),
        &[root.join("credentials")],
    )
    .expect("isolated store");
    store
        .admit_oci_file(
            &digest,
            File::open(&archive_path).unwrap(),
            StoreLineage::Registry(format!("ghcr.io/openkit/worker@{digest}")),
            1,
        )
        .expect("verified fixture");
    (store, digest)
}

fn image_exec_ctx(budget_ms: u64) -> ExecCtx {
    let clock: Arc<dyn Clock> = Arc::new(SystemClock::new());
    ExecCtx::bind(
        AttemptId::for_test(77),
        OwnerBudget::new(budget_ms, None, None),
        clock.now(),
        clock,
        AttemptCancelHandle::new(),
        EpochCancelToken::new(),
    )
}

fn image_import_fixture(
    label: &str,
    content: &[u8],
    script_body: impl FnOnce(&Path, &str) -> String,
) -> (FixtureRoot, ImageStore, String, DockerImageBackend, PathBuf) {
    let root = FixtureRoot::new(label);
    let (store, digest) = open_admitted_image_store(&root.0, content);
    let events = root.0.join("docker-events.log");
    let script = root.0.join("docker-fixture.sh");
    write_executable_script(&script, &script_body(&events, &digest));
    let backend = DockerImageBackend::new(root.0.join("d.sock"))
        .with_probe_fixture(script, Duration::from_secs(5));
    (root, store, digest, backend, events)
}

/// Live `DockerImageBackend::import_attempt_image_with_ctx` stops before asking Docker when the local store is missing or damaged, even when Docker would report a hit.
#[test]
fn image_import_missing_or_damaged_store_stops_before_docker_even_on_hit() {
    let (root, store, digest, backend, events) = image_import_fixture(
        "import-missing-damaged",
        b"verified-image-bytes",
        |ev, d| {
            format!(
                "#!/bin/sh\necho \"$*\" >> '{}'\nprintf '%s\\n' '{}'\nexit 0\n",
                ev.display(),
                d
            )
        },
    );

    let missing_digest = format!("sha256:{}", "f".repeat(64));
    let contacted = AtomicBool::new(false);
    assert_eq!(
        backend.import_attempt_image_with_ctx(
            &store,
            &missing_digest,
            &image_exec_ctx(5_000),
            &contacted
        ),
        Err(ImageBackendImportError::FailedBeforeContact)
    );
    assert!(!contacted.load(Ordering::SeqCst));
    assert!(
        !events.exists(),
        "missing store entry must stop before Docker is asked"
    );

    let content_file = std::fs::read_dir(root.0.join("store").join("content"))
        .unwrap()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .find(|path| path.is_file())
        .expect("admitted content archive in ImageStore");
    std::fs::write(&content_file, b"corrupted store archive").unwrap();
    let contacted = AtomicBool::new(false);
    assert_eq!(
        backend.import_attempt_image_with_ctx(&store, &digest, &image_exec_ctx(5_000), &contacted),
        Err(ImageBackendImportError::FailedBeforeContact)
    );
    assert!(!contacted.load(Ordering::SeqCst));
    assert!(
        !events.exists(),
        "damaged store entry must stop before Docker is asked"
    );
}

/// Live `DockerImageBackend::import_attempt_image_with_ctx` imports nothing when Docker already holds the exact verified digest.
#[test]
fn image_import_exact_hit_imports_nothing() {
    let (_root, store, digest, backend, events) = image_import_fixture(
        "import-exact-hit",
        b"exact-hit-bytes",
        |ev, d| {
            format!(
                "#!/bin/sh\necho \"$*\" >> '{}'\nif [ \"$2\" = \"inspect\" ] && [ \"$3\" = \"--format\" ]; then printf '%s\\n' '{}'; exit 0; fi\nif [ \"$2\" = \"inspect\" ]; then exit 0; fi\nexit 1\n",
                ev.display(),
                d
            )
        },
    );
    let contacted = AtomicBool::new(false);
    assert_eq!(
        backend.import_attempt_image_with_ctx(&store, &digest, &image_exec_ctx(5_000), &contacted),
        Ok(ImageBackendImportOutcome::AlreadyPresent)
    );
    assert!(!contacted.load(Ordering::SeqCst));
    let log = std::fs::read_to_string(&events).unwrap();
    assert!(
        !log.contains("load"),
        "exact hit must not invoke docker load: {log}"
    );
}

/// Live `DockerImageBackend::import_attempt_image_with_ctx` fails before contact when Docker reports a hit with a mismatched digest.
#[test]
fn image_import_wrong_digest_on_hit_fails_before_contact() {
    let wrong_digest = format!("sha256:{}", "0".repeat(64));
    let (_root, store, digest, backend, events) = image_import_fixture(
        "import-hit-mismatch",
        b"hit-mismatch-bytes",
        |ev, _| {
            format!(
                "#!/bin/sh\necho \"$*\" >> '{}'\nif [ \"$2\" = \"inspect\" ] && [ \"$3\" = \"--format\" ]; then printf '%s\\n' '{}'; exit 0; fi\nif [ \"$2\" = \"inspect\" ]; then exit 0; fi\nexit 1\n",
                ev.display(),
                wrong_digest
            )
        },
    );
    let contacted = AtomicBool::new(false);
    assert_eq!(
        backend.import_attempt_image_with_ctx(&store, &digest, &image_exec_ctx(5_000), &contacted),
        Err(ImageBackendImportError::FailedBeforeContact)
    );
    assert!(!contacted.load(Ordering::SeqCst));
    let log = std::fs::read_to_string(&events).unwrap();
    assert!(
        !log.contains("load"),
        "hit digest mismatch must fail before load contact: {log}"
    );
}

/// Live `DockerImageBackend::import_attempt_image_with_ctx` fails after contact when post-load inspect reports a mismatched digest.
#[test]
fn image_import_wrong_digest_after_load_fails_after_contact() {
    let wrong_digest = format!("sha256:{}", "0".repeat(64));
    let (_root, store, digest, backend, events) = image_import_fixture(
        "import-post-load-mismatch",
        b"post-load-mismatch-bytes",
        |ev, _| {
            format!(
                "#!/bin/sh\necho \"$*\" >> '{}'\nif [ \"$2\" = \"inspect\" ] && [ \"$3\" = \"--format\" ]; then printf '%s\\n' '{}'; exit 0; fi\nif [ \"$2\" = \"inspect\" ]; then exit 1; fi\nif [ \"$2\" = \"load\" ]; then cat >/dev/null; exit 0; fi\nexit 1\n",
                ev.display(),
                wrong_digest
            )
        },
    );
    let contacted = AtomicBool::new(false);
    assert_eq!(
        backend.import_attempt_image_with_ctx(&store, &digest, &image_exec_ctx(5_000), &contacted),
        Err(ImageBackendImportError::ImportAfterContact)
    );
    assert!(contacted.load(Ordering::SeqCst));
    let log = std::fs::read_to_string(&events).unwrap();
    assert!(
        log.contains("load"),
        "post-load mismatch must have run docker load: {log}"
    );
}

/// Live `DockerImageBackend::import_attempt_image_with_ctx` stops before contact when the attempt deadline has already expired.
#[test]
fn image_import_expired_deadline_stops_before_contact() {
    let (_root, store, digest, backend, events) =
        image_import_fixture("import-expired-deadline", b"expired-bytes", |ev, _| {
            format!("#!/bin/sh\necho \"$*\" >> '{}'\nexit 1\n", ev.display())
        });
    let contacted = AtomicBool::new(false);
    assert_eq!(
        backend.import_attempt_image_with_ctx(&store, &digest, &image_exec_ctx(0), &contacted),
        Err(ImageBackendImportError::DeadlineBeforeContact)
    );
    assert!(!contacted.load(Ordering::SeqCst));
    assert!(
        !events.exists(),
        "expired deadline must not spawn docker before failing"
    );
}

/// Live `DockerImageBackend::import_attempt_image_with_ctx` kills and reaps a slow `docker image load` child at the original attempt deadline.
#[test]
fn image_import_original_deadline_kills_and_reaps_slow_load() {
    let root = FixtureRoot::new("import-deadline-reap");
    let (store, digest) = open_admitted_image_store(&root.0, b"deadline-reap-bytes");
    let events = root.0.join("docker-events.log");
    let pid_file = root.0.join("load-child.pid");
    let script = root.0.join("docker-slow-load.sh");
    write_executable_script(
        &script,
        &format!(
            "#!/bin/sh\necho \"$*\" >> '{}'\nif [ \"$2\" = \"inspect\" ]; then exit 1; fi\nif [ \"$2\" = \"load\" ]; then echo $$ > '{}'; exec sleep 20; fi\nexit 1\n",
            events.display(),
            pid_file.display()
        ),
    );
    let backend = DockerImageBackend::new(root.0.join("d.sock"))
        .with_probe_fixture(script, Duration::from_secs(5));
    let contacted = AtomicBool::new(false);
    let started = std::time::Instant::now();
    assert_eq!(
        backend.import_attempt_image_with_ctx(&store, &digest, &image_exec_ctx(1_000), &contacted),
        Err(ImageBackendImportError::ImportAfterContact)
    );
    assert!(contacted.load(Ordering::SeqCst));
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "slow load must stop promptly at the 1 s original deadline instead of sleeping 20 s: {:?}",
        started.elapsed()
    );
    let pid: i32 = std::fs::read_to_string(&pid_file)
        .expect("load child must record its pid before deadline")
        .trim()
        .parse()
        .unwrap();
    let alive = unsafe { libc::kill(pid, 0) };
    assert_eq!(
        alive, -1,
        "timed-out docker load child pid {pid} must be killed and reaped"
    );
    assert_eq!(
        std::io::Error::last_os_error().raw_os_error(),
        Some(libc::ESRCH)
    );
}

/// Live `run_transfer_collect_attempt` refuses when the Sandbox is missing or unproved even though storage agrees, succeeds for a proved control, and refuses when a Provider secret view is revoked before scanning.
#[test]
fn collection_runs_only_for_a_proved_sandbox_and_refuses_missing_provider_proof() {
    on_a_wide_stack(|| async {
        let root = FixtureRoot::new("collect-proved-sandbox");
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        coordinator.fixture_empty_stop_daemon(&root.0);
        coordinator.fixture_invalidation_reports(&root.0);
        coordinator.fixture_image_probe("/usr/bin/true".into());
        let (poll_peer, poll_driver, session_sender) = bind_collect_poll_peer(
            &coordinator,
            json!({"runtimeEnv": [], "loopbackDigests": ["a".repeat(64), "b".repeat(64)]}),
        )
        .await;
        let (_, _, gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
        let (second, name) = second_sandbox(&mut coordinator, &root.0);
        let second_obj: HostDesiredObject = serde_json::from_value(second).unwrap();
        let mut session = open_session(&root.0, &root.0.join("receipts"), &coordinator);
        let (grant, loans) = admit(&mut session, second_obj.clone());
        assert!(
            session
                .apply_control_actions(
                    vec![ControlAction::SpawnAttempt { grant, loans }],
                    None,
                    None
                )
                .is_ok()
        );
        let start_exit = tokio::time::timeout(Duration::from_secs(15), next_exit(&mut session))
            .await
            .expect("Sandbox create must finish before collection");
        assert!(session.handle_attempt_exit(start_exit, None, None).is_ok());
        let facts = session
            .control
            .sandbox_facts(&second_obj.id)
            .cloned()
            .expect("running Sandbox must have SandboxFacts");

        // Seed a real file inside storage-two's worktree slotA so a proved baseline collection succeeds.
        let target_dir = storage_two_target_dir(&root.0.join("volumes"));
        let worktree = target_dir.join("worktrees/slotA");
        std::fs::create_dir_all(&worktree).unwrap();
        std::fs::write(worktree.join("note.txt"), b"live collection content\n").unwrap();

        let run_collect =
            |req_id: String,
             attempt_num: u64,
             scan_root: PathBuf,
             sandbox_facts: Option<crate::exec_core::SandboxFacts>,
             provider_views: Vec<crate::exec_core::RevocableView>| {
                run_live_collect_attempt(
                    &coordinator,
                    &poll_peer,
                    &session_sender,
                    &facts,
                    req_id,
                    attempt_num,
                    scan_root,
                    sandbox_facts,
                    provider_views,
                )
            };

        // 1. Storage agrees, Sandbox facts missing: refused before Gateway lookup or scan.
        let scan_missing = root.0.join("scan-missing-facts");
        let get_before = gateway.calls_for("GetSandbox", &name);
        let notice = run_collect("11".repeat(32), 11, scan_missing.clone(), None, Vec::new()).await;
        assert!(
            matches!(notice.outcome(), ExecutorOutcome::Succeeded { result } if result["outcome"] == "effect_failed"),
            "missing sandbox_facts must refuse: {:?}",
            notice.outcome()
        );
        assert_eq!(gateway.calls_for("GetSandbox", &name), get_before);
        assert!(!scan_missing.exists());

        // 2a. Storage agrees, Sandbox reports foreign identity at Gateway: refused with zero scan.
        gateway.report_foreign_ready(&name, ForeignReady::NativeId);
        let scan_foreign = root.0.join("scan-foreign");
        let get_before = gateway.calls_for("GetSandbox", &name);
        let notice = run_collect(
            "22".repeat(32),
            12,
            scan_foreign.clone(),
            Some(facts.clone()),
            Vec::new(),
        )
        .await;
        gateway.clear_foreign_ready();
        assert!(
            matches!(notice.outcome(), ExecutorOutcome::Succeeded { result } if result["outcome"] == "effect_failed"),
            "foreign Sandbox identity must refuse collection: {:?}",
            notice.outcome()
        );
        assert!(gateway.calls_for("GetSandbox", &name) > get_before);
        assert!(!scan_foreign.exists());

        // 2b. Storage agrees, Sandbox absent at Gateway (NotFound): refused with zero scan.
        let saved_record = gateway
            .remove_sandbox(&name)
            .expect("created Sandbox must exist in stand-in Gateway");
        let scan_absent = root.0.join("scan-absent-gw");
        let get_before = gateway.calls_for("GetSandbox", &name);
        let notice = run_collect(
            "33".repeat(32),
            13,
            scan_absent.clone(),
            Some(facts.clone()),
            Vec::new(),
        )
        .await;
        gateway.insert_late_sandbox(&name, &saved_record.0, saved_record.1);
        assert!(
            matches!(notice.outcome(), ExecutorOutcome::Succeeded { result } if result["outcome"] == "effect_failed"),
            "missing Gateway Sandbox must refuse collection: {:?}",
            notice.outcome()
        );
        assert!(gateway.calls_for("GetSandbox", &name) > get_before);
        assert!(!scan_absent.exists());

        // 3. Proved control: storage agrees and Gateway proves the exact Ready Sandbox.
        let scan_proved = root.0.join("scan-proved");
        let get_before = gateway.calls_for("GetSandbox", &name);
        let notice = run_collect(
            "44".repeat(32),
            14,
            scan_proved.clone(),
            Some(facts.clone()),
            Vec::new(),
        )
        .await;
        assert!(
            matches!(notice.outcome(), ExecutorOutcome::Succeeded { result } if result["outcome"] == "baseline"),
            "proved Sandbox control must run baseline collection: {:?}",
            notice.outcome()
        );
        assert!(gateway.calls_for("GetSandbox", &name) > get_before);
        assert!(scan_proved.exists());

        // 4. Proved Sandbox with missing/revoked Provider proof is still refused before scanning.
        let revoked_secret = SecretBuf::from_string("synthetic-provider-material".to_owned());
        let revoked_view = revoked_secret.revocable_view();
        revoked_secret.zero_now();
        let scan_revoked_provider = root.0.join("scan-revoked-provider");
        let notice = run_collect(
            "55".repeat(32),
            15,
            scan_revoked_provider.clone(),
            Some(facts.clone()),
            vec![revoked_view],
        )
        .await;
        assert!(
            matches!(notice.outcome(), ExecutorOutcome::Succeeded { result } if result["outcome"] == "effect_failed"),
            "revoked Provider secret view must refuse collection: {:?}",
            notice.outcome()
        );
        assert!(!scan_revoked_provider.exists());
        poll_driver.abort();
    });
}
