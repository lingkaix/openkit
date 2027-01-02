//! Epoch scenarios that combine Core exchanges and worker observations.
use std::{fs, time::Duration};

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
    use crate::boundary_tests::test_support::session_fixture::{CorePeer, exchange, status};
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

async fn stop_gateway_peer(peer: tokio::task::JoinHandle<()>) {
    peer.abort();
    if let Err(error) = tokio::time::timeout(Duration::from_secs(5), peer)
        .await
        .expect("Gateway peer must settle")
    {
        assert!(error.is_cancelled(), "Gateway peer assertions: {error}");
    }
}

#[test]
fn accepted_create_timeout_retains_writer_until_renewal() {
    use crate::boundary_tests::core_connection_loss_tests::on_a_wide_stack;
    use crate::boundary_tests::test_support::session_fixture::{
        CorePeer, CreateFault, admit, exchange, next_exit, open_session,
        sandbox_with_polling_worker, second_sandbox, storage_two_target_dir,
    };
    use crate::epoch_runtime::tests::create_gateway_fixture;
    use crate::exec_core::{ControlAction, ControlEvent, ExecutorOutcome};

    on_a_wide_stack(|| async {
        let root =
            std::env::temp_dir().join(format!("nanohost-accepted-timeout-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let (mut original, _) = crate::epoch_runtime::EpochCoordinator::collection_fixture(&root);
        original.fixture_empty_stop_daemon(&root);
        original.fixture_invalidation_reports(&root);
        original.fixture_image_probe("/usr/bin/true".into());
        let (_, _, gateway) = sandbox_with_polling_worker(&mut original, &root).await;
        let (open, open_name) = second_sandbox(&mut original, &root);
        let retained_file = storage_two_target_dir(&root.join("volumes")).join("retained");
        fs::write(&retained_file, b"original bytes").unwrap();
        gateway.leave_create_open(&open_name, CreateFault::NeverReady);
        let mut session = open_session(&root, &root.join("receipts"), &original);
        let (grant, loans) = admit(&mut session, serde_json::from_value(open).unwrap());
        let (key, deadline) = (grant.key.clone(), grant.ctx.deadline_at());
        assert!(
            session
                .apply_control_actions(
                    vec![ControlAction::SpawnAttempt { grant, loans }],
                    None,
                    None
                )
                .is_ok()
        );
        tokio::time::timeout(Duration::from_secs(15), async {
            while gateway.calls_for("GetSandbox", &open_name) == 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the live Create must reach the Gateway");
        session.control.step(ControlEvent::Tick, deadline);
        let exit = tokio::time::timeout(Duration::from_secs(15), next_exit(&mut session))
            .await
            .expect("the timed-out live Create must exit");
        assert_eq!(exit.key(), &key);
        assert!(matches!(exit.outcome(), ExecutorOutcome::Unknown { .. }));
        assert_eq!(gateway.calls_for("DeleteSandbox", &open_name), 0);
        drop(session);
        drop(original);
        drop(gateway);

        let retained_root = root.join("volumes");
        let retained = crate::durable_store::tests::test_store(&retained_root);
        let held = retained.inspect("storage-two", 2);
        assert_eq!(
            held["state"], "attached",
            "accepted Create timeout released the original writer"
        );
        assert_eq!(held["attachment"]["sandboxId"], open_name);
        assert_eq!(held["attachment"]["generation"], 2);

        let (mut successor, _) =
            crate::epoch_runtime::EpochCoordinator::collection_fixture(&root.join("successor"));
        successor.fixture_set_volumes(retained.clone());
        successor.fixture_invalidation_reports(&root.join("successor"));
        successor.fixture_image_probe("/usr/bin/true".into());
        let deadline = || tokio::time::Instant::now() + Duration::from_secs(3);
        let (occupied, peer) = create_gateway_fixture("fresh-present").await;
        successor.fixture_gateway(occupied);
        assert!(
            successor
                .fixture_observe_writer_renewal(deadline(), false)
                .is_err()
        );
        let observed = retained.inspect("storage-two", 2);
        assert_eq!(observed["state"], "attached");
        assert_eq!(observed["attachment"], held["attachment"]);
        stop_gateway_peer(peer.peer).await;

        let (empty, peer) = create_gateway_fixture("fresh-empty").await;
        successor.fixture_gateway(empty);
        successor
            .fixture_observe_writer_renewal(deadline(), true)
            .unwrap();
        // An empty local successor alone leaves the old writer held.
        let observed = retained.inspect("storage-two", 2);
        assert_eq!(observed["state"], "attached");
        assert_eq!(observed["attachment"], held["attachment"]);
        {
            let mut core = CorePeer::start(|seen, _| exchange(seen, 1, &[])).await;
            let inputs = crate::tests::loopback_session_inputs(&root.join("successor"), &core.url);
            let host = crate::run_sessions_fixture(
                inputs,
                successor,
                None,
                tokio::time::Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
            );
            tokio::pin!(host);
            tokio::select! {
                result = &mut host => panic!("Host ended before renewal: {}", result.unwrap_err()),
                ready = tokio::time::timeout(Duration::from_secs(10), async {
                    while !core.seen().iter().any(|seen| seen.path.ends_with("/objects/exchange")) {
                        core.version.changed().await.unwrap();
                    }
                }) => ready.expect("first exchange after acknowledged readiness"),
            }
        }
        let released = retained.inspect("storage-two", 2);
        assert_eq!(released["state"], "available");
        assert!(released["attachment"].is_null());
        assert_eq!(fs::read(&retained_file).unwrap(), b"original bytes");
        stop_gateway_peer(peer.peer).await;
        fs::remove_dir_all(root).unwrap();
    });
}

#[test]
fn provider_capture_missing_raw_evidence_and_unproved_epoch_refuse_before_scan() {
    use crate::boundary_tests::core_connection_loss_tests::on_a_wide_stack;
    use crate::boundary_tests::test_support::session_fixture::{
        ForeignReady, admit, bind_collect_poll_peer, next_exit, open_session,
        run_live_collect_attempt, sandbox_with_polling_worker, second_sandbox,
        storage_two_target_dir,
    };
    use crate::contract::HostDesiredObject;
    use crate::exec_core::{ControlAction, ExecutorOutcome, SecretBuf};

    // Negative owner proof: a declared binding without any Raw import is not evidence, and live collection refuses revoked Provider views or unproved Sandboxes before scanning.
    on_a_wide_stack(|| async {
        let binding = crate::contract::prepare_static_binding(&serde_json::json!({
            "declarationId":"provider", "grantId":"grant", "planId":"plan", "receiptId":"receipt", "vaultReferenceId":"reference", "materialVersion":1,
            "providerInstanceId":"logical-provider", "providerType":"generic", "credentialKey":"GITHUB_TOKEN", "profileId":"github_mcp",
            "deploymentId":"deployment", "workspaceId":"workspace",
            "accessShape":{"id":"github_mcp","credentialKey":"GITHUB_TOKEN","endpoints":[{"name":"github_api","host":"api.github.com","port":443,"binaries":["/usr/bin/curl"]}]},
            "policyIntent":{"additionalFilesystemGrants":[],"additionalNetworkEndpoints":[]}
        }))
        .unwrap();
        assert!(binding.comparison_values.is_empty());

        let root = std::env::temp_dir().join(format!(
            "openkit-provider-capture-missing-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let (mut coordinator, _) =
            crate::epoch_runtime::EpochCoordinator::collection_fixture(&root);
        coordinator.fixture_empty_stop_daemon(&root);
        coordinator.fixture_invalidation_reports(&root);
        coordinator.fixture_image_probe("/usr/bin/true".into());
        let (poll_peer, poll_driver, session_sender) = bind_collect_poll_peer(
            &coordinator,
            serde_json::json!({"runtimeEnv": [], "loopbackDigests": ["c".repeat(64), "d".repeat(64)]}),
        )
        .await;
        let (_, _, gateway) = sandbox_with_polling_worker(&mut coordinator, &root).await;
        let (second, name) = second_sandbox(&mut coordinator, &root);
        let second_obj: HostDesiredObject = serde_json::from_value(second).unwrap();
        let mut session = open_session(&root, &root.join("receipts"), &coordinator);
        let (grant, loans) = admit(&mut session, second_obj.clone());
        assert!(
            session
                .apply_control_actions(
                    vec![ControlAction::SpawnAttempt { grant, loans }],
                    None,
                    None
                )
                .is_ok()
        );
        let start_exit = tokio::time::timeout(Duration::from_secs(15), next_exit(&mut session))
            .await
            .expect("Sandbox create must finish before live collection");
        assert!(session.handle_attempt_exit(start_exit, None, None).is_ok());
        let facts = session
            .control
            .sandbox_facts(&second_obj.id)
            .cloned()
            .expect("running Sandbox must have SandboxFacts");
        let worktree = storage_two_target_dir(&root.join("volumes")).join("worktrees/slotA");
        fs::create_dir_all(&worktree).unwrap();
        fs::write(worktree.join("seeded.txt"), b"seeded content\n").unwrap();

        let revoked_secret = SecretBuf::from_string("synthetic-provider-material".to_owned());
        let revoked_view = revoked_secret.revocable_view();
        revoked_secret.zero_now();
        let scan_revoked = root.join("scan-revoked");
        let notice = run_live_collect_attempt(
            &coordinator,
            &poll_peer,
            &session_sender,
            &facts,
            "ab".repeat(32),
            1,
            scan_revoked.clone(),
            Some(facts.clone()),
            vec![revoked_view],
        )
        .await;
        assert!(matches!(
            notice.outcome(),
            ExecutorOutcome::Succeeded { result } if result["outcome"] == "effect_failed"
        ));
        assert!(!scan_revoked.exists());

        gateway.report_foreign_ready(&name, ForeignReady::NativeId);
        let scan_foreign = root.join("scan-foreign");
        let notice = run_live_collect_attempt(
            &coordinator,
            &poll_peer,
            &session_sender,
            &facts,
            "ac".repeat(32),
            2,
            scan_foreign.clone(),
            Some(facts.clone()),
            Vec::new(),
        )
        .await;
        gateway.clear_foreign_ready();
        assert!(matches!(
            notice.outcome(),
            ExecutorOutcome::Succeeded { result } if result["outcome"] == "effect_failed"
        ));
        assert!(!scan_foreign.exists());

        let scan_missing = root.join("scan-missing");
        let notice = run_live_collect_attempt(
            &coordinator,
            &poll_peer,
            &session_sender,
            &facts,
            "ad".repeat(32),
            3,
            scan_missing.clone(),
            None,
            Vec::new(),
        )
        .await;
        assert!(matches!(
            notice.outcome(),
            ExecutorOutcome::Succeeded { result } if result["outcome"] == "effect_failed"
        ));
        assert!(!scan_missing.exists());

        let scan_proved = root.join("scan-proved");
        let notice = run_live_collect_attempt(
            &coordinator,
            &poll_peer,
            &session_sender,
            &facts,
            "ae".repeat(32),
            4,
            scan_proved.clone(),
            Some(facts.clone()),
            Vec::new(),
        )
        .await;
        assert!(matches!(
            notice.outcome(),
            ExecutorOutcome::Succeeded { result } if result["outcome"] == "baseline"
        ));
        assert!(scan_proved.exists());

        poll_driver.abort();
        drop(session);
        drop(coordinator);
        fs::remove_dir_all(root).unwrap();
    });
}
