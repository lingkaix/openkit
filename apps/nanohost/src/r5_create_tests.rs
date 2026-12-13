// G1/G2, T13/T22 and C7.3. Real receipts and Create commands.
// Observe durable admission, generation changes and independent readiness.
struct R5Create {
    runtime: ObjectExecutorRuntime,
    receipts: Arc<Mutex<ReceiptStore>>,
    host: Arc<Mutex<EpochCoordinator>>,
    object: HostDesiredObject,
    kernel: HostKernel,
}

impl R5Create {
    fn new(root: &FixtureRoot, host: EpochCoordinator) -> Self {
        let receipts = Arc::new(Mutex::new(
            ReceiptStore::open(
                &root.0.join("receipts"),
                &root.0.join("unused-volumes"),
                &root.0.join("fence"),
                &CredentialSelectionContext {
                    identity_id: "identity".into(),
                    deployment_id: "deployment".into(),
                },
                EPOCH,
            )
            .unwrap(),
        ));
        let staging = host.file_staging_root().to_owned();
        let image = host.image_executor_handle();
        let host = Arc::new(Mutex::new(host));
        let runtime = ObjectExecutorRuntime::new(
            image,
            host.clone(),
            receipts.clone(),
            EPOCH.into(),
            staging,
        );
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
            host,
            receipts,
            object,
            kernel: connected(),
        }
    }

    async fn launch(&mut self) -> r5::Pause {
        let name = crate::openshell_address::sandbox_name(OTHER).unwrap();
        let mut volumes = self.host.lock().await.persistent_volumes_handle();
        volumes
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some(&name),
            ))
            .unwrap();
        assert_eq!(volumes.inspect("storage-two", 1)["state"], "available");
        let first = r5::Pause::held().await;
        let mut launch = sync(&mut self.kernel, 0, vec![self.object.clone()]);
        dispatched(&launch, OTHER);
        self.runtime.dispatch_action(launch.remove(0), None, None);
        tokio::task::yield_now().await;
        assert!(self.runtime.try_recv().is_none());
        first
    }

    fn withdraw(&mut self) {
        self.object.want = Absent;
        let mut cancel = sync(&mut self.kernel, 1, vec![self.object.clone()]);
        assert!(matches!(&cancel[..],[KernelAction::CancelAttempt{id,..}] if id==OTHER));
        self.runtime.dispatch_action(cancel.remove(0), None, None);
    }

    async fn receipt(&self) -> &'static str {
        self.receipts
            .lock()
            .await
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
        let first = f.launch().await;
        // Allow admission, then block the next physical worker.
        let mut second = r5::Pause::queue();
        first.resume().await;
        second.wait().await;
        let name = crate::openshell_address::sandbox_name(OTHER).unwrap();
        timeout(Duration::from_secs(3), async {
            while f.host.lock().await.incarnation_id_for_name(&name) != Some(OTHER) {
                assert!(
                    f.runtime.try_recv().is_none(),
                    "Create ended before reservation"
                );
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("reservation for the original");
        let volumes = f.host.lock().await.persistent_volumes_handle();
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
        let owner = f.host.clone();
        let store = f.receipts.clone();
        let mut census = Box::pin(EpochCoordinator::capture_readiness_inventory(
            &owner, &store,
        ));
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

// AS-13 accepts an already proved replay. An unavailable preflight with
// no proof cannot hold an unstarted Stop past its cancellation.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r5_t22_interrupts_unproved_receipt_wait() {
    let root = root("r5-replay");
    let (host, peer) = stop_peer(&root).await;
    let mut f = R5Create::new(&root, host);
    let (mut kernel, _, stop) = release(false);
    let exec = stop_attempt(std::slice::from_ref(&stop), DEADLINE);
    let held = f.receipts.lock().await;
    f.runtime.dispatch_action(stop, None, None);
    assert!(
        timeout(Duration::from_millis(100), f.runtime.recv())
            .await
            .is_err()
    );
    f.runtime.dispatch_action(t22(&mut kernel), None, None);
    let early = timeout(Duration::from_millis(500), f.runtime.recv()).await;
    drop(held);
    let timely = early.is_ok();
    let event = match early {
        Ok(event) => event.unwrap(),
        Err(_) => joined(&mut f.runtime).await,
    };
    unproved(&mut kernel, event, exec, DEADLINE + 600);
    assert!(
        timeout(Duration::from_millis(50), peer.accept())
            .await
            .is_err()
    );
    assert!(
        timely,
        "Stop required an unavailable receipt lookup to finish after T22"
    );
}
