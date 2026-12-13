//! App replacement through the native Core listener, resident shim, and NanoHost session owner.

use crate::epoch_coordinator::{EpochCoordinator, EpochFault};
use crate::live_inspection::{InspectionState, ReadinessInventory};
use crate::openshell_client::{WorkerBootstrapCompletion, WorkerBootstrapMonitor};
use crate::sandbox_bridge::OpenSandboxBridge;
use crate::session_test_peer::{AppPeer, FixtureRoot, session_inputs};
use serde::Deserialize;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::Command;

const PEER: &str = "nanohost-app-replacement-peer.ts";
const BINDING: &str = "app-replacement-idle-sandbox";
const SANDBOX_RUNTIME_ID: &str = "sbxi_00000000-0000-7000-8000-000000000001";
const DEADLINE: Duration = Duration::from_secs(15);

/// Bound loopback ports reported by the shim fixture before its entry marker.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HarnessPorts {
    integration_port: u16,
    native_port: u16,
}

/// Keeps one NanoHost loop, Epoch, and real idle Worker shim across a SIGTERM and fresh Core process.
#[tokio::test]
async fn idle_harness_poll_during_app_shutdown_preserves_nanohost_epoch() {
    let root = FixtureRoot(std::env::temp_dir().join(format!(
        "openkit-app-replacement-{}-{}",
        std::process::id(),
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos(),
    )));
    std::fs::create_dir(&root.0).unwrap();
    let host_root = root.0.join("host");
    std::fs::create_dir(&host_root).unwrap();
    let core = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../nanocore");
    let mut old_app = AppPeer::start(&core, &root.0, PEER, None);
    let address = old_app.observation("old listener").await;
    let port = address["port"].as_u64().unwrap() as u16;
    let inputs = session_inputs(&host_root, &address);
    let (mut coordinator, _) = EpochCoordinator::collection_fixture(&host_root);
    let physical_epoch = coordinator.physical_epoch().to_string();
    let projection = coordinator.outer_route_projection();
    let mut shim = Command::new("node")
        .arg("--import")
        .arg(core.join("node_modules/tsx/dist/loader.mjs"))
        .arg(core.join(
            "../../packages/worker-shim/src/test-support/nanohost-app-replacement-harness.ts",
        ))
        .kill_on_drop(true)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let shim_pid = shim.id().expect("shim child pid");
    let inspection = InspectionState::new(physical_epoch.clone(), shim_pid).unwrap();
    inspection
        .record_readiness_inventory(ReadinessInventory {
            host_sequence: 1,
            slot_count: 1,
            live_sandboxes: Vec::new(),
            live_mounts: Vec::new(),
        })
        .unwrap();
    coordinator.fixture_attach_inspection_state(Arc::clone(&inspection));
    coordinator.fixture_invalidation_reports(&host_root);
    let mut shim_output = BufReader::new(shim.stdout.take().unwrap()).lines();
    let ports: HarnessPorts = tokio::time::timeout(DEADLINE, async {
        let ports = shim_output
            .next_line()
            .await
            .unwrap()
            .expect("shim loopback ports");
        let marker = shim_output.next_line().await.unwrap();
        assert_eq!(marker.as_deref(), Some("OPENKIT_WORKER_SHIM_ENTRY_V1"));
        serde_json::from_str(&ports).expect("valid shim loopback ports")
    })
    .await
    .expect("shim startup observations within the fixture deadline");
    assert_ne!(ports.integration_port, 0);
    assert_ne!(ports.native_port, 0);
    assert_ne!(ports.integration_port, ports.native_port);
    eprintln!(
        "Harness fixture loopback ports: integration={} native={}",
        ports.integration_port, ports.native_port
    );
    let shim_socket = TcpStream::connect(("127.0.0.1", ports.integration_port))
        .await
        .unwrap();
    // Supply the fixture's stock-forward byte boundary over loopback. The same
    // production route projection carries requests and resets across Core generations.
    let route = tokio::spawn(async move {
        let mut connection = h2::server::handshake(shim_socket).await?;
        while let Some(incoming) = connection.accept().await {
            let (request, respond) = incoming?;
            let projection = projection.clone();
            tokio::spawn(async move {
                projection
                    .forward(
                        crate::sandbox_bridge::RouteFamily::WorkerControl,
                        request,
                        respond,
                        BINDING,
                        "sandbox-binding",
                    )
                    .await
            });
        }
        Ok(())
    });
    let bridge =
        OpenSandboxBridge::new(route, "fixture-authorization".into(), BINDING.into(), true);
    let response = tokio::spawn(async move {
        let status = shim
            .wait()
            .await
            .map_err(|_| EpochFault::MemberExited(None))?;
        let exit_status = status.code().ok_or(EpochFault::MemberExited(None))?;
        Ok(WorkerBootstrapCompletion {
            monitor_exit: true,
            clean_response: true,
            exit_status,
        })
    });
    let response_abort = response.abort_handle();
    let bootstrap = WorkerBootstrapMonitor::from_test_task(response, bridge.task_handle());
    coordinator
        .fixture_accept_harness_bridge(bridge, bootstrap)
        .unwrap();
    assert!(
        coordinator.has_live_bridge(),
        "fixture must retain the live Harness bridge before shutdown"
    );

    let host = crate::run_sessions_fixture(
        inputs,
        coordinator,
        None,
        tokio::time::Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
    );
    let replacement = async {
        let first = old_app.observation("idle Harness poll").await;
        assert_eq!(first["epoch"], physical_epoch);
        assert_eq!(first["generation"], 1);
        // Reflect the Ready Sandbox created after initial readiness so same-Epoch reattach reports it live.
        inspection
            .record_readiness_inventory(ReadinessInventory {
                host_sequence: 2,
                slot_count: 1,
                live_sandboxes: vec![SANDBOX_RUNTIME_ID.to_string()],
                live_mounts: Vec::new(),
            })
            .unwrap();
        let host_pid = std::process::id();
        assert_eq!(
            old_app.observation("poll in flight").await["poll"],
            "in-flight"
        );
        let old_pid = old_app.process.id().unwrap();
        // This is the same signal delivered by an ordinary Docker stop.
        assert_eq!(
            unsafe { libc::kill(old_pid as libc::pid_t, libc::SIGTERM) },
            0
        );
        let shutdown = old_app.observation("poll during shutdown").await;
        assert_eq!(shutdown["poll"], "during-shutdown");
        // Keep the writer alive long enough for a delivered terminal response to reach the
        // supervised member. On transport loss the same loop survives the actual listener outage.
        tokio::time::sleep(Duration::from_millis(500)).await;
        old_app
            .process
            .stdin
            .take()
            .unwrap()
            .write_all(b"publish-close\n")
            .await
            .unwrap();
        let stopped = old_app.observation("durable predecessor close").await;
        assert_eq!(stopped["stopped"], true);
        assert_eq!(stopped["ready"], false);
        assert_eq!(stopped["generation"], first["generation"]);
        assert!(
            tokio::time::timeout(DEADLINE, old_app.process.wait())
                .await
                .unwrap()
                .unwrap()
                .success()
        );
        assert_eq!(shutdown["streamDestroyed"], true);

        let mut new_app = AppPeer::start(&core, &root.0, PEER, Some(&port.to_string()));
        assert_eq!(
            new_app.observation("replacement listener").await["port"],
            port
        );
        assert_ne!(new_app.process.id().unwrap(), old_pid);
        let successor = new_app.observation("successor idle Harness poll").await;
        assert_eq!(successor["epoch"], physical_epoch);
        assert_eq!(
            successor["generation"],
            first["generation"].as_u64().unwrap() + 1
        );
        assert_eq!(successor["predecessorFenced"], true);
        assert_eq!(std::process::id(), host_pid);
        assert!(!response_abort.is_finished());
        eprintln!(
            "NanoHost PID {host_pid} and Epoch {physical_epoch} survived generations {} -> {} with predecessor fencing",
            first["generation"], successor["generation"]
        );
        new_app
    };
    tokio::pin!(host);
    tokio::select! {
        biased;
        failure = &mut host => panic!("NanoHost ended during App replacement: {}", failure.unwrap_err()),
        _successor = replacement => {}
    }
    response_abort.abort();
}
