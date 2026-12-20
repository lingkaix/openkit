// Linux internal witnesses for d6f890e6b. The report gives the two module insertion points.
// The existing file_transfer test doubles supply only fetched bytes and the Gateway outcome.
#[cfg(target_os = "linux")]
mod transfers {
    use crate::boundary_tests::create_receipt_witness_tests as f;
    use crate::boundary_tests::host_u3_cases_a_tests::run_in_child;
    use crate::boundary_tests::host_u3_cases_b_tests::{self as boundary, start_import};
    use crate::boundary_tests::release_recut_tests::Dispatch;
    use crate::boundary_tests::session_test_peer::FixtureRoot;
    use crate::contract::FailureResidue;
    use crate::contract::{HostDesiredObject, HostObjectKind, HostObjectWant};
    use crate::epoch_runtime::EpochCoordinator;
    use crate::exec_core::Clock;
    use crate::exec_core::FileStage;
    use crate::exec_core::ImportEntry;
    use crate::exec_core::{AttemptResidue, ExecCtx, ExecutorOutcome, test_points as points};
    use crate::exec_core::{AttemptWorkResult, SpawnOutcome};
    use crate::exec_core::{GuardedReceiptAdmission, ReceiptKey};
    use crate::session::RawImportEntry;
    use crate::workers::{
        OpenShellTransferClient, TransferImportFetcher, TransferImportWorkerDeps,
        run_transfer_import_attempt,
    };
    use serde_json::{Value, json};
    use sha2::{Digest, Sha256};
    use std::time::{Duration, Instant};
    use std::{fs, io::Write, path::Path, pin::Pin, sync::Arc};
    use tokio::time::timeout;

    const ID: &str = EpochCoordinator::COLLECTION_FIXTURE_ID;
    const LIMIT: Duration = Duration::from_secs(8);

    fn root(label: &str) -> FixtureRoot {
        let path = std::env::temp_dir().join(format!("db-{}-{label}", std::process::id()));
        fs::create_dir(&path).unwrap();
        FixtureRoot(path)
    }

    fn session(label: &str) -> (FixtureRoot, EpochCoordinator, crate::SessionControlLoop) {
        let dir = root(label);
        let (host, _) = EpochCoordinator::collection_fixture(&dir.0);
        let s = f::open_session(&dir.0, &dir.0.join("receipts"), &host);
        (dir, host, s)
    }

    fn withdraw(s: &mut crate::SessionControlLoop, grant: &f::DispatchedAttempt) {
        f::withdraw(
            s,
            grant,
            Dispatch::CancelAttempt {
                id: grant.key.object_id.clone(),
                kind: grant.kind,
            },
        );
    }

    #[tokio::test]
    async fn control_failure_closes_readiness_permits_too() {
        let dir = root("commit");
        let (host, _) = EpochCoordinator::collection_fixture(&dir.0);
        let mut s = f::open_session(&dir.0, &dir.0.join("receipts"), &host);
        let signal = host.member_failure_signal();
        signal.begin_consumption().unwrap();
        let _ = s.control.close_epoch("fixture");
        assert!(signal.epoch_cancel_token().is_invalidated());
        let committed = signal.finish_consumption(|| ()).is_ok();
        let granted = signal.begin_consumption().is_ok();
        assert_eq!(
            (committed, granted),
            (false, false),
            "invalidated Epoch still permits readiness consumption"
        );
    }

    #[tokio::test]
    async fn epoch_closed_before_provider_fault_notification() {
        if run_in_child() {
            return;
        }
        let dir = root("notify");
        let (host, mut s, _peer) = boundary::with_gateway(&dir.0, false).await;
        let signal = host.member_failure_signal();
        points::clear_epoch_close_observations();
        start_import(&mut s, true, false).await;
        timeout(LIMIT, signal.cancelled()).await.unwrap();
        assert!(signal.epoch_cancel_token().is_invalidated());
        let events = points::observe_epoch_close_events();
        assert!(!events.is_empty() && events[0].permit_closed_before_notify);
        let exit = timeout(LIMIT, f::next_exit(&mut s)).await.unwrap();
        assert!(matches!(exit.outcome(), ExecutorOutcome::Unknown { .. }));
    }

