//! Host re-cut, half A. Exercise the production owner, runtime, and receipt store.
use crate::SessionControlLoop;
use crate::boundary_tests::create_receipt_witness_tests::{
    admit, collection_facts, desired, open_session, resident,
};
use crate::boundary_tests::release_recut_tests::{sandbox, transfer};
use crate::boundary_tests::session_test_peer::FixtureRoot;
use crate::contract::{
    DEADLINE_SANDBOX_RELEASE_MS, FailureResidue, HostDesiredSet,
    HostObjectWant::{Absent, Run},
    HostSessionRef, OBJECT_SCHEMA_VERSION, canonical_json_string,
};
use crate::epoch_runtime::EpochCoordinator;
use crate::exec_core::Clock;
use crate::exec_core::ExecutorOutcome;
use crate::exec_core::ReceiptStore;
use crate::exec_core::{
    AttemptGrant, AttemptOp, AttemptResidue, AttemptReturns, ControlAction, ControlEvent,
    PublicationDecision, PublicationProposal,
};
use crate::exec_core::{AttemptWorkResult, SpawnOutcome};
use crate::exec_core::{
    GuardedMutation, GuardedReceiptSettlement, IssueResult, ReadbackEvidence, ReceiptKey,
    ValidateDecision,
};
use crate::exec_core::{SecretBuf, StagedTempDir};
use serde_json::json;
use std::time::Duration;

const ID: &str = EpochCoordinator::COLLECTION_FIXTURE_ID;
const EPOCH: &str = "hepoch_019af584-0000-7abc-8123-456789abcdef";

fn setup(tag: &str) -> (FixtureRoot, EpochCoordinator, SessionControlLoop) {
    let path = std::env::temp_dir().join(format!("host-a-{}-{tag}", std::process::id()));
    std::fs::create_dir(&path).unwrap();
    let root = FixtureRoot(path);
    let (mut host, _) = EpochCoordinator::collection_fixture(&root.0);
    host.fixture_invalidation_reports(&root.0);
    let session = open_session(&root.0, &root.0.join("receipts"), &host);
    (root, host, session)
}

fn withdraw(session: &mut SessionControlLoop) -> Vec<ControlAction> {
    let now = session.clock.now();
    desired(session, sandbox(ID, Absent), now)
}

fn failed_create(
    session: &mut SessionControlLoop,
    grant: AttemptGrant,
    returns: AttemptReturns,
) -> Vec<ControlAction> {
    session.control.step(
        crate::exec_core::ControlEvent::AttemptExited(
            crate::exec_core::AttemptExitNotice::for_unit_test(
                grant.key,
                ExecutorOutcome::Failed {
                    cause: "cancelled_after_create".into(),
                    residue: FailureResidue::Present,
                    detail: None,
                },
                returns,
                AttemptResidue::Present,
                None,
            ),
        ),
        session.clock.now(),
    )
}

fn stop(actions: Vec<ControlAction>) -> Option<AttemptGrant> {
    actions.into_iter().find_map(|action| match action {
        ControlAction::SpawnAttempt { grant, .. } if grant.op == AttemptOp::StopObject => {
            Some(grant)
        }
        _ => None,
    })
}

// D7, D8. A rejected snapshot cannot withdraw a current grant or wipe its input.
#[tokio::test]
async fn stale_connection_cannot_withdraw_current_attempt() {
    let (_root, _host, mut s) = setup("connection");
    s.control.step(
        ControlEvent::SessionConnected {
            physical_epoch: EPOCH.into(),
            connection_generation: 2,
            receipt_store_id: s.shared_receipts.instance_id().unwrap(),
        },
        s.clock.now(),
    );
    let send = |s: &mut SessionControlLoop, generation, revision, want| {
        let desired = HostDesiredSet {
            schema_version: OBJECT_SCHEMA_VERSION,
            session: HostSessionRef {
                physical_epoch: EPOCH.into(),
                connection_generation: generation,
            },
            revision,
            objects: vec![sandbox(ID, want)],
        };
        let canonical_bytes = canonical_json_string(&json!(desired));
        s.control.step(
            ControlEvent::DesiredReceived {
                desired,
                canonical_bytes,
                core_remaining_ms: Default::default(),
            },
            s.clock.now(),
        )
    };
    let grant = send(&mut s, 2, 1, Run)
        .into_iter()
        .find_map(|a| match a {
            ControlAction::SpawnAttempt { grant, .. } => Some(grant),
            _ => None,
        })
        .unwrap();
    let buf = SecretBuf::new_scoped(vec![1], grant.material_scope.clone());
    let observer = buf.wipe_observer();
    let view = buf.revocable_view();
    send(&mut s, 1, 2, Absent);
    assert_eq!(
        s.control
            .snapshot_inventory(s.clock.now_ms())
            .unwrap()
            .applied_revision,
        1
    );
    let gate = s.control.check_publication_gate(&grant.key, s.clock.now());
    assert!(
        gate.is_ok() && !view.is_revoked() && !observer.is_wiped(),
        "stale withdrawal changed the current attempt: gate={gate:?}, wiped={}",
        observer.is_wiped()
    );
}

