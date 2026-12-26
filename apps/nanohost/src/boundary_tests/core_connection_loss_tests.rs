//! Losing the connection to Core never costs the Host its Epoch or its Sandboxes.

use std::future::Future;
use std::os::unix::fs::PermissionsExt;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::AsyncReadExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::time::Instant;

use super::session_test_peer::{CoreProcess, FixtureRoot};
use super::test_support::certificates::Certificates;
use super::test_support::session_fixture::{
    CorePeer, Reply, exchange, idle_poll_answer, sandbox_with_polling_worker, status,
};
use crate::epoch_runtime::EpochCoordinator;

/// Loses the first connection during its TLS hello, and carries every later one to Core.
async fn carry_connections(listener: TcpListener, core: u16) {
    let (mut early, _) = listener.accept().await.unwrap();
    let mut hello = [0; 1];
    early.read_exact(&mut hello).await.unwrap();
    assert_eq!(hello, [0x16], "the Host must start with TLS");
    drop(early);
    let mut carried = tokio::task::JoinSet::new();
    while let Ok((mut host, _)) = listener.accept().await {
        carried.spawn(async move {
            if let Ok(mut core) = TcpStream::connect(("127.0.0.1", core)).await {
                let _ = tokio::io::copy_bidirectional(&mut host, &mut core).await;
            }
        });
    }
}

/// Uses the built Core process, its TLS listener and its public operations.
#[tokio::test]
async fn the_host_keeps_its_epoch_over_a_lost_connection_and_a_core_restart() {
    let root = FixtureRoot::new("core-restart");
    let host_root = root.0.join("host");
    std::fs::create_dir(&host_root).unwrap();
    let certificates = Certificates::new();
    let mut core = CoreProcess::enroll(&root.0, &certificates).await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (mut coordinator, _) = EpochCoordinator::collection_fixture(&host_root);
    coordinator.fixture_invalidation_reports(&host_root);
    let epoch = coordinator.physical_epoch().to_owned();
    let host = crate::run_sessions_fixture(
        core.session_inputs(&host_root, port, &certificates),
        coordinator,
        None,
        Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
    );
    let network = carry_connections(listener, core.host_port);
    let restart = async {
        let first = core.ready_host(1).await;
        assert_eq!(first["physicalEpoch"], epoch);
        core.stop().await;
        core.start(&certificates).await;
        let second = core.ready_host(2).await;
        assert_eq!(second["physicalEpoch"], epoch);
        assert_eq!(second["predecessorFenced"], true);
        assert!(!host_root.join("fence-started").exists());
    };
    tokio::select! {
        biased;
        ended = host => panic!("the Host ended: {}", ended.unwrap_err()),
        () = network => unreachable!("the network ended"),
        () = restart => {}
    }
}

/// Runs one case on the stack that the creation of a Sandbox needs.
pub(super) fn on_a_wide_stack<F: Future<Output = ()>>(case: impl FnOnce() -> F + Send + 'static) {
    crate::epoch_runtime::tests::on_create_fixture_stack(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap()
            .block_on(case());
    });
}

/// A Worker without work always has one unanswered poll, so each Core update meets this state.
#[test]
fn an_idle_worker_keeps_its_sandbox_and_gets_its_answer_from_the_next_core() {
    on_a_wide_stack(|| lose_the_connection_under_an_idle_worker(0, || unreachable!()));
}

/// Core refuses a new connection while the earlier one still works there.
#[test]
fn an_idle_worker_keeps_its_sandbox_while_core_still_holds_the_lost_connection() {
    on_a_wide_stack(|| lose_the_connection_under_an_idle_worker(2, || Reply::Status(409)));
}

/// Core gives a Host up after 60 seconds, so the Host cannot wait long for one answer.
#[test]
fn an_idle_worker_keeps_its_sandbox_when_core_leaves_the_new_connection_without_an_answer() {
    on_a_wide_stack(|| lose_the_connection_under_an_idle_worker(1, || Reply::Pending));
}

/// Core answers an exchange with 503 when its storage gives no answer in time.
#[test]
fn an_open_worker_request_gets_its_answer_after_core_had_no_storage() {
    on_a_wide_stack(answer_a_worker_after_core_had_no_storage);
}

