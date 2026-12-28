//! M4 boundary proofs: three physical Epochs over real `EpochCoordinator` + `ReceiptStore`,
//! saturated Host scheduling with Stop priority, disputed/missing stop evidence, and slow-disk
//! `503` recovery without losing running work.

use std::time::Duration;

use serde_json::json;
use tokio::time::Instant;

use super::core_connection_loss_tests::on_a_wide_stack;
use super::session_test_peer::FixtureRoot;
use super::test_support::session_fixture::{
    CorePeer, CreateFault, Reply, exchange, sandbox_with_polling_worker, second_sandbox, status,
    third_sandbox_on_storage_two,
};
use crate::epoch_runtime::EpochCoordinator;

/// Runs a real three-Epoch Host lifecycle (`E1 -> E2 -> E3`) sharing one persistent Host receipt
/// store:
/// - Epoch 1 (`E1`): starts `sbx_e1` cleanly on `storage-one`.
/// - Epoch 2 (`E2`): starts on the SAME receipt store; Core sends E1's `sbx_e1` as prior-Epoch
///   `absent` alongside a distinct E2 Sandbox (`sbx_e2` on `storage-two`). E2 takes zero standing
///   pools for `sbx_e1` and starts `sbx_e2` cleanly.
/// - Epoch 3 (`E3`): starts on the SAME receipt store; Core sends E2's `sbx_e2` as prior-Epoch
///   `absent` alongside a third distinct Sandbox (`sbx_e3`) whose Create loses its answer
///   (`CreateFault::AnswerLost`), then withdraws `sbx_e3` and confirms exact Stop proof with zero
///   Host fence.
#[test]
fn three_epochs_over_shared_receipt_store_preserve_barriers_and_release_cleanly() {
    on_a_wide_stack(|| async move {
        let root = FixtureRoot::new("m4-three-epochs");

        // --- Epoch 1 ---
        let ep1 = root.0.join("ep1");
        std::fs::create_dir(&ep1).unwrap();
        let (mut coord1, _) = EpochCoordinator::collection_fixture(&root.0);
        coord1.fixture_empty_stop_daemon(&ep1);
        coord1.fixture_invalidation_reports(&ep1);
        coord1.fixture_image_probe("/usr/bin/true".into());
        let (sbx_e1, _, _gateway1) = sandbox_with_polling_worker(&mut coord1, &root.0).await;
        let e1_id = sbx_e1["id"].as_str().unwrap().to_owned();

        let sbx_e1_peer = sbx_e1.clone();
        let mut peer1 = CorePeer::start(move |seen, _| {
            if seen.path.ends_with("/worker-control/harness/poll") {
                return Reply::Status(204);
            }
            exchange(seen, 1, std::slice::from_ref(&sbx_e1_peer))
        })
        .await;
        let host1 = crate::run_sessions_fixture(
            crate::tests::loopback_session_inputs(&root.0, &peer1.url),
            coord1,
            None,
            Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
        );
        let done1 = async {
            loop {
                let seen = peer1.seen();
                let last = seen.iter().rfind(|r| r.body["objects"].is_array());
                let p_work = last
                    .and_then(|r| status(r, &e1_id))
                    .and_then(|e| e["phase"].as_str());
                if p_work == Some("running") {
                    assert!(
                        !ep1.join("fence-started").exists(),
                        "clean Epoch 1 must not write fence-started"
                    );
                    break;
                }
                peer1.version.changed().await.unwrap();
            }
        };
        tokio::select! {
            biased;
            ended = host1 => panic!("Epoch 1 ended early: {}", ended.unwrap_err()),
            res = tokio::time::timeout(Duration::from_secs(45), done1) => {
                assert!(res.is_ok(), "Epoch 1 timed out waiting for sbx_e1 running");
            }
        }
        drop(peer1);

        // --- Epoch 2 (reusing the same persistent receipt store; prior E1 Sandbox is Absent) ---
        let _ = std::fs::remove_dir_all(root.0.join("volumes"));
        let ep2 = root.0.join("ep2");
        std::fs::create_dir(&ep2).unwrap();
        let (mut coord2, _) = EpochCoordinator::collection_fixture(&root.0);
        coord2.fixture_empty_stop_daemon(&ep2);
        coord2.fixture_invalidation_reports(&ep2);
        coord2.fixture_image_probe("/usr/bin/true".into());
        let (_unused_e2, _, _gateway2) = sandbox_with_polling_worker(&mut coord2, &root.0).await;
        let (sbx_e2, _) = second_sandbox(&mut coord2, &root.0);
        let e2_id = sbx_e2["id"].as_str().unwrap().to_owned();
        let mut prior_e1_absent = sbx_e1.clone();
        prior_e1_absent["want"] = json!("absent");
        prior_e1_absent["spec"]["originPhysicalEpoch"] =
            json!("hepoch_00000000-0000-7000-8000-0000000000e1");

        let sbx_e2_peer = sbx_e2.clone();
        let mut peer2 = CorePeer::start(move |seen, _| {
            if seen.path.ends_with("/worker-control/harness/poll") {
                return Reply::Status(204);
            }
            exchange(seen, 1, &[prior_e1_absent.clone(), sbx_e2_peer.clone()])
        })
        .await;
        let host2 = crate::run_sessions_fixture(
            crate::tests::loopback_session_inputs(&root.0, &peer2.url),
            coord2,
            None,
            Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
        );
        let done2 = async {
            loop {
                let seen = peer2.seen();
                let last = seen.iter().rfind(|r| r.body["objects"].is_array());
                let p_e2 = last
                    .and_then(|r| status(r, &e2_id))
                    .and_then(|e| e["phase"].as_str());
                if p_e2 == Some("running") {
                    assert!(
                        !ep2.join("fence-started").exists(),
                        "clean Epoch 2 must not write fence-started"
                    );
                    break;
                }
                peer2.version.changed().await.unwrap();
            }
        };
        tokio::select! {
            biased;
            ended = host2 => panic!("Epoch 2 ended early: {}", ended.unwrap_err()),
            res = tokio::time::timeout(Duration::from_secs(45), done2) => {
                assert!(res.is_ok(), "Epoch 2 must admit sbx_e2 alongside prior-Epoch Absent");
            }
        }
        drop(peer2);

        // --- Epoch 3 (same persistent receipt store; prior E2 Absent + E3 Create AnswerLost -> Stop proof) ---
        let _ = std::fs::remove_dir_all(root.0.join("volumes"));
        let ep3 = root.0.join("ep3");
        std::fs::create_dir(&ep3).unwrap();
        let (mut coord3, _) = EpochCoordinator::collection_fixture(&root.0);
        coord3.fixture_empty_stop_daemon(&ep3);
        coord3.fixture_invalidation_reports(&ep3);
        coord3.fixture_image_probe("/usr/bin/true".into());
        let (_unused_e3, _, gateway3) = sandbox_with_polling_worker(&mut coord3, &root.0).await;
        let _ = second_sandbox(&mut coord3, &root.0);
        let (sbx_e3, e3_name) = third_sandbox_on_storage_two(&coord3);
        gateway3.leave_create_open(&e3_name, CreateFault::AnswerLost);
        let e3_id = sbx_e3["id"].as_str().unwrap().to_owned();
        let mut sbx_e3_absent = sbx_e3.clone();
        sbx_e3_absent["want"] = json!("absent");
        let mut prior_e2_absent = sbx_e2.clone();
        prior_e2_absent["want"] = json!("absent");
        prior_e2_absent["spec"]["originPhysicalEpoch"] =
            json!("hepoch_00000000-0000-7000-8000-0000000000e2");

        let mut rev3 = 1u64;
        let e3_id_c = e3_id.clone();
        let mut peer3 = CorePeer::start(move |seen, _| {
            if seen.path.ends_with("/worker-control/harness/poll") {
                return Reply::Status(204);
            }
            let phase = status(seen, &e3_id_c).and_then(|e| e["phase"].as_str());
            if rev3 == 1 && matches!(phase, Some("unknown" | "failed")) {
                rev3 = 2;
            }
            match rev3 {
                1 => exchange(seen, 1, &[prior_e2_absent.clone(), sbx_e3.clone()]),
                _ => exchange(seen, 2, &[prior_e2_absent.clone(), sbx_e3_absent.clone()]),
            }
        })
        .await;
        let host3 = crate::run_sessions_fixture(
            crate::tests::loopback_session_inputs(&root.0, &peer3.url),
            coord3,
            None,
            Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
        );
        let done3 = async {
            loop {
                let seen = peer3.seen();
                let last = seen.iter().rfind(|r| r.body["objects"].is_array());
                let p_e3 = last
                    .and_then(|r| status(r, &e3_id))
                    .and_then(|e| e["phase"].as_str());
                if p_e3 == Some("absent") {
                    assert!(
                        !ep3.join("fence-started").exists(),
                        "Epoch 3 exact stop proof after lost Create answer must never fence"
                    );
                    break;
                }
                peer3.version.changed().await.unwrap();
            }
        };
        tokio::select! {
            biased;
            ended = host3 => panic!("Epoch 3 ended early: {}", ended.unwrap_err()),
            res = tokio::time::timeout(Duration::from_secs(45), done3) => {
                assert!(res.is_ok(), "Epoch 3 must prove Stop absence cleanly after AnswerLost");
            }
        }
    });
}