// D4, D7. The correct attempt ID does not make another storage generation its target.
#[tokio::test]
async fn refuse_wrong_attachment_generation() {
    let (_root, _host, mut s) = setup("generation");
    let (grant, _) = admit(&mut s, sandbox(ID, Run));
    let mut facts = collection_facts("native-a".into());
    assert_eq!(
        grant.spec["storage"]["attachmentGeneration"],
        facts.storage.attachment_generation
    );
    facts.storage.attachment_generation += 1;
    let decision = s.control.publish(
        grant.key,
        PublicationProposal::NewSandboxFacts {
            sandbox_id: ID.into(),
            facts,
            carrier: None,
        },
        s.clock.now(),
    );
    assert!(
        matches!(decision, PublicationDecision::Revoked(_))
            && s.control.sandbox_facts(ID).is_none(),
        "owner accepted facts for a different attachment generation: {decision:?}"
    );
}

// D7, O2. Withdrawal beats the first facts publication after Gateway Create.
#[tokio::test]
async fn late_native_id_reaches_stop_without_prior_facts() {
    let (_root, _host, mut s) = setup("late");
    let (grant, _) = admit(&mut s, sandbox(ID, Run));
    assert!(stop(withdraw(&mut s)).is_none());
    assert!(matches!(
        s.control.publish(
            grant.key.clone(),
            PublicationProposal::NewSandboxFacts {
                sandbox_id: ID.into(),
                facts: collection_facts("native-a".into()),
                carrier: None,
            },
            s.clock.now()
        ),
        PublicationDecision::Revoked(_)
    ));
    let decision = s.control.publish(
        grant.key.clone(),
        PublicationProposal::LatePhysicalEvidence {
            sandbox_id: ID.into(),
            native_id: Some("native-a".into()),
            cleanup_facts: None,
            release_proof: None,
        },
        s.clock.now(),
    );
    let next = failed_create(
        &mut s,
        grant,
        AttemptReturns {
            sandbox_id: Some(ID.into()),
            late_native_id: Some("native-a".into()),
            ..Default::default()
        },
    );
    let release = stop(next).expect("T19 must schedule Stop");
    assert_eq!(
        release
            .sandbox_facts
            .as_ref()
            .and_then(|f| f.native_id.as_deref()),
        Some("native-a"),
        "lost late evidence after {decision:?}"
    );
}

// Delta D5, T19. The release bound includes the wait for the cancelled Create.
#[tokio::test(start_paused = true)]
async fn late_create_exit_cannot_restart_stop_budget() {
    let (_root, _host, mut s) = setup("release");
    let (grant, _) = admit(&mut s, sandbox(ID, Run));
    assert!(stop(withdraw(&mut s)).is_none());
    assert!(grant.ctx.check().is_err());
    tokio::time::advance(Duration::from_millis(DEADLINE_SANDBOX_RELEASE_MS + 1)).await;
    s.control.step(ControlEvent::Tick, s.clock.now());
    let actions = failed_create(&mut s, grant, AttemptReturns::default());
    assert!(
        stop(actions).is_none(),
        "T19 dispatched a Stop after the withdrawal deadline"
    );
}

// O3, T22. An occupied sandbox-io claim leaves Stop queued with no worker to join.
#[tokio::test(start_paused = true)]
async fn expired_queued_stop_escalates_beyond_exchange() {
    let (_root, host, mut s) = setup("escalate");
    resident(&mut s, "native-a".into());
    let (_busy, _) = admit(&mut s, transfer("transfer", ID));
    assert!(stop(withdraw(&mut s)).is_none());
    tokio::time::advance(Duration::from_millis(DEADLINE_SANDBOX_RELEASE_MS + 1)).await;
    let first = s.handle_tick(None, None);
    tokio::time::advance(Duration::from_secs(300)).await;
    let second = s.handle_tick(None, None);
    tokio::task::yield_now().await;
    assert!(
        first.is_err()
            || second.is_err()
            || !s.control.is_epoch_healthy()
            || host.member_failure_signal().is_failed(),
        "queued Stop has no worker; two ticks only asked for exchange and left the Epoch live"
    );
}

