// Linux internal witnesses for d6f890e6b. The report gives the two module insertion points.
// The existing file_transfer test doubles supply only fetched bytes and the Gateway outcome.
#[cfg(target_os = "linux")]
mod host_fix_delta_b {
    use super::*;
    use crate::attempt_runtime::{AttemptWorkResult, SpawnOutcome};
    use crate::create_receipt_witness_tests as f;
    use crate::epoch_coordinator::EpochCoordinator;
    use crate::exec_ctx::{Clock, ExecAbortReason};
    use crate::guarded_mutation::{GuardedReceiptAdmission, ReceiptKey, ReceiptStoreAccess};
    use crate::host_control::{AttemptGrant, ControlEvent, PublicationProposal};
    use crate::host_kernel::KernelAction;
    use crate::object_contract::{HostDesiredObject, HostObjectKind, HostObjectWant};
    use crate::sandbox_worker::OwnerControlMsg;
    use crate::session_test_peer::FixtureRoot;
    use std::time::{Duration, Instant};
    use tokio::time::timeout;

    const ID: &str = EpochCoordinator::COLLECTION_FIXTURE_ID;
    const LIMIT: Duration = Duration::from_secs(8);

    fn root(label: &str) -> FixtureRoot {
        let path = std::env::temp_dir().join(format!("db-{}-{label}", std::process::id()));
        fs::create_dir(&path).unwrap();
        FixtureRoot(path)
    }

    fn session(label: &str) -> (FixtureRoot, crate::SessionControlLoop) {
        let dir = root(label);
        let (host, _) = EpochCoordinator::collection_fixture(&dir.0);
        let s = f::open_session(&dir.0, &dir.0.join("receipts"), &host);
        (dir, s)
    }

    fn withdraw(s: &mut crate::SessionControlLoop, grant: &AttemptGrant) {
        f::withdraw(s, grant, KernelAction::CancelAttempt {
            id: grant.key.object_id.clone(), kind: grant.kind,
        });
    }

    fn launch_provider(s: &mut crate::SessionControlLoop, lost: bool) -> AttemptGrant {
        f::resident(s, "native-id".into());
        let (grant, loans) = f::admit(s, HostDesiredObject {
            id: "8".repeat(64), kind: HostObjectKind::Transfer, want: HostObjectWant::Run,
            spec: json!({
                "operation":"import","incarnationId":ID,"sandboxId":ID,"attachmentGeneration":1,
                "slot":"runtime-credential","relativePath":"private/input","entryKind":"file",
                "executable":false,"byteLength":4,"credentialSlot":true,"hasProviderBinding":true
            }),
        });
        let mut client = FakeSandboxTransferClient::ok_prove();
        if lost { client.activate_result = Err(ProviderRefusal::NativeUnproved); }
        let deps = TransferImportWorkerDeps {
            sandbox_client: Arc::new(client),
            fetcher: Some(Arc::new(FakeImportFetcher {
                incarnation_id: ID.into(), slot: "runtime-credential".into(),
                relative_path: "private/input".into(), payload: b"test".to_vec(),
                provider_binding: Some(json!({
                    "declarationId":"provider","grantId":"grant","planId":"plan","receiptId":"receipt",
                    "vaultReferenceId":"reference","materialVersion":1,"providerInstanceId":"logical-provider",
                    "providerType":"generic","credentialKey":"GITHUB_TOKEN","profileId":"github_mcp",
                    "deploymentId":"deployment","workspaceId":"workspace",
                    "accessShape":{"id":"github_mcp","credentialKey":"GITHUB_TOKEN","endpoints":[
                        {"name":"github_api","host":"api.github.com","port":443,"binaries":["/usr/bin/curl"]}
                    ]},
                    "policyIntent":{"additionalFilesystemGrants":[],"additionalNetworkEndpoints":[]}
                })),
            })),
            provider_publisher: Some(Arc::new(s.owner_bridge.clone())),
            secret_registrar: Some(Arc::new(s.owner_bridge.clone())),
            prior_static_providers: vec![],
            file_staging_root: s.worker_env.file_staging_root.clone(),
        };
        assert!(matches!(s.attempt_runtime.spawn(grant.clone(), loans,
            move |g,l,h| run_transfer_import_attempt(deps,g,l,h)), SpawnOutcome::Registered { .. }));
        grant
    }

