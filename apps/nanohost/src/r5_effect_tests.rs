//! Rev 5, G1-G8. Queue admission is distinct from permission to act.
//! Only synthetic volumes, a private transport and disposable Epochs are used.
use super::*;
use sha2::{Digest, Sha256};
use std::fs;

pub(super) fn single_worker(f: impl std::future::Future<Output = ()>) {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap()
        .block_on(f)
}

// The physical deletion fixture uses block_in_place. Keep its Tokio worker pool
// independent of the single FIFO lane used to delay subsequent blocking jobs.
pub(super) fn stop_worker(f: impl std::future::Future<Output = ()>) {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(1)
        .enable_all()
        .build()
        .unwrap()
        .block_on(f)
}

// A FIFO barrier in the blocking pool. No elapsed-time guess decides whether
// the worker was occupied. Dropping the sender also releases it on panic.
pub(super) struct Pause {
    entered: tokio::sync::oneshot::Receiver<()>,
    release: std::sync::mpsc::Sender<()>,
    worker: tokio::task::JoinHandle<()>,
}
impl Pause {
    pub(super) fn queue() -> Self {
        let (tx, entered) = tokio::sync::oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let worker = tokio::task::spawn_blocking(move || {
            let _ = tx.send(());
            assert!(
                !matches!(
                    wait.recv_timeout(Duration::from_secs(12)),
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                ),
                "fixture was never released"
            );
        });
        Self {
            entered,
            release,
            worker,
        }
    }
    pub(super) async fn wait(&mut self) {
        timeout(Duration::from_secs(3), &mut self.entered)
            .await
            .unwrap()
            .unwrap();
    }
    pub(super) async fn held() -> Self {
        let mut pause = Self::queue();
        pause.wait().await;
        pause
    }
    pub(super) async fn resume(self) {
        self.release.send(()).unwrap();
        self.worker.await.unwrap();
    }
}

// Pause the dedicated FIFO writer as it replies to a real readiness write.
// The reply wakes its waiter on the writer thread, after the index lock is
// released. Reads stay available and the next admission cannot start.
pub(super) struct WriterPause(std::sync::mpsc::Sender<()>);

impl WriterPause {
    pub(super) async fn held(session: &SessionControlLoop) -> Self {
        use std::sync::{Arc, Mutex, mpsc};
        use std::task::{Context, Wake, Waker};

        struct Gate {
            entered: tokio::sync::Notify,
            resume: Mutex<mpsc::Receiver<()>>,
        }
        impl Wake for Gate {
            fn wake(self: Arc<Self>) {
                self.entered.notify_one();
                // Dropping the sender also releases the writer on test failure.
                let _ = self
                    .resume
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(12));
            }
        }

        timeout(Duration::from_secs(3), async {
            loop {
                let (release, wait) = mpsc::channel();
                let gate = Arc::new(Gate {
                    entered: tokio::sync::Notify::new(),
                    resume: Mutex::new(wait),
                });
                let waker = Waker::from(gate.clone());
                let mut write = Box::pin(session.shared_receipts.record_readiness_async(1));
                if let std::task::Poll::Ready(result) =
                    write.as_mut().poll(&mut Context::from_waker(&waker))
                {
                    // The write finished before the waker was registered.
                    result.unwrap();
                    drop(release);
                    tokio::task::yield_now().await;
                    continue;
                }
                gate.entered.notified().await;
                write.await.unwrap();
                return Self(release);
            }
        })
        .await
        .expect("receipt writer did not reach the reply")
    }

    pub(super) async fn resume(self, session: &SessionControlLoop) {
        self.0.send(()).expect("writer resumed before T22");
        // Drain every command queued during the pause before checking for a late write.
        timeout(
            Duration::from_secs(3),
            session.shared_receipts.record_readiness_async(1),
        )
        .await
        .unwrap()
        .unwrap();
    }
}

