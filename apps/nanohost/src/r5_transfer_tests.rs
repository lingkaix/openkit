use super::*;

// The material unit must be scrubbed and all worker references released by join.
#[test]
fn r5_withdraw_scrubs_before_proof_worker_is_available() {
    if crate::boundary_tests::host_u3_cases_a_tests::run_in_child() {
        return;
    }
    r5::single_worker(async {
        let root = root("r5-proof");
        let (mut host, _) = EpochCoordinator::admitted_collection_fixture(&root.0).await;
        let (calls, _writes) = gateway(&mut host, false).await;
        let pause = r5::Pause::held().await;
        let data = b"r5-synthetic-private-stage-awaiting-proof-worker";
        points::clear_material_unit_observations();
        assert!(complete_unit(data.len()).is_none());
        let mut f = Import::start(runtime(&root, &host), data, true).await;
        let unit_id = timeout(Duration::from_secs(3), async {
            loop {
                if let Some(id) = complete_unit(data.len()) {
                    break id;
                }
                assert!(f.runtime.attempt_done_rx.try_recv().is_err());
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("complete material unit observation");
        tokio::task::yield_now().await;
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        f.withdraw();
        let result = timeout(Duration::from_millis(500), completion(&mut f.runtime)).await;
        let before = (result.is_ok(), released(unit_id));
        pause.resume().await;
        let event = match result {
            Ok(e) => e,
            Err(_) => joined(&mut f.runtime).await,
        };
        assert!(
            matches!(
                &event,
                Observation::ExecutorFinished {
                    outcome: ExecutorOutcome::Failed {
                        residue: FailureResidue::None,
                        ..
                    },
                    ..
                }
            ),
            "{event:?}"
        );
        assert_eq!(f.settle(event)["phase"], "absent");
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert_eq!(
            before,
            (true, true),
            "join and scrub must not need a proof worker"
        );
    });
}

// T22 after GetSandbox succeeded and Stop borrowed the live bridge,
// before the first backend step can consume it.
#[test]
fn r5_stop_cannot_close_a_bridge_after_t22() {
    r5::single_worker(async {
        let root = root("r5-bridge");
        let (mut host, _) = EpochCoordinator::admitted_collection_fixture(&root.0).await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (held, proved) = tokio::sync::oneshot::channel();
        let (tx, mut requests) = mpsc::unbounded_channel();
        let peer = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut conn = h2::server::handshake(socket).await.unwrap();
            let (req, reply) = conn.accept().await.unwrap().unwrap();
            assert!(req.uri().path().ends_with("/GetSandbox"));
            held.send(reply).unwrap();
            while let Some(Ok((req, mut reply))) = conn.accept().await {
                tx.send(req.uri().path().to_owned()).unwrap();
                let _ = reply.send_response(
                    http::Response::builder()
                        .header("content-type", "application/grpc")
                        .header("grpc-status", "14")
                        .body(())
                        .unwrap(),
                    true,
                );
            }
        });
        let channel = tonic::transport::Endpoint::from_shared(format!("http://{addr}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        host.fixture_gateway(openshell_sdk::OpenShellClient::from_parts(
            channel,
            openshell_sdk::EdgeAuthInterceptor::noop(),
        ));
        let mut session = runtime(&root, &host);
        let (create, _) = admit(&mut session, sandbox(ORIGINAL, Run));
        let facts = crate::boundary_tests::create_receipt_witness_tests::collection_facts(
            "native-id".into(),
        );
        let env = session.worker_env.clone();
        let proof_ctx = create.ctx.clone();
        let proof_facts = facts.clone();
        let proof = tokio::spawn(async move {
            crate::workers::prove_sandbox_with_ctx(
                &env.client,
                &env.physical_epoch,
                &proof_facts,
                &proof_ctx,
            )
            .await
        });
        let mut reply = timeout(Duration::from_secs(3), proved)
            .await
            .unwrap()
            .unwrap();
        let headers = http::Response::builder()
            .header("content-type", "application/grpc")
            .body(())
            .unwrap();
        let mut body = reply.send_response(headers, false).unwrap();
        body.send_data(ready_response(), false).unwrap();
        let mut trailers = http::HeaderMap::new();
        trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
        body.send_trailers(trailers).unwrap();
        let observed = timeout(Duration::from_secs(3), proof)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(observed.id, "native-id");
        let bridge = crate::epoch_runtime::OpenSandboxBridge::new(
            tokio::spawn(std::future::pending()),
            "fixture-only".into(),
            "binding".into(),
            true,
        );
        let bootstrap = crate::epoch_runtime::WorkerBootstrapMonitor::from_test_task(
            tokio::spawn(std::future::pending()),
            bridge.task_handle(),
        );
        use crate::exec_core::{PublicationProposal, StandingServiceKind, StandingServiceRecord};
        session.control.publish(
            create.key.clone(),
            PublicationProposal::NewSandboxFacts {
                sandbox_id: ORIGINAL.into(),
                facts,
                carrier: None,
            },
            session.clock.now(),
        );
        session.control.publish(
            create.key.clone(),
            PublicationProposal::AdoptStandingService {
                sandbox_id: ORIGINAL.into(),
                bridge: Some(session.sandbox_deps.vault.store_bridge(bridge)),
                service: StandingServiceRecord {
                    kind: StandingServiceKind::Bridge,
                    incarnation_id: ORIGINAL.into(),
                    service_id: "bridge".into(),
                },
            },
            session.clock.now(),
        );
        session.control.attach_standing_bootstrap(
            &create.key,
            ORIGINAL,
            session.sandbox_deps.vault.store_bootstrap(bootstrap),
            session.clock.now(),
        );
        crate::boundary_tests::create_receipt_witness_tests::join_fixture_create(
            &mut session,
            create.key,
            json!({"bridgeOpen":true}),
            None,
        );
        assert!(session.control.sandbox_facts(ORIGINAL).unwrap().bridge_open);
        assert!(session.control.poll_standing_health_losses().is_empty());

        // Stop has the live bridge, but cannot issue its close until admitted.
        let held = r5::WriterPause::held(&session).await;
        let (mut kernel, _, stop) = release(false);
        let grant = start_stop(&mut session, stop);
        let key = grant.spec["deleteRequestId"].as_str().unwrap();
        assert!(
            timeout(Duration::from_millis(100), completion(&mut session))
                .await
                .is_err()
        );
        assert!(requests.try_recv().is_err());
        expire(&mut session, &grant, t22(&mut kernel));
        let exit = timeout(
            Duration::from_secs(3),
            crate::boundary_tests::create_receipt_witness_tests::next_exit(&mut session),
        )
        .await
        .expect("T22 did not return the bridge while the writer was busy");
        held.resume(&session).await;
        assert_eq!(session.shared_receipts.lookup_receipt(key).0, "absent");
        let extra = requests.try_recv().ok();
        peer.abort();
        assert_eq!(exit.key(), &grant.key);
        assert!(extra.is_none(), "new bridge contact after T22: {extra:?}");
        assert!(exit.returned_bridge_ready_for_test());
        let event = finished(
            ORIGINAL,
            session.control.kernel_exec_id_for(exit.key()).unwrap(),
            crate::boundary_tests::create_receipt_witness_tests::effect_result(exit.outcome()),
        );
        let _ = session.handle_attempt_exit(exit, None, None);
        assert!(matches!(
            event,
            Observation::ExecutorFinished {
                outcome: ExecutorOutcome::Unknown { .. },
                ..
            }
        ));
    });
}
