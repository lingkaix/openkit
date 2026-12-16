//! Additional H-P1–H-P6 fault cuts. Use the production reducer, executors,
//! receipt files and transport. Only external peers and timing are controlled.
#![cfg(target_os = "linux")]

use super::*;
use crate::boundary_tests::create_receipt_witness_tests as fixtures;
use crate::boundary_tests::release_recut_tests as release;
use crate::boundary_tests::session_test_peer::FixtureRoot;
use crate::epoch_runtime::EpochCoordinator;
use crate::exec_core::ReceiptStore;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const ID: &str = EpochCoordinator::COLLECTION_FIXTURE_ID;
const PHYSICAL: &str = "hepoch_019af584-0000-7abc-8123-456789abcdef";

fn root(label: &str) -> FixtureRoot {
    let dir = std::env::temp_dir().join(format!("tw-{}-{label}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    FixtureRoot(dir)
}

fn store(root: &FixtureRoot) -> SharedReceiptStore {
    SharedReceiptStore::try_new(
        ReceiptStore::open(
            &root.0.join("records"),
            &root.0.join("unused"),
            &root.0.join("marker"),
            &crate::exec_core::CredentialSelectionContext {
                identity_id: "identity".into(),
                deployment_id: "deployment".into(),
            },
            PHYSICAL,
        )
        .unwrap(),
    )
    .unwrap()
}

fn create_key() -> ReceiptKey {
    ReceiptKey::Create {
        request_id: "ab".repeat(32),
        attempt_id: "collection-fixture".into(),
        sandbox_id: ID.into(),
        incarnation_id: ID.into(),
        storage_ref: "storage-one".into(),
        attachment_generation: 1,
    }
}

// H-P4. The writer pauses either before permit validation or after commit.
#[tokio::test]
async fn withdrawal_before_store_position_leaves_no_record_after_reopen() {
    if run_in_child() {
        return;
    }
    let dir = root("position");
    let records = store(&dir);
    let (host, _) = EpochCoordinator::collection_fixture(&dir.0);
    let mut session = fixtures::open_session(&dir.0, &dir.0.join("session"), &host);
    let (grant, _) = fixtures::admit(&mut session, release::sandbox(ID, HostObjectWant::Run));
    let (_guard, pause) = points::arm_writer_before_admission();
    let worker = tokio::spawn(async move {
        GuardedMutation::guarded_with_receipt::<(), (), _, _, _, _>(
            &grant.ctx,
            &records,
            create_key(),
            |_| async { ValidateDecision::Proceed(()) },
            |_, _| async { panic!("withdrawn request reached backend") },
        )
        .await
    });
    timeout(WATCHDOG, pause.wait_arrived()).await.unwrap();
    let now = session.clock.now();
    let _ = fixtures::desired(
        &mut session,
        release::sandbox(ID, HostObjectWant::Absent),
        now,
    );
    pause.release();
    let result = worker.await.unwrap();
    assert!(matches!(result.kind(), DispositionKind::NoIssue { .. }));
    assert_eq!(
        GuardedMutation::readback(&store(&dir), &create_key()).unwrap(),
        ReadbackEvidence::Absent,
        "withdrawal won before the first write, but the original key exists on disk"
    );
}

async fn create_at_cut(lose_ack: bool) {
    if run_in_child() {
        return;
    }
    let dir = root("writer-commit");
    let (host, _) = EpochCoordinator::collection_fixture(&dir.0);
    let mut session = fixtures::open_session(&dir.0, &dir.0.join("session"), &host);
    let (grant, _) = fixtures::admit(&mut session, release::sandbox(ID, HostObjectWant::Run));
    let writer = store(&dir);
    let ctx = grant.ctx.clone();
    let (_guard, pause) = points::arm_writer_before_index_publish();
    let call = tokio::spawn(async move {
        GuardedMutation::guarded_with_receipt::<(), (), _, _, _, _>(
            &ctx,
            &writer,
            create_key(),
            |_| async { ValidateDecision::Proceed(()) },
            |_, _| async { panic!("no backend delivery authorized") },
        )
        .await
    });
    timeout(WATCHDOG, pause.wait_arrived()).await.unwrap();
    if lose_ack {
        call.abort();
    } else {
        let now = session.clock.now();
        let _ = fixtures::desired(
            &mut session,
            release::sandbox(ID, HostObjectWant::Absent),
            now,
        );
        assert!(grant.ctx.check().is_err());
    }
    pause.release();
    let outcome = timeout(WATCHDOG, call).await.unwrap();
    if lose_ack {
        assert!(outcome.is_err_and(|e| e.is_cancelled()));
    } else {
        let _ = outcome.unwrap();
    }
    let reopened = store(&dir);
    let evidence = GuardedMutation::readback(&reopened, &create_key()).unwrap();
    if lose_ack {
        let replay = GuardedMutation::guarded_with_receipt::<(), (), _, _, _, _>(
            &grant.ctx,
            &reopened,
            create_key(),
            |_| async { ValidateDecision::Proceed(()) },
            |_, ()| async { panic!("lost reply caused duplicate delivery") },
        )
        .await;
        assert!(matches!(
            replay.kind(),
            DispositionKind::PendingRecovery { .. }
                | DispositionKind::ProvedOutcome {
                    replayed: Some(_),
                    ..
                }
        ));
        assert!(
            matches!(
                (&evidence, replay.kind()),
                (
                    ReadbackEvidence::PendingAdmitted,
                    DispositionKind::PendingRecovery { .. }
                ) | (
                    ReadbackEvidence::Settled(SettledReceiptEvidence::Create(
                        CreateOutcome::EffectFailed {
                            storage_evidence: StorageEvidence::NotTouched,
                            ..
                        }
                    )),
                    _
                )
            ),
            "lost admission ACK must leave an owned pending result or a proved settlement"
        );
    } else {
        assert!(
            matches!(
                evidence,
                ReadbackEvidence::Settled(SettledReceiptEvidence::Create(
                    CreateOutcome::EffectFailed {
                        storage_evidence: StorageEvidence::NotTouched,
                        ..
                    }
                ))
            ),
            "the winner of the admission race did not settle the original key"
        );
    }
}

#[tokio::test]
async fn withdrawal_inside_first_sync_settles_without_forwarding() {
    create_at_cut(false).await;
}

#[tokio::test]
async fn committed_admission_with_lost_reply_cannot_be_classified_as_clean_refusal() {
    create_at_cut(true).await;
}

// T13 -> T19 -> T22. No progress or LatePhysicalEvidence messages. Only
// the joined execution returns the backend ID. Time advances while offline.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn exit_alone_hands_off_native_id_and_original_stop_deadline() {
    let mut d = Driver::new(2);
    d.add(sandbox("a"));
    let (grant, loans) = d.take("a");
    let key = grant.key.clone();
    let barrier = d.h.backend().clone();
    barrier.pause();
    registered(
        d.h.runtime()
            .spawn(grant, loans, move |_, _, handle| async move {
                let native = handle
                    .run_blocking("create", move || {
                        barrier.enter();
                        "native-from-backend".to_owned()
                    })
                    .await
                    .unwrap();
                AttemptWorkResult {
                    outcome: ExecutorOutcome::Failed {
                        cause: "publication_revoked".into(),
                        residue: FailureResidue::Present,
                        detail: None,
                    },
                    returns: AttemptReturns {
                        sandbox_id: Some("a".into()),
                        late_native_id: Some(native),
                        ..Default::default()
                    },
                    residue: AttemptResidue::Present,
                    proof: None,
                }
            }),
    );
    d.h.backend().reached(1).await;
    d.want("a", HostObjectWant::Absent);
    sibling_lifecycle(&mut d).await;
    d.step(ControlEvent::SessionDisconnected);
    d.advance(119_999);
    assert!(d.h.done_rx_mut().try_recv().is_err());
    assert!(d.work.is_empty());
    let gate =
        d.h.control()
            .check_publication_gate(&key, d.h.clock().now());
    assert!(gate.is_err());
    d.h.backend().resume();
    let joined = d.exit().await;
    assert_eq!(joined.key(), &key);
    d.apply(joined);
    let (stop, loans) = d.take("a");
    assert_eq!(stop.op, AttemptOp::StopObject);
    let target = stop
        .sandbox_facts
        .as_ref()
        .and_then(|facts| facts.native_id.clone());
    let ctx = stop.ctx.clone();
    let deletion = Arc::new(Stall::default());
    deletion.pause();
    let backend = deletion.clone();
    registered(
        d.h.runtime()
            .spawn(stop, loans, move |_, _, handle| async move {
                handle
                    .run_blocking("stop", move || backend.enter())
                    .await
                    .unwrap();
                AttemptWorkResult::simple(
                    ExecutorOutcome::Unknown {
                        what: "delete reply lost".into(),
                        inspection: "required".into(),
                        detail: None,
                    },
                    AttemptResidue::Unknown,
                )
            }),
    );
    deletion.reached(1).await;
    let deadline = json!(d.status("a").unwrap())["deadlineMs"]
        .as_u64()
        .unwrap();
    d.advance(1);
    let due = d.h.clock().now_ms();
    let cancelled = ctx.check().is_err();
    d.advance(15_001);
    let held = matches!(d.status("a"), Some(Status::Releasing { .. }))
        && d.h.done_rx_mut().try_recv().is_err()
        && d.work.is_empty();
    deletion.resume();
    let joined = d.exit().await;
    d.apply(joined);
    assert_eq!(
        (target.as_deref(), deadline),
        (Some("native-from-backend"), due),
        "T19 requires the returned identity and the original 120 s limit"
    );
    assert!(
        cancelled && held,
        "unjoined Stop lost its deadline or responsibility"
    );
    assert!(!matches!(d.status("a"), Some(Status::Absent { .. })));
}

// H-P3. The leader waits until its descendant owns the socket. The descendant
// cannot attempt the write until the test has received the actual exit.
async fn process_tree(leader_code: u8) {
    let dir = root(&format!("tree-{leader_code}"));
    let (mut host, _) = EpochCoordinator::collection_fixture(&dir.0);
    let listener = tokio::net::UnixListener::bind(dir.0.join("ready")).unwrap();
    let tool = dir.0.join("probe");
    fs::write(
        &tool,
        format!(
            r#"#!/usr/bin/env python3
import os, socket
os.chdir(os.path.dirname(__file__))
r,w = os.pipe()
if os.fork():
    os.close(w)
    assert os.read(r,1) == b'1'
    os._exit({leader_code})
os.close(r)
with socket.socket(socket.AF_UNIX) as channel:
    channel.settimeout(8)
    channel.connect('ready')
    channel.sendall(os.getpgrp().to_bytes(4, 'big'))
    os.write(w, b'1')
    if channel.recv(1) == b'x':
        open('effect', 'xb').close()
"#
        ),
    )
    .unwrap();
    fs::set_permissions(&tool, fs::Permissions::from_mode(0o700)).unwrap();
    host.fixture_image_probe(tool);
    let backend = host.image_backend_handle();
    let mut d = Driver::new(1);
    d.add(object(
        "probe",
        HostObjectKind::Image,
        json!({"operation":"inspect","imageDigest":DIGEST}),
    ));
    let (grant, loans) = d.take("probe");
    registered(
        d.h.runtime()
            .spawn(grant, loans, move |g, _, h| async move {
                let _ = h
                    .run_blocking("probe", move || {
                        backend.contains_digest_with_ctx(DIGEST, &g.ctx)
                    })
                    .await
                    .unwrap();
                AttemptWorkResult::simple(success(), AttemptResidue::None)
            }),
    );
    let (mut child, _) = timeout(WATCHDOG, listener.accept()).await.unwrap().unwrap();
    let group = timeout(WATCHDOG, child.read_i32()).await.unwrap().unwrap();
    assert!(group > 1);
    let joined = d.exit().await;
    assert_eq!(joined.key().object_id, "probe");
    // SAFETY: signal 0 only queries existence of the group named by the fixture.
    let result = unsafe { libc::kill(-group, 0) };
    let errno = std::io::Error::last_os_error().raw_os_error();
    if let Err(e) = child.write_all(b"x").await {
        assert_eq!(e.kind(), std::io::ErrorKind::BrokenPipe);
    }
    let mut byte = [0; 1];
    let eof = timeout(WATCHDOG, child.read(&mut byte)).await.unwrap();
    assert!(
        matches!(eof, Ok(0)) || eof.is_err_and(|e| e.kind() == std::io::ErrorKind::ConnectionReset)
    );
    assert_eq!(
        (result, errno, dir.0.join("effect").exists()),
        (-1, Some(libc::ESRCH), false),
        "exit before group quiescence, leader status {leader_code}"
    );
}

#[tokio::test]
async fn successful_leader_cannot_leave_a_writer() {
    process_tree(0).await;
}

#[tokio::test]
async fn failed_leader_cannot_leave_a_writer() {
    process_tree(1).await;
}

#[tokio::test]
async fn cleanup_result_is_part_of_joined_outcome() {
    for blocked in [false, true] {
        let mut d = Driver::new(1);
        d.add(object(
            "inspect",
            HostObjectKind::Image,
            json!({"operation":"inspect","imageDigest":DIGEST}),
        ));
        let (grant, loans) = d.take("inspect");
        let dir = root("cleanup");
        let staging = dir.0.join("staging");
        let moved = dir.0.join("retained");
        let stage = StagedTempDir::create(&staging, "fixture").unwrap();
        stage.stage_file("payload", b"synthetic").unwrap();
        let observer = stage.cleanup_observer();
        if blocked {
            fs::rename(&staging, &moved).unwrap();
            fs::write(&staging, b"not a directory").unwrap();
        }
        registered(
            d.h.runtime()
                .spawn(grant, loans, move |_, _, handle| async move {
                    drop(handle.cleanup(stage).unwrap());
                    AttemptWorkResult::simple(success(), AttemptResidue::None)
                }),
        );
        let result = d.exit().await;
        let retained = fs::read_dir(if blocked { moved } else { staging })
            .unwrap()
            .next()
            .is_some();
        assert_eq!((retained, observer.is_cleaned()), (blocked, !blocked));
        assert_eq!(
            matches!(result.outcome(), ExecutorOutcome::Succeeded { .. }),
            !blocked,
            "a finished cleanup ticket alone cannot prove removal"
        );
    }
}

// H-P6. Saturate both the four aggregate grants (two configured slots plus
// two) and the single blocking thread. A settled Stop needs neither one.
#[test]
fn settled_stop_is_read_before_aggregate_scheduling() {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap()
        .block_on(async {
            let dir = root("full");
            let (host, _) = EpochCoordinator::collection_fixture(&dir.0);
            let mut s = fixtures::open_session(&dir.0, &dir.0.join("receipts"), &host);
            fixtures::resident(&mut s, "native-a".into());
            let key = ReceiptKey::Stop {
                delete_request_id: "12".repeat(32),
                sandbox_id: ID.into(),
                incarnation_id: ID.into(),
            };
            assert!(matches!(
                s.shared_receipts.seed_admitted_for_test(&key).unwrap(),
                GuardedReceiptAdmission::First(_)
            ));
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
            let busy = Arc::new(Stall::default());
            busy.pause();
            for id in ["i1", "i2", "i3", "i4"] {
                let (grant, loans) = fixtures::admit(
                    &mut s,
                    object(
                        id,
                        HostObjectKind::Image,
                        json!({"operation":"inspect","imageDigest":DIGEST}),
                    ),
                );
                let lane = busy.clone();
                registered(
                    s.attempt_runtime
                        .spawn(grant, loans, move |_, _, h| async move {
                            h.run_blocking("inspection", move || lane.enter())
                                .await
                                .unwrap();
                            AttemptWorkResult::simple(success(), AttemptResidue::None)
                        }),
                );
            }
            busy.reached(1).await;
            assert_eq!(s.attempt_runtime.active_attempt_count(), 4);
            let now = s.clock.now();
            s.drain_receipt_index_updates();
            let actions =
                fixtures::desired(&mut s, release::sandbox(ID, HostObjectWant::Absent), now);
            assert!(s.apply_control_actions(actions, None, None).is_ok());
            let proof = timeout(Duration::from_secs(1), async {
                loop {
                    let inventory = s.control.snapshot_inventory(s.clock.now_ms()).unwrap();
                    if inventory.objects.iter().any(|item| {
                        matches!(item, Status::Absent {
                    id, proof: HostObjectAbsenceProof::ExactStop { .. }, ..
                } if id == ID)
                    }) {
                        break;
                    }
                    let notice = fixtures::next_exit(&mut s).await;
                    assert_eq!(notice.key().object_id, ID);
                    assert!(s.handle_attempt_exit(notice, None, None).is_ok());
                }
            })
            .await;
            let occupied = s.attempt_runtime.active_attempt_count();
            busy.resume();
            for _ in 0..4 {
                let notice = timeout(WATCHDOG, fixtures::next_exit(&mut s))
                    .await
                    .unwrap();
                assert_ne!(notice.key().object_id, ID);
            }
            assert_eq!(occupied, 4);
            proof.expect("settled Stop waited for ordinary capacity");
        });
}

// Drive T13 and T23 while an accepted backend has stopped replying.
// The prior T14 witness covers the no-withdrawal case.
#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn wedged_create_keeps_exclusion_while_sibling_completes_after_grace() {
    let mut d = Driver::new(2);
    d.h.backend().pause();
    let key = start_create(&mut d, Arc::default());
    d.h.backend().reached(1).await;
    d.want("a", HostObjectWant::Absent);
    syncs(&mut d, 50).await;
    d.advance(15_001);
    sibling_lifecycle(&mut d).await;
    syncs(&mut d, 50).await;
    d.add(sandbox("occupied"));
    d.add(sandbox("next"));
    d.add(collect("io", "a"));
    d.add(object(
        "purge",
        HostObjectKind::Storage,
        json!({"operation":"purge","storageRef":"storage-a","attachmentGeneration":1}),
    ));
    d.waiting("io", "sandbox-io:a");
    d.waiting("next", "slot:sandbox");
    d.waiting("purge", "vol:storage-a");
    assert_eq!(d.h.runtime().active_attempt_count(), 1);
    assert!(d.h.done_rx_mut().try_recv().is_err());
    for id in ["i1", "i2", "i3"] {
        d.add(object(
            id,
            HostObjectKind::Image,
            json!({"operation":"inspect","imageDigest":DIGEST}),
        ));
    }
    d.waiting("i3", "exec:aggregate");
    d.h.backend().resume();
    let joined = d.exit().await;
    assert_eq!(joined.key(), &key);
    d.apply(joined);
    let (stop, _) = d.take("a");
    assert_eq!(stop.op, AttemptOp::StopObject);
    d.succeed(key);
    d.waiting("i3", "exec:aggregate");
    d.waiting("next", "slot:sandbox");
    d.waiting("purge", "vol:storage-a");
    d.finish(stop.key.clone(), stopped("a"));
    d.finish(stop.key, stopped("a"));
    assert!(matches!(d.status("a"), Some(Status::Absent { .. })));
    for id in ["i1", "i2"] {
        let (grant, _) = d.take(id);
        d.succeed(grant.key);
    }
    d.take("next");
    d.take("purge");
    d.add(sandbox("overflow"));
    d.waiting("overflow", "slot:sandbox");
    let trace = d.h.observe();
    assert_eq!(trace.loop_delays_us.len(), 100);
    let p99 = trace.p99_loop_delay_ms();
    eprintln!("owner service delay over 100 steps: p99 = {p99} ms");
    assert!(p99 <= 20.0, "100 owner steps, p99 = {p99} ms");
}