    #[tokio::test]
    async fn withdrawal_wipes_pending_standing_publication() {
        if !run_in_child() {
            boundary::queued_publication(false).await;
        }
    }

    #[tokio::test]
    async fn invalidation_does_not_join_worker_read_lock() {
        if run_in_child() {
            return;
        }
        let dir = root("lock");
        let (_host, mut s, _peer) = boundary::gateway_session(&dir.0, false, true).await;
        start_import(&mut s, true, false).await;
        let exit = timeout(LIMIT, f::next_exit(&mut s)).await.unwrap();
        assert!(
            matches!(exit.outcome(), ExecutorOutcome::Succeeded { .. }),
            "import outcome: {:?}",
            exit.outcome()
        );
        assert_eq!(
            exit.key().object_id,
            boundary::import(HostObjectWant::Run, true).id
        );
        s.handle_attempt_exit(exit, None, None).unwrap();
        let view = s.control.provider_secret_views(ID).pop().unwrap();
        assert!(view.byte_len().unwrap() > 0);
        let observer = view.wipe_observer();
        let (_guard, pause) = crate::exec_core::test_points::arm_material_controlled_read();
        let reader = std::thread::spawn(move || view.byte_len());
        assert!(pause.wait_arrived_blocking(LIMIT));
        assert_eq!(pause.arrived_count(), 1);
        // Bound the pause even if close starts waiting for the reader again.
        let (done, wait) = std::sync::mpsc::channel::<()>();
        let watchdog = std::thread::spawn({
            let pause = pause.clone();
            move || {
                let _ = wait.recv_timeout(Duration::from_millis(180));
                pause.release();
            }
        });
        let start = Instant::now();
        let _ = s.control.close_epoch("fixture");
        let elapsed = start.elapsed();
        let denied = observer.is_read_denied();
        drop(done);
        watchdog.join().unwrap();
        assert_eq!(
            reader.join().unwrap(),
            Err(crate::exec_core::SecretBufError::Zeroed)
        );
        assert!(denied);
        assert!(observer.is_wiped());
        assert!(
            elapsed <= Duration::from_millis(20),
            "driver waited {elapsed:?} for worker"
        );
    }

    #[test]
    fn sync_workers_use_one_delivery_entry() {
        // Ruling 8 is structural. Check the active calls AND their separate admission and settlement.
        let gate = include_str!("exec_core/guarded_mutation.rs");
        let calls = [
            include_str!("workers/image_acquisition.rs"),
            include_str!("durable_store/persistent_volume.rs"),
        ]
        .iter()
        .map(|s| s.matches("GuardedMutation::guarded::<").count())
        .sum::<usize>();
        let separate = gate
            .split_once("fn guarded<")
            .and_then(|(_, s)| s.split_once("fn guarded_async<"))
            .is_some_and(|(body, _)| {
                body.contains(".write_admitted_if_permitted(")
                    && body.contains("Self::finish_after_issue(")
            });
        assert!(
            !(calls > 0 && separate),
            "{calls} worker calls still reach a complete second delivery path"
        );
    }

