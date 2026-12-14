// G1/G2, T13/T22 and C7.3. Real receipts and Create commands.
// Observe durable admission, generation changes and independent readiness.
struct R5Create {
    runtime: SessionControlLoop,
    object: HostDesiredObject,
    kernel: HostKernel,
    grant: Option<AttemptGrant>,
    _host: EpochCoordinator,
}

impl R5Create {
    fn new(root: &FixtureRoot, host: EpochCoordinator) -> Self {
        let runtime = runtime(root, &host);
        let mut input = second_sandbox(root)["createInput"].take();
        input["storage"]["attachmentGeneration"] = json!(2);
        let identity = json!({
            "backendSessionId": OTHER, "input": input, "leaseId": input["leaseId"],
            "operation": "sandbox.create", "packageSnapshotId": input["packageSnapshotId"]
        });
        input["requestId"] = json!(format!(
            "{:x}",
            Sha256::digest(canonical_json_string(&identity))
        ));
        let spec = crate::create_receipt_witness_tests::sandbox_object(input, EPOCH)["spec"].take();
        let object = HostDesiredObject {
            id: OTHER.into(),
            kind: HostObjectKind::Sandbox,
            want: Run,
            spec,
        };
        Self {
            runtime,
            _host: host,
            grant: None,
            object,
            kernel: connected(),
        }
    }

    async fn launch(&mut self) -> r5::Pause {
        let name = crate::openshell_address::sandbox_name(OTHER).unwrap();
        let mut volumes = self.runtime.worker_env.persistent_volumes.clone();
        volumes
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some(&name),
            ))
            .unwrap();
        assert_eq!(volumes.inspect("storage-two", 1)["state"], "available");
        let first = r5::Pause::held().await;
        let mut launch = sync(&mut self.kernel, 0, vec![self.object.clone()]);
        dispatched(&launch, OTHER);
        // On the current-thread runtime no worker can enter synchronous admission before we yield.
        self.grant = Some(start(&mut self.runtime, launch.remove(0), None, None));
        assert!(self.runtime.attempt_done_rx.try_recv().is_err());
        first
    }

    fn withdraw(&mut self) {
        self.object.want = Absent;
        let mut cancel = sync(&mut self.kernel, 1, vec![self.object.clone()]);
        assert!(matches!(&cancel[..],[KernelAction::CancelAttempt{id,..}] if id==OTHER));
        cancel_attempt(&mut self.runtime, self.grant.as_ref().unwrap(), cancel.remove(0));
    }

    async fn receipt(&self) -> &'static str {
        self.runtime.shared_receipts
            .lookup_receipt(self.object.spec["createRequestId"].as_str().unwrap())
            .0
    }
}

fn r5_host(root: &FixtureRoot) -> EpochCoordinator {
    let (mut host, _) = EpochCoordinator::collection_fixture_for(
        &root.0,
        EpochCoordinator::COLLECTION_FIXTURE_NAME,
    );
    host.fixture_storage_layout = Some(stored_layout());
    host.fixture_image_probe("/usr/bin/true".into());
    host
}

#[test]
fn r5_withdraw_before_first_receipt_cannot_admit_create() {
    r5::single_worker(async {
        let root = root("r5-admit");
        let mut f = R5Create::new(&root, r5_host(&root));
        assert_eq!(f.receipt().await, "absent");
        let first = f.launch().await;
        f.withdraw();
        first.resume().await;
        let result = joined(&mut f.runtime).await;
        assert_eq!(
            f.receipt().await,
            "absent",
            "new receipt after cancellation: {result:?}"
        );
    });
}