    #[tokio::test]
    async fn control_failure_closes_readiness_permits_too() {
        let dir = root("commit");
        let (host, _) = EpochCoordinator::collection_fixture(&dir.0);
        let mut s = f::open_session(&dir.0, &dir.0.join("receipts"), &host);
        let signal = host.member_failure_signal();
        let ticket = signal.begin_consumption().unwrap();
        s.control.step(ControlEvent::InvalidateEpoch { reason: "fixture".into() }, s.clock.now());
        assert!(signal.epoch_cancel_token().is_invalidated());
        let committed = signal.finish_consumption(ticket, || ()).is_ok();
        let granted = signal.begin_consumption().is_ok();
        assert_eq!((committed, granted), (false, false), "invalidated Epoch still permits readiness consumption");
    }

    #[tokio::test]
    async fn epoch_closed_before_provider_fault_notification() {
        let (_dir, mut s) = session("notify");
        let grant = launch_provider(&mut s, true);
        let msg = timeout(LIMIT, s.owner_rx.recv()).await.unwrap().unwrap();
        assert!(matches!(&msg, OwnerControlMsg::InvalidateEpoch { reason } if reason == "provider_write_unproved"));
        let at_notification = grant.ctx.check();
        let _ = s.handle_owner_msg(msg, None, None);
        assert!(!s.control.is_epoch_healthy());
        let exit = timeout(LIMIT, f::next_exit(&mut s)).await.unwrap();
        assert!(matches!(exit.outcome, ExecutorOutcome::Unknown { .. }));
        assert_eq!(at_notification, Err(ExecAbortReason::EpochFailed), "permit still open after fault notification");
    }

    #[tokio::test]
    async fn withdrawal_wipes_pending_standing_publication() {
        let (_dir, mut s) = session("handoff");
        let grant = launch_provider(&mut s, false);
        let msg = timeout(LIMIT, s.owner_rx.recv()).await.unwrap().unwrap();
        let OwnerControlMsg::Publish {
            proposal: PublicationProposal::NewProviderMaterial { material, .. }, ..
        } = &msg else { panic!("activation did not reach standing handoff") };
        let seen = material.wipe_observer();
        assert!(!seen.is_wiped());
        withdraw(&mut s, &grant);
        let at_withdrawal = seen.is_wiped();
        let _ = s.handle_owner_msg(msg, None, None);
        let exit = timeout(LIMIT, f::next_exit(&mut s)).await.unwrap();
        assert!(matches!(exit.outcome, ExecutorOutcome::Unknown { .. }));
        assert!(seen.is_wiped());
        assert_eq!(s.control.provider_material_count(ID), 0);
        assert!(at_withdrawal, "material survived withdrawal until the owner handled Publish");
    }

    #[tokio::test]
    async fn invalidation_does_not_join_worker_read_lock() {
        let (_dir, mut s) = session("lock");
        let grant = launch_provider(&mut s, false);
        let msg = timeout(LIMIT, s.owner_rx.recv()).await.unwrap().unwrap();
        let _ = s.handle_owner_msg(msg, None, None);
        let exit = timeout(LIMIT, f::next_exit(&mut s)).await.unwrap();
        assert!(matches!(exit.outcome, ExecutorOutcome::Succeeded { .. }));
        assert_eq!(exit.key, grant.key);
        let _ = s.handle_attempt_exit(exit, None, None);
        let view = s.control.provider_secret_views(ID).pop().unwrap();
        let (ready, entered) = std::sync::mpsc::channel();
        let (release, wait) = std::sync::mpsc::channel::<()>();
        let reader = std::thread::spawn(move || {
            // Pause inside the same borrow as SecretChecker::push_literals.
            view.with_unsealed_bytes(|b| {
                assert!(!b.is_empty());
                ready.send(()).unwrap();
                let _ = wait.recv_timeout(Duration::from_millis(180));
            }).unwrap();
        });
        entered.recv_timeout(LIMIT).unwrap();
        let start = Instant::now();
        s.control.step(ControlEvent::InvalidateEpoch { reason: "fixture".into() }, s.clock.now());
        let elapsed = start.elapsed();
        drop(release);
        reader.join().unwrap();
        assert!(elapsed <= Duration::from_millis(20), "driver waited {elapsed:?} for worker");
    }