    #[tokio::test]
    async fn reconnect_has_no_driver_file_reads() {
        use std::future::{Future, poll_fn};
        use std::io::Write;
        fn rchar() -> u64 {
            fs::read_to_string("/proc/thread-self/io")
                .unwrap()
                .lines()
                .find_map(|s| s.strip_prefix("rchar: "))
                .unwrap()
                .parse()
                .unwrap()
        }
        let dir = root("reconnect");
        let (mut host, _) = EpochCoordinator::collection_fixture(&dir.0);
        host.fixture_invalidation_reports(&dir.0);
        let mut peer = f::CorePeer::start(|seen, _| {
            if seen.connection == 0 {
                f::Reply::Close
            } else {
                f::exchange(seen, 1, &[])
            }
        })
        .await;
        let inputs = crate::tests::loopback_session_inputs(&dir.0, &peer.url);
        // The companion parser ignores empty lines. They mark this file's byte count.
        const PAD: usize = 128 * 1024;
        fs::OpenOptions::new()
            .append(true)
            .open(&inputs.slot_paths.slot_a_companion)
            .unwrap()
            .write_all(&vec![b'\n'; PAD])
            .unwrap();
        let run = crate::run_sessions_fixture(
            inputs,
            host,
            None,
            tokio::time::Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
        );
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
        assert!(
            peak < PAD as u64,
            "single reconnect driver poll read {peak} bytes, including the {PAD}-byte file marker"
        );
    }