// D3. Running arrives through the production owner channel before the worker returns.
#[tokio::test]
async fn running_does_not_release_claims_before_attempt_exit() {
    let (_root, _host, mut s) = setup("join");
    let (grant, loans) = admit(&mut s, sandbox(ID, Run));
    let owner = s.owner_bridge.clone();
    let (release, hold) = tokio::sync::oneshot::channel();
    let running = json!({"state":"created"});
    let spawn = s
        .attempt_runtime
        .spawn(grant, loans, move |g, _, _| async move {
            let proposal = PublicationProposal::NewSandboxFacts {
                sandbox_id: ID.into(),
                facts: collection_facts("native-a".into()),
                carrier: None,
            };
            assert_eq!(
                owner.publish(g.key.clone(), proposal, &g.ctx).await,
                PublicationDecision::Accepted
            );
            let decision = owner
                .publish(
                    g.key,
                    PublicationProposal::TransitionRunning {
                        facts: running.clone(),
                    },
                    &g.ctx,
                )
                .await;
            assert_eq!(decision, PublicationDecision::Accepted);
            let _ = hold.await;
            AttemptWorkResult::simple(
                ExecutorOutcome::Succeeded { result: running },
                AttemptResidue::None,
            )
        });
    assert!(matches!(spawn, SpawnOutcome::Registered { .. }));
    for _ in 0..2 {
        let message = s.owner_rx.recv().await.unwrap();
        assert!(s.handle_owner_msg(message, None, None).is_ok());
    }
    assert_eq!(s.attempt_runtime.active_attempt_count(), 1);
    let now = s.clock.now();
    let actions = desired(&mut s, transfer("after-running", ID), now);
    let early = actions
        .iter()
        .any(|a| matches!(a, ControlAction::SpawnAttempt { .. }));
    release.send(()).unwrap();
    let exit = s.attempt_done_rx.recv().await.unwrap();
    let after = s.control.step(
        crate::exec_core::ControlEvent::AttemptExited(exit),
        s.clock.now(),
    );
    assert!(
        !early,
        "sandbox-io was reassigned while Create was still registered"
    );
    assert!(
        after
            .iter()
            .any(|a| matches!(a, ControlAction::SpawnAttempt { grant, .. }
        if grant.key.object_id == "after-running")),
        "join must release the waiting transfer"
    );
}

// D6. Pause the real writer until after withdrawal, before the first write.
#[tokio::test]
async fn cancellation_waiting_for_store_writes_no_create_receipt() {
    let (root, _host, mut s) = setup("admission");
    let (grant, _) = admit(&mut s, sandbox(ID, Run));
    let store = crate::exec_core::SharedReceiptStore::try_new(
        ReceiptStore::open(
            &root.0.join("admission"),
            &root.0.join("unused"),
            &root.0.join("marker"),
            &crate::exec_core::CredentialSelectionContext {
                identity_id: "identity".into(),
                deployment_id: "deployment".into(),
            },
            EPOCH,
        )
        .unwrap(),
    )
    .unwrap();
    let key = ReceiptKey::Create {
        request_id: "ab".repeat(32),
        attempt_id: "collection-fixture".into(),
        sandbox_id: ID.into(),
        incarnation_id: ID.into(),
        storage_ref: "storage-one".into(),
        attachment_generation: 1,
    };
    if crate::boundary_tests::host_u3_cases_a_tests::run_in_child() {
        return;
    }
    let (_guard, pause) = crate::exec_core::test_points::arm_writer_before_admission();
    let writer = store.clone();
    let request = key.clone();
    let ctx = grant.ctx.clone();
    let worker = tokio::spawn(async move {
        GuardedMutation::guarded_with_receipt::<(), (), _, _, _, _>(
            &ctx,
            &writer,
            request,
            |_| async { ValidateDecision::Proceed(()) },
            |_, _| async { panic!("cancelled Create reached dispatch") },
        )
        .await
    });
    tokio::time::timeout(Duration::from_secs(3), pause.wait_arrived())
        .await
        .unwrap();
    withdraw(&mut s);
    assert!(grant.ctx.check().is_err());
    pause.release();
    let _ = worker.await.unwrap();
    assert_eq!(
        GuardedMutation::readback(&store, &key).unwrap(),
        ReadbackEvidence::Absent,
        "cancellation preceded store admission, yet the store recorded Create"
    );
}

