//! R6 / T09: Core supplies incarnation IDs, not provider names. Only the
//! proved native Sandbox may supply the bytes for a retained transfer.

use crate::boundary_tests::create_receipt_witness_tests::{
    completion, resident, start, test_session,
};
use crate::boundary_tests::release_recut_tests::{Dispatch, Observation};
use crate::boundary_tests::session_test_peer::FixtureRoot;
use crate::contract::HostObjectKind;
use crate::contract::sandbox_name;
use crate::epoch_runtime::EpochCoordinator;
use crate::epoch_runtime::FILE_EFFECT_MAX_BYTES;
use crate::epoch_runtime::tests::create_gateway_fixture_for;
use crate::exec_core::CredentialSelectionContext;
use crate::exec_core::ExecutorOutcome;
use crate::exec_core::ReceiptStore;
use serde_json::json;
use sha2::{Digest, Sha256};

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
    let native = client
        .workspace("default")
        .get_sandbox(&name)
        .await
        .unwrap();
    host.fixture_gateway(client);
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
    let mut runtime = test_session(&host, receipts);
    assert_eq!(native.name, name);
    let original = host.fixture_native_id(id);
    assert_eq!(native.id, original);
    resident(&mut runtime, original);
    assert_eq!(
        runtime
            .control
            .incarnation_by_sandbox_name()
            .get(&name)
            .map(String::as_str),
        Some(id)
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
    start(
        &mut runtime,
        Dispatch::StartObject {
            id: object_id.clone(),
            kind: HostObjectKind::Transfer,
            spec,
            attempt: 1,
            deadline_ms: 300_000,
        },
        Some("http://core"),
        Some(&sender),
    );
    let event = completion(&mut runtime).await;
    let Observation::ExecutorFinished {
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
