//! R6 / T09: Core supplies incarnation IDs, not provider names. Only the
//! proved native Sandbox may supply the bytes for a retained transfer.

use super::EpochCoordinator;
use crate::credential_slots::CredentialSelectionContext;
use crate::host_kernel::{ExecutorOutcome, KernelAction, KernelEvent};
use crate::object_contract::HostObjectKind;
use crate::object_executors::ObjectExecutorRuntime;
use crate::openshell_address::sandbox_name;
use crate::openshell_client::tests::create_gateway_fixture_for;
use crate::receipt_store::ReceiptStore;
use crate::sandbox_bridge::FILE_EFFECT_MAX_BYTES;
use crate::session_test_peer::FixtureRoot;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::Arc;
use tokio::sync::Mutex;

const DATA: &[u8] = b"proof\n";
const PATH: &str = "report.txt";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r6_t09_live_artifact_submission_exports_the_proved_incarnation() {
    export("artifact-submission").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r6_t09_terminal_export_after_barrier_exports_the_proved_incarnation() {
    export("terminal").await;
}

async fn export(purpose: &str) {
    let root = FixtureRoot(
        std::env::temp_dir().join(format!("transfer-export-{}-{purpose}", std::process::id())),
    );
    std::fs::create_dir(&root.0).unwrap();
    let id = EpochCoordinator::COLLECTION_FIXTURE_ID;
    let name = sandbox_name(id).unwrap();
    let (mut host, _) = EpochCoordinator::admitted_collection_fixture(&root.0).await;
    let epoch = host.physical_epoch().to_owned();
    let (client, gateway) =
        create_gateway_fixture_for("ready-export", &name, Some((id, &epoch))).await;
    host.fixture_gateway(client);
    // Move the fixture's admitted Sandbox into the production per-incarnation slot.
    host.live_sandboxes.get_mut(id).unwrap().sandbox = host.current_sandbox.take();
    assert_eq!(host.prove_incarnation(id, None).unwrap().name, name);
    assert_ne!(name, id);
    let receipts = ReceiptStore::open(
        &root.0.join("receipts"),
        &root.0.join("unused-volumes"),
        &root.0.join("fence"),
        &CredentialSelectionContext {
            identity_id: "identity".into(),
            deployment_id: "deployment".into(),
        },
        &epoch,
    )
    .unwrap();
    let staging = host.file_staging_root().to_owned();
    let mut runtime = ObjectExecutorRuntime::new(
        host.image_executor_handle(),
        Arc::new(Mutex::new(host)),
        Arc::new(Mutex::new(receipts)),
        epoch,
        staging,
    );

    let mut spec = json!({
        "operation":"export", "purpose":purpose, "incarnationId":id, "sandboxId":id,
        "slot":"outputs", "relativePath":PATH, "presence":"required", "maxByteLength":FILE_EFFECT_MAX_BYTES,
        "packageSnapshotId":"snapshot", "leaseId":"collection-fixture", "backendSessionId":id,
    });
    if purpose == "artifact-submission" {
        spec["presence"] = json!("optional");
        spec["submissionRequestId"] = json!("submission");
        spec["turnId"] = json!("tu_00000000-0000-7000-8000-000000000002");
        spec["launchId"] = json!("as_00000000-0000-7000-8000-000000000003");
    } else {
        spec["terminalBarrierProved"] = json!(true);
        spec["finalStatusAccepted"] = json!(true);
    }
    let object_id = format!("{:x}", Sha256::digest(purpose));
    let digest = format!("sha256:{:x}", Sha256::digest(DATA));
    let (client, server) = tokio::io::duplex(65536);
    let (sender, connection) = h2::client::handshake(client).await.unwrap();
    tokio::spawn(connection);
    let upload = tokio::spawn(receive_upload(server));
    runtime.dispatch_action(
        KernelAction::StartObject {
            id: object_id.clone(),
            kind: HostObjectKind::Transfer,
            spec,
            attempt: 1,
            deadline_ms: 300_000,
        },
        Some("http://core"),
        Some(&sender),
    );
    let event = runtime.recv().await.unwrap();
    let KernelEvent::ExecutorFinished {
        id,
        attempt: 1,
        outcome: ExecutorOutcome::Succeeded { result },
    } = event
    else {
        panic!("transfer did not finish successfully: {event:?}");
    };
    assert_eq!(id, object_id);
    assert_eq!(
        result,
        json!({
            "state":"exported", "slot":"outputs", "relativePath":PATH,
            "sha256":digest, "byteLength":DATA.len(),
        })
    );
    drop(sender);
    let (headers, body) = upload.await.unwrap().expect("exported without an upload");
    assert_eq!(headers["x-openkit-object-id"], object_id);
    assert_eq!(headers["x-openkit-sha256"], digest);
    assert_eq!(headers["x-openkit-byte-length"], DATA.len().to_string());
    assert_eq!(body, DATA);
    let calls = gateway.calls.lock().unwrap();
    let commands: Vec<_> = calls
        .iter()
        .filter(|(rpc, _)| rpc == "ExecSandboxInteractive")
        .collect();
    assert_eq!(commands.len(), 1);
    let command = &commands[0].1;
    assert!(
        command
            .windows(PATH.len())
            .any(|part| part == PATH.as_bytes())
    );
    let flag = b"--artifact-submission";
    assert_eq!(
        command.windows(flag.len()).any(|part| part == flag),
        purpose == "artifact-submission"
    );
}

async fn receive_upload(server: tokio::io::DuplexStream) -> Option<(http::HeaderMap, Vec<u8>)> {
    let mut peer = h2::server::handshake(server).await.unwrap();
    let (request, mut response) = peer.accept().await?.unwrap();
    assert_eq!(
        request.uri().path(),
        "/api/nanohost/transport/objects/bytes/export"
    );
    let (parts, mut body) = request.into_parts();
    let read = async {
        let mut bytes = Vec::new();
        while let Some(chunk) = body.data().await {
            let chunk = chunk.unwrap();
            body.flow_control().release_capacity(chunk.len()).unwrap();
            bytes.extend_from_slice(&chunk);
        }
        bytes
    };
    let bytes = tokio::select! {
        data = read => data,
        _ = peer.accept() => panic!("export upload lost or duplicated"),
    };
    response
        .send_response(
            http::Response::builder().status(204).body(()).unwrap(),
            true,
        )
        .unwrap();
    drop(response);
    drop(body);
    assert!(peer.accept().await.is_none());
    Some((parts.headers, bytes))
}

#[cfg(target_os = "linux")]
#[path = "r5_apply_tests.rs"]
mod r5_apply_tests;