// D8. Make the staging parent temporarily unavailable. remove_dir_all returns ENOTDIR.
#[tokio::test]
async fn cleanup_error_cannot_report_clean_success() {
    let (root, _host, mut s) = setup("cleanup");
    let (grant, loans) = admit(&mut s, transfer("cleanup", ID));
    let parent = root.0.join("stage");
    let stage = StagedTempDir::create(&parent, "transfer").unwrap();
    stage.stage_file("payload", b"fixture").unwrap();
    let observer = stage.cleanup_observer();
    let moved = root.0.join("held");
    std::fs::rename(&parent, &moved).unwrap();
    std::fs::write(&parent, b"busy").unwrap();
    let spawn = s
        .attempt_runtime
        .spawn(grant, loans, move |_, _, handle| async move {
            drop(handle.cleanup(stage).expect("registered cleanup"));
            AttemptWorkResult::simple(
                ExecutorOutcome::Succeeded { result: json!({}) },
                AttemptResidue::None,
            )
        });
    assert!(matches!(spawn, SpawnOutcome::Registered { .. }));
    let result = tokio::time::timeout(Duration::from_millis(500), s.attempt_done_rx.recv()).await;
    let still_present = std::fs::read_dir(&moved).unwrap().next().is_some();
    std::fs::remove_file(&parent).unwrap();
    std::fs::rename(&moved, &parent).unwrap();
    if let Ok(Some(exit)) = result {
        assert!(
            !still_present
                || observer.is_cleaned()
                || !matches!(exit.outcome(), ExecutorOutcome::Succeeded { .. }),
            "AttemptExited reported success with staging still present and cleanup unproved"
        );
    }
}

fn settled_stop(s: &mut SessionControlLoop, generation: u64) -> Vec<ControlAction> {
    resident(s, "native-a".into());
    let actions = withdraw(s);
    assert!(actions.iter().any(|a| matches!(a, ControlAction::SpawnAttempt { grant, .. }
        if grant.op == AttemptOp::StopObject && grant.spec["storage"]["attachmentGeneration"] == 1)));
    // Settle after the grant so the worker reads the proof. A preseeded
    // proof is handled by the control loop without a Stop attempt.
    let key = ReceiptKey::Stop {
        delete_request_id: "12".repeat(32),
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
                attachment_generation: generation,
                outcome_digest: format!("sha256:{}", "c".repeat(64)),
            },
        )
        .unwrap();
    actions
}

// D4, T20. A real settled record for generation 2 cannot release generation 1.
#[tokio::test]
async fn wrong_stop_target_keeps_standing_claims() {
    let (_root, _host, mut s) = setup("proof");
    let actions = settled_stop(&mut s, 2);
    assert!(s.apply_control_actions(actions, None, None).is_ok());
    let notice = tokio::time::timeout(Duration::from_secs(3), s.attempt_done_rx.recv())
        .await
        .expect("Stop replay")
        .unwrap();
    let _ = s.handle_attempt_exit(notice, None, None);
    let inventory = s.control.snapshot_inventory(s.clock.now_ms()).unwrap();
    let snapshot = json!(inventory);
    assert_ne!(
        snapshot["objects"][0]["phase"], "absent",
        "T20 credited a different storage generation: {}",
        snapshot["objects"][0]
    );
}

// Readback must be independent of the Tokio blocking pool used by attempts.
#[test]
fn stop_replay_progresses_while_attempt_pool_is_busy() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap();
    rt.block_on(async {
        let (_root, _host, mut s) = setup("readback");
        let actions = settled_stop(&mut s, 1);
        let (started, busy) = tokio::sync::oneshot::channel();
        let (release, hold) = std::sync::mpsc::channel();
        let blocker = tokio::task::spawn_blocking(move || {
            started.send(()).unwrap();
            let _ = hold.recv_timeout(Duration::from_secs(5));
        });
        busy.await.unwrap();
        assert!(s.apply_control_actions(actions, None, None).is_ok());
        let result =
            tokio::time::timeout(Duration::from_millis(500), s.attempt_done_rx.recv()).await;
        release.send(()).unwrap();
        blocker.await.unwrap();
        let early = result.is_ok();
        let notice = match result {
            Ok(Some(notice)) => notice,
            _ => tokio::time::timeout(Duration::from_secs(3), s.attempt_done_rx.recv())
                .await
                .expect("Stop after pool release")
                .unwrap(),
        };
        assert!(
            matches!(notice.outcome(), ExecutorOutcome::Absent { .. }),
            "expected settled Stop"
        );
        assert!(
            early,
            "durable Stop proof was only read after the attempt pool was released"
        );
    });
}

