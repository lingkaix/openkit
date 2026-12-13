// G1/G7: the body is complete. Only the proof job is waiting. Keep a
// duplicate file description to distinguish cleanup from just closing ours.
#[test]
fn r5_withdraw_scrubs_before_proof_worker_is_available() {
    r5::single_worker(async {
        let root = root("r5-proof");
        let (mut host, _) = EpochCoordinator::admitted_collection_fixture(&root.0).await;
        let (calls, _writes) = gateway(&mut host, false).await;
        let pause = r5::Pause::held().await;
        let data = b"r5-synthetic-private-stage-awaiting-proof-worker";
        assert!(stage(data.len()).is_none());
        let mut f = Import::start(runtime(&root, host), data, true).await;
        let file = timeout(Duration::from_secs(3), async {
            loop {
                if let Some(file) = stage(data.len()) {
                    break file;
                }
                assert!(f.runtime.try_recv().is_none());
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("complete private stage");
        tokio::task::yield_now().await;
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        f.withdraw();
        let result = timeout(Duration::from_millis(500), f.runtime.recv()).await;
        let before = (result.is_ok(), released(&file));
        pause.resume().await;
        let event = match result {
            Ok(e) => e.unwrap(),
            Err(_) => joined(&mut f.runtime).await,
        };
        assert!(
            matches!(
                &event,
                KernelEvent::ExecutorFinished {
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

// T22 after GetSandbox succeeded, before the close can obtain its handle.
// Hold the reply until the test has reserved the serialization point.
#[test]
fn r5_stop_cannot_close_a_bridge_after_t22() {
    r5::single_worker(async {
        let root = root("r5-bridge");
        let (mut host, _) = EpochCoordinator::admitted_collection_fixture(&root.0).await;
        host.r5_install_bridge();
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
        let (mut runtime, coordinator) = shared_runtime(&root, host);
        let (mut kernel, _, stop) = release(false);
        runtime.dispatch_action(stop, None, None);
        let mut reply = timeout(Duration::from_secs(3), proved)
            .await
            .unwrap()
            .unwrap();
        let guard = coordinator.lock().await;
        assert!(guard.has_live_incarnation_bridge(ORIGINAL));
        let headers = http::Response::builder()
            .header("content-type", "application/grpc")
            .body(())
            .unwrap();
        let mut body = reply.send_response(headers, false).unwrap();
        body.send_data(ready_response(), false).unwrap();
        let mut trailers = http::HeaderMap::new();
        trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
        body.send_trailers(trailers).unwrap();
        // GetSandbox runs on the sole blocking worker. Passing this marker
        // proves its reply has drained before cancellation and the next grant.
        let marker = r5::Pause::held().await;
        assert!(requests.try_recv().is_err());
        runtime.dispatch_action(t22(&mut kernel), None, None);
        drop(guard);
        marker.resume().await;
        let event = joined(&mut runtime).await;
        let extra = requests.try_recv().ok();
        peer.abort();
        assert!(extra.is_none(), "new bridge contact after T22: {extra:?}");
        assert!(
            coordinator
                .lock()
                .await
                .has_live_incarnation_bridge(ORIGINAL)
        );
        assert!(matches!(
            event,
            KernelEvent::ExecutorFinished {
                outcome: ExecutorOutcome::Unknown { .. },
                ..
            }
        ));
    });
}