fn storage(operation: &str, volume: &str) -> HostDesiredObject {
    HostDesiredObject {
        id: format!("{operation}-{volume}"),
        kind: HostObjectKind::Storage,
        want: Run,
        spec: json!({"operation":operation,"storageRef":volume,"attachmentGeneration":1}),
    }
}

async fn queued_purge(fence: bool) {
    let root = root(if fence { "r5-epoch" } else { "r5-absent" });
    let name = EpochCoordinator::COLLECTION_FIXTURE_NAME;
    let (mut host, tree) = EpochCoordinator::collection_fixture_for(&root.0, name);
    host.fixture_invalidation_reports(&root.0);
    let requester = host.fixture_invalidation_requester();
    let failure = host.member_failure_signal();
    let mut volumes = host.persistent_volumes_handle();
    volumes
        .release_writer(&crate::exec_core::WriterAbsenceProof::fixture(Some(name)))
        .unwrap();
    assert_eq!(volumes.inspect("storage-one", 1)["state"], "available");
    let file = tree.join("kept");
    fs::write(&file, b"original").unwrap();
    let mut runtime = runtime(&root, &host);
    let mut kernel = connected();
    let mut object = storage("purge", "storage-one");
    let mut launch = sync(&mut kernel, 0, vec![object.clone()]);
    let exec = dispatched(&launch, &object.id);
    let pause = Pause::held().await;
    let grant = start(&mut runtime, launch.remove(0), None, None);
    tokio::task::yield_now().await;
    assert!(runtime.attempt_done_rx.try_recv().is_err());
    if fence {
        requester
            .send(Some(crate::epoch_runtime::EpochFault::MemberExited(None)))
            .unwrap();
        timeout(Duration::from_secs(3), failure.cancelled())
            .await
            .unwrap();
        assert!(failure.is_failed());
        let _ = runtime.control.close_epoch("Epoch member exited");
    } else {
        object.want = Absent;
        let mut cancel = sync(&mut kernel, 1, vec![object.clone()]);
        assert!(matches!(&cancel[..],[Dispatch::CancelAttempt{id,..}] if id==&object.id));
        cancel_attempt(&mut runtime, &grant, cancel.remove(0));
    }
    assert_eq!(fs::read(&file).unwrap(), b"original");
    pause.resume().await;
    let event = joined(&mut runtime).await;
    assert_eq!(
        fs::read(&file).ok().as_deref(),
        Some(&b"original"[..]),
        "late purge: {event:?}"
    );
    assert_eq!(volumes.inspect("storage-one", 1)["state"], "available");
    assert!(
        matches!(&event, Observation::ExecutorFinished {
            id, attempt, outcome: ExecutorOutcome::Failed { residue: FailureResidue::None, .. }
        } if id == &object.id && *attempt == exec),
        "{event:?}"
    );
    if !fence {
        work(&mut kernel, event, 2);
        assert_eq!(status(&mut kernel, 2, &object.id)["phase"], "absent");
    }
}

#[test]
fn r5_t13_withdrawal_keeps_detached_volume() {
    single_worker(queued_purge(false));
}

#[test]
fn r5_epoch_failure_keeps_detached_volume() {
    single_worker(queued_purge(true));
}

// A tomb rename can occur between the two path observations. Enforce C7.6
// at dispatch, before the reader could mistake that transition for absence.
fn exclude_purge(first: &str, second: &str) {
    let mut kernel = connected();
    let held = storage(first, "one");
    let waiting = storage(second, "one");
    let other = storage("inspect", "two");
    let start = sync(&mut kernel, 0, vec![held.clone()]);
    let exec = dispatched(&start, &held.id);
    let overlap = sync(
        &mut kernel,
        1,
        vec![held.clone(), waiting.clone(), other.clone()],
    );
    assert_eq!(
        starts(&overlap),
        [other.id.as_str()],
        "only the unrelated volume may start"
    );
    let state = if first == "purge" {
        "purged"
    } else {
        "available"
    };
    let next = work(
        &mut kernel,
        finished(
            &held.id,
            exec,
            ExecutorOutcome::Succeeded {
                result: json!({"storageRef":"one","state":state}),
            },
        ),
        2,
    );
    assert_eq!(starts(&next), [waiting.id.as_str()]);
}