    #[test]
    fn sync_workers_use_one_delivery_entry() {
        // Ruling 8 is structural. Check the active calls AND their separate admission and settlement.
        let gate = include_str!("guarded_mutation.rs");
        let calls = [include_str!("image_acquisition.rs"), include_str!("persistent_volume.rs")]
            .iter().map(|s| s.matches("GuardedMutation::guarded::<").count()).sum::<usize>();
        let separate = gate.split_once("fn guarded<").and_then(|(_, s)| s.split_once("fn guarded_async<"))
            .is_some_and(|(body, _)| body.contains(".write_admitted_if_permitted(")
                && body.contains("Self::finish_after_issue("));
        assert!(!(calls > 0 && separate), "{calls} worker calls still reach a complete second delivery path");
    }

    #[tokio::test]
    async fn reconnect_has_no_driver_file_reads() {
        use std::future::{Future, poll_fn};
        use std::io::Write;
        fn rchar() -> u64 {
            fs::read_to_string("/proc/thread-self/io").unwrap().lines()
                .find_map(|s| s.strip_prefix("rchar: ")).unwrap().parse().unwrap()
        }
        let dir = root("reconnect");
        let (mut host, _) = EpochCoordinator::collection_fixture(&dir.0);
        host.fixture_invalidation_reports(&dir.0);
        let mut peer = f::CorePeer::start(|seen, _| {
            if seen.connection == 0 { f::Reply::Close } else { f::exchange(seen, 1, &[]) }
        }).await;
        let inputs = crate::tests::loopback_session_inputs(&dir.0, &peer.url);
        // The companion parser ignores empty lines. They mark this file's byte count.
        const PAD: usize = 128 * 1024;
        fs::OpenOptions::new().append(true).open(&inputs.slot_paths.slot_a_companion)
            .unwrap().write_all(&vec![b'\n'; PAD]).unwrap();
        let run = crate::run_sessions_fixture(inputs, host, None,
            tokio::time::Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT);
        tokio::pin!(run);
        let mut peak = 0;
        let mut successor = false;
        timeout(LIMIT, async {
            loop {
                tokio::select! {
                    result = poll_fn(|cx| {
                        let before = rchar();
                        let poll = run.as_mut().poll(cx);
                        let count = rchar() - before;
                        if successor { peak = peak.max(count); }
                        poll
                    }) => panic!("session ended: {}", result.unwrap_err()),
                    _ = peer.version.changed() => {
                        let log = peer.seen();
                        if log.iter().any(|r| r.path.ends_with("/exchange") && r.connection == 1) { break; }
                        successor |= log.iter().any(|r| r.path.ends_with("/exchange") && r.connection == 0);
                    }
                }
            }
        }).await.unwrap();
        assert!(peak < PAD as u64, "single reconnect driver poll read {peak} bytes, including the {PAD}-byte file marker");
    }