#[test]
fn r5_withdraw_after_admission_cannot_advance_attachment() {
    r5::single_worker(async {
        let root = root("r5-attach");
        let mut f = R5Create::new(&root, r5_host(&root));
        let second = f.launch().await;
        // Admission runs on the attempt task. Storage preparation is the first blocking job.
        timeout(Duration::from_secs(3), async {
            while f.receipt().await != "admitted" {
                if let Ok(exit) = f.runtime.attempt_done_rx.try_recv() {
                    panic!("Create ended before admission: {:?}", exit.outcome);
                }
                tokio::task::yield_now().await;
            }
        }).await.expect("admission for the original");
        let volumes = f.runtime.worker_env.persistent_volumes.clone();
        assert_eq!(f.receipt().await, "admitted");
        assert_eq!(volumes.inspect("storage-two", 1)["state"], "available");
        f.withdraw();
        second.resume().await;
        let event = joined(&mut f.runtime).await;
        let after = volumes.inspect("storage-two", 2);
        assert_eq!(
            volumes.inspect("storage-two", 1)["state"],
            "available",
            "late attach: {after}, {event:?}"
        );
    });
}

// Readiness must reach the independent census without waiting for a queued
// executor. There is no mount owner in this fixture. Observe the daemon's
// first inventory request, not the final readiness decision.
#[test]
fn r5_reconnect_census_does_not_wait_for_queued_receipt_io() {
    r5::single_worker(async {
        use std::sync::atomic::Ordering;
        let root = root("r5-census");
        let mut host = r5_host(&root);
        let reads = host.fixture_empty_stop_daemon(&root.0);
        let daemon = host.r5_keep_census_peer();
        let mut f = R5Create::new(&root, host);
        let first = f.launch().await;
        let store = f.runtime.shared_receipts.clone();
        let socket = f.runtime.worker_env.docker_socket.clone();
        // The mountless fixture stops at the first census. Use the same off-loop identity
        // check as execute_readiness_check_shared; an inline check would bypass its queue.
        let mut census = Box::pin(async move {
            crate::attempt_runtime::spawn_epoch_blocking("readiness-receipt-identity", move || {
                store.check_identity()
            })
            .await
            .unwrap()
            .unwrap();
            crate::sandbox_stop::observe_readiness_containers(&socket).await
        });
        let early = timeout(Duration::from_millis(500), &mut census).await;
        let independent = reads.load(Ordering::SeqCst) > 0;
        f.withdraw();
        first.resume().await;
        if early.is_err() {
            let _ = timeout(Duration::from_secs(3), census).await.unwrap();
        }
        let _ = joined(&mut f.runtime).await;
        daemon.abort();
        assert!(
            reads.load(Ordering::SeqCst) > 0,
            "fixture never reached census"
        );
        assert!(
            independent,
            "reconnect inventory needed the queued Create to return"
        );
    });
}

// AS-13 replays a settled proof from memory. An admitted Stop without
// proof must join on T22 even while the backend preflight reply is held.
#[test]
fn r5_t22_interrupts_unproved_receipt_wait() {
    r5::stop_worker(async {
        let root = root("r5-replay");
        let (host, peer, native) = stop_peer(&root).await;
        let mut session = runtime(&root, &host);
        resident(&mut session, native);
        let (mut kernel, _, stop) = release(false);
        let exec = stop_attempt(std::slice::from_ref(&stop), DEADLINE);
        let grant = start_stop(&mut session, stop);
        let key = grant.spec["deleteRequestId"].as_str().unwrap();
        let pending = hold_owner_reply(&mut session).await;
        assert_eq!(session.shared_receipts.lookup_receipt(key).0, "admitted");
        assert!(
            timeout(Duration::from_millis(100), completion(&mut session))
                .await
                .is_err()
        );
        expire(&mut session, &grant, t22(&mut kernel));
        let early = timeout(Duration::from_millis(500), completion(&mut session)).await;
        let _ = session.handle_owner_msg(pending, None, None);
        let timely = early.is_ok();
        let event = match early {
            Ok(event) => event,
            Err(_) => joined(&mut session).await,
        };
        unproved(&mut kernel, event, exec, DEADLINE + 600);
        assert_eq!(session.shared_receipts.lookup_receipt(key).0, "admitted");
        assert!(
            timeout(Duration::from_millis(50), peer.accept())
                .await
                .is_err()
        );
        assert!(
            timely,
            "unproved Stop waited for the backend preflight reply after T22"
        );
    });
}