/// Core can answer other requests on the connection where an exchange failed.
#[test]
fn the_host_is_admitted_again_after_a_failed_exchange() {
    on_a_wide_stack(|| lose_an_exchange(false));
}

/// The pull goes on in the Host, so its result must still reach Core.
#[test]
fn an_image_pull_reports_its_result_after_a_failed_exchange() {
    on_a_wide_stack(|| lose_an_exchange(true));
}

async fn answer_a_worker_after_core_had_no_storage() {
    const POLL: &str = "/worker-control/harness/poll";
    // The Host asks again after half a second, so this lasts about ten seconds.
    const REFUSED: usize = 20;

    let root = FixtureRoot::new("open-request");
    let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
    coordinator.fixture_empty_stop_daemon(&root.0);
    coordinator.fixture_invalidation_reports(&root.0);
    coordinator.fixture_image_probe("/usr/bin/true".into());
    let (sandbox, _, gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
    let id = sandbox["id"].as_str().unwrap().to_owned();
    let (answer, answered) = tokio::sync::oneshot::channel();
    let (mut answer, mut answered) = (Some(answer), Some(answered));
    let mut refused = 0;
    let mut peer = CorePeer::start(move |seen, earlier| {
        let polls = earlier
            .iter()
            .filter(|request| request.path.ends_with(POLL))
            .count();
        if seen.path.ends_with(POLL) {
            return match (polls, answered.take()) {
                (1, Some(answered)) => Reply::Held(answered, json!({})),
                (0, open) => {
                    answered = open;
                    Reply::Status(204)
                }
                _ => Reply::Pending,
            };
        }
        // The second poll is open while Core has no storage, and gets its answer after that.
        if polls >= 2 && refused < REFUSED {
            refused += 1;
            return Reply::Status(503);
        }
        if refused == REFUSED
            && let Some(answer) = answer.take()
        {
            let _ = answer.send(());
        }
        exchange(seen, 1, std::slice::from_ref(&sandbox))
    })
    .await;
    let host = crate::run_sessions_fixture(
        crate::tests::loopback_session_inputs(&root.0, &peer.url),
        coordinator,
        None,
        Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
    );
    let answered = async {
        while gateway.answered_polls.load(Ordering::SeqCst) < 2 {
            peer.version.changed().await.unwrap();
        }
        // The Host still runs here. Its Sandboxes end with it.
        assert!(!gateway.forward_stream_closed.load(Ordering::SeqCst));
    };
    tokio::select! {
        biased;
        ended = host => panic!("the Host ended: {}", ended.unwrap_err()),
        answered = tokio::time::timeout(Duration::from_secs(50), answered) => assert!(
            answered.is_ok(),
            "the open request of the Worker must get its answer: {:?}",
            peer.seen().last(),
        ),
    }
    let seen = peer.seen();
    assert!(seen.iter().all(|request| request.connection == 0));
    let after = seen.iter().rev().find_map(|request| status(request, &id));
    assert_eq!(after.unwrap()["phase"], "running");
    // Core can have stored an exchange that it answered with 503. The next one is newer, reports
    // the same attempt again, and the Host does nothing twice.
    let numbers: Vec<_> = seen
        .iter()
        .filter_map(|request| request.body["seq"].as_u64())
        .collect();
    assert!(
        numbers.is_sorted_by(|earlier, later| earlier < later),
        "{numbers:?}"
    );
    assert_eq!(after.unwrap()["attempt"], 1);
    assert_eq!(gateway.calls_of("CreateSandbox"), 1);
}

/// Carries every connection to Core, and forgets the working one when the Host ended it.
async fn carry_until_the_host_ends(
    listener: TcpListener,
    core: String,
    working: Arc<Mutex<Option<usize>>>,
) {
    let mut carried = tokio::task::JoinSet::new();
    let mut index = 0;
    while let Ok((mut host, _)) = listener.accept().await {
        let (core, working) = (core.clone(), working.clone());
        carried.spawn(async move {
            if let Ok(mut core) = TcpStream::connect(core).await {
                let _ = tokio::io::copy_bidirectional(&mut host, &mut core).await;
            }
            let mut working = working.lock().unwrap();
            if *working == Some(index) {
                *working = None;
            }
        });
        index += 1;
    }
}

/// Core keeps its place for the connection that works, as `placeIsFree` in NanoCore does.
async fn lose_an_exchange(pulls: bool) {
    let root = FixtureRoot::new("lost-exchange");
    let (entered, _pull_started) = tokio::sync::oneshot::channel();
    let (release, released) = tokio::sync::oneshot::channel();
    let (digest, _registry_lock, _registry) =
        crate::workers::session_registry(Duration::ZERO, entered, released).await;
    let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
    coordinator.fixture_empty_stop_daemon(&root.0);
    coordinator.fixture_invalidation_reports(&root.0);
    let probe = root.0.join("image-probe");
    std::fs::write(&probe, format!("#!/bin/sh\nprintf '%s\\n' '{digest}'\n")).unwrap();
    std::fs::set_permissions(&probe, std::fs::Permissions::from_mode(0o700)).unwrap();
    coordinator.fixture_image_probe(probe);
    coordinator
        .persistent_volumes_handle()
        .set_fixture_prepared_layout(crate::durable_store::tests::prepared_layout(&digest));
    let epoch = coordinator.physical_epoch().to_owned();
    let image_id = "ab".repeat(32);
    let image = json!({
        "id": image_id, "kind": "image", "want": "run",
        "spec": {"operation": "acquire", "imageReference": format!("ghcr.io/openkit/worker@{digest}")},
    });
    let wanted = if pulls { vec![image] } else { vec![] };

    let working = Arc::new(Mutex::new(None));
    let place = working.clone();
    let admission = move |connection: usize, answer: Value| {
        let mut place = place.lock().unwrap();
        if place.is_some() {
            return Reply::Status(409);
        }
        *place = Some(connection);
        Reply::Json(answer)
    };
    let mut release = Some(release);
    let pulled = image_id.clone();
    let mut peer = CorePeer::start_admitting(admission, move |seen, earlier| {
        if seen.connection > 0 {
            // The registry gives the image only to a Host that is back.
            if let Some(release) = release.take() {
                let _ = release.send(());
            }
        } else if !earlier.is_empty()
            && earlier.last().unwrap().path == seen.path
            && (!pulls || status(seen, &pulled).is_some_and(|entry| entry["phase"] == "attempting"))
        {
            return Reply::Reset;
        }
        exchange(seen, 1, &wanted)
    })
    .await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let network = carry_until_the_host_ends(
        listener,
        peer.url.trim_start_matches("http://").to_owned(),
        working,
    );
    let host = crate::run_sessions_fixture(
        crate::tests::loopback_session_inputs(&root.0, &url),
        coordinator,
        None,
        Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
    );
    let back = async {
        loop {
            let settled = peer.seen().into_iter().find(|request| {
                request.connection > 0
                    && request.body["session"].is_object()
                    && (!pulls
                        || status(request, &image_id)
                            .is_some_and(|entry| entry["phase"] == "succeeded"))
            });
            if let Some(request) = settled {
                break request;
            }
            peer.version.changed().await.unwrap();
        }
    };
    let request = tokio::select! {
        biased;
        ended = host => panic!("the Host ended: {}", ended.unwrap_err()),
        () = network => unreachable!("the network ended"),
        back = tokio::time::timeout(Duration::from_secs(20), back) => match back {
            Ok(request) => request,
            Err(_) => {
                let seen = peer.seen();
                let refused = seen
                    .iter()
                    .filter(|request| {
                        request.connection > 0 && request.path.ends_with("/session/admit")
                    })
                    .count();
                panic!(
                    "Core still holds the abandoned connection of this Host, and refused it {refused} times; last request: {:?}",
                    seen.last()
                );
            }
        },
    };
    assert_eq!(request.body["session"]["physicalEpoch"], epoch);
    if pulls {
        assert_eq!(status(&request, &image_id).unwrap()["attempt"], 1);
    }
}

/// An answer for another Host or another deployment is no question of time.
#[tokio::test]
async fn the_host_ends_when_core_takes_it_for_another_host() {
    for field in ["identityId", "deploymentId"] {
        let root = FixtureRoot::new("another-host");
        let (coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        let peer = CorePeer::start_admitting(
            move |_, mut answer| {
                answer[field] = "another".into();
                Reply::Json(answer)
            },
            |seen, _| panic!("the Host must not work for this Core: {seen:?}"),
        )
        .await;
        let ended = crate::run_sessions_fixture(
            crate::tests::loopback_session_inputs(&root.0, &peer.url),
            coordinator,
            None,
            Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
        );
        let ended = tokio::time::timeout(Duration::from_secs(10), ended).await;
        assert!(ended.expect("the Host must end").is_err());
        assert_eq!(peer.seen().len(), 1, "one connection decides it");
    }
}

/// Core does not admit this many connections after the lost one.
async fn lose_the_connection_under_an_idle_worker(refused: usize, refusal: fn() -> Reply) {
    const POLL: &str = "/worker-control/harness/poll";
    const READINESS: &str = "/api/nanohost/transport/session/readiness";

    let root = FixtureRoot::new("idle-worker");
    let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
    coordinator.fixture_empty_stop_daemon(&root.0);
    coordinator.fixture_invalidation_reports(&root.0);
    coordinator.fixture_image_probe("/usr/bin/true".into());
    let (sandbox, _, gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
    let id = sandbox["id"].as_str().unwrap().to_owned();
    let epoch = coordinator.physical_epoch().to_owned();
    let wanted = id.clone();
    let back = refused + 1;
    let admission = move |connection: usize, answer: Value| {
        if (1..back).contains(&connection) {
            refusal()
        } else {
            Reply::Json(answer)
        }
    };
    let mut peer = CorePeer::start_admitting(admission, move |seen, earlier| {
        let first = seen.connection == 0;
        if seen.path.ends_with(POLL) {
            return idle_poll_answer(seen, earlier);
        }
        let polls = earlier
            .iter()
            .filter(|request| request.path.ends_with(POLL));
        let running = status(seen, &wanted).is_some_and(|entry| entry["phase"] == "running");
        // The second poll has no answer yet when the first Core goes away.
        if first && polls.count() == 2 && running {
            return Reply::Close;
        }
        exchange(seen, 1, std::slice::from_ref(&sandbox))
    })
    .await;
    let host = crate::run_sessions_fixture(
        crate::tests::loopback_session_inputs(&root.0, &peer.url),
        coordinator,
        None,
        Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
    );
    let answered = async {
        loop {
            let still_running = peer.seen().iter().any(|request| {
                request.connection == back
                    && status(request, &id).is_some_and(|entry| entry["phase"] == "running")
            });
            if still_running && gateway.answered_polls.load(Ordering::SeqCst) == 2 {
                assert!(!gateway.forward_stream_closed.load(Ordering::SeqCst));
                assert!(!root.0.join("fence-started").exists());
                break;
            }
            peer.version.changed().await.unwrap();
        }
    };
    tokio::select! {
        biased;
        ended = host => panic!("the Host ended: {}", ended.unwrap_err()),
        answered = tokio::time::timeout(Duration::from_secs(50), answered) => assert!(
            answered.is_ok(),
            "the next Core must see the Sandbox and answer its Worker: {:?}",
            peer.seen().last(),
        ),
    }

    let seen = peer.seen();
    let polls: Vec<_> = seen
        .iter()
        .filter(|request| request.path.ends_with(POLL))
        .map(|request| request.connection)
        .collect();
    assert!(polls.starts_with(&[0, 0, back]), "polls: {polls:?}");
    let ready: Vec<_> = seen
        .iter()
        .filter(|request| request.path == READINESS)
        .collect();
    assert_eq!(ready.len(), 2);
    for request in ready {
        assert_eq!(request.body["physicalEpoch"], epoch);
        assert_eq!(request.body["predecessorFenced"], true);
    }
    let after = seen
        .iter()
        .rev()
        .find_map(|request| status(request, &id))
        .unwrap();
    assert_eq!(after["phase"], "running");
    assert_eq!(after["attempt"], 1);
    assert_eq!(gateway.calls_of("CreateSandbox"), 1);
    assert_eq!(gateway.calls_of("DeleteSandbox"), 0);
    assert_eq!(
        gateway.calls_of("ForwardTcp"),
        1,
        "the first bridge is still there"
    );
}
