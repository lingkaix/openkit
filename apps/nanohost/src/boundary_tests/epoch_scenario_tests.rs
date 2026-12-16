//! Epoch scenarios that combine Core exchanges and worker observations.
use crate::epoch_runtime::{CreateCertaintyLossPoint, EpochFault, LifecycleEffectKind, LifecycleEffectRequest};
use std::{fs, time::Duration};

#[tokio::test]
async fn unproved_stop_cannot_start_after_a_mid_poll_fence() {
    let signal = crate::epoch_runtime::MemberFailureSignal::new();
    let attempted = std::cell::Cell::new(false);
    let mut publish_fence = true;
    let result = crate::submit_live_stop(
        async {
            attempted.set(true);
            Ok(())
        },
        &signal,
        std::future::poll_fn(|context| {
            if std::mem::take(&mut publish_fence) {
                assert!(!signal.is_failed());
                signal.fixture_fail();
                context.waker().wake_by_ref();
                return std::task::Poll::Pending;
            }
            std::task::Poll::Ready(crate::epoch_runtime::EpochFault::DeleteOutcomeUncertain)
        }),
    )
    .await;

    assert!(!attempted.get(), "an unproved Stop started after the fence");
    let failure = result.expect_err("the published fence must return its Epoch fault");
    assert!(failure.to_string().contains("operation=sandbox.delete"));
}

#[tokio::test]
async fn unproved_stop_does_not_submit_while_a_signaled_fence_finishes() {
    let signal = crate::epoch_runtime::MemberFailureSignal::new();
    signal.fixture_fail();
    let attempted = std::cell::Cell::new(false);
    let result = crate::submit_live_stop(
        async {
            attempted.set(true);
            Ok(())
        },
        &signal,
        async {
            tokio::task::yield_now().await;
            crate::epoch_runtime::EpochFault::DeleteOutcomeUncertain
        },
    )
    .await;
    let failure = result.expect_err("the monitor has already fenced the Epoch");
    assert!(failure.to_string().contains("operation=sandbox.delete"));
    assert!(!attempted.get(), "an unproved result may not start sending");
}