#[test]
fn r5_inspect_cannot_sample_a_purge_rename() {
    exclude_purge("purge", "inspect");
}

#[test]
fn r5_purge_cannot_rename_during_inspect() {
    exclude_purge("inspect", "purge");
}

async fn input_reply(
    runtime: &mut SessionControlLoop,
    action: Dispatch,
    route: &str,
) -> (h2::server::SendResponse<bytes::Bytes>, DispatchedAttempt) {
    let (client, server) = tokio::io::duplex(8192);
    let (sender, connection) = h2::client::handshake(client).await.unwrap();
    tokio::spawn(connection);
    let grant = start(runtime, action, Some("http://core:80"), Some(&sender));
    let mut server = h2::server::handshake(server).await.unwrap();
    let (request, respond) = timeout(Duration::from_secs(3), server.accept())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(
        request.uri().path(),
        format!("/api/nanohost/transport/objects/bytes/{route}")
    );
    tokio::spawn(async move {
        let _ = server.accept().await;
    });
    let mut request = request.into_body();
    while let Some(chunk) = request.data().await {
        chunk.unwrap();
    }
    (respond, grant)
}

#[tokio::test]
async fn r5_build_local_failure_has_no_residue() {
    use crate::workers::{EMPTY_BUILD_CONTEXT_DIGEST, EMPTY_BUILD_CONTEXT_REF};
    let root = root("r5-build");
    let (host, _) = EpochCoordinator::collection_fixture_for(
        &root.0,
        EpochCoordinator::COLLECTION_FIXTURE_NAME,
    );
    let mut runtime = runtime(&root, &host);
    let id = "b".repeat(64);
    let dir = root.0.join("epoch/acquisitions");
    fs::create_dir_all(&dir).unwrap();
    let obstruction = dir.join(format!("{:x}", Sha256::digest(&id)));
    fs::write(&obstruction, b"obstruct").unwrap();
    let dockerfile = format!("FROM docker.io/openkit/base@sha256:{}\n", "a".repeat(64));
    let digest = format!("sha256:{:x}", Sha256::digest(&dockerfile));
    let obj = HostDesiredObject {
        id: id.clone(),
        kind: HostObjectKind::Image,
        want: Run,
        spec: json!({
            "operation":"build","contextRef":EMPTY_BUILD_CONTEXT_REF,"contextDigest":EMPTY_BUILD_CONTEXT_DIGEST,
            "dockerfileDigest":digest,"dockerfileByteLength":dockerfile.len(),"arguments":{},
            "argumentsDigest":format!("sha256:{:x}",Sha256::digest(b"{}")),
            "egress":[{"host":"registry.npmjs.org","port":443}],"layerLimit":4,"outputLimitBytes":1024,"timeLimitSeconds":60
        }),
    };
    let mut kernel = connected();
    let mut actions = sync(&mut kernel, 0, vec![obj]);
    let exec = dispatched(&actions, &id);
    let (mut respond, _) = input_reply(&mut runtime, actions.remove(0), "build-input").await;
    let headers = http::Response::builder()
        .header("content-type", "application/octet-stream")
        .header("x-openkit-object-id", &id)
        .header("x-openkit-sha256", digest)
        .header("content-length", dockerfile.len())
        .header("x-openkit-byte-length", dockerfile.len())
        .body(())
        .unwrap();
    respond
        .send_response(headers, false)
        .unwrap()
        .send_data(dockerfile.into(), true)
        .unwrap();
    let event = joined(&mut runtime).await;
    assert_eq!(fs::read(obstruction).unwrap(), b"obstruct");
    assert!(
        matches!(&event, Observation::ExecutorFinished {
            id: actual, attempt, outcome: ExecutorOutcome::Failed { residue: FailureResidue::None, cause, .. }
        } if actual == &id && *attempt == exec && !cause.contains("input") && !cause.contains("rejected")),
        "no builder started: {event:?}"
    );
    work(&mut kernel, event, 1);
    let reported = status(&mut kernel, 1, &id);
    assert_eq!(reported["phase"], "failed");
    assert_eq!(reported["residue"], "none");
}