// D5, D6. The member monitor can finish the physical fence before the session loop runs again.
#[tokio::test]
async fn stale_epoch_cannot_admit_after_monitor_fence() {
    let (_root, mut host, mut s) = setup("fence");
    let (grant, _) = admit(&mut s, sandbox(ID, Run));
    let key = ReceiptKey::Create {
        request_id: "ab".repeat(32),
        attempt_id: "collection-fixture".into(),
        sandbox_id: ID.into(),
        incarnation_id: ID.into(),
        storage_ref: "storage-one".into(),
        attachment_generation: 1,
    };
    host.invalidate_terminal_session();
    assert!(host.member_failure_signal().is_failed());
    let _ = GuardedMutation::guarded_with_receipt(
        &grant.ctx,
        &s.shared_receipts,
        key.clone(),
        |_| async { ValidateDecision::Proceed(()) },
        |_, _| async {
            IssueResult::<()>::Uncertain {
                what: "issue reached".into(),
                inspection: "required".into(),
            }
        },
    )
    .await;
    assert_eq!(
        GuardedMutation::readback(&s.shared_receipts, &key).unwrap(),
        ReadbackEvidence::Absent,
        "a worker admitted Create after the physical Epoch was fenced"
    );
}

// D1, D6, O1. Measure owner service while an async attempt waits to enter the store.
#[tokio::test]
async fn receipt_wait_does_not_stall_owner_timing() {
    let (root, _host, mut s) = setup("timing");
    let (grant, loans) = admit(&mut s, sandbox(ID, Run));
    let store = std::sync::Arc::new(
        crate::exec_core::SharedReceiptStore::try_new(
            ReceiptStore::open(
                &root.0.join("delayed"),
                &root.0.join("unused"),
                &root.0.join("marker"),
                &crate::exec_core::CredentialSelectionContext {
                    identity_id: "identity".into(),
                    deployment_id: "deployment".into(),
                },
                EPOCH,
            )
            .unwrap(),
        )
        .unwrap(),
    );
    let key = ReceiptKey::Create {
        request_id: "ab".repeat(32),
        attempt_id: "collection-fixture".into(),
        sandbox_id: ID.into(),
        incarnation_id: ID.into(),
        storage_ref: "storage-one".into(),
        attachment_generation: 1,
    };
    if crate::boundary_tests::host_u3_cases_a_tests::run_in_child() {
        return;
    }
    let (_guard, pause) = crate::exec_core::test_points::arm_writer_before_admission();
    let (request, pending) = tokio::sync::oneshot::channel();
    let spawn = s
        .attempt_runtime
        .spawn(grant, loans, move |g, _, _| async move {
            let _ = GuardedMutation::guarded_with_receipt(
                &g.ctx,
                store.as_ref(),
                key,
                |_| async move {
                    request.send(std::time::Instant::now()).unwrap();
                    ValidateDecision::Proceed(())
                },
                |_, _| async {
                    IssueResult::<()>::Uncertain {
                        what: "readback".into(),
                        inspection: "required".into(),
                    }
                },
            )
            .await;
            AttemptWorkResult::simple(
                ExecutorOutcome::Unknown {
                    what: "readback".into(),
                    inspection: "required".into(),
                    detail: None,
                },
                AttemptResidue::Unknown,
            )
        });
    assert!(matches!(spawn, SpawnOutcome::Registered { .. }));
    let sent = pending.await.unwrap();
    tokio::time::timeout(Duration::from_secs(3), pause.wait_arrived())
        .await
        .unwrap();
    assert!(s.handle_tick(None, None).is_ok());
    let elapsed = sent.elapsed();
    pause.release();
    s.attempt_done_rx.recv().await.unwrap();
    assert!(
        elapsed <= Duration::from_millis(20),
        "store wait blocked the owner for {elapsed:?}"
    );
}