#[tokio::test]
async fn admitted_unproved_stop_can_finish_before_the_typed_fault() {
    let signal = crate::epoch_runtime::MemberFailureSignal::new();
    let attempted = std::cell::Cell::new(false);
    let result = crate::submit_live_stop(
        async {
            signal.fixture_fail();
            attempted.set(true);
            Ok(())
        },
        &signal,
        async {
            signal.cancelled().await;
            crate::epoch_runtime::EpochFault::DeleteOutcomeUncertain
        },
    )
    .await;

    assert!(
        attempted.get(),
        "the admitted submission can finish its send"
    );
    let failure = result.expect_err("an admitted send still propagates the Epoch fault");
    assert!(failure.to_string().contains("operation=sandbox.delete"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_trace_context_bounds_execution_and_survives_result_redelivery() {
    const CHILD_MARKER: &str = "OPENKIT_TEST_NATIVE_TRACE_CHILD";
    if std::env::var_os(CHILD_MARKER).is_none() {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "boundary_tests::epoch_scenario_tests::native_trace_context_bounds_execution_and_survives_result_redelivery",
                "--nocapture",
            ])
            .env(CHILD_MARKER, "1")
            .output()
            .expect("run the process-global trace fixture in its own test process");
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && stdout.contains("test result: ok. 1 passed; 0 failed;"),
            "isolated trace fixture must execute one real test successfully:\n{stdout}\n{}",
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }
    use crate::boundary_tests::create_receipt_witness_tests::{CorePeer, exchange, status};
    use opentelemetry::trace::TraceContextExt;
    use opentelemetry::{Context, global};
    use opentelemetry_sdk::trace::{InMemorySpanExporter, SdkTracerProvider};

    let exporter = InMemorySpanExporter::default();
    let provider = SdkTracerProvider::builder()
        .with_simple_exporter(exporter.clone())
        .build();
    global::set_tracer_provider(provider.clone());
    let root = std::env::temp_dir().join(format!("nanohost-tracing-{}", std::process::id()));
    let (mut coordinator, _) =
        crate::epoch_runtime::EpochCoordinator::admitted_collection_fixture(&root).await;
    coordinator.fixture_invalidation_reports(&root);
    coordinator.fixture_image_probe("/usr/bin/true".into());
    let mut startup = crate::observe::Observation::start(
        "nanohost.epoch.start",
        &Context::new(),
        Vec::new(),
        None,
    );
    startup.finish(true);
    coordinator.fixture_set_startup_context(startup.context().span().span_context().clone());
    let startup_context = coordinator.startup_context().clone();
    let id = "a".repeat(64);
    let object = serde_json::json!({
        "id":id, "kind":"storage", "want":"run",
        "spec":{"operation":"inspect","storageRef":"storage-one","attachmentGeneration":1},
    });
    let counts = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let mut peer = CorePeer::start({
        let counts = counts.clone();
        let exporter = exporter.clone();
        let id = id.clone();
        move |seen, _| {
            if status(seen, &id).is_some_and(|entry| entry["phase"] == "succeeded") {
                counts
                    .lock()
                    .unwrap()
                    .push(exporter.get_finished_spans().unwrap().len());
            }
            exchange(seen, 1, std::slice::from_ref(&object))
        }
    })
    .await;
    let inputs = crate::tests::loopback_session_inputs(&root, &peer.url);
    let host = crate::run_sessions_fixture(
        inputs,
        coordinator,
        None,
        tokio::time::Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
    );
    tokio::pin!(host);
    tokio::select! {
        end = &mut host => panic!("Host ended before status publication: {}", end.unwrap_err()),
        result = tokio::time::timeout(std::time::Duration::from_secs(15), async {
            while counts.lock().unwrap().len() < 2 {
                peer.version.changed().await.unwrap();
            }
        }) => result.expect("repeated complete inventory"),
    }
    let seen = peer.seen();
    let deliveries: Vec<_> = seen
        .iter()
        .filter_map(|s| status(s, &id))
        .filter(|v| v["phase"] == "succeeded")
        .collect();
    assert!(deliveries.len() >= 2);
    assert_eq!(deliveries[0]["attempt"], 1);
    assert_eq!(deliveries[0]["result"]["state"], "attached");
    assert!(deliveries.iter().all(|entry| entry == &deliveries[0]));
    let wire = deliveries[0].to_string();
    assert!(!wire.contains("traceparent") && !wire.contains("tracestate"));
    let spans = exporter.get_finished_spans().unwrap();
    let exported = format!("{spans:?}");
    assert!(!exported.contains("storage-one"));
    assert!(!exported.contains(root.to_str().unwrap()));
    let finished = counts.lock().unwrap().clone();
    drop(peer);
    std::fs::remove_dir_all(root).unwrap();
    global::set_tracer_provider(opentelemetry::trace::noop::NoopTracerProvider::new());
    provider.shutdown().unwrap();
    // A snapshot can describe several independent effects; the exchange
    // itself is not their parent. Require one local span, linked to startup.
    assert!(
        finished.iter().all(|count| *count == 2),
        "expected startup and one completed effect before each inventory: {finished:?}"
    );
    assert_eq!(spans.len(), 2, "redelivery must not open more spans");
    let effect = spans
        .iter()
        .find(|span| span.name == "nanohost.effect")
        .expect("local execution span");
    assert_eq!(effect.links.links.len(), 1);
    assert_eq!(effect.links.links[0].span_context, startup_context);
    assert_eq!(effect.status, opentelemetry::trace::Status::Unset);
    assert!(
        effect
            .attributes
            .contains(&opentelemetry::KeyValue::new("openkit.outcome", "returned"))
    );
}

#[test]
fn accepted_create_timeout_retains_writer_until_renewal() {
    use crate::epoch_runtime::tests::{create_gateway_fixture, on_create_fixture_stack};

    on_create_fixture_stack(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let root = std::env::temp_dir()
                    .join(format!("nanohost-accepted-timeout-{}", std::process::id()));
                let (mut original, worktree) =
                    crate::epoch_runtime::EpochCoordinator::collection_fixture(&root);
                let (gateway, fixture) = create_gateway_fixture("ready-stalled").await;
                original.fixture_gateway(gateway);
                original.fixture_create_ready_timeout(Duration::from_millis(100));
                original.fixture_invalidation_reports(&root);
                fs::write(worktree.join("retained"), b"original bytes").unwrap();
                let request = LifecycleEffectRequest::new(
                    "create",
                    "lease",
                    "sandbox-one",
                    LifecycleEffectKind::CreateSandbox,
                );
                let result = original.execute_lifecycle_effect(
                    &request,
                    Some(openshell_sdk::SandboxSpec {
                        name: Some("sandbox-one".into()),
                        image: Some("fixture-image".into()),
                        ..Default::default()
                    }),
                    Some(openshell_sdk::raw::proto::SandboxPolicy::default()),
                    Vec::new(),
                    None,
                );
                assert!(matches!(
                    result,
                    Err(crate::epoch_runtime::LifecycleEffectError::Epoch(
                        EpochFault::CreateOutcomeUncertain(ref failure)
                    )) if matches!(failure.fixture_certainty_loss(), CreateCertaintyLossPoint::ReadyTimeout)
                ));
                assert_eq!(
                    original.inspect_storage("storage-one", 1)["state"],
                    "attached",
                    "accepted Create timeout error released the original writer"
                );
                assert!(root.join("fence-started").exists());
                assert!(
                    !fixture
                        .calls
                        .lock()
                        .unwrap()
                        .iter()
                        .any(|(method, _)| method == "DeleteSandbox")
                );
                fixture.peer.abort();
                assert!(fixture.peer.await.unwrap_err().is_cancelled());
                drop(original);

                let retained_root = root.join("volumes");
                let retained = crate::durable_store::tests::test_store(&retained_root);
                let held = retained.inspect("storage-one", 1);
                assert_eq!(held["state"], "attached");
                assert_eq!(held["attachment"]["sandboxId"], "sandbox-one");
                assert_eq!(held["attachment"]["generation"], 1);

                let (mut successor, _) =
                    crate::epoch_runtime::EpochCoordinator::collection_fixture(&root.join("successor"));
                successor.fixture_set_volumes(retained);
                successor.fixture_invalidation_reports(&root.join("successor"));
                successor.fixture_image_probe("/usr/bin/true".into());
                let deadline = || tokio::time::Instant::now() + Duration::from_secs(3);
                let (occupied, peer) = create_gateway_fixture("fresh-present").await;
                successor.fixture_gateway(occupied);
                assert!(
                    successor.fixture_observe_writer_renewal(deadline(), false)
                    .is_err()
                );
                let observed = successor.inspect_storage("storage-one", 1);
                assert_eq!(observed["state"], "attached");
                assert_eq!(observed["attachment"], held["attachment"]);
                peer.peer.abort();
                assert!(peer.peer.await.unwrap_err().is_cancelled());

                let (empty, peer) = create_gateway_fixture("fresh-empty").await;
                successor.fixture_gateway(empty);
                successor.fixture_observe_writer_renewal(deadline(), true).unwrap();
                // An empty local successor alone leaves the old writer held.
                let observed = successor.inspect_storage("storage-one", 1);
                assert_eq!(observed["state"], "attached");
                assert_eq!(observed["attachment"], held["attachment"]);
                crate::commit_acknowledged_readiness(
                    &mut successor,
                    &mut None,
                    &mut Some(deadline()),
                    || Ok(()),
                    |_| Ok(()),
                )
                .unwrap();
                let released = successor.inspect_storage("storage-one", 1);
                assert_eq!(released["state"], "available");
                assert!(released["attachment"].is_null());
                assert_eq!(
                    fs::read(worktree.join("retained")).unwrap(),
                    b"original bytes"
                );
                peer.peer.abort();
                assert!(peer.peer.await.unwrap_err().is_cancelled());
                drop(successor);
                fs::remove_dir_all(root).unwrap();
            });
    });
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn provider_capture_missing_raw_evidence_and_unproved_epoch_refuse_before_scan() {
    // Negative owner proof: a declared binding without any Raw import is not evidence.
    // This does not synthesize a successful Provider delivery or SDK absence receipt.
    let root = std::env::temp_dir().join(format!(
        "openkit-provider-capture-missing-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&root);
    let (mut coordinator, _) =
        crate::epoch_runtime::EpochCoordinator::admitted_collection_fixture(&root).await;
    let raw = serde_json::json!({
        "requestId": "ab".repeat(32), "mode": "baseline", "storageRef": "storage-one",
        "scopeDigest": format!("sha256:{}", "b".repeat(64)), "attachmentGeneration": 1,
        "sandboxId": crate::epoch_runtime::EpochCoordinator::COLLECTION_FIXTURE_NAME, "workSlot": "slotA", "collectionId": "baseline",
        "acceptedBase": null, "previousHead": null,
        "checkValues": {"runtimeEnv": [], "loopbackDigests": ["c".repeat(64), "d".repeat(64)]}
    });
    let command =
        crate::durable_store::validate_collect_command(&serde_json::to_vec(&raw).unwrap())
            .unwrap();
    assert!(coordinator.resolve_collection(&command).is_ok());
    assert_eq!(
        coordinator.provider_capture_check_values(&command),
        Ok(Vec::new())
    );
    let binding = crate::contract::prepare_static_binding(&serde_json::json!({
        "declarationId":"provider", "grantId":"grant", "planId":"plan", "receiptId":"receipt", "vaultReferenceId":"reference", "materialVersion":1,
        "providerInstanceId":"logical-provider", "providerType":"generic", "credentialKey":"GITHUB_TOKEN", "profileId":"github_mcp",
        "deploymentId":"deployment", "workspaceId":"workspace",
        "accessShape":{"id":"github_mcp","credentialKey":"GITHUB_TOKEN","endpoints":[{"name":"github_api","host":"api.github.com","port":443,"binaries":["/usr/bin/curl"]}]},
        "policyIntent":{"additionalFilesystemGrants":[],"additionalNetworkEndpoints":[]}
    })).unwrap();
    assert!(binding.comparison_values.is_empty());
    coordinator.fixture_static_bindings().push(binding);
    assert_eq!(
        coordinator.provider_capture_check_values(&command),
        Err("Provider check material unavailable")
    );
    let mut raw = raw;
    raw["sandboxId"] = serde_json::json!(crate::epoch_runtime::EpochCoordinator::COLLECTION_FIXTURE_ID);
    let delivery =
        crate::workers::execute_collect(&coordinator, &command.request_id, &raw);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&delivery.body()).unwrap(),
        serde_json::json!({"requestId": command.request_id, "outcome": "effect_failed"})
    );
    assert!(!coordinator.fixture_collection_scan_root().exists());

    // Unit invocation of the cleanup step, NOT a claim of physical Sandbox absence.
    // The real disconnected SDK owner must fail; no receipt, flag or success is supplied.
    let invalidation_root = root.join("invalidation");
    coordinator.fixture_invalidation_reports(&invalidation_root);
    coordinator.fixture_set_client(crate::epoch_runtime::NanoHostOpenShellClient::new(
        "http://127.0.0.1:1".into(),
        root.join("missing-auth"),
    ));
    let original_metadata = coordinator.fixture_static_bindings()[0].metadata.clone();
    assert_eq!(
        coordinator.fixture_remove_credentials_after_absence(),
        Err(crate::epoch_runtime::EpochFault::MemberExited(None))
    );
    assert!(invalidation_root.join("fence-started").exists());
    assert_eq!(coordinator.fixture_static_bindings().len(), 1);
    assert_eq!(
        coordinator.fixture_static_bindings()[0].metadata,
        original_metadata
    );
    assert!(
        coordinator.fixture_static_bindings()[0]
            .comparison_values
            .is_empty()
    );
    let late =
        crate::workers::execute_collect(&coordinator, &command.request_id, &raw);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&late.body()).unwrap(),
        serde_json::json!({"requestId": command.request_id, "outcome": "effect_failed"})
    );
    assert!(!coordinator.fixture_collection_scan_root().exists());
    coordinator.fixture_set_current_sandbox_name("other-epoch-sandbox".into());
    assert_eq!(
        coordinator.provider_capture_check_values(&command),
        Err("Provider check Sandbox unproved")
    );
    coordinator.fixture_clear_current_sandbox();
    assert_eq!(
        coordinator.provider_capture_check_values(&command),
        Err("Provider check Sandbox unproved")
    );
    let missing =
        crate::workers::execute_collect(&coordinator, &command.request_id, &raw);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&missing.body()).unwrap(),
        serde_json::json!({"requestId": command.request_id, "outcome": "effect_failed"})
    );
    assert!(!coordinator.fixture_collection_scan_root().exists());
    drop(coordinator);
    std::fs::remove_dir_all(root).unwrap();
}