    #[test]
    fn approved_stop_can_close_ingress_with_ordinary_pool_busy() {
        tokio::runtime::Builder::new_current_thread().enable_all().max_blocking_threads(1)
            .build().unwrap().block_on(async {
            let (dir, _host, mut s) = session("release");
            let ingress = crate::epoch_runtime::DockerIngress::start(
                &dir.0.join("gate"), &dir.0.join("unused")).unwrap();
            ingress.finish_startup().unwrap();
            let name = crate::contract::sandbox_name(ID).unwrap();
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
            let object = crate::boundary_tests::release_recut_tests::sandbox(ID, HostObjectWant::Run);
            let stop = f::start_stop(&mut s, Dispatch::StopObject {
                id: object.id, kind: object.kind, spec: object.spec, attempt: 2, deadline_ms: 120_000,
            });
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
        fn fetch_import<'a>(
            &'a self,
            _ctx: &'a ExecCtx,
            _id: &'a str,
            root: &'a Path,
        ) -> Pin<
            Box<
                dyn Future<Output = Result<(RawImportEntry, Option<Value>), &'static str>>
                    + Send
                    + 'a,
            >,
        > {
            Box::pin(async move {
                let mut stage = FileStage::create(root, 4, 0).unwrap();
                stage.write_all(b"test").unwrap();
                let file = stage.complete(None).unwrap();
                // The second integrity check is local and runs before any helper request.
                let staged = fs::read_dir(root)
                    .unwrap()
                    .flatten()
                    .map(|e| e.path().join("payload"))
                    .find(|path| path.is_file())
                    .expect("staged file");
                fs::write(staged, b"edit").unwrap();
                assert!(file.reader().is_err());
                Ok((
                    RawImportEntry {
                        incarnation_id: ID.into(),
                        attachment_generation: 1,
                        slot: "turn-inputs".into(),
                        relative_path: "private/input".into(),
                        entry: ImportEntry::File {
                            executable: false,
                            file,
                        },
                    },
                    None,
                ))
            })
        }
    }

    #[tokio::test]
    async fn local_staging_refusal_is_not_a_sent_import() {
        let (_dir, _host, mut s) = session("local");
        f::resident(&mut s, "native-id".into());
        let name = crate::contract::sandbox_name(ID).unwrap();
        let (sdk, gateway) = crate::epoch_runtime::tests::create_gateway_fixture_for(
            "ready-collection",
            &name,
            Some((ID, &s.worker_env.physical_epoch)),
        )
        .await;
        let mut client = s.worker_env.client.clone();
        client.fixture_client(sdk);
        let deps = TransferImportWorkerDeps {
            sandbox_client: Arc::new(OpenShellTransferClient {
                client,
                physical_epoch: s.worker_env.physical_epoch.clone(),
                docker_socket: s.worker_env.docker_socket.clone(),
            }),
            fetcher: Some(Arc::new(ChangedSource)),
            provider_publisher: None,
            file_staging_root: s.worker_env.file_staging_root.clone(),
            vault: crate::epoch_runtime::StandingResourceVault::new(),
        };
        let (grant, loans) = f::admit(
            &mut s,
            HostDesiredObject {
                id: "7".repeat(64),
                kind: HostObjectKind::Transfer,
                want: HostObjectWant::Run,
                spec: json!({
                    "operation":"import","incarnationId":ID,"sandboxId":ID,"attachmentGeneration":1,
                    "slot":"turn-inputs","relativePath":"private/input","entryKind":"file","executable":false,
                    "byteLength":4,"sha256":format!("sha256:{:x}", Sha256::digest(b"test"))
                }),
            },
        );
        assert!(matches!(
            s.attempt_runtime
                .spawn(grant, loans, move |g, l, h| run_transfer_import_attempt(
                    deps, g, l, h
                )),
            SpawnOutcome::Registered { .. }
        ));
        let exit = timeout(LIMIT, f::next_exit(&mut s)).await.unwrap();
        gateway.peer.abort();
        let methods = gateway
            .calls
            .lock()
            .unwrap()
            .iter()
            .map(|c| c.0.clone())
            .collect::<Vec<_>>();
        assert_eq!(methods, ["GetSandbox"]);
        assert!(
            matches!(
                exit.outcome(),
                ExecutorOutcome::Failed {
                    residue: FailureResidue::None,
                    ..
                }
            ) && matches!(exit.residue(), AttemptResidue::None),
            "no helper call, got {:?} with {:?}",
            exit.outcome(),
            exit.residue()
        );
    }

    #[tokio::test]
    async fn withdrawal_covers_received_material_before_sandbox_proof() {
        if !run_in_child() {
            boundary::check_material_stop(true).await;
        }
    }

    #[tokio::test]
    async fn settled_stop_with_spare_capacity_does_not_consume_aggregate() {
        use crate::exec_core::ControlAction;
        use crate::exec_core::GuardedReceiptSettlement;
        let (_dir, _host, mut s) = session("spare");
        f::resident(&mut s, "native-id".into());
        let object =
            crate::boundary_tests::release_recut_tests::sandbox(ID, HostObjectWant::Absent);
        let key = ReceiptKey::Stop {
            delete_request_id: object.spec["deleteRequestId"].as_str().unwrap().into(),
            sandbox_id: ID.into(),
            incarnation_id: ID.into(),
        };
        s.shared_receipts.seed_admitted_for_test(&key).unwrap();
        s.shared_receipts
            .seed_settled_for_test(
                &key,
                GuardedReceiptSettlement::StopDeleted {
                    storage_ref: "storage-one".into(),
                    scope_digest: format!("sha256:{}", "b".repeat(64)),
                    attachment_generation: 1,
                    outcome_digest: format!("sha256:{}", "c".repeat(64)),
                },
            )
            .unwrap();
        s.drain_receipt_index_updates();
        let now = s.clock.now();
        let actions = f::desired(&mut s, object, now);
        s.apply_control_actions(actions, None, None).unwrap();
        let workers = s.attempt_runtime.active_attempt_count();
        // Same image-inspection grants as host_fix_witness_tests, this time AFTER the settled replay.
        let mut starts = 0;
        for id in ["i1", "i2", "i3", "i4"] {
            let now = s.clock.now();
            let actions = f::desired(
                &mut s,
                HostDesiredObject {
                    id: id.into(),
                    kind: HostObjectKind::Image,
                    want: HostObjectWant::Run,
                    spec: json!({"operation":"inspect","imageDigest":format!("sha256:{}", "a".repeat(64))}),
                },
                now,
            );
            starts += actions
                .iter()
                .filter(|a| {
                    matches!(a,
                ControlAction::SpawnAttempt { grant,.. } if grant.key.object_id == id)
                })
                .count();
        }
        if workers > 0 {
            let exit = timeout(LIMIT, f::next_exit(&mut s)).await.unwrap();
            assert!(matches!(exit.outcome(), ExecutorOutcome::Absent { .. }));
            let _ = s.handle_attempt_exit(exit, None, None);
        }
        assert_eq!(
            (workers, starts),
            (0, 4),
            "settled Stop took an attempt and blocked the fourth eligible start"
        );
    }

    #[test]
    fn failed_index_scan_cannot_report_durable_stop_absent() {
        use crate::exec_core::{GuardedReceiptSettlement, ReadbackEvidence};
        use crate::exec_core::{ReceiptStore, SharedReceiptStore};
        let dir = root("scan");
        let root = dir.0.join("receipts");
        let moved = dir.0.join("paused");
        let context = crate::exec_core::CredentialSelectionContext {
            identity_id: "identity".into(),
            deployment_id: "deployment".into(),
        };
        let try_open = || {
            ReceiptStore::open(
                &root,
                &dir.0.join("unused"),
                &dir.0.join("marker"),
                &context,
                "hepoch_019af584-0000-7abc-8123-456789abcdef",
            )
        };
        let open = || try_open().unwrap();
        // Dropping `SharedReceiptStore` releases `.lock` on the detached writer thread;
        // wait only for `WouldBlock`, matching `host_receipt_lifetime_tests::reopen`.
        let reopen = || {
            let deadline = Instant::now() + LIMIT;
            loop {
                match try_open() {
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        assert!(
                            Instant::now() < deadline,
                            "writer did not release its store lock"
                        );
                        std::thread::yield_now();
                    }
                    result => break result.unwrap(),
                }
            }
        };
        let key = ReceiptKey::Stop {
            delete_request_id: "12".repeat(32),
            sandbox_id: ID.into(),
            incarnation_id: ID.into(),
        };
        {
            let original = SharedReceiptStore::try_new(open()).unwrap();
            original.seed_admitted_for_test(&key).unwrap();
            original
                .seed_settled_for_test(
                    &key,
                    GuardedReceiptSettlement::StopDeleted {
                        storage_ref: "storage-one".into(),
                        scope_digest: format!("sha256:{}", "b".repeat(64)),
                        attachment_generation: 1,
                        outcome_digest: format!("sha256:{}", "c".repeat(64)),
                    },
                )
                .unwrap();
        }
        let store = reopen();
        fs::rename(&root, &moved).unwrap();
        let start = SharedReceiptStore::try_new(store);
        fs::rename(&moved, &root).unwrap();
        assert!(start.is_err(), "a failed directory scan allowed startup");
        let shared = SharedReceiptStore::try_new(open()).unwrap();
        assert!(matches!(
            shared.seed_admitted_for_test(&key),
            Ok(GuardedReceiptAdmission::Replay(_))
        ));
        assert!(matches!(
            shared.snapshot().readback(&key),
            Ok(ReadbackEvidence::Settled(_))
        ));
    }

