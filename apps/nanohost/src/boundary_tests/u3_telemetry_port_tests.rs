use crate::observe::{Observation, provider_for_endpoint};
use opentelemetry::{Context, global};

#[test]
fn failed_stock_export_does_not_change_local_storage_result() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    // A fixture-owned listener accepts no HTTP response. Stock export times out.
    let provider = provider_for_endpoint(&format!(
        "http://{}/v1/traces",
        listener.local_addr().unwrap()
    ))
    .unwrap();
    global::set_tracer_provider(provider.clone());
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let root =
        std::env::temp_dir().join(format!("nanohost-telemetry-export-{}", std::process::id()));
    let (coordinator, mut owner) = runtime.block_on(async {
        let (coordinator, _) =
            crate::epoch_runtime::EpochCoordinator::admitted_collection_fixture(&root).await;
        let mut session = crate::boundary_tests::create_receipt_witness_tests::open_session(
            &root,
            &root.join("receipts"),
            &coordinator,
        );
        crate::boundary_tests::create_receipt_witness_tests::resident(
            &mut session,
            coordinator
                .fixture_native_id(crate::epoch_runtime::EpochCoordinator::COLLECTION_FIXTURE_ID),
        );
        (coordinator, session)
    });
    async fn inspect(owner: &mut crate::SessionControlLoop, id: String) -> serde_json::Value {
        use crate::boundary_tests::release_recut_tests::{
            Dispatch, Observation as WorkerObservation,
        };
        use crate::exec_core::ExecutorOutcome;
        crate::boundary_tests::create_receipt_witness_tests::start(
            owner,
            Dispatch::StartObject {
                id: id.clone(),
                kind: crate::contract::HostObjectKind::Storage,
                spec: serde_json::json!({
                    "operation":"inspect", "storageRef":"storage-one", "attachmentGeneration":1,
                }),
                attempt: 1,
                deadline_ms: 60_000,
            },
            None,
            None,
        );
        let event = crate::boundary_tests::create_receipt_witness_tests::completion(owner).await;
        let WorkerObservation::ExecutorFinished {
            id: observed,
            attempt: 1,
            outcome: ExecutorOutcome::Succeeded { result },
        } = event
        else {
            panic!("storage inspection did not succeed: {event:?}")
        };
        assert_eq!(observed, id);
        result
    }
    // Queue the real startup observation independently of whether the
    // storage executor itself emits an execution span.
    let mut startup = Observation::start("nanohost.epoch.start", &Context::new(), vec![], None);
    startup.finish(true);
    let mut before = runtime.block_on(inspect(&mut owner, "a".repeat(64)));
    assert!(
        provider.force_flush().is_err(),
        "the actual stock exporter must observe the unavailable collector"
    );
    let mut after = runtime.block_on(inspect(&mut owner, "b".repeat(64)));
    assert_eq!(before["state"], "attached");
    // Live host capacity changes independently of exporter and association state.
    before.as_object_mut().unwrap().remove("capacity");
    after.as_object_mut().unwrap().remove("capacity");
    assert_eq!(before, after);
    global::set_tracer_provider(opentelemetry::trace::noop::NoopTracerProvider::new());
    let _ = provider.shutdown_with_timeout(std::time::Duration::from_millis(20));
    drop(owner);
    drop(coordinator);
    std::fs::remove_dir_all(root).unwrap();
}
