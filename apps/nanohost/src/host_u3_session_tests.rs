//! Generation ordering at the production session boundary. Each case runs in a
//! fresh process: stderr, the diagnostic writer and the commit hook are global.
use super::*;
use crate::boundary_tests::host_u3_cases_a_tests::{LIMIT, root, run_in_child};
use crate::exec_core::test_points::{self as points, SessionTransitionEvent::*};
use tokio::sync::oneshot;
use tokio::time::{sleep, timeout};

#[path = "host_u3_session_matrix_tests.rs"]
mod r2_04_cr2;

async fn until(condition: impl Fn() -> bool) {
    timeout(LIMIT, async {
        while !condition() {
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("session observation timed out");
}

async fn driving<T>(host: &mut Host, observe: impl Future<Output = T>) -> T {
    tokio::select! {
        ended = host.future.as_mut().unwrap().as_mut() => match ended {
            Err(failure) => panic!("premature Host exit: {failure}"),
            Ok(()) => panic!("premature Host success"),
        },
        result = observe => result,
    }
}

// Drop the sender to release stderr, including during test unwinding.
fn hold_stderr() -> std::sync::mpsc::Sender<()> {
    let (ready, held) = std::sync::mpsc::channel();
    let (release, wait) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _lock = std::io::stderr().lock();
        ready.send(()).unwrap();
        let _ = wait.recv_timeout(3 * LIMIT);
    });
    held.recv_timeout(LIMIT).unwrap();
    release
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn r2_04_physical_end_precedes_blocked_stderr_and_publication() {
    if run_in_child() {
        return;
    }
    let dir = root("physical-end");
    let receipts = receipt_root(&dir.0);
    let (mut coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let monitor = tokio::process::Command::new("sleep")
        .arg("20")
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let inspection = crate::observe::InspectionState::new(
        coordinator.physical_epoch().to_owned(),
        monitor.id().unwrap(),
    )
    .unwrap();
    coordinator.fixture_attach_inspection_state(inspection.clone());
    let peer = CorePeer::start(|s, _| exchange(s, 1, &[])).await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    let (guard, pause) = points::arm_pre_connect_drain();
    // This gate blocks the driver thread. Run the observer independently.
    let observer = tokio::spawn(async move {
        let _guard = guard;
        timeout(LIMIT, pause.wait_arrived()).await.unwrap();
        assert_eq!(inspection.observed_generation(), Some(1));
        let lock = hold_stderr();
        peer.first_connection.get().unwrap().abort();
        until(|| {
            points::h2_driver_exit_count() == 1 && points::diagnostic_writer_entry_count() > 0
        })
        .await;
        let after_exit = inspection.observed_generation();
        pause.release();
        until(|| points::outer_session_reconnect_decision_count() > 0).await;
        let published = points::observed_session_connected_generations();
        let after_restart = inspection.observed_generation();
        drop(lock);
        assert!(
            after_exit.is_none() && after_restart != Some(1) && !published.contains(&1),
            "end behind stderr: inspection={after_exit:?}/{after_restart:?}, published={published:?}"
        );
    });
    driving(&mut host, observer).await.unwrap();
}

#[tokio::test]
async fn r2_04_publication_precedes_one_disconnect() {
    if run_in_child() {
        return;
    }
    drive_first_session("publish-first", |peer| {
        tokio::spawn(async move {
            until(|| peer.seen().iter().any(|e| e.path == EXCHANGE)).await;
            assert_eq!(points::observed_session_transitions(), [Connected(1)]);
            peer.first_connection.get().unwrap().abort();
            until(|| {
                peer.seen()
                    .iter()
                    .any(|e| e.connection == 1 && e.path == EXCHANGE)
            })
            .await;
            assert_eq!(
                points::observed_session_transitions(),
                [Connected(1), Disconnected(1), Connected(2)]
            );
        })
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn r2_04_full_diagnostics_drop_without_stalling_successors() {
    if run_in_child() {
        return;
    }
    points::set_diagnostic_queue_capacity_for_test(1);
    let dir = root("full-diagnostics");
    let receipts = receipt_root(&dir.0);
    let (coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let mut peer = CorePeer::start(|s, _| {
        if s.connection < 4 {
            Reply::Status(503)
        } else {
            exchange(s, 1, &[])
        }
    })
    .await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    let lock = hold_stderr();
    let progress = host
        .wait(&mut peer, LIMIT, |log| {
            log.iter().any(|e| e.connection == 4 && e.path == EXCHANGE)
        })
        .await;
    let writers = points::diagnostic_writer_entry_count();
    let dropped = points::diagnostic_dropped_count();
    let restarts = points::outer_session_reconnect_decision_count();
    drop(lock);
    assert!(
        matches!(progress, Waited::Met) && writers == 1 && dropped > 0 && restarts == 4,
        "{}: writers={writers}, dropped={dropped}, restarts={restarts}",
        describe(&progress)
    );
}

async fn pending_enable(root: &Path) -> (EpochCoordinator, CreateGatewayFixture) {
    let mut coordinator = witness_coordinator(&receipt_root(root), root);
    let (client, gateway) = create_gateway_fixture("fresh-empty").await;
    coordinator.fixture_gateway(client);
    coordinator
        .fixture_observe_writer_renewal(tokio::time::Instant::now() + LIMIT, true)
        .unwrap();
    assert_eq!(
        coordinator.inspect_storage("storage-one", 1)["state"],
        "attached"
    );
    (coordinator, gateway)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r2_04_lost_enable_result_faults_epoch() {
    if run_in_child() {
        return;
    }
    let dir = root("lost-enable");
    let (coordinator, _gateway) = pending_enable(&dir.0).await;
    let mut peer = CorePeer::start(|s, _| exchange(s, 1, &[])).await;
    let mut host = witness_host(&receipt_root(&dir.0), &dir.0, &peer.url, coordinator);
    crate::tests::install_readiness_commit_hook(|| panic!("lose commit-readiness result"));
    let result = host
        .wait(&mut peer, LIMIT, |log| {
            log.iter().any(|e| e.connection != 0 || e.path == EXCHANGE)
        })
        .await;
    assert!(
        matches!(result, Waited::HostEnded(_))
            && dir.0.join("fence-started").is_file()
            && points::readiness_commit_return_count() == 1
            && points::observed_session_transitions().is_empty()
            && peer.dials.lock().unwrap().len() == 1,
        "lost proof must fence, not reconnect: {}, transitions={:?}",
        describe(&result),
        points::observed_session_transitions()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r2_04_returned_proof_retries_once_and_done_is_sticky() {
    if run_in_child() {
        return;
    }
    let dir = root("returned-proof");
    let (coordinator, _gateway) = pending_enable(&dir.0).await;
    let (_guard, fault) = points::arm_fail_readiness_writer_release_once();
    let mut peer = CorePeer::start(|s, _| {
        if s.connection == 1 {
            Reply::Status(503)
        } else {
            exchange(s, 1, &[])
        }
    })
    .await;
    let mut host = witness_host(&receipt_root(&dir.0), &dir.0, &peer.url, coordinator);
    let result = host
        .wait(&mut peer, LIMIT, |log| {
            log.iter().any(|e| e.connection == 2 && e.path == EXCHANGE)
        })
        .await;
    assert_eq!(fault.hits(), 1);
    assert!(
        matches!(result, Waited::Met),
        "proof retry: {}",
        describe(&result)
    );
    assert_eq!(points::readiness_enable_attempt_count(), 2);
    assert_eq!(
        points::observed_session_transitions(),
        [Connected(2), Disconnected(2), Connected(3)]
    );
    let volumes = test_store(&dir.0.join("volumes"));
    assert_eq!(volumes.inspect("storage-one", 1)["state"], "available");
}

fn hold_commit() -> (oneshot::Receiver<()>, std::sync::mpsc::Sender<()>) {
    let (started, ready) = oneshot::channel();
    let (release, wait) = std::sync::mpsc::channel();
    crate::tests::install_readiness_commit_hook(move || {
        started.send(()).unwrap();
        let _ = wait.recv_timeout(3 * LIMIT);
    });
    (ready, release)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r2_04_ended_commit_joins_before_successor_writer() {
    if run_in_child() {
        return;
    }
    let dir = root("joined-writer");
    let (coordinator, _gateway) = pending_enable(&dir.0).await;
    let peer = CorePeer::start(|s, _| exchange(s, 1, &[])).await;
    let mut host = witness_host(&receipt_root(&dir.0), &dir.0, &peer.url, coordinator);
    let (ready, release) = hold_commit();
    driving(&mut host, async {
        timeout(LIMIT, ready).await.unwrap().unwrap();
        peer.first_connection.get().unwrap().abort();
        until(|| points::outer_session_reconnect_decision_count() > 0).await;
        // Longer than normal reconnect backoff. If g2 did start, exercise
        // the late g1 renewal against an actual new on-disk attachment.
        sleep(3 * crate::OUTER_SESSION_RECONNECT_DELAY).await;
        let early_dials = peer.dials.lock().unwrap().len();
        let serving = || {
            peer.seen()
                .iter()
                .any(|e| e.connection == 1 && e.path == EXCHANGE)
        };
        let volumes = test_store(&dir.0.join("volumes"));
        let attach = || {
            crate::durable_store::tests::stored_association(
                &volumes,
                "storage-two",
                "writer-two",
                2,
            );
        };
        let early = serving();
        if early {
            attach();
        }
        release.send(()).unwrap();
        until(|| serving() && points::readiness_commit_return_count() >= 2).await;
        if !early {
            attach();
        }
        let writer = volumes.inspect("storage-two", 2);
        assert_eq!(
            (early_dials, writer["attachment"]["sandboxId"].as_str()),
            (1, Some("writer-two")),
            "g2 dial before g1 joined or g1 detached g2: {writer}"
        );
        assert_eq!(peer.dials.lock().unwrap()[1].commits_returned, 1);
        assert_eq!(points::readiness_enable_attempt_count(), 1);
        assert_eq!(volumes.inspect("storage-one", 1)["state"], "available");
        assert_eq!(points::observed_session_transitions(), [Connected(2)]);
    })
    .await;
}

const BUILD: &str = "/api/nanohost/transport/objects/bytes/build-input";
const ROUTE: &str = "/worker-control/heartbeat";

fn image(id: &str, seconds: u64) -> Value {
    let empty = format!("sha256:{:x}", Sha256::digest([]));
    json!({
        "id": id, "kind": "image", "want": "run",
        "spec": {
            "operation": "build", "contextRef": "empty", "contextDigest": empty,
            "dockerfileDigest": empty, "dockerfileByteLength": 16,
            "arguments": {}, "argumentsDigest": format!("sha256:{:x}", Sha256::digest(b"{}")),
            "egress": [], "layerLimit": 16, "outputLimitBytes": 1024, "timeLimitSeconds": seconds
        }
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r2_04_join_services_t24_before_next_dial() {
    if run_in_child() {
        return;
    }
    // g1 admits real work so there is a queued deadline during g2's commit.
    let dir = root("join-t24");
    let receipts = receipt_root(&dir.0);
    let (coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let (_guard, paused) = points::arm_build_input_before_send();
    let work = [image("img-a", 20), image("img-b", 2)];
    let peer = CorePeer::start(move |s, _| match s.path.as_str() {
        BUILD => Reply::Status(404),
        _ => exchange(s, 1, &work),
    })
    .await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    driving(&mut host, async {
        timeout(LIMIT, paused.wait_arrived())
            .await
            .expect("first image started");
        let (ready, release) = hold_commit();
        peer.first_connection.get().unwrap().abort();
        timeout(LIMIT, ready).await.unwrap().unwrap();
        assert!(points::observed_t24_expiries().is_empty());
        peer.dials.lock().unwrap()[1].connection.abort();
        until(|| points::outer_session_reconnect_decision_count() >= 2).await;
        until(|| !points::observed_t24_expiries().is_empty()).await;
        let expiries = points::observed_t24_expiries();
        let dials = peer.dials.lock().unwrap().len();
        let published = points::observed_session_connected_generations();
        release.send(()).unwrap();
        until(|| {
            peer.seen()
                .iter()
                .any(|e| e.connection == 2 && e.path == EXCHANGE)
        })
        .await;
        let log = peer.seen();
        let next = log
            .iter()
            .find(|e| e.connection == 2 && e.path == EXCHANGE)
            .unwrap();
        assert_eq!(expiries.len(), 1);
        let expiry = &expiries[0];
        assert_eq!(expiry.object_id, "img-b");
        assert!((expiry.deadline_ms..=expiry.deadline_ms + 500).contains(&expiry.now_ms));
        assert_eq!(points::build_input_before_send_hits(), 1);
        assert_eq!(
            (dials, published),
            (2, vec![1]),
            "dial or publication before join"
        );
        assert_eq!(peer.dials.lock().unwrap()[2].commits_returned, 2);
        assert_eq!(
            status(next, "img-b").unwrap()["detail"]["neverStarted"],
            true
        );
        paused.release();
    })
    .await;
}

// Exercise the actual projection over nested H2, including forwarding the
// response body rather than just observing the outer request at the peer.
async fn nested_route(projection: crate::epoch_runtime::OuterRouteProjection) -> Option<u16> {
    let (client, server) = tokio::io::duplex(65536);
    let bridge = tokio::spawn(async move {
        let mut h2 = h2::server::handshake(server).await.unwrap();
        while let Some(Ok((request, reply))) = h2.accept().await {
            let projection = projection.clone();
            tokio::spawn(async move {
                projection
                    .forward(
                        crate::contract::RouteFamily::WorkerControl,
                        request,
                        reply,
                        "integration",
                        "sandbox",
                    )
                    .await
            });
        }
    });
    let (mut client, connection) = h2::client::handshake(client).await.unwrap();
    let connection = tokio::spawn(connection);
    let request = http::Request::post(format!("http://nested{ROUTE}"))
        .body(())
        .unwrap();
    let (response, _) = client.send_request(request, true).unwrap();
    let status = match response.await {
        Ok(response) => {
            let status = response.status().as_u16();
            let mut body = response.into_body();
            let mut bytes = Vec::new();
            while let Some(chunk) = body.data().await {
                bytes.extend_from_slice(&chunk.unwrap());
            }
            if status == 200 {
                assert_eq!(bytes, br#"{"served":true}"#);
            }
            Some(status)
        }
        Err(_) => None,
    };
    connection.abort();
    bridge.abort();
    status
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r2_04_business_end_seals_routes_and_worker_bytes_but_drains_admitted() {
    if run_in_child() {
        return;
    }
    let dir = root("business-end");
    let receipts = receipt_root(&dir.0);
    let (coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let projection = coordinator.outer_route_projection();
    let (_guard, paused) = points::arm_build_input_before_send();
    let (respond, gate) = oneshot::channel();
    let mut first = Some(gate);
    let old = image("img-a", 20);
    let next = [old.clone(), image("img-b", 20)];
    let peer = CorePeer::start(move |s, log| match s.path.as_str() {
        ROUTE => match first.take() {
            Some(gate) => Reply::Held(gate, json!({"served":true})),
            None => Reply::Status(204),
        },
        BUILD => Reply::Status(404),
        EXCHANGE if s.connection == 0 && log.iter().any(|e| e.path == ROUTE) => Reply::Status(503),
        EXCHANGE if s.connection == 0 => exchange(s, 1, std::slice::from_ref(&old)),
        _ => exchange(s, 2, &next),
    })
    .await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    driving(&mut host, async {
        timeout(LIMIT, paused.wait_arrived())
            .await
            .expect("g1 build input");
        let (ready, release) = hold_commit();
        let admitted = tokio::spawn(nested_route(projection.clone()));
        until(|| points::outer_session_reconnect_decision_count() == 1).await;
        // Do not let g2 replace the projection and mask an open g1 sender.
        timeout(LIMIT, ready).await.unwrap().unwrap();
        assert_eq!(points::h2_driver_exit_count(), 0);
        paused.release();
        let late = timeout(LIMIT, nested_route(projection.clone()))
            .await
            .unwrap();
        respond.send(()).unwrap();
        assert_eq!(timeout(LIMIT, admitted).await.unwrap().unwrap(), Some(200));
        release.send(()).unwrap();
        until(|| {
            peer.seen().iter().any(|s| {
                s.connection == 1 && status(s, "img-b").is_some_and(|o| o["phase"] == "failed")
            })
        })
        .await;
        assert_eq!(
            timeout(LIMIT, nested_route(projection)).await.unwrap(),
            Some(204)
        );
        let log = peer.seen();
        let routes: Vec<_> = log
            .iter()
            .filter(|s| s.path == ROUTE)
            .map(|s| s.connection)
            .collect();
        let bytes: Vec<_> = log
            .iter()
            .filter(|s| s.path == BUILD)
            .map(|s| (s.connection, s.body["objectId"].as_str().unwrap()))
            .collect();
        let reported = log
            .iter()
            .rev()
            .find(|s| s.connection == 1 && s.path == EXCHANGE)
            .unwrap();
        let phase = status(reported, "img-a").unwrap()["phase"].as_str();
        assert!(
            matches!(phase, Some("failed" | "unknown")),
            "g2 lost g1 result: {phase:?}"
        );
        assert_eq!(
            (routes, bytes, late),
            (vec![0, 1], vec![(1, "img-b")], None),
            "new request on ended g1 or replay on g2"
        );
        assert_eq!(points::build_input_before_send_hits(), 2);
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r2_04_review_end_before_readiness_wait() {
    if run_in_child() {
        return;
    }
    let dir = root("end-before-wait");
    let receipts = receipt_root(&dir.0);
    let (coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let peer = CorePeer::start(|s, _| exchange(s, 1, &[])).await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    let (_writer_guard, writer) = points::arm_readiness_write_before_record();
    let (_wait_guard, wait) = points::arm_readiness_write_before_wait();
    driving(&mut host, async {
        timeout(LIMIT, wait.wait_arrived()).await.expect("before first wait");
        timeout(LIMIT, writer.wait_arrived()).await.expect("ACK writer");
        assert_eq!(points::outer_session_reconnect_decision_count(), 0);
        peer.first_connection.get().unwrap().abort();
        until(|| points::h2_driver_exit_count() == 1).await;
        // No subscriber was present at end. Keep the local write pending while
        // the driver resumes, then distinguish restart from successor dial.
        let start = points::completed_ticks();
        wait.release();
        sleep(Duration::from_millis(1050)).await;
        let ticks = points::completed_ticks() - start;
        let restarts = points::outer_session_reconnect_decision_count();
        let dials = peer.dials.lock().unwrap().len();
        writer.release();
        until(|| points::outer_session_reconnect_decision_count() > 0).await;
        until(|| peer.seen().iter().any(|e| e.connection == 1 && e.path == EXCHANGE)).await;
        let published = points::observed_session_connected_generations();
        assert_eq!(
            (restarts, dials, published),
            (1, 1, vec![2]),
            "H2 ended before first wait; ACK writer held 1050 ms, ticks={ticks}; restarted after release"
        );
    })
    .await;
}

#[tokio::test]
async fn r2_04_review_end_between_waits() {
    if run_in_child() {
        return;
    }
    let dir = root("end-between-waits");
    let coordinator = witness_coordinator(&receipt_root(&dir.0), &dir.0);
    let peer = CorePeer::start(|s, _| exchange(s, 1, &[])).await;
    let inputs = crate::tests::loopback_session_inputs(&dir.0, &peer.url);
    let socket = tokio::net::TcpStream::connect(peer.url.strip_prefix("http://").unwrap())
        .await
        .unwrap();
    let session = crate::session::EstablishedOuterSession::establish(
        socket,
        &peer.url,
        &inputs.selection_context,
        &crate::session::CredentialPresentationOutcome::Presented {
            slot: crate::exec_core::CredentialSlot::A,
            token_id: "admission-fixture".into(),
            secret: "okt_FAKE_4930".into(),
        },
        None,
        (
            coordinator.physical_epoch(),
            &"a".repeat(64),
            tokio::time::Instant::now() + LIMIT,
            None,
            || Ok(None),
        ),
    )
    .await
    .unwrap();
    // Drop a pending wait as the production select does when a tick wins.
    assert!(
        timeout(Duration::from_millis(5), session.wait_closed())
            .await
            .is_err()
    );
    peer.first_connection.get().unwrap().abort();
    until(|| points::h2_driver_exit_count() == 1).await;
    assert!(session.is_closed());
    timeout(Duration::from_millis(150), session.wait_closed())
        .await
        .expect("next wait missed completed H2 end");
}

fn monitored_child(coordinator: &mut EpochCoordinator, root: &Path) -> std::process::ChildStdin {
    let mut child = std::process::Command::new("cat")
        .stdin(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let input = child.stdin.take().unwrap();
    coordinator.fixture_invalidation_reports_with_members(
        root,
        root.join("fence-started"),
        vec![child],
    );
    input
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r2_04_review_member_end_during_drain() {
    if run_in_child() {
        return;
    }
    let dir = root("member-during-drain");
    let receipts = receipt_root(&dir.0);
    let (mut coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let child = monitored_child(&mut coordinator, &dir.0);
    let signal = coordinator.member_failure_signal();
    let peer = CorePeer::start(|s, _| exchange(s, 1, &[])).await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    let (guard, drain) = points::arm_pre_connect_drain();
    let observer = tokio::spawn(async move {
        let _guard = guard;
        timeout(LIMIT, drain.wait_arrived()).await.unwrap();
        assert!(points::observed_session_connected_generations().is_empty());
        drop(child);
        timeout(LIMIT, signal.cancelled())
            .await
            .expect("monitor saw child exit");
        drain.release();
    });
    let result = timeout(LIMIT, host.future.as_mut().unwrap().as_mut())
        .await
        .unwrap();
    observer.await.unwrap();
    assert!(result.is_err());
    let published = points::observed_session_connected_generations();
    assert!(
        published.is_empty(),
        "published after member end: {published:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r2_04_review_member_end_before_cleanup() {
    if run_in_child() {
        return;
    }
    let dir = root("member-before-cleanup");
    let receipts = receipt_root(&dir.0);
    let (mut coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let child = monitored_child(&mut coordinator, &dir.0);
    let peer = CorePeer::start(|s, _| exchange(s, 1, &[])).await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    let (_guard, cleanup) = points::arm_member_monitor_after_fail();
    let (ended, flag) = driving(&mut host, async {
        until(|| peer.seen().iter().any(|e| e.path == EXCHANGE)).await;
        assert_eq!(points::observed_session_connected_generations(), [1]);
        let flag = points::first_session_liveness_closed_flag().unwrap();
        assert!(!flag.load(std::sync::atomic::Ordering::SeqCst));
        drop(child);
        timeout(LIMIT, cleanup.wait_arrived())
            .await
            .expect("member end");
        until(|| points::member_failure_coordinator_wait_entries() > 0).await;
        sleep(Duration::from_millis(180)).await;
        let ended = flag.load(std::sync::atomic::Ordering::SeqCst);
        cleanup.release();
        (ended, flag)
    })
    .await;
    let result = timeout(LIMIT, host.future.as_mut().unwrap().as_mut())
        .await
        .unwrap();
    assert!(result.is_err());
    assert!(flag.load(std::sync::atomic::Ordering::SeqCst));
    assert!(
        ended,
        "still live at 180 ms, ended only after member cleanup"
    );
}

// Same accepted ACK in both orders. Only the driver's receive moves across
// the monitored child exit; the peer stays connected throughout the handoff.
async fn member_end_at_handshake(before_receive: bool) {
    use std::sync::atomic::Ordering::SeqCst;

    if run_in_child() {
        return;
    }
    let tag = if before_receive {
        "member-before-rx"
    } else {
        "member-after-rx"
    };
    let dir = root(tag);
    let receipts = receipt_root(&dir.0);
    let (mut coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let child = monitored_child(&mut coordinator, &dir.0);
    let peer = CorePeer::start(|s, _| exchange(s, 1, &[])).await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    let (guard, receive) = if before_receive {
        points::arm_handshake_before_recv()
    } else {
        points::arm_handshake_after_recv()
    };
    let (monitor_guard, cleanup) = points::arm_member_monitor_after_fail();
    let observer = tokio::spawn(async move {
        let _guards = (guard, monitor_guard);
        timeout(LIMIT, receive.wait_arrived())
            .await
            .expect("handshake receive");
        until(|| points::handshake_results_sent_ok() == 1).await;
        let flag = points::first_session_liveness_closed_flag().unwrap();
        assert!(!flag.load(SeqCst));
        assert_eq!(points::member_failure_coordinator_wait_entries(), 0);
        drop(child);
        timeout(LIMIT, cleanup.wait_arrived())
            .await
            .expect("monitor saw child exit");
        receive.release();
        until(|| points::member_failure_coordinator_wait_entries() > 0).await;
        let at_wait = flag.load(SeqCst);
        sleep(Duration::from_millis(180)).await;
        let during = flag.load(SeqCst);
        cleanup.release();
        (at_wait, during, flag)
    });
    let result = timeout(LIMIT, host.future.as_mut().unwrap().as_mut())
        .await
        .expect("terminal result");
    let (at_wait, during, flag) = observer.await.unwrap();
    assert!(result.is_err());
    let identity: serde_json::Value =
        serde_json::from_slice(&std::fs::read(receipts.join(".store-identity.json")).unwrap())
            .unwrap();
    let generation = identity["lastReadinessGeneration"].as_u64();
    let published = points::observed_session_connected_generations();
    let after = flag.load(SeqCst);
    println!(
        "U3 case={tag} ended_at_wait={at_wait} ended_180ms={during} ended_after={after} \
         lastReadinessGeneration={generation:?} Connected={published:?}"
    );
    assert_eq!(
        (at_wait, during, after, generation, published),
        (true, true, true, Some(1), Vec::<u64>::new()),
        "{tag}: end must precede cleanup and the accepted ACK must persist without Connected"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r2_04_review_member_end_before_handshake_receive() {
    member_end_at_handshake(true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r2_04_review_member_end_after_handshake_receive() {
    member_end_at_handshake(false).await;
}

// Reviewer B, round 3. Keep the reply decision local to this peer, and log
// the request before waiting so a missing response cannot mean "not sent".
async fn readiness_peer(status: Option<u16>) -> CorePeer {
    CorePeer::start_scripted(0, move |request, _| {
        if request.path == READINESS {
            status.map_or(Reply::Pending, Reply::Status)
        } else {
            exchange(request, 1, &[])
        }
    })
    .await
}

fn persisted_readiness(receipts: &Path) -> u64 {
    let identity: Value =
        serde_json::from_slice(&std::fs::read(receipts.join(".store-identity.json")).unwrap())
            .unwrap();
    identity["lastReadinessGeneration"].as_u64().unwrap()
}

async fn member_exit_during_inspection(hold_reply: bool) {
    use std::sync::atomic::Ordering::SeqCst;

    if run_in_child() {
        return;
    }
    let dir = root("member-inspection");
    let receipts = receipt_root(&dir.0);
    let (mut coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let mut child = std::process::Command::new("cat")
        .stdin(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let input = child.stdin.take().unwrap();
    let inspection =
        crate::observe::InspectionState::new(coordinator.physical_epoch().to_owned(), child.id())
            .unwrap();
    // Install the same inspection state in both the monitor and the session.
    coordinator.fixture_invalidation_reports_with_inspection(
        dir.0.join("fence-started"),
        child,
        inspection.clone(),
    );
    let peer = readiness_peer(Some(204)).await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    let (guard, drain) = points::arm_pre_connect_drain();
    let observer = tokio::spawn(async move {
        let _guard = guard;
        timeout(LIMIT, drain.wait_arrived())
            .await
            .expect("before drain");
        let flag = points::first_session_liveness_closed_flag().unwrap();
        assert!(!flag.load(SeqCst));
        let (held, release) = inspection.fixture_hold_reply_guard();
        held.recv_timeout(Duration::from_secs(2))
            .expect("inspection reply held");
        if !hold_reply {
            release.send(()).unwrap();
        }
        let prior = points::member_exit_observed_count();
        drop(input);
        until(|| points::member_exit_observed_count() > prior).await;
        sleep(Duration::from_millis(80)).await;
        assert!(points::observed_session_connected_generations().is_empty());
        drain.release();
        sleep(Duration::from_millis(300)).await;
        let observed = (
            flag.load(SeqCst),
            points::observed_session_connected_generations(),
        );
        if hold_reply {
            release.send(()).unwrap();
        }
        observed
    });
    let result = timeout(LIMIT, host.future.as_mut().unwrap().as_mut())
        .await
        .expect("terminal member failure");
    let observed = observer.await.unwrap();
    assert!(result.is_err());
    assert_eq!(
        observed,
        (true, Vec::<u64>::new()),
        "monitor saw exit before drain resumed, hold_reply={hold_reply}: ended, Connected"
    );
    assert!(points::observed_session_connected_generations().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r2_04_r3_member_exit_with_reply_held() {
    member_exit_during_inspection(true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r2_04_r3_member_exit_with_reply_released() {
    member_exit_during_inspection(false).await;
}

async fn readiness_result_before_join(fail: bool) {
    use std::sync::atomic::Ordering::SeqCst;

    if run_in_child() {
        return;
    }
    let dir = root("readiness-join");
    let receipts = receipt_root(&dir.0);
    let (coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let peer = readiness_peer(Some(204)).await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    let (_guard, before) = points::arm_readiness_write_before_record();
    let (_task, sent) = points::arm_readiness_result_sent();
    let (during, flag) = driving(&mut host, async {
        timeout(LIMIT, before.wait_arrived())
            .await
            .expect("before record");
        until(|| points::handshake_results_sent_ok() == 1).await;
        let flag = points::first_session_liveness_closed_flag().unwrap();
        assert!(!flag.load(SeqCst));
        if fail {
            std::fs::rename(
                receipts.join(".store-identity.json"),
                receipts.join("held-identity"),
            )
            .unwrap();
        }
        before.release();
        timeout(LIMIT, sent.wait_arrived())
            .await
            .expect("writer result sent");
        if fail {
            until(|| points::readiness_error_received_count() == 1).await;
        }
        sleep(Duration::from_millis(180)).await;
        let during = flag.load(SeqCst);
        sent.release();
        (during, flag)
    })
    .await;
    if fail {
        let result = timeout(LIMIT, host.future.as_mut().unwrap().as_mut())
            .await
            .expect("terminal record failure");
        assert!(result.is_err());
        assert!(points::observed_session_connected_generations().is_empty());
        assert_eq!(
            (during, flag.load(SeqCst)),
            (true, true),
            "driver received writer error: ended after 180 ms during join, after join"
        );
    } else {
        driving(
            &mut host,
            until(|| peer.seen().iter().any(|r| r.path == EXCHANGE)),
        )
        .await;
        assert!(!during && !flag.load(SeqCst));
        assert_eq!(points::readiness_error_received_count(), 0);
        assert_eq!(points::observed_session_connected_generations(), [1]);
        assert_eq!(persisted_readiness(&receipts), 1);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r2_04_r3_writer_error_ends_before_join() {
    readiness_result_before_join(true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r2_04_r3_writer_success_stays_live() {
    readiness_result_before_join(false).await;
}

async fn cancel_outer_session(ready: bool) {
    use std::sync::atomic::Ordering::SeqCst;

    if run_in_child() {
        return;
    }
    let dir = root("outer-cancel");
    let receipts = receipt_root(&dir.0);
    let (coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let peer = readiness_peer(ready.then_some(204)).await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    let target = if ready { EXCHANGE } else { READINESS };
    driving(
        &mut host,
        until(|| peer.seen().iter().any(|r| r.path == target)),
    )
    .await;
    let flag = points::first_session_liveness_closed_flag().unwrap();
    assert!(!flag.load(SeqCst));
    assert_eq!(points::handshake_results_sent_ok(), usize::from(ready));
    assert_eq!(points::h2_driver_exit_count(), 0);
    // Current-thread runtime: do not yield between dropping run_sessions
    // and checking its latch. A later H2 exit must not satisfy this check.
    drop(host.future.take());
    let at_return = flag.load(SeqCst);
    sleep(Duration::from_millis(180)).await;
    assert!(
        at_return,
        "ready={ready} ended at return={at_return}, at 180 ms={}, H2 exits={}",
        flag.load(SeqCst),
        points::h2_driver_exit_count()
    );
}

#[tokio::test]
async fn r2_04_r3_cancel_during_handshake() {
    cancel_outer_session(false).await;
}

#[tokio::test]
async fn r2_04_r3_cancel_when_connected() {
    cancel_outer_session(true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r2_04_r3_ack_not_consumed_before_send() {
    if run_in_child() {
        return;
    }
    let dir = root("ack-before-send");
    let receipts = receipt_root(&dir.0);
    let (coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let peer = readiness_peer(Some(204)).await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    let (_guard, send) = points::arm_readiness_before_send();
    let early = driving(&mut host, async {
        timeout(LIMIT, send.wait_arrived())
            .await
            .expect("before readiness send");
        assert!(!peer.seen().iter().any(|r| r.path == READINESS));
        let early = points::observed_ack_hook_consumed_generations();
        send.release();
        until(|| peer.seen().iter().any(|r| r.path == EXCHANGE)).await;
        early
    })
    .await;
    assert_eq!(points::observed_ack_hook_consumed_generations(), [1]);
    assert_eq!(persisted_readiness(&receipts), 1);
    assert!(
        early.is_empty(),
        "ACK already consumed before send: {early:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r2_04_r3_readiness_503_does_not_record() {
    if run_in_child() {
        return;
    }
    let dir = root("readiness-503");
    let receipts = receipt_root(&dir.0);
    let (coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let peer = readiness_peer(Some(503)).await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    let result = timeout(LIMIT, host.future.as_mut().unwrap().as_mut())
        .await
        .expect("terminal 503");
    assert!(result.is_err());
    assert_eq!(
        peer.seen().iter().filter(|r| r.path == READINESS).count(),
        1
    );
    assert_eq!(points::handshake_results_sent_ok(), 0);
    assert!(points::observed_session_connected_generations().is_empty());
    let flag = points::first_session_liveness_closed_flag().unwrap();
    assert!(flag.load(std::sync::atomic::Ordering::SeqCst));
    assert_eq!(
        (
            persisted_readiness(&receipts),
            points::ack_hook_consumed_count()
        ),
        (0, 0),
        "503 is not an ACK: generation, ACKs consumed"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn r2_04_r3_unanswered_readiness_does_not_record() {
    use std::sync::atomic::Ordering::SeqCst;

    if run_in_child() {
        return;
    }
    let dir = root("readiness-pending");
    let receipts = receipt_root(&dir.0);
    let (mut coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let child = monitored_child(&mut coordinator, &dir.0);
    let peer = readiness_peer(None).await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    let (_guard, cleanup) = points::arm_member_monitor_after_fail();
    let before = driving(&mut host, async {
        until(|| peer.seen().iter().any(|r| r.path == READINESS)).await;
        sleep(Duration::from_millis(300)).await;
        let before = persisted_readiness(&receipts);
        let flag = points::first_session_liveness_closed_flag().unwrap();
        assert!(!flag.load(SeqCst));
        drop(child);
        timeout(LIMIT, cleanup.wait_arrived())
            .await
            .expect("monitor saw exit");
        let ended = flag.load(SeqCst);
        cleanup.release();
        assert!(ended);
        before
    })
    .await;
    let result = timeout(LIMIT, host.future.as_mut().unwrap().as_mut())
        .await
        .expect("terminal member failure");
    assert!(result.is_err());
    assert_eq!(points::handshake_results_sent_ok(), 0);
    assert!(points::observed_session_connected_generations().is_empty());
    assert_eq!(
        (
            before,
            persisted_readiness(&receipts),
            points::ack_hook_consumed_count()
        ),
        (0, 0, 0),
        "Core never replied: generation before exit, after cleanup, ACKs consumed"
    );
}
