//! Native half of scripts/host-worker-update/native-inspection.test.mjs.
use std::process::{Child, Command};
use std::sync::Arc;

use crate::observe::{InspectionServer, InspectionState, test_support};

/// Terminates only the fixture-owned Gateway process on every ordinary exit.
struct Gateway(Child);
impl Drop for Gateway {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// The Node consumer supplies one nonce and a private directory per invocation.
#[tokio::test]
#[ignore = "driven by the P29 native-inspection Node test"]
async fn inspect() {
    let root = std::env::current_dir().unwrap();
    let mode = std::env::var("P29_FIXTURE_MODE").unwrap();
    let request: serde_json::Value = serde_json::from_reader(std::io::stdin().lock()).unwrap();
    let gateway = Gateway(Command::new("/bin/sleep").arg("60").spawn().unwrap());
    let state = InspectionState::new(
        "hepoch_019af584-2222-7abc-8123-456789abcdef".into(),
        gateway.0.id(),
    )
    .unwrap();
    state.admit(
        "host-fixture",
        "dep_0190f4c8-0000-7000-8000-000000000003",
        8,
    );
    let changed = Arc::clone(&state);
    let member = gateway.0.id();
    let after_pin: Option<Arc<dyn Fn() + Send + Sync>> = match mode.as_str() {
        "observed" => None,
        "reconnect" => Some(Arc::new(move || {
            changed.clear();
            changed.admit(
                "host-fixture",
                "dep_0190f4c8-0000-7000-8000-000000000003",
                9,
            );
        })),
        "replace" => Some(Arc::new(move || {
            // SAFETY: this PID belongs to the child retained by the fixture's Gateway guard.
            assert_eq!(unsafe { libc::kill(member as i32, libc::SIGKILL) }, 0);
        })),
        _ => panic!("unknown fixture scenario"),
    };
    let endpoint = format!("openkit.p29.fixture.{}", std::process::id()).into_bytes();
    // SAFETY: getuid has no arguments and changes no process state.
    let uid = unsafe { libc::getuid() };
    let properties = std::fs::read_to_string(root.join("systemd.txt")).unwrap();
    let properties = properties.replace(
        "MainPID=FIXTURE_PID",
        &format!("MainPID={}", std::process::id()),
    );
    let _server = InspectionServer::start_fixture(
        state,
        test_support::Fixture {
            endpoint: endpoint.clone(),
            allowed_uid: uid,
            machine_id: root.join("machine-id"),
            unit_file: root.join("unit"),
            unit_observer: Arc::new(move || Ok(properties.clone())),
            after_pin,
        },
    )
    .unwrap();
    let nonce = request["nonce"].as_str().unwrap();
    let reply = test_support::inspect_at(nonce, &endpoint, uid)
        .await
        .unwrap();
    // Keep libtest's own status output out of the operator response.
    std::fs::write(root.join("reply.json"), serde_json::to_vec(&reply).unwrap()).unwrap();
}