    #[test]
    fn approved_stop_can_close_ingress_with_ordinary_pool_busy() {
        tokio::runtime::Builder::new_current_thread().enable_all().max_blocking_threads(1)
            .build().unwrap().block_on(async {
            let (dir, mut s) = session("release");
            let ingress = crate::docker_ingress::DockerIngress::start(
                &dir.0.join("gate"), &dir.0.join("unused")).unwrap();
            ingress.finish_startup().unwrap();
            let name = crate::openshell_address::sandbox_name(ID).unwrap();
            ingress.admit(&name).unwrap();
            s.sandbox_deps.docker_ingress = Some(ingress.handle());
            s.sandbox_deps.fixture_stop_cgroup_root = Some(dir.0.clone());
            let (grant, loans) = f::admit(&mut s, HostDesiredObject {
                id: "inspection".into(), kind: HostObjectKind::Image, want: HostObjectWant::Run,
                spec: json!({"operation":"inspect","imageDigest":format!("sha256:{}", "a".repeat(64))}),
            });
            let (ready, entered) = tokio::sync::oneshot::channel();
            let (release, wait) = std::sync::mpsc::channel::<()>();
            assert!(matches!(s.attempt_runtime.spawn(grant, loans, move |_,_,h| async move {
                h.run_blocking("inspection", move || {
                    ready.send(()).unwrap();
                    let _ = wait.recv_timeout(LIMIT);
                }).await.unwrap();
                AttemptWorkResult::simple(ExecutorOutcome::Succeeded { result: Value::Null }, AttemptResidue::None)
            }), SpawnOutcome::Registered { .. }));
            timeout(LIMIT, entered).await.unwrap().unwrap();
            let object = crate::release_recut_tests::sandbox(ID, HostObjectWant::Run);
            let stop = f::start_stop(&mut s, KernelAction::StopObject {
                id: object.id, kind: object.kind, spec: object.spec, attempt: 2, deadline_ms: 120_000,
            });
            let msg = timeout(LIMIT, s.owner_rx.recv()).await.unwrap().unwrap();
            assert!(matches!(msg, OwnerControlMsg::StaticProviderBindings { .. }));
            let _ = s.handle_owner_msg(msg, None, None);
            let closed = || ingress.handle().closed_mutations(&name).is_ok();
            let independent = timeout(Duration::from_millis(400), async {
                while !closed() { tokio::time::sleep(Duration::from_millis(2)).await; }
            }).await.is_ok();
            drop(release);
            timeout(LIMIT, async {
                while !closed() { tokio::time::sleep(Duration::from_millis(2)).await; }
            }).await.expect("ingress did not close after unblocking ordinary work");
            withdraw(&mut s, &stop);
            for _ in 0..2 { timeout(LIMIT, f::next_exit(&mut s)).await.unwrap(); }
            assert!(independent, "admitted Stop only closed ingress after ordinary worker released the pool");
        });
    }

    struct ChangedSource;
    impl TransferImportFetcher for ChangedSource {
        fn fetch_import<'a>(&'a self, _ctx: &'a ExecCtx, _id: &'a str, root: &'a Path)
          -> Pin<Box<dyn Future<Output=Result<(RawImportEntry,Option<Value>), &'static str>> + Send + 'a>> {
            Box::pin(async move {
                let mut stage = FileStage::create(root, 4, 0).unwrap();
                stage.write_all(b"test").unwrap();
                let file = stage.complete(None).unwrap();
                // The second integrity check is local and runs before any helper request.
                fs::write(file.stage.directory.as_ref().unwrap().join("payload"), b"edit").unwrap();
                assert!(file.reader().is_err());
                Ok((RawImportEntry {
                    incarnation_id: ID.into(), attachment_generation:1, slot:"turn-inputs".into(),
                    relative_path:"private/input".into(), entry: ImportEntry::File { executable:false, file },
                }, None))
            })
        }
    }