// G2/G4/G8: the private Git directory establishes that the Gateway proof
// finished and the collector actually started. Publishing the baseline
// requires further Git commands (mktree and update-ref).
async fn collect_reference(withdraw: bool) -> bool {
    let root = root(if withdraw {
        "r5-cancel-git"
    } else {
        "r5-live-git"
    });
    let (host, tree) = EpochCoordinator::admitted_collection_fixture(&root.0).await;
    fs::create_dir_all(host.collection_scan_root()).unwrap();
    fs::write(tree.join("sample.txt"), b"sample").unwrap();
    let git = crate::durable_store::store_directory(
        host.collection_scan_root(),
        "storage-one",
        "storage-one-volume",
        "slotA",
    )
    .join("git");
    let published = git.join("refs/openkit/protection");
    let mut runtime = runtime(&root, &host);
    let mut kernel = connected();
    resident(&mut runtime, host.fixture_native_id(ORIGINAL));
    let id = "ac".repeat(32);
    let mut object = HostDesiredObject {
        id: id.clone(),
        kind: HostObjectKind::Transfer,
        want: Run,
        spec: json!({
            "operation":"collect","incarnationId":ORIGINAL,"sandboxId":ORIGINAL,"mode":"baseline",
            "storageRef":"storage-one","scopeDigest":format!("sha256:{}","b".repeat(64)),
            "attachmentGeneration":1,"workSlot":"slotA","collectionId":"collect.1",
            "acceptedBase":null,"lastCaptured":null,"hasCredentialChecks":true,"attemptNonce":"one"
        }),
    };
    let mut actions = sync(&mut kernel, 0, vec![object.clone()]);
    dispatched(&actions, &id);
    let (mut respond, grant) = input_reply(&mut runtime, actions.remove(0), "collect-checks").await;
    let headers = http::Response::builder()
        .header("x-openkit-object-id", &id)
        .body(())
        .unwrap();
    let checks = json!({"runtimeEnv":[],"loopbackDigests":["01".repeat(32),"02".repeat(32)]});
    respond
        .send_response(headers, false)
        .unwrap()
        .send_data(checks.to_string().into(), true)
        .unwrap();
    if withdraw {
        timeout(Duration::from_secs(3), async {
            while !git.join("HEAD").is_file() {
                if let Ok(e) = runtime.attempt_done_rx.try_recv() {
                    panic!("ended before Git init: {:?}", e.outcome());
                }
                sleep(Duration::from_millis(1)).await;
            }
        })
        .await
        .expect("Git init missing");
        assert!(!published.exists());
        object.want = Absent;
        let mut actions = sync(&mut kernel, 1, vec![object]);
        assert!(matches!(&actions[..],[Dispatch::CancelAttempt{id:target,..}] if target==&id));
        cancel_attempt(&mut runtime, &grant, actions.remove(0));
    }
    let event = timeout(Duration::from_secs(10), completion(&mut runtime))
        .await
        .unwrap();
    assert!(
        matches!(&event,Observation::ExecutorFinished{id:target,..} if target==&id),
        "{event:?}"
    );
    if !withdraw {
        assert!(
            matches!(&event, Observation::ExecutorFinished {
                outcome: ExecutorOutcome::Succeeded { result }, ..
            } if result["outcome"] == "baseline"),
            "control did not collect: {event:?}"
        );
    }
    published.exists()
}

#[tokio::test]
async fn r5_collect_cannot_publish_a_new_git_ref_after_withdrawal() {
    assert!(collect_reference(false).await, "control failed to publish");
    assert!(
        !collect_reference(true).await,
        "Git updated protection after T13"
    );
}

