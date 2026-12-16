use super::test_support::collect::{CollectResultScript, collect_request_id, collect_transport};
use bytes::Bytes;
use sha2::{Digest, Sha256};

async fn collect_object(
    runtime: &mut crate::SessionControlLoop,
    id: &str,
    spec: serde_json::Value,
    sender: Option<&h2::client::SendRequest<Bytes>>,
) -> crate::exec_core::ExecutorOutcome {
    use crate::boundary_tests::release_recut_tests::{Dispatch, Observation as WorkerObservation};
    crate::boundary_tests::create_receipt_witness_tests::start(
        runtime,
        Dispatch::StartObject {
            id: id.to_string(),
            kind: crate::contract::HostObjectKind::Transfer,
            spec,
            attempt: 1,
            deadline_ms: 300_000,
        },
        Some("http://nanocore.test"),
        sender,
    );
    let event = tokio::time::timeout(
        std::time::Duration::from_secs(8),
        crate::boundary_tests::create_receipt_witness_tests::completion(runtime),
    )
    .await
    .expect("collection stalled");
    let WorkerObservation::ExecutorFinished {
        id: actual,
        attempt: 1,
        outcome,
    } = event
    else {
        panic!("unexpected event: {event:?}")
    };
    assert_eq!(actual, id);
    outcome
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn h1_r3_real_object_dispatch_collector_and_sender() {
    use crate::epoch_runtime::EpochCoordinator;
    use crate::exec_core::ExecutorOutcome;
    use serde_json::json;
    let root = std::env::temp_dir().join(format!("openkit-h1-dispatch-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let (coordinator, worktree) = EpochCoordinator::admitted_collection_fixture(&root).await;
    let mut runtime = crate::boundary_tests::create_receipt_witness_tests::open_session(
        &root,
        &root.join("receipts"),
        &coordinator,
    );
    crate::boundary_tests::create_receipt_witness_tests::resident(
        &mut runtime,
        coordinator.fixture_native_id(EpochCoordinator::COLLECTION_FIXTURE_ID),
    );
    std::fs::write(worktree.join("a"), b"base").unwrap();
    let sandbox = EpochCoordinator::COLLECTION_FIXTURE_ID;
    let mut spec = json!({
        "operation":"collect", "incarnationId":sandbox, "sandboxId":sandbox,
        "mode":"baseline", "storageRef":"storage-one", "scopeDigest":format!("sha256:{}", "b".repeat(64)),
        "attachmentGeneration":1, "workSlot":"slotA", "collectionId":"collect.1",
        "acceptedBase":null, "lastCaptured":null, "hasCredentialChecks":true,
        "attemptNonce":"baseline",
    });
    let baseline_id = collect_request_id();
    let (sender, driver, server) =
        collect_transport(CollectResultScript::ChecksOnly, 1024, 256 * 1024).await;
    let event = collect_object(&mut runtime, &baseline_id, spec.clone(), Some(&sender)).await;
    drop(sender);
    assert_eq!(server.await.unwrap().paths, ["collect-checks"]);
    driver.await.unwrap().unwrap();
    let ExecutorOutcome::Succeeded { result: baseline } = event else {
        panic!("baseline failed: {event:?}")
    };
    assert_eq!(baseline["outcome"], "baseline");
    assert_eq!(baseline["requestId"], baseline_id);
    assert_eq!(baseline.as_object().unwrap().len(), 3);
    let base = baseline["head"].clone();
    spec["mode"] = json!("capture");
    spec["acceptedBase"] = base.clone();
    spec["lastCaptured"] = base.clone();
    spec["collectionId"] = json!("capture-1");
    spec["attemptNonce"] = json!("first");
    std::fs::write(worktree.join("a"), vec![0x41; 200 * 1024]).unwrap();
    let (sender, driver, server) =
        collect_transport(CollectResultScript::CloseAfterOneChunk, 1024, 256 * 1024).await;
    let lost = collect_object(&mut runtime, &"cd".repeat(32), spec.clone(), Some(&sender)).await;
    assert!(matches!(
        lost,
        ExecutorOutcome::Failed { .. } | ExecutorOutcome::Unknown { .. }
    ));
    drop(sender);
    let lost = server.await.unwrap();
    assert!(!lost.result_body.is_empty());
    let _ = driver.await.unwrap();

    spec["collectionId"] = json!("capture-2");
    spec["attemptNonce"] = json!("second");
    let (sender, driver, server) =
        collect_transport(CollectResultScript::NoContent, 1024, 256 * 1024).await;
    let id = "ef".repeat(32);
    let outcome = collect_object(&mut runtime, &id, spec, Some(&sender)).await;
    drop(sender);
    let observed = server.await.unwrap();
    driver.await.unwrap().unwrap();
    let ExecutorOutcome::Succeeded { result } = outcome else {
        panic!("fresh candidate failed: {outcome:?}")
    };
    assert_eq!(result["outcome"], "candidate");
    assert_eq!(result["requestId"], id);
    assert_eq!(result["byteLength"], observed.result_body.len());
    assert_eq!(
        result["sha256"],
        format!("sha256:{:x}", Sha256::digest(&observed.result_body))
    );
    assert_eq!(result["acceptedBase"], base);
    let header = |name| {
        let values = observed
            .result_headers
            .iter()
            .filter(|(key, _)| key == name)
            .collect::<Vec<_>>();
        assert_eq!(values.len(), 1, "{name}");
        values[0].1.clone()
    };
    let pair = format!(
        "{} {}",
        base["tree"].as_str().unwrap(),
        base["manifest"].as_str().unwrap()
    );
    assert_eq!(header("x-openkit-accepted-base"), pair);
    assert_eq!(header("x-openkit-previous-head"), pair);
    assert_eq!(header("x-openkit-request-id"), "ef".repeat(32));
    assert_eq!(
        header("x-openkit-sha256"),
        format!("sha256:{:x}", sha2::Sha256::digest(&observed.result_body))
    );
    assert_eq!(
        header("content-length"),
        observed.result_body.len().to_string()
    );
    assert_eq!(
        header("x-openkit-byte-length"),
        observed.result_body.len().to_string()
    );
    assert_eq!(header("x-openkit-unstable"), "false");
    assert!(observed.chunks.iter().all(|length| *length <= 65536));
    assert!(
        observed
            .result_body
            .windows(b"diff --git".len())
            .any(|window| window == b"diff --git")
    );
    drop(runtime);
    std::fs::remove_dir_all(root).unwrap();
}