    #[test]
    fn strict_detects_production_async_writes_and_copy_callback() {
        use std::process::Command;
        let dir = root("rules");
        let src = dir.0.join("apps/nanohost/src");
        fs::create_dir_all(&src).unwrap();
        let checker =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/check-host-exec.mjs");
        let mut missed = vec![];
        for (rule, code) in [
            (
                "SC4",
                "async fn worker() { store.write_admitted_async(ctx, key).await; }",
            ),
            (
                "SC4",
                "async fn worker() { store.write_settled_async(key, payload).await; }",
            ),
            (
                "SC6",
                "fn worker() { view.with_unsealed_utf8(|s| s.to_owned()); }",
            ),
        ] {
            fs::write(src.join("worker.rs"), code).unwrap();
            let out = Command::new("node")
                .arg(&checker)
                .arg("--root")
                .arg(&dir.0)
                .args(["--strict", "--json"])
                .output()
                .unwrap();
            let report: Value = serde_json::from_slice(&out.stdout).unwrap();
            assert_eq!(report["samples"]["rules"], 7);
            if out.status.success() || report["byRule"][rule] != 1 {
                missed.push(code);
            }
        }
        assert!(
            missed.is_empty(),
            "unreported forbidden production calls: {missed:?}"
        );
    }
}