// G8. Run the real inspect command with an empty, test-private configuration.
// Its first read waits on a FIFO. No daemon, registry or user configuration
// participates. Keep the FIFO writer open until the child has to be reaped.
#[test]
fn r5_docker_inspect_must_reap_before_join_grace() {
    use std::os::unix::fs::OpenOptionsExt;
    use std::process::Command;
    const CHILD: &str = "R5_PRIVATE_INSPECT";
    if std::env::var_os(CHILD).is_none() {
        let root = root("r5-docker");
        let name = std::thread::current().name().unwrap().to_owned();
        let output = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &name, "--nocapture", "--test-threads=1"])
            .env(CHILD, &root.0)
            .env("DOCKER_CONFIG", &root.0)
            .env_remove("DOCKER_CONTEXT")
            .output()
            .unwrap();
        assert!(String::from_utf8_lossy(&output.stdout).contains("running 1 test"));
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }
    let config = std::path::PathBuf::from(std::env::var_os(CHILD).unwrap()).join("config.json");
    assert!(
        Command::new("mkfifo")
            .arg(&config)
            .status()
            .unwrap()
            .success()
    );
    single_worker(async {
        let root = root("r5-docker-run");
        let (host, _) = EpochCoordinator::collection_fixture(&root.0);
        let mut runtime = runtime(&root, &host);
        let mut kernel = connected();
        let mut object = HostDesiredObject {
            id: "inspect-cancel".into(),
            kind: HostObjectKind::Image,
            want: Run,
            spec: json!({"operation":"inspect","imageDigest":format!("sha256:{}","a".repeat(64))}),
        };
        let mut launch = sync(&mut kernel, 0, vec![object.clone()]);
        dispatched(&launch, &object.id);
        let grant = start(&mut runtime, launch.remove(0), None, None);
        let writer = || {
            fs::OpenOptions::new()
                .write(true)
                .custom_flags(libc::O_NONBLOCK)
                .open(&config)
        };
        let held = timeout(Duration::from_secs(4), async {
            loop {
                if let Ok(file) = writer() {
                    break file;
                }
                if let Ok(event) = runtime.attempt_done_rx.try_recv() {
                    panic!(
                        "Docker never reached its private config: {:?}",
                        event.outcome()
                    );
                }
                sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("Docker inspect did not start");
        // The isolated harness has exactly one child now. An open FIFO
        // proves contact. A vanished process entry also excludes a zombie.
        let children = || {
            fs::read_dir("/proc/self/task")
                .unwrap()
                .flatten()
                .filter_map(|t| fs::read_to_string(t.path().join("children")).ok())
                .flat_map(|ids| {
                    ids.split_whitespace()
                        .map(str::to_owned)
                        .collect::<Vec<_>>()
                })
                .collect::<Vec<_>>()
        };
        let started = children();
        assert_eq!(started.len(), 1, "expected the single Docker CLI process");
        object.want = Absent;
        let mut actions = sync(&mut kernel, 1, vec![object]);
        assert!(matches!(&actions[..], [Dispatch::CancelAttempt { .. }]));
        cancel_attempt(&mut runtime, &grant, actions.remove(0));
        let joined_in_time = timeout(JOIN_WINDOW, completion(&mut runtime)).await;
        let reader_alive = writer().is_ok();
        let reaped = !children().contains(&started[0]);
        drop(held);
        let timely = joined_in_time.is_ok();
        let event = match joined_in_time {
            Ok(e) => e,
            Err(_) => joined(&mut runtime).await,
        };
        assert_eq!(
            (timely, reader_alive, reaped),
            (true, false, true),
            "inspect still held its FIFO at grace: {event:?}"
        );
        assert!(matches!(
            event,
            Observation::ExecutorFinished {
                outcome: ExecutorOutcome::Failed {
                    residue: FailureResidue::None,
                    ..
                },
                ..
            }
        ));
    });
}