    #[tokio::test]
    async fn local_staging_refusal_is_not_a_sent_import() {
        let (_dir, mut s) = session("local");
        f::resident(&mut s, "native-id".into());
        let name = crate::openshell_address::sandbox_name(ID).unwrap();
        let (sdk, gateway) = crate::openshell_client::tests::create_gateway_fixture_for(
            "ready-collection", &name, Some((ID, &s.worker_env.physical_epoch))).await;
        let mut client = s.worker_env.client.clone();
        client.fixture_client(sdk);
        let deps = TransferImportWorkerDeps {
            sandbox_client: Arc::new(OpenShellTransferClient {
                client, physical_epoch:s.worker_env.physical_epoch.clone(), docker_socket:s.worker_env.docker_socket.clone(),
            }),
            fetcher: Some(Arc::new(ChangedSource)), provider_publisher:None, secret_registrar:None,
            prior_static_providers:vec![], file_staging_root:s.worker_env.file_staging_root.clone(),
        };
        let (grant, loans) = f::admit(&mut s, HostDesiredObject {
            id:"7".repeat(64), kind:HostObjectKind::Transfer, want:HostObjectWant::Run,
            spec: json!({
                "operation":"import","incarnationId":ID,"sandboxId":ID,"attachmentGeneration":1,
                "slot":"turn-inputs","relativePath":"private/input","entryKind":"file","executable":false,
                "byteLength":4,"sha256":format!("sha256:{:x}", Sha256::digest(b"test"))
            }),
        });
        assert!(matches!(s.attempt_runtime.spawn(grant, loans, move |g,l,h|
            run_transfer_import_attempt(deps,g,l,h)), SpawnOutcome::Registered { .. }));
        let exit = timeout(LIMIT, f::next_exit(&mut s)).await.unwrap();
        gateway.peer.abort();
        let methods = gateway.calls.lock().unwrap().iter().map(|c| c.0.clone()).collect::<Vec<_>>();
        assert_eq!(methods, ["GetSandbox"]);
        assert!(matches!(exit.outcome, ExecutorOutcome::Failed {residue:FailureResidue::None,..})
            && matches!(exit.residue, AttemptResidue::None),
            "no helper call, got {:?} with {:?}", exit.outcome, exit.residue);
    }

    #[tokio::test]
    async fn withdrawal_covers_received_material_before_sandbox_proof() {
        let (dir, mut s) = session("received");
        f::resident(&mut s, "native-id".into());
        let id = "7".repeat(64);
        let data = b"test";
        let digest = format!("sha256:{:x}", Sha256::digest(data));
        let (grant, _loans) = f::admit(&mut s, HostDesiredObject {
            id: id.clone(), kind: HostObjectKind::Transfer, want: HostObjectWant::Run,
            spec: json!({
                "operation":"import","incarnationId":ID,"sandboxId":ID,"attachmentGeneration":1,
                "slot":"runtime-credential","relativePath":"private/input","entryKind":"file",
                "executable":false,"byteLength":4,"sha256":digest,"credentialSlot":true,"hasProviderBinding":false
            }),
        });
        let (client, server) = tokio::io::duplex(8192);
        let (sender, connection) = h2::client::handshake(client).await.unwrap();
        let driver = tokio::spawn(connection);
        let peer = tokio::spawn(async move {
            let mut server = h2::server::handshake(server).await.unwrap();
            let (req, mut respond) = server.accept().await.unwrap().unwrap();
            let mut req = req.into_body();
            while let Some(chunk) = req.data().await { chunk.unwrap(); }
            let headers = http::Response::builder().header("content-type","application/octet-stream")
                .header("content-length",4).header("x-openkit-object-id",&id)
                .header("x-openkit-request-id",&id).header("x-openkit-incarnation-id",ID)
                .header("x-openkit-attachment-generation","1").header("x-openkit-slot","runtime-credential")
                .header("x-openkit-relative-path","private/input").header("x-openkit-entry-kind","file")
                .header("x-openkit-executable","false").header("x-openkit-sha256",digest)
                .header("x-openkit-byte-length",4).body(()).unwrap();
            respond.send_response(headers,false).unwrap().send_data(Bytes::from_static(data),true).unwrap();
            let _ = server.accept().await;
        });
        let fetcher = H2TransferImportFetcher { authority:"http://core:80".into(), sender };
        let (raw, _) = timeout(LIMIT, fetcher.fetch_import(&grant.ctx, &grant.key.object_id, &dir.0))
            .await.unwrap().unwrap();
        let ImportEntry::File { file, .. } = raw.entry else { panic!("missing file") };
        assert!(file.stage.directory.is_none() && !file.stage.sealed && file.reader().is_ok());
        let observed = file.stage.file.try_clone().unwrap();
        // The worker holds this exact value across prove_sandbox(). No publication has run.
        withdraw(&mut s, &grant);
        let still_intact = file.reader().is_ok(); // rehashes the fixture against its original digest
        drop(file);
        assert_eq!(observed.metadata().unwrap().len(), 0);
        driver.abort();
        peer.abort();
        assert!(!still_intact, "received material still rehashed after withdrawal, only Drop cleared it");
    }

