//! Losing the connection to Core never costs the Host its Epoch or its Sandboxes.

use std::sync::atomic::Ordering;
use std::time::Duration;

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

/// A Worker without work always has one unanswered poll, so each Core update meets this state.
#[test]
fn an_idle_worker_keeps_its_sandbox_and_gets_its_answer_from_the_next_core() {
    crate::epoch_runtime::tests::on_create_fixture_stack(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap()
            .block_on(replace_core_under_an_idle_worker());
    });
}

async fn replace_core_under_an_idle_worker() {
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
    let mut peer = CorePeer::start(move |seen, earlier| {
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
                request.connection == 1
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
        answered = tokio::time::timeout(Duration::from_secs(30), answered) => assert!(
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
    assert!(polls.starts_with(&[0, 0, 1]), "polls: {polls:?}");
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