/// Slow Core disk (`503` on exchange) during active work preserves the running Sandbox's Epoch,
/// never starts duplicate work, and lets a withdrawn second Sandbox finish Stop cleanly once `503` clears.
#[test]
fn slow_disk_503_during_active_sandbox_preserves_epoch_and_completes_stop_once_storage_recovers() {
    on_a_wide_stack(|| async move {
        let root = FixtureRoot::new("m4-slow-disk-503");
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        coordinator.fixture_empty_stop_daemon(&root.0);
        coordinator.fixture_invalidation_reports(&root.0);
        coordinator.fixture_image_probe("/usr/bin/true".into());
        let (working, _, _gateway) = sandbox_with_polling_worker(&mut coordinator, &root.0).await;
        let (second, _) = second_sandbox(&mut coordinator, &root.0);
        let working_id = working["id"].as_str().unwrap().to_owned();
        let second_id = second["id"].as_str().unwrap().to_owned();
        let mut second_absent = second.clone();
        second_absent["want"] = json!("absent");

        let mut phase_step = 0u8;
        let mut slow_503_left = 4usize;
        let (w_id, s_id) = (working_id.clone(), second_id.clone());
        let mut peer = CorePeer::start(move |seen, _| {
            if seen.path.ends_with("/worker-control/harness/poll") {
                return Reply::Status(204);
            }
            let current_phase = |id: &str| {
                status(seen, id)
                    .and_then(|entry| entry["phase"].as_str())
                    .map(str::to_owned)
            };
            if phase_step == 0 && current_phase(&w_id).as_deref() == Some("running") {
                phase_step = 1;
            }
            if phase_step == 1 && slow_503_left > 0 {
                slow_503_left -= 1;
                return Reply::Status(503);
            }
            if phase_step == 1 && slow_503_left == 0 {
                phase_step = 2;
            }
            if phase_step == 2 && current_phase(&s_id).as_deref() == Some("running") {
                phase_step = 3;
            }
            match phase_step {
                0 | 1 => exchange(seen, 1, std::slice::from_ref(&working)),
                2 => exchange(seen, 2, &[working.clone(), second.clone()]),
                _ => exchange(seen, 3, &[working.clone(), second_absent.clone()]),
            }
        })
        .await;

        let host = crate::run_sessions_fixture(
            crate::tests::loopback_session_inputs(&root.0, &peer.url),
            coordinator,
            None,
            Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
        );
        let done = async {
            loop {
                let seen = peer.seen();
                let last = seen
                    .iter()
                    .rfind(|request| request.body["objects"].is_array());
                let w_phase = last
                    .and_then(|req| status(req, &working_id))
                    .and_then(|entry| entry["phase"].as_str());
                let s_phase = last
                    .and_then(|req| status(req, &second_id))
                    .and_then(|entry| entry["phase"].as_str());
                if w_phase == Some("running") && s_phase == Some("absent") {
                    assert!(
                        !root.0.join("fence-started").exists(),
                        "transient 503 slow disk must never fence the Host Epoch"
                    );
                    break;
                }
                peer.version.changed().await.unwrap();
            }
        };

        tokio::select! {
            biased;
            ended = host => panic!("Host ended during 503 slow-disk recovery: {}", ended.unwrap_err()),
            res = tokio::time::timeout(Duration::from_secs(45), done) => {
                assert!(res.is_ok(), "timed out waiting for slow-disk 503 recovery and second Sandbox Stop");
            }
        }
        let seen = peer.seen();
        let seqs: Vec<u64> = seen
            .iter()
            .filter_map(|req| req.body["seq"].as_u64())
            .collect();
        assert!(
            seqs.is_sorted_by(|a, b| a < b),
            "inventory sequence numbers must stay strictly increasing across 503 slow-disk retries"
        );
    });
}