// D10. Run the shipping check against a worker with a direct write and a private timer.
#[test]
fn strict_check_rejects_direct_receipt_write_and_worker_timeout() {
    let path = std::env::temp_dir().join(format!("host-a-check-{}", std::process::id()));
    std::fs::create_dir(&path).unwrap();
    let root = FixtureRoot(path);
    let src = root.0.join("apps/nanohost/src");
    std::fs::create_dir_all(&src).unwrap();
    std::fs::write(
        src.join("sandbox_worker.rs"),
        r#"
fn admit(store: &SharedReceiptStore, key: &ReceiptKey) {
    let _ = store.write_admitted(key);
    let _ = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build();
}
"#,
    )
    .unwrap();
    let output = std::process::Command::new("node")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../scripts/check-host-exec.mjs"
        ))
        .args(["--strict", "--json", "--root"])
        .arg(&root.0)
        .output()
        .unwrap();
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let counts = &report["byRule"];
    assert!(
        !output.status.success()
            && counts["SC4"].as_u64().unwrap_or(0) > 0
            && counts["SC3"].as_u64().unwrap_or(0) > 0,
        "strict check missed real receipt/timer calls: {counts}"
    );
}

// O1, D11. The private S0 mount namespace must have an empty disposable Volume root.
// Only the external Docker HTTP peer is scripted. Use real mounts, ledger, receipts and census.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "needs mount-namespace runner: physical lab"]
async fn reconnect_reports_the_live_writer_and_mount() {
    use crate::contract::PERSISTENT_VOLUME_ROOT;
    use crate::durable_store::tests::stored_association;
    use crate::epoch_runtime::StorageMount;
    use std::path::Path;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let volumes = Path::new(PERSISTENT_VOLUME_ROOT);
    assert!(
        crate::epoch_runtime::mount_present(volumes).unwrap(),
        "provide a private empty mount"
    );
    assert!(std::fs::read_dir(volumes).unwrap().next().is_none());
    let (root, mut host, initial) = setup("readiness");
    drop(initial);
    let sock = root.0.join("docker.sock");
    let listener = tokio::net::UnixListener::bind(&sock).unwrap();
    let gate =
        crate::epoch_runtime::DockerIngress::start(&root.0.join("gate.sock"), &sock).unwrap();
    gate.finish_startup().unwrap();
    let sources = host.fixture_s0_docker(&sock, gate, &root.0.join("cgroup"), None);
    let state = crate::observe::InspectionState::new(EPOCH.into(), 1).unwrap();
    host.fixture_attach_inspection_state(state.clone());
    let mut s = open_session(&root.0, &root.0.join("mounted-receipts"), &host);
    let name = EpochCoordinator::COLLECTION_FIXTURE_NAME;
    let (association, volume) =
        stored_association(&s.worker_env.persistent_volumes, "storage-one", name, 1);
    let projection = s.sandbox_deps.source_projection.as_ref().unwrap().clone();
    let home = projection
        .prepare(
            name,
            &[StorageMount {
                source: volume,
                target: "/workspace".into(),
                credential: None,
            }],
        )
        .unwrap();
    let key = ReceiptKey::Create {
        request_id: "ab".repeat(32),
        attempt_id: "collection-fixture".into(),
        sandbox_id: ID.into(),
        incarnation_id: ID.into(),
        storage_ref: "storage-one".into(),
        attachment_generation: 1,
    };
    s.shared_receipts.seed_admitted_for_test(&key).unwrap();
    s.shared_receipts
        .seed_settled_for_test(
            &key,
            GuardedReceiptSettlement::CreateCreated {
                outcome_digest: format!("sha256:{}", "c".repeat(64)),
            },
        )
        .unwrap();
    resident(&mut s, "native-a".into());
    s.control.set_sandbox_create_request(ID, "ab".repeat(32));
    let labels = json!({
        "openshell.ai/managed-by": "openshell",
        "openshell.ai/sandbox-namespace": crate::contract::GATEWAY_WORKSPACE,
        "openshell.ai/isolation-role": "sandbox",
        "openshell.ai/sandbox-name": name, "openshell.ai/sandbox-id": "native-a",
    });
    let id = "a".repeat(64);
    let peer = tokio::spawn(async move {
        for body in [
            json!([{"Id": id, "Labels": labels}]),
            json!({"Id": id, "Config": {"Labels": labels}, "State": {"Status":"running", "Pid": 1},
                "Mounts":[{"Source":home.join("0"), "Destination":"/workspace","Type":"bind","RW":true}]}),
        ] {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(stream.read_u8().await.unwrap());
            }
            let text = body.to_string();
            stream
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
                        text.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
        }
    });
    let input = host
        .prepare_readiness_check_with_control(&s.control, &s.sandbox_deps.vault)
        .unwrap()
        .unwrap();
    let result =
        EpochCoordinator::execute_readiness_check_shared(input, s.shared_receipts.clone()).await;
    projection.withdraw(name).unwrap();
    crate::epoch_runtime::unmount(&sources).unwrap();
    std::fs::remove_dir_all(association).unwrap();
    peer.await.unwrap();
    host.commit_readiness_check(result.unwrap())
        .expect("live Sandbox must survive reconnect");
    let inventory = state.readiness_inventory().unwrap();
    assert_eq!(inventory.live_sandboxes, [ID]);
    assert_eq!(inventory.live_mounts, ["storage-one"]);
}