// O1. Hold two different successor waits. Keep image acquisition live through
// the sample, so a freed image slot cannot accidentally do the timer's job.
fn reconnect_cut(commit: bool) {
    use fixtures::{CorePeer, Reply, exchange, status};
    use tokio::net::{TcpListener, TcpStream};
    tokio::runtime::Builder::new_multi_thread().worker_threads(3).max_blocking_threads(2)
        .enable_all().build().unwrap().block_on(async move {
        let dir = root(if commit { "commit" } else { "handshake" });
        let (mut host, _) = EpochCoordinator::collection_fixture(&dir.0);
        host.fixture_invalidation_reports(&dir.0);
        let image = crate::durable_store::test_oci_archive(b"owner-clock");
        let digest = crate::durable_store::oci_manifest_digest(&image).unwrap();
        let archive = dir.0.join("archive");
        fs::write(&archive, image).unwrap();
        host.image_store_handle().admit_local_archive(
            &digest, fs::File::open(archive).unwrap(), 1).unwrap();
        let load = tokio::net::UnixListener::bind(dir.0.join("load")).unwrap();
        let tool = dir.0.join("image");
        fs::write(&tool, r#"#!/usr/bin/python3
import os, socket, sys
if sys.argv[-2:] == ["image", "load"]:
    with socket.socket(socket.AF_UNIX) as s:
        s.settimeout(12)
        s.connect(os.path.join(os.path.dirname(__file__), "load"))
        s.recv(1)
sys.exit(1)
"#).unwrap();
        fs::set_permissions(&tool, fs::Permissions::from_mode(0o700)).unwrap();
        host.fixture_image_probe(tool);
        let objects = [
            json!({"id":"acquire","kind":"image","want":"run",
                "spec":{"operation":"acquire","imageReference":digest}}),
            json!({"id":"build","kind":"image","want":"run","spec":{
                "operation":"build","contextRef":"empty","contextDigest":DIGEST,
                "dockerfileDigest":DIGEST,"dockerfileByteLength":16,"arguments":{},
                "argumentsDigest":DIGEST,"egress":[],"layerLimit":16,"outputLimitBytes":1024,
                "timeLimitSeconds":2
            }}),
            json!({"id":"storage","kind":"storage","want":"run",
                "spec":{"operation":"inspect","storageRef":"unused","attachmentGeneration":1}}),
        ];
        let mut peer = CorePeer::start(move |seen, _| {
            if seen.connection == 0 && status(seen, "storage").is_some() {
                Reply::Close
            } else {
                exchange(seen, 1, &objects)
            }
        }).await;
        let upstream = peer.url.strip_prefix("http://").unwrap().to_owned();
        let proxy = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let inputs = crate::tests::loopback_session_inputs(&dir.0, &format!("http://{}", proxy.local_addr().unwrap()));
        let lanes = Arc::new(Stall::default());
        lanes.pause();
        let mut blockers = Vec::new();
        for _ in 0..2 {
            let blocker = lanes.clone();
            blockers.push(tokio::task::spawn_blocking(move || blocker.enter()));
        }
        lanes.reached(2).await;
        let (sample_tx, sample_rx) = tokio::sync::oneshot::channel();
        let relay = tokio::spawn(async move {
            let (mut first, _) = proxy.accept().await.unwrap();
            let mut core = TcpStream::connect(&upstream).await.unwrap();
            tokio::spawn(async move {
                let _ = tokio::io::copy_bidirectional(&mut first, &mut core).await;
            });
            let (mut next, _) = proxy.accept().await.unwrap();
            assert!(next.peek(&mut [0; 24]).await.unwrap() > 0);
            let gate = Arc::new(Stall::default());
            let link = async move {
                let mut core = TcpStream::connect(&upstream).await.unwrap();
                let _ = tokio::io::copy_bidirectional(&mut next, &mut core).await;
            };
            let mut pending = Some(link);
            if commit {
                gate.pause();
                let held = gate.clone();
                crate::tests::install_readiness_commit_hook(move || held.enter());
                tokio::spawn(pending.take().unwrap());
                gate.reached(1).await;
            }
            lanes.resume();
            for worker in blockers { worker.await.unwrap(); }
            // The load stays open. Drain behind the storage worker on the other lane.
            let (backend, _) = timeout(WATCHDOG, load.accept()).await.unwrap().unwrap();
            tokio::task::spawn_blocking(|| ()).await.unwrap();
            tokio::time::sleep(Duration::from_millis(2_400)).await;
            sample_tx.send(backend).unwrap();
            gate.resume();
            if let Some(link) = pending { link.await; }
        });
        let run = crate::run_sessions_fixture(inputs, host, None,
            tokio::time::Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT);
        let (backend, first, second, build) = tokio::select! {
            result = run => panic!("session ended before sample: {}", result.unwrap_err()),
            result = timeout(Duration::from_secs(15), async {
                let backend = sample_rx.await.expect("successor barrier not reached");
                loop {
                    let log = peer.seen();
                    if let Some(report) = log.iter().find(|s| s.connection == 1 && status(s, "storage").is_some()) {
                        let original = log.iter().find(|s| s.connection == 0 && status(s, "storage").is_some()).unwrap();
                        let phases = |seen: &fixtures::Seen| ["storage", "build", "acquire"].map(|id|
                            status(seen, id).unwrap()["phase"].as_str().unwrap().to_owned());
                        break (backend, phases(original), phases(report), status(report, "build").unwrap().clone());
                    }
                    peer.version.changed().await.unwrap();
                }
            }) => result.expect("missing successor inventory"),
        };
        relay.abort();
        drop(backend);
        assert_eq!(first, ["attempting", "queued", "attempting"]);
        assert_eq!(second, ["succeeded", "failed", "attempting"],
            "first successor sample must include the storage exit and T24, commit={commit}");
        assert_eq!(build["cause"], "deadline_exceeded_before_start");
        assert_eq!(build["residue"], "none");
        assert!(build["attempt"].as_u64().is_some_and(|n| n > 0));
    });
}

#[test]
fn successor_handshake_services_exit_and_clock() {
    reconnect_cut(false);
}

#[test]
fn successor_readiness_commit_services_exit_and_clock() {
    // The existing readiness hook is process-global. Isolate it from other
    // session tests and require the child runner to execute exactly this test.
    const ISOLATED: &str = "NANOHOST_TW_READINESS_CHILD";
    if std::env::var_os(ISOLATED).is_some() {
        reconnect_cut(true);
        return;
    }
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", std::thread::current().name().unwrap()])
        .env(ISOLATED, "1")
        .output()
        .unwrap();
    let log = String::from_utf8_lossy(&output.stdout);
    assert!(output.status.success() && log.contains("1 passed"), "{log}");
}

// H-P4. The same valid Create gets two different transport failures. A lost
// response after receipt of the body must survive a later local refusal.
#[tokio::test]
async fn docker_first_forward_distinguishes_connection_failure_from_lost_result() {
    use crate::exec_core::{AttemptCancelHandle, EpochCancelToken, OwnerBudget, SystemClock};
    let dir = root("forward");
    let upstream = dir.0.join("daemon");
    let path = dir.0.join("ingress");
    let clock = Arc::new(SystemClock::new());
    let epoch = EpochCancelToken::new();
    let ingress = crate::epoch_runtime::DockerIngress::start_with_ctx(
        &path,
        &upstream,
        clock.clone(),
        epoch.clone(),
        None,
    )
    .unwrap();
    ingress.finish_startup().unwrap();
    let handle = ingress.handle();
    let client = reqwest::Client::builder()
        .unix_socket(path)
        .build()
        .unwrap();
    let mut results = Vec::new();
    for (id, name) in [(11, "nh-before"), (12, "nh-after")] {
        let cancel = AttemptCancelHandle::new();
        let ctx = ExecCtx::bind(
            crate::exec_core::AttemptId::for_test(id),
            OwnerBudget::new(30_000, None, None),
            clock.now(),
            clock.clone(),
            cancel.clone(),
            epoch.clone(),
        );
        handle.admit_with_ctx(name, &ctx).unwrap();
        let body = json!({
            "Image": DIGEST,
            "Labels":{"openshell.ai/managed-by":"openshell",
                "openshell.ai/sandbox-id":format!("native-{id}"),
                "openshell.ai/sandbox-name":name,"openshell.ai/isolation-role":"sandbox"}
        })
        .to_string();
        let submit = || {
            client
                .post(format!("http://localhost/containers/create?name=sbx-{id}"))
                .body(body.clone())
                .send()
        };
        if name == "nh-before" {
            assert!(!upstream.exists());
            let response = timeout(WATCHDOG, submit()).await.unwrap().unwrap();
            assert_eq!(response.status(), reqwest::StatusCode::BAD_GATEWAY);
        } else {
            let server = tokio::net::UnixListener::bind(&upstream).unwrap();
            let receive = async {
                let (mut socket, _) = server.accept().await.unwrap();
                let mut bytes = Vec::new();
                while !bytes.ends_with(body.as_bytes()) {
                    assert!(socket.read_buf(&mut bytes).await.unwrap() > 0);
                    assert!(bytes.len() < 8192);
                }
                // Drop a fully received request without returning a result.
            };
            let (response, ()) = timeout(WATCHDOG, async { tokio::join!(submit(), receive) })
                .await
                .expect("Docker peer never received the submitted bytes");
            assert!(!response.unwrap().status().is_success());
            cancel.cancel();
            let refused = timeout(WATCHDOG, async {
                tokio::select! {
                    response = submit() => response.unwrap(),
                    _ = server.accept() => panic!("cancelled request was forwarded"),
                }
            })
            .await
            .unwrap();
            assert!(!refused.status().is_success());
        }
        results.push(handle.close(name).unwrap());
    }
    assert_eq!(
        results,
        [Some(Default::default()), None],
        "a local refusal must release only its own reservation"
    );
}

// Drive the production provider client against a local gRPC peer. The peer
// knows only the read responses needed to reach the first write.
mod provider {
    use super::*;
    use crate::exec_core::FileStage;
    use crate::session::RawImportEntry;
    use crate::workers::TransferImportFetcher;

    use std::io::Write;
    use std::path::Path;
    use std::pin::Pin;

    #[derive(Clone, Copy, PartialEq)]
    enum Cut {
        Refused,
        ReadLost,
        WriteLost,
    }

    fn intent() -> Value {
        json!({
            "declarationId":"provider","grantId":"grant","planId":"plan","receiptId":"receipt",
            "vaultReferenceId":"reference","materialVersion":1,"providerInstanceId":"logical-provider",
            "providerType":"generic","credentialKey":"GITHUB_TOKEN","profileId":"github_mcp",
            "deploymentId":"deployment","workspaceId":"workspace",
            "accessShape":{"id":"github_mcp","credentialKey":"GITHUB_TOKEN",
                "endpoints":[{"name":"github_api","host":"api.github.com","port":443,
                    "binaries":["/usr/bin/curl"]}]},
            "policyIntent":{"additionalFilesystemGrants":[],"additionalNetworkEndpoints":[]}
        })
    }

    // Length-delimited protobuf field, with the wire tag supplied by the fixture.
    fn field(tag: u8, data: &[u8]) -> Vec<u8> {
        let mut size = data.len();
        let mut bytes = vec![tag];
        while size >= 128 {
            bytes.push((size as u8) | 128);
            size >>= 7;
        }
        bytes.push(size as u8);
        bytes.extend_from_slice(data);
        bytes
    }

    fn ready() -> Vec<u8> {
        let mut metadata = field(10, b"native-id");
        metadata.extend(field(
            18,
            EpochCoordinator::COLLECTION_FIXTURE_NAME.as_bytes(),
        ));
        for (key, value) in [
            (crate::contract::INCARNATION_LABEL, ID),
            (crate::contract::EPOCH_LABEL, PHYSICAL),
        ] {
            metadata.extend(field(
                34,
                &[field(10, key.as_bytes()), field(18, value.as_bytes())].concat(),
            ));
        }
        metadata.extend(field(58, b"default"));
        field(10, &[field(10, &metadata), field(26, &[48, 2])].concat())
    }

    fn config() -> Vec<u8> {
        let policy = crate::contract::prepare_static_binding(&intent())
            .unwrap()
            .base_policy;
        let fs = policy.filesystem.unwrap();
        let mut paths = Vec::new();
        for path in fs.read_only {
            paths.extend(field(18, path.as_bytes()));
        }
        for path in fs.read_write {
            paths.extend(field(26, path.as_bytes()));
        }
        let user = [field(10, b"sandbox"), field(18, b"sandbox")].concat();
        let policy = [
            vec![8, 1],
            field(18, &paths),
            field(26, &field(10, b"best_effort")),
            field(34, &user),
        ]
        .concat();
        [field(10, &policy), vec![48, 1]].concat()
    }

    struct Input;
    impl TransferImportFetcher for Input {
        fn fetch_import<'a>(
            &'a self,
            _ctx: &'a ExecCtx,
            _id: &'a str,
            _root: &'a Path,
        ) -> Pin<
            Box<
                dyn Future<Output = Result<(RawImportEntry, Option<Value>), &'static str>>
                    + Send
                    + 'a,
            >,
        > {
            Box::pin(async move {
                let mut stage = FileStage::create_memory(4).unwrap();
                stage.write_all(b"test").unwrap();
                Ok((
                    RawImportEntry {
                        incarnation_id: ID.into(),
                        attachment_generation: 1,
                        slot: "runtime-credential".into(),
                        relative_path: "private/input".into(),
                        entry: crate::exec_core::ImportEntry::File {
                            executable: false,
                            file: stage.complete(None).unwrap(),
                        },
                    },
                    Some(intent()),
                ))
            })
        }
    }

    async fn probe(cut: Cut) {
        if run_in_child() {
            return;
        }
        points::clear_material_unit_observations();
        let dir = root(match cut {
            Cut::Refused => "policy",
            Cut::ReadLost => "read",
            Cut::WriteLost => "write",
        });
        let (mut host, _) = EpochCoordinator::collection_fixture(&dir.0);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (tx, mut calls) = mpsc::unbounded_channel();
        let gateway = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut server = h2::server::handshake(socket).await.unwrap();
            while let Some(Ok((request, mut reply))) = server.accept().await {
                let method = request.uri().path().rsplit('/').next().unwrap().to_string();
                tx.send(method.clone()).unwrap();
                let headers = http::Response::builder().header("content-type", "application/grpc");
                let payload = match method.as_str() {
                    "GetSandbox" => ready(),
                    "Health" => [
                        vec![8, 1],
                        field(18, crate::contract::version().unwrap().as_bytes()),
                    ]
                    .concat(),
                    "GetSandboxConfig" if cut == Cut::Refused => Vec::new(),
                    "GetSandboxConfig" if cut == Cut::WriteLost => config(),
                    "ListSandboxProviders" => Vec::new(),
                    _ => {
                        reply
                            .send_response(
                                headers.header("grpc-status", "14").body(()).unwrap(),
                                true,
                            )
                            .unwrap();
                        continue;
                    }
                };
                let mut frame = vec![0];
                frame.extend((payload.len() as u32).to_be_bytes());
                frame.extend(payload);
                let mut stream = reply
                    .send_response(headers.body(()).unwrap(), false)
                    .unwrap();
                stream.send_data(bytes::Bytes::from(frame), false).unwrap();
                let mut trailers = http::HeaderMap::new();
                trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
                stream.send_trailers(trailers).unwrap();
            }
        });
        let channel = tonic::transport::Endpoint::from_shared(format!("http://{address}"))
            .unwrap()
            .connect()
            .await
            .unwrap();
        host.fixture_gateway(openshell_sdk::OpenShellClient::from_parts(
            channel,
            openshell_sdk::EdgeAuthInterceptor::noop(),
        ));
        let mut s = fixtures::open_session(&dir.0, &dir.0.join("receipts"), &host);
        fixtures::resident(&mut s, "native-id".into());

        let deps = crate::workers::TransferImportWorkerDeps {
            sandbox_client: Arc::new(crate::workers::OpenShellTransferClient {
                client: s.worker_env.client.clone(),
                physical_epoch: host.physical_epoch().into(),
                docker_socket: s.worker_env.docker_socket.clone(),
            }),
            fetcher: Some(Arc::new(Input)),
            provider_publisher: Some(Arc::new(s.owner_bridge.clone())),

            file_staging_root: s.worker_env.file_staging_root.clone(),
            vault: crate::epoch_runtime::StandingResourceVault::new(),
        };
        let request = object(
            &"8".repeat(64),
            HostObjectKind::Transfer,
            json!({
                "operation":"import","incarnationId":ID,"sandboxId":ID,"attachmentGeneration":1,
                "slot":"runtime-credential","relativePath":"private/input","entryKind":"file",
                "executable":false,"byteLength":4,"credentialSlot":true,"hasProviderBinding":true
            }),
        );
        let (grant, loans) = fixtures::admit(&mut s, request);
        registered(
            s.attempt_runtime
                .spawn(grant, loans, move |g, l, h| async move {
                    crate::workers::run_transfer_import_attempt(deps, g, l, h).await
                }),
        );
        let mut peak_material = 0;
        let exit = timeout(WATCHDOG, async {
            loop {
                tokio::select! {
                    biased;
                    Some(msg) = s.owner_rx.recv() => {
                        let _ = s.handle_owner_msg(msg, None, None);
                        peak_material = peak_material.max(s.control.provider_material_count(ID));
                    }
                    result = s.attempt_done_rx.recv() => break result.unwrap(),
                }
            }
        })
        .await
        .expect("provider never exited");
        let success = matches!(exit.outcome(), ExecutorOutcome::Succeeded { .. });
        let _ = s.handle_attempt_exit(exit, None, None);
        let mut observed = Vec::new();
        while let Ok(call) = calls.try_recv() {
            observed.push(call);
        }
        gateway.abort();
        let write = cut == Cut::WriteLost;
        let last = if write {
            "ImportProviderProfiles"
        } else {
            "GetSandboxConfig"
        };
        assert_eq!(
            observed.last().map(String::as_str),
            Some(last),
            "wrong fault cut: {observed:?}"
        );
        assert_eq!(
            observed
                .iter()
                .filter(|m| m.as_str() == "ImportProviderProfiles")
                .count(),
            usize::from(write)
        );
        let units = points::observe_material_units();
        assert!(
            !units.is_empty() && units.iter().all(|u| u.scrubbed),
            "{units:?}"
        );
        assert_eq!(
            (
                success,
                peak_material,
                s.control.provider_material_count(ID),
                s.control.is_epoch_healthy()
            ),
            (false, 0, 0, !write),
            "only an unproved write invalidates the Epoch; no failed delivery may publish"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn policy_refusal_wipes_and_preserves_epoch() {
        probe(Cut::Refused).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn observation_failure_wipes_and_preserves_epoch() {
        probe(Cut::ReadLost).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn unproved_write_wipes_and_closes_epoch() {
        probe(Cut::WriteLost).await;
    }
}

#[path = "host_writer_port_tests.rs"]
mod writer_ports;

#[tokio::test]
async fn staged_temp_dir_cleaned_off_loop_via_attempt_runtime_before_attempt_exited() {
    use crate::contract::HostObjectKind;
    use crate::exec_core::ExecutorOutcome;
    use crate::exec_core::{
        AttemptCancelHandle, Clock, EpochCancelToken, ExecCtx, ManualClock, OwnerBudget,
    };
    use crate::exec_core::{AttemptGrant, AttemptOp, AttemptResidue};
    use crate::exec_core::{AttemptId, AttemptKey};
    use crate::exec_core::{AttemptRuntime, AttemptWorkResult, LaneConfig, SpawnOutcome};

    let root =
        std::env::temp_dir().join(format!("nanohost-staging-offloop-{}", std::process::id()));
    let (runtime, mut done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
    let clock = Arc::new(ManualClock::new(0));
    let budget = OwnerBudget::new(5_000, None, None);
    let admitted_at = clock.now();
    let deadline_at = budget.deadline_from(admitted_at);
    let attempt_id = AttemptId::for_test(41);
    let grant = AttemptGrant::for_unit_test(
        AttemptKey::new("stage-cleanup-obj", attempt_id),
        HostObjectKind::Transfer,
        AttemptOp::StartObject,
        serde_json::json!({}),
        budget,
        admitted_at,
        deadline_at,
        ExecCtx::bind_deadline(
            attempt_id,
            deadline_at,
            clock,
            AttemptCancelHandle::new(),
            EpochCancelToken::new(),
        ),
        None,
    );

    let root_clone = root.clone();
    let (obs_tx, obs_rx) = tokio::sync::oneshot::channel();
    let outcome = runtime.spawn(
        grant,
        crate::exec_core::test_points::empty_loans_for_test(),
        move |_grant, _loans, handle| async move {
            let stage = StagedTempDir::create(&root_clone, "offloop").expect("create staged dir");
            let stage_path = stage.path().to_path_buf();
            stage
                .stage_file("artifact.bin", b"non-secret-data")
                .expect("stage file");
            let observer = stage.cleanup_observer();
            let ticket = handle.cleanup(stage).expect("schedule off-loop cleanup");
            let _ = obs_tx.send((observer, stage_path));
            drop(ticket);
            AttemptWorkResult::simple(
                ExecutorOutcome::Succeeded {
                    result: serde_json::json!({}),
                },
                AttemptResidue::None,
            )
        },
    );
    assert!(matches!(outcome, SpawnOutcome::Registered { .. }));

    let (observer, stage_path) = obs_rx.await.expect("receive stage observer");
    let notice = done_rx
        .recv()
        .await
        .expect("AttemptExited emitted after cleanup");
    assert_eq!(notice.key().attempt_id.as_u64(), 41);
    assert!(
        observer.is_cleaned(),
        "off-loop StagedTempDir cleanup must finish before AttemptExited"
    );
    assert!(
        !stage_path.exists(),
        "staged temp dir must be removed before AttemptExited"
    );
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn exit_guard_waits_for_all_attempt_children_but_not_adopted_standing_services() {
    let dir = root("reader-join");
    let (host, _) = EpochCoordinator::collection_fixture(&dir.0);
    let mut session = fixtures::open_session(&dir.0, &dir.0.join("receipts"), &host);
    let (grant, loans) = fixtures::admit(&mut session, release::sandbox(ID, HostObjectWant::Run));
    let key = grant.key.clone();
    let (entered, started) = tokio::sync::oneshot::channel();
    let (release, held) = std::sync::mpsc::channel();
    let (leaving, left) = tokio::sync::oneshot::channel();
    let result = session
        .attempt_runtime
        .spawn(grant, loans, move |_, _, handle| async move {
            handle
                .adopt_standing(StandingServiceRecord {
                    kind: StandingServiceKind::Bridge,
                    incarnation_id: ID.to_owned(),
                    service_id: "bridge-1".to_owned(),
                })
                .unwrap();
            let (ready, wait) = tokio::sync::oneshot::channel();
            let reader = tokio::spawn(async move {
                handle
                    .run_blocking("stream-reader", move || {
                        ready.send(()).unwrap();
                        held.recv_timeout(WATCHDOG).unwrap();
                    })
                    .await
            });
            wait.await.unwrap();
            entered.send(reader).unwrap();
            leaving.send(()).unwrap();
            AttemptWorkResult::simple(success(), AttemptResidue::None)
        });
    assert!(matches!(result, SpawnOutcome::Registered { .. }));
    let reader = timeout(WATCHDOG, started).await.unwrap().unwrap();
    left.await.unwrap();
    tokio::task::yield_now().await;
    assert!(session.attempt_done_rx.try_recv().is_err());
    release.send(()).unwrap();
    reader.await.unwrap().unwrap();
    let notice = timeout(WATCHDOG, fixtures::next_exit(&mut session))
        .await
        .unwrap();
    assert_eq!(notice.key(), &key);
    assert_eq!(session.attempt_runtime.active_attempt_count(), 0);
}

#[tokio::test]
async fn l4b_transfer_import_static_provider_honors_d7_revocation_and_wipes_secret() {
    if !run_in_child() {
        crate::boundary_tests::host_u3_cases_b_tests::queued_publication(false).await;
    }
}