    #[tokio::test]
    async fn settled_stop_with_spare_capacity_does_not_consume_aggregate() {
        use crate::guarded_mutation::GuardedReceiptSettlement;
        use crate::host_control::ControlAction;
        let (_dir, mut s) = session("spare");
        f::resident(&mut s, "native-id".into());
        let object = crate::release_recut_tests::sandbox(ID, HostObjectWant::Absent);
        let key = ReceiptKey::Stop {
            delete_request_id:object.spec["deleteRequestId"].as_str().unwrap().into(),
            sandbox_id:ID.into(), incarnation_id:ID.into(),
        };
        s.shared_receipts.write_admitted(&key).unwrap();
        s.shared_receipts.write_settled(&key, GuardedReceiptSettlement::StopDeleted {
            storage_ref:"storage-one".into(), scope_digest:format!("sha256:{}", "b".repeat(64)),
            attachment_generation:1, outcome_digest:format!("sha256:{}", "c".repeat(64)),
        }).unwrap();
        let now = s.clock.now();
        let actions = f::desired(&mut s, object, now);
        s.apply_control_actions(actions, None, None).unwrap();
        let workers = s.attempt_runtime.active_attempt_count();
        // Same image-inspection grants as host_fix_witness_tests, this time AFTER the settled replay.
        let mut starts = 0;
        for id in ["i1","i2","i3","i4"] {
            let now = s.clock.now();
            let actions = f::desired(&mut s, HostDesiredObject {
                id:id.into(), kind:HostObjectKind::Image, want:HostObjectWant::Run,
                spec:json!({"operation":"inspect","imageDigest":format!("sha256:{}", "a".repeat(64))}),
            }, now);
            starts += actions.iter().filter(|a| matches!(a,
                ControlAction::SpawnAttempt { grant,.. } if grant.key.object_id == id)).count();
        }
        if workers > 0 {
            let exit = timeout(LIMIT, f::next_exit(&mut s)).await.unwrap();
            assert!(matches!(exit.outcome, ExecutorOutcome::Absent { .. }));
            let _ = s.handle_attempt_exit(exit, None, None);
        }
        assert_eq!((workers,starts), (0,4), "settled Stop took an attempt and blocked the fourth eligible start");
    }

    #[test]
    fn failed_index_scan_cannot_report_durable_stop_absent() {
        use crate::receipt_store::{ReceiptStore, SharedReceiptStore};
        use crate::guarded_mutation::{GuardedReceiptSettlement, ReadbackEvidence};
        let dir = root("scan");
        let root = dir.0.join("receipts");
        let moved = dir.0.join("paused");
        let context = crate::credential_slots::CredentialSelectionContext {
            identity_id: "identity".into(), deployment_id:"deployment".into(),
        };
        let open = || ReceiptStore::open(&root, &dir.0.join("unused"), &dir.0.join("marker"),
            &context, "hepoch_019af584-0000-7abc-8123-456789abcdef").unwrap();
        let key = ReceiptKey::Stop {
            delete_request_id:"12".repeat(32), sandbox_id:ID.into(), incarnation_id:ID.into(),
        };
        {
            let mut original = open();
            original.guarded_write_admitted(&key).unwrap();
            original.guarded_write_settled(&key, GuardedReceiptSettlement::StopDeleted {
                storage_ref:"storage-one".into(), scope_digest:format!("sha256:{}", "b".repeat(64)),
                attachment_generation:1, outcome_digest:format!("sha256:{}", "c".repeat(64)),
            }).unwrap();
        }
        let store = open();
        assert!(matches!(store.guarded_readback(&key), Ok(ReadbackEvidence::Settled(_))));
        // Simulate one failed directory enumeration. Restore the very same locked directory.
        fs::rename(&root, &moved).unwrap();
        let shared = SharedReceiptStore::new(store);
        fs::rename(&moved, &root).unwrap();
        shared.check_identity().unwrap();
        assert!(matches!(shared.write_admitted(&key), Ok(GuardedReceiptAdmission::Replay(_))));
        let view = shared.readback(&key);
        assert!(!matches!(view, Ok(ReadbackEvidence::Absent)), "writer replayed the durable Stop but readback says absent");
    }