// D3. The command leader can exit before the last member of its owned process group.
#[tokio::test]
async fn image_probe_descendant_cannot_act_after_attempt_exit() {
    use std::os::unix::fs::PermissionsExt;
    let (root, mut host, mut s) = setup("descendant");
    let program = root.0.join("probe");
    std::fs::write(
        &program,
        r#"#!/bin/sh
cd "$(dirname "$0")" || exit 1
(
    n=0
    while [ "$n" -lt 80 ]; do
        if [ -f exited ]; then echo late > effect; exit 0; fi
        sleep 0.01
        n=$((n+1))
    done
) </dev/null >/dev/null 2>&1 &
echo started > leader
exit 0
"#,
    )
    .unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
    host.fixture_image_probe(program);
    let backend = host.image_backend_handle();
    let digest = format!("sha256:{}", "a".repeat(64));
    let object = crate::contract::HostDesiredObject {
        id: "probe".into(),
        kind: crate::contract::HostObjectKind::Image,
        want: Run,
        spec: json!({"operation":"inspect", "imageDigest":digest}),
    };
    let (grant, loans) = admit(&mut s, object);
    let spawn = s
        .attempt_runtime
        .spawn(grant, loans, move |g, _, handle| async move {
            let _ = handle
                .run_blocking("probe", move || {
                    backend.contains_digest_with_ctx(&digest, &g.ctx)
                })
                .await
                .unwrap();
            AttemptWorkResult::simple(
                ExecutorOutcome::Succeeded { result: json!({}) },
                AttemptResidue::None,
            )
        });
    assert!(matches!(spawn, SpawnOutcome::Registered { .. }));
    tokio::time::timeout(Duration::from_secs(5), s.attempt_done_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(root.0.join("leader").is_file());
    std::fs::write(root.0.join("exited"), b"exit").unwrap();
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(
        !root.0.join("effect").exists(),
        "a child of the probe wrote after AttemptExited"
    );
}

// U7/U8. Direct control tests run the returned cleanup work after the decision.
pub(super) fn finish_provider_cleanup(control: &mut crate::exec_core::HostControl) {
    for action in control.drain_off_loop_cleanup() {
        if let ControlAction::ScrubProviderMaterial { buffers } = action {
            for buffer in buffers {
                buffer.scrub_now();
            }
        }
    }
}

// D4, D7, D8. A Transfer for A must not publish material to the live Sandbox B.
#[tokio::test]
async fn refuse_provider_for_wrong_sandbox_and_wipe_it() {
    let (_root, _host, mut s) = setup("provider");
    resident(&mut s, "native-a".into());
    let other = "sbxi_00000000-0000-7000-8000-000000000002";
    let (create, _) = admit(&mut s, sandbox(other, Run));
    let mut facts = collection_facts("native-b".into());
    facts.incarnation_id = other.into();
    facts.sandbox_id = other.into();
    facts.sandbox_binding_ref = format!("binding-{other}");
    facts.sandbox_integration_binding_ref = other.into();
    facts.storage.storage_ref = "storage-two".into();
    assert_eq!(
        s.control.publish(
            create.key.clone(),
            PublicationProposal::NewSandboxFacts {
                sandbox_id: other.into(),
                facts,
                carrier: None,
            },
            s.clock.now()
        ),
        PublicationDecision::Accepted
    );
    assert_eq!(
        s.control.publish(
            create.key,
            PublicationProposal::TransitionRunning {
                facts: json!({"state":"created"}),
            },
            s.clock.now()
        ),
        PublicationDecision::Accepted
    );
    assert!(s.control.sandbox_facts(other).is_some());
    let mut object = transfer("import", ID);
    object.spec = json!({"operation":"import","incarnationId":ID,"sandboxId":ID,
        "attachmentGeneration":1,"slot":"runtime-credential","relativePath":"private/input",
        "entryKind":"file","credentialSlot":true,"hasProviderBinding":true});
    let (import, _) = admit(&mut s, object);
    assert_eq!(import.sandbox_facts.unwrap().sandbox_id, ID);
    let material = SecretBuf::new(vec![1]);
    let observer = material.wipe_observer();
    let decision = s.control.publish(
        import.key,
        PublicationProposal::NewProviderMaterial {
            sandbox_id: other.into(),
            binding: crate::contract::StaticProviderBinding {
                metadata: json!({}),
                profile: Default::default(),
                provider_name: "test".into(),
                deployment: "d".into(),
                workspace: "ws".into(),
                grant: "g".into(),
                base_policy: Default::default(),
                expires_at_ms: None,
                comparison_values: vec![],
            },
            material: crate::exec_core::DeferredSecret::from_secret_for_test(material),
        },
        s.clock.now(),
    );
    assert!(
        matches!(decision, PublicationDecision::Revoked(_)),
        "{decision:?}"
    );
    assert!(observer.is_read_denied());
    assert!(!observer.is_wiped());
    assert!(s.control.provider_secret_views(other).is_empty());
    finish_provider_cleanup(&mut s.control);
    assert!(observer.is_wiped());
}

// O1. Finish a real storage inspection while the successor waits for admission.
// Only the Core peer and the timing of its second connection are controlled here.
#[test]
fn reconnect_wait_services_exits_before_first_inventory() {
    use crate::boundary_tests::create_receipt_witness_tests::{CorePeer, Reply, exchange, status};
    use tokio::net::{TcpListener, TcpStream};
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(1)
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let path = std::env::temp_dir().join(format!("host-a-reconnect-{}", std::process::id()));
        std::fs::create_dir(&path).unwrap();
        let root = FixtureRoot(path);
        let (mut host, _) = EpochCoordinator::collection_fixture(&root.0);
        host.fixture_invalidation_reports(&root.0);
        let mut peer = CorePeer::start(|seen, _| {
            if seen.connection == 0 && status(seen, "storage").is_some() {
                return Reply::Close;
            }
            exchange(seen, 1, &[json!({
                "id":"storage", "kind":"storage", "want":"run", "spec":{
                    "operation":"inspect", "storageRef":"unused", "attachmentGeneration":1
                }
            })])
        }).await;
        let upstream = peer.url.strip_prefix("http://").unwrap().to_owned();
        let proxy = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", proxy.local_addr().unwrap());
        let inputs = crate::tests::loopback_session_inputs(&root.0, &url);
        let (release, hold) = std::sync::mpsc::channel();
        let (started, busy) = tokio::sync::oneshot::channel();
        let blocker = tokio::task::spawn_blocking(move || {
            started.send(()).unwrap();
            hold.recv_timeout(Duration::from_secs(12)).unwrap();
        });
        busy.await.unwrap();
        let relay = tokio::spawn(async move {
            let (mut first, _) = proxy.accept().await.unwrap();
            let mut core = TcpStream::connect(&upstream).await.unwrap();
            tokio::spawn(async move { let _ = tokio::io::copy_bidirectional(&mut first, &mut core).await; });
            let (mut next, _) = proxy.accept().await.unwrap();
            // Read the successor's HTTP/2 preface without consuming it.
            assert!(next.peek(&mut [0; 24]).await.unwrap() > 0);
            release.send(()).unwrap();
            blocker.await.unwrap();
            // Drain the single blocking lane behind storage.inspect before allowing an ACK.
            tokio::task::spawn_blocking(|| ()).await.unwrap();
            tokio::time::sleep(Duration::from_millis(750)).await;
            let mut core = TcpStream::connect(upstream).await.unwrap();
            let _ = tokio::io::copy_bidirectional(&mut next, &mut core).await;
        });
        let run = crate::run_sessions_fixture(inputs, host, None,
            tokio::time::Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT);
        let first_report = tokio::select! {
            result = run => panic!("session ended: {}", result.unwrap_err()),
            result = tokio::time::timeout(Duration::from_secs(16), async {
                loop {
                    let log = peer.seen();
                    let reports: Vec<_> = log.iter().filter(|item| item.connection == 1)
                        .filter_map(|item| status(item, "storage")).collect();
                    if reports.iter().any(|entry| entry["phase"] == "succeeded") {
                        assert!(log.iter().any(|item| item.connection == 0 &&
                            status(item, "storage").is_some_and(|entry| entry["phase"] == "attempting")));
                        break reports[0]["phase"].clone();
                    }
                    peer.version.changed().await.unwrap();
                }
            }) => result.expect("successor storage result"),
        };
        relay.abort();
        assert_eq!(first_report, "succeeded", "an exit waited through successor admission");
    });
}