// DOCKER_MODULE
#[cfg(all(test, target_os = "linux"))]
mod reservations {
    use crate::boundary_tests::host_u3_cases_a_tests::{LIMIT, root, run_in_child};
    use crate::boundary_tests::host_u3_cases_b_tests::create;
    use crate::epoch_runtime::DockerIngress;
    use crate::exec_core::test_points;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{UnixListener, UnixStream};
    use tokio::time::timeout;

    #[tokio::test]
    async fn overlapping_local_refusals_return_the_native_reservation() {
        if run_in_child() {
            return;
        }
        let dir = root("ingress-refusals");
        let socket = dir.0.join("gate");
        let gate = DockerIngress::start(&socket, &dir.0.join("unused")).unwrap();
        gate.finish_startup().unwrap();
        gate.admit("nh-test").unwrap();
        let (_guard, pause) = test_points::arm_ingress_before_connect();
        let requests = async {
            tokio::join!(
                create(&socket, "nh-test", "container", "native-one"),
                create(&socket, "nh-test", "container", "native-one")
            )
        };
        let resume = async {
            timeout(LIMIT, async {
                while pause.arrived_count() < 2 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            pause.release();
        };
        let (result, _) = tokio::join!(requests, resume);
        assert_eq!(result, (502, 502));
        assert_eq!(
            create(&socket, "nh-test", "container", "native-two").await,
            502
        );
    }

    async fn request(daemon: &UnixListener) -> UnixStream {
        let (mut stream, _) = timeout(LIMIT, daemon.accept()).await.unwrap().unwrap();
        let mut bytes = Vec::new();
        while !bytes.ends_with(b"}") {
            bytes.push(stream.read_u8().await.unwrap());
        }
        stream
    }

    async fn reply(mut stream: UnixStream, body: String) {
        stream.write_all(format!("HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
    }

    #[tokio::test]
    async fn refusal_cannot_erase_another_completed_reservation() {
        if run_in_child() {
            return;
        }
        let dir = root("volume-overlap");
        let socket = dir.0.join("gate");
        let upstream = dir.0.join("daemon");
        let daemon = UnixListener::bind(&upstream).unwrap();
        let gate = DockerIngress::start(&socket, &upstream).unwrap();
        gate.finish_startup().unwrap();
        gate.admit("nh-test").unwrap();
        let (status, _) = tokio::join!(
            create(&socket, "nh-test", "container", "native-one"),
            async {
                reply(
                    request(&daemon).await,
                    serde_json::json!({"Id":"a".repeat(64)}).to_string(),
                )
                .await;
            }
        );
        assert_eq!(status, 201);
        let client = reqwest::Client::builder()
            .timeout(LIMIT)
            .unix_socket(socket)
            .build()
            .unwrap();
        let volume = || {
            client.post("http://localhost/volumes/create")
            .body(serde_json::json!({"Name":"volume","Labels":{"openshell.ai/managed-by":"openshell","openshell.ai/sandbox-id":"native-one"}}).to_string()).send()
        };
        let first = tokio::spawn(volume());
        let pending = request(&daemon).await;
        let (_guard, pause) = test_points::arm_ingress_before_connect();
        let second = tokio::spawn(volume());
        timeout(LIMIT, pause.wait_arrived()).await.unwrap();
        reply(pending, "{}".into()).await;
        assert_eq!(first.await.unwrap().unwrap().status().as_u16(), 201);
        drop(daemon);
        pause.release();
        assert_eq!(second.await.unwrap().unwrap().status().as_u16(), 502);
        assert_eq!(
            client
                .delete("http://localhost/volumes/volume")
                .send()
                .await
                .unwrap()
                .status()
                .as_u16(),
            502
        );
    }
}