    #[test]
    fn strict_detects_production_async_writes_and_copy_callback() {
        use std::process::Command;
        let dir = root("rules");
        let src = dir.0.join("apps/nanohost/src");
        fs::create_dir_all(&src).unwrap();
        let checker = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/check-host-exec.mjs");
        let mut missed = vec![];
        for (rule, code) in [
            ("SC4", "async fn worker() { store.write_admitted_async(ctx, key).await; }"),
            ("SC4", "async fn worker() { store.write_settled_async(key, payload).await; }"),
            ("SC6", "fn worker() { view.with_unsealed_utf8(|s| s.to_owned()); }"),
        ] {
            fs::write(src.join("worker.rs"), code).unwrap();
            let out = Command::new("node").arg(&checker).arg("--root").arg(&dir.0)
                .args(["--strict","--json"]).output().unwrap();
            let report: Value = serde_json::from_slice(&out.stdout).unwrap();
            assert_eq!(report["samples"]["rules"], 8);
            if out.status.success() || report["byRule"][rule] != 1 { missed.push(code); }
        }
        assert!(missed.is_empty(), "unreported forbidden production calls: {missed:?}");
    }
}

// DOCKER_MODULE
#[cfg(all(test, target_os = "linux"))]
mod host_fix_delta_b {
    use super::*;
    #[tokio::test]
    async fn overlapping_local_refusals_return_the_native_reservation() {
        let path = std::env::temp_dir().join(format!("db-{}-docker", std::process::id()));
        std::fs::create_dir(&path).unwrap();
        let dir = crate::session_test_peer::FixtureRoot(path);
        let gate = DockerIngress::start(&dir.0.join("gate"), &dir.0.join("unused")).unwrap();
        gate.finish_startup().unwrap();
        gate.admit("nh-test").unwrap();
        let begin = |native| Mutation::begin(gate.state.clone(), MutationTarget::ContainerCreate {
            scope: "nh-test", native, name: "container",
        });
        let first = begin("native-one").unwrap();
        let second = begin("native-one");
        // Both connections fail before dispatch. First request unwinds first.
        drop(first);
        drop(second);
        let fresh = begin("native-two");
        assert!(fresh.is_some(), "both forwards refused but native-one remains reserved");
    }

    #[tokio::test]
    async fn refusal_cannot_erase_another_completed_reservation() {
        let path = std::env::temp_dir().join(format!("db-{}-vol", std::process::id()));
        std::fs::create_dir(&path).unwrap();
        let dir = crate::session_test_peer::FixtureRoot(path);
        let gate = DockerIngress::start(&dir.0.join("gate"), &dir.0.join("unused")).unwrap();
        gate.finish_startup().unwrap();
        gate.admit("nh-test").unwrap();
        let mut live = Mutation::begin(gate.state.clone(), MutationTarget::ContainerCreate {
            scope:"nh-test", native:"native-one", name:"container",
        }).unwrap();
        live.dispatched = true;
        live.record_container(&"a".repeat(64)).unwrap();
        live.joined = true;
        drop(live);
        let begin = || Mutation::begin(gate.state.clone(), MutationTarget::VolumeCreate {
            native:"native-one", name:"volume",
        });
        let refused = begin().unwrap();
        let Some(mut completed) = begin() else { return }; // serialized admission is sufficient
        completed.dispatched = true;
        completed.joined = true;
        drop(completed);
        let follow = || Mutation::begin(gate.state.clone(), MutationTarget::Volume("volume"));
        assert!(follow().is_some());
        drop(refused);
        assert!(follow().is_some(), "pre-forward refusal erased the sibling's joined volume mapping");
    }
}
