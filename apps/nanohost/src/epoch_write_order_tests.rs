//! Deciding witnesses for the order of Epoch-initiated writes against the member-failure fence.
//!
//! Every test calls a real owner entry of the coordinator and uses the production member monitor. SDK-carried writes use the real SDK client against the fixture Gateway peer. A fixture owns only paths, child processes and that peer.
//!
//! The tests have five groups. The first lets `fail` come first and then tries each registered write; a healthy control must reach the same write. The second holds a registered write in flight and fails the real monitor. The third holds the terminal receipt of an SDK import, also with a late evidence worker and a late monitor. The fourth returns a refused operation to the liveness checkpoint: a Create while the fence is in progress, and a writer release after the readiness acknowledgement. The fifth holds the staged report of the real monitor: a report whose export ends after the shared deadline must be incomplete, and one that ends inside it stays complete.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};

use super::tests::{origin_storage_record, retained_binding_observation};
use super::{
    EpochCoordinator, EpochFault, EpochMemberMonitor, LifecycleEffectOutput, MemberFailureSignal,
    RuntimeEffectKind, STORAGE_WRITE_EPOCH_FENCED, WriterAbsenceProof,
};
use crate::environment_provider::LifecycleEffectError;
#[cfg(target_os = "linux")]
use crate::epoch_evidence::EXPORT_TIMEOUT;
use crate::epoch_evidence::{EpochEvidenceWriter, RebuildMarker};
use crate::image_acquisition::{
    BuildDefinition, EMPTY_BUILD_CONTEXT_DIGEST, EMPTY_BUILD_CONTEXT_REF, REGISTRY_BLOB_PAUSE,
    REGISTRY_TEST_LOCK, clear_registry_fixture, install_registry_fixture, oci_manifest_digest,
    test_oci_archive,
};
use crate::image_store::StoreLineage;
use crate::openshell_address::OriginalPlacement;
use crate::openshell_client::tests::{
    CreateGatewayFixture, ProviderTlsFixture, on_create_fixture_stack,
};
use crate::openshell_client::{
    LifecycleEffectKind, LifecycleEffectRequest, WorkerBootstrapRequest,
};
use crate::persistent_volume::tests::{stored_association, stored_layout, test_store};
use crate::persistent_volume::{
    StorageAttachAdmission, StorageAttachmentRequest, StorageMount, StorageTargetBinding,
};
use crate::sandbox_bridge::{EffectCarriage, ImportEntry};
use crate::workspace_collect::{WorkspaceCollectDelivery, execute_collect, pause_at_boundary};

const STORAGE_REF: &str = "wst_019af584-1234-7abc-8123-456789abcdef";
const ADDRESS: &str = "nh-keplbp5c6sa3ohuf";
const IMAGE_ACQUIRE_REFUSED: &str = "image.acquire refused by failed epoch";
const IMAGE_BUILD_REFUSED: &str = "image.build refused by failed epoch";

/// The stdout acknowledgement of the fixed helper for an empty regular file.
const EMPTY_FILE_RECEIPT: &[u8] =
    b"sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 0\n";

/// Longest wait for the failure flag after the fault reaches the monitor.
const FLAG_LIMIT: Duration = Duration::from_millis(500);

/// Time a registered write stays in flight after the flag. With [`FLAG_LIMIT`] it stays below the one second that the monitor gives a registered write.
const HELD: Duration = Duration::from_millis(300);

fn fresh_root(label: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!(
        "epoch-write-order-{label}-{}",
        uuid::Uuid::now_v7()
    ));
    fs::create_dir_all(&root).unwrap();
    root
}

fn wait_until(limit: Duration, mut reached: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + limit;
    loop {
        if reached() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(2));
    }
}

/// Reads every retained name and byte below the volume root. `None` is a directory.
fn retained_bytes(root: &Path) -> BTreeMap<PathBuf, Option<Vec<u8>>> {
    fn walk(base: &Path, directory: &Path, found: &mut BTreeMap<PathBuf, Option<Vec<u8>>>) {
        for entry in fs::read_dir(directory).unwrap() {
            let path = entry.unwrap().path();
            let name = path.strip_prefix(base).unwrap().to_path_buf();
            if fs::symlink_metadata(&path).unwrap().is_dir() {
                found.insert(name, None);
                walk(base, &path, found);
            } else {
                found.insert(name, Some(fs::read(&path).unwrap()));
            }
        }
    }
    let mut found = BTreeMap::new();
    let volumes = root.join("volumes");
    walk(&volumes, &volumes, &mut found);
    found
}

/// The published reports. A staged file has another extension and is not a report.
fn report_paths(root: &Path) -> Vec<PathBuf> {
    fs::read_dir(root.join("reports"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension == "json")
        })
        .collect()
}

fn report_count(root: &Path) -> usize {
    report_paths(root).len()
}

fn read_reports(root: &Path) -> Vec<serde_json::Value> {
    report_paths(root)
        .iter()
        .map(|path| serde_json::from_slice(&fs::read(path).unwrap()).unwrap())
        .collect()
}

/// Every name below `directory`, relative to it. A missing directory has no name.
fn names_below(directory: &Path) -> BTreeSet<PathBuf> {
    fn walk(base: &Path, directory: &Path, found: &mut BTreeSet<PathBuf>) {
        let Ok(entries) = fs::read_dir(directory) else {
            return;
        };
        for entry in entries {
            let path = entry.unwrap().path();
            found.insert(path.strip_prefix(base).unwrap().to_path_buf());
            if fs::symlink_metadata(&path).unwrap().is_dir() {
                walk(base, &path, found);
            }
        }
    }
    let mut found = BTreeSet::new();
    walk(directory, directory, &mut found);
    found
}

/// One delay of the fence at one scheduling point, as if the kernel had descheduled the thread there.
///
/// The points are `failure-published` (the monitor, immediately after the failure is visible), `evidence-worker-start`, `drain-wait-armed` (the worker, between the computation of a drain wait and its start) and `termination-wait-armed` (the monitor, between the computation of a termination wait and its start).
type ScheduleSkew = (&'static str, Duration);

/// Installs the production monitor with fixture-owned paths and members.
///
/// `at_report` runs on the evidence worker after the marker, when the report is staged and not yet published.
fn install_monitor(
    coordinator: &mut EpochCoordinator,
    root: &Path,
    members: Vec<Child>,
    at_report: Option<Arc<dyn Fn() + Send + Sync>>,
) {
    install_skewed_monitor(coordinator, root, members, at_report, None);
}

/// As [`install_monitor`]. `skew` also delays the monitor or its evidence worker at one scheduling point.
fn install_skewed_monitor(
    coordinator: &mut EpochCoordinator,
    root: &Path,
    members: Vec<Child>,
    at_report: Option<Arc<dyn Fn() + Send + Sync>>,
    skew: Option<ScheduleSkew>,
) {
    let mut evidence = EpochEvidenceWriter::new(root.join("reports")).unwrap();
    if let Some(hook) = at_report {
        evidence.before_publish(hook);
    }
    if let Some((at, delay)) = skew {
        // A wait loop reaches its point before every wait. The thread is descheduled one time only.
        let descheduled = AtomicBool::new(false);
        evidence.schedule_point = Some(Arc::new(move |point| {
            if point == at && !descheduled.swap(true, Ordering::SeqCst) {
                std::thread::sleep(delay);
            }
        }));
    }
    install_evidence_monitor(coordinator, root, members, evidence);
}

/// Installs the real monitor with a fixture-configured evidence writer.
fn install_evidence_monitor(
    coordinator: &mut EpochCoordinator,
    root: &Path,
    members: Vec<Child>,
    evidence: EpochEvidenceWriter,
) {
    coordinator.monitor = EpochMemberMonitor::start_with_namespaces(
        members,
        None,
        evidence,
        Arc::new(RebuildMarker::new(root.join("fence-started"))),
        Arc::clone(&coordinator.monitor.readiness),
        coordinator.monitor.inspection.clone(),
    );
}

/// Lets the real monitor decide the fence, then joins it: the flag and the marker both exist.
fn fence_first(coordinator: &mut EpochCoordinator, root: &Path) {
    coordinator.monitor.fence(EpochFault::IdentityMismatch);
    assert!(coordinator.member_failure_signal().observed_failed());
    assert!(root.join("fence-started").exists());
}

/// Joins the monitor and returns its one report.
fn joined_report(
    coordinator: &mut EpochCoordinator,
    root: &Path,
    label: &str,
) -> serde_json::Value {
    coordinator.monitor.fence(EpochFault::IdentityMismatch);
    assert!(
        root.join("fence-started").exists(),
        "{label}: the fence wrote no first-fence marker"
    );
    let mut reports = read_reports(root);
    assert_eq!(
        reports.len(),
        1,
        "{label}: the fence must export one report"
    );
    reports.remove(0)
}

/// What a test saw while one registered write was in flight after the real monitor failed.
struct InFlight {
    flagged: bool,
    second_refused: bool,
    marker: bool,
    reports: usize,
}

/// Fails the real monitor and observes it while the caller's registered write stays in flight.
fn observe_in_flight(
    signal: &MemberFailureSignal,
    requester: &mpsc::SyncSender<Option<EpochFault>>,
    root: &Path,
) -> InFlight {
    requester
        .send(Some(EpochFault::IdentityMismatch))
        .expect("live monitor");
    let flagged = wait_until(FLAG_LIMIT, || signal.is_failed());
    let second_refused = signal.register_write().is_err();
    std::thread::sleep(HELD);
    InFlight {
        flagged,
        second_refused,
        marker: root.join("fence-started").exists(),
        reports: report_count(root),
    }
}

fn assert_fence_waited(label: &str, seen: &InFlight) {
    assert!(
        seen.flagged,
        "{label}: the failure flag was not visible while the write was in flight"
    );
    assert!(
        seen.second_refused,
        "{label}: a second write was admitted after the failure"
    );
    assert!(
        !seen.marker,
        "{label}: the fence-started marker was written while a registered write was in flight"
    );
    assert_eq!(
        seen.reports, 0,
        "{label}: the report was started while a registered write was in flight"
    );
}

/// Pauses a registered storage write at its write boundary, fails the real monitor there, and requires the marker and the report to wait for the end of that write.
fn assert_fence_waits_for_storage_write(
    label: &str,
    root: &Path,
    coordinator: &mut EpochCoordinator,
    write_ended: Arc<dyn Fn() -> bool + Send + Sync>,
    write: impl FnOnce(&mut EpochCoordinator),
) {
    let ended_at_report = Arc::new(Mutex::new(None));
    let at_report = {
        let ended_at_report = ended_at_report.clone();
        let write_ended = write_ended.clone();
        Arc::new(move || *ended_at_report.lock().unwrap() = Some(write_ended()))
    };
    install_monitor(coordinator, root, Vec::new(), Some(at_report));
    let in_flight = Arc::new(Mutex::new(None));
    let barrier = {
        let in_flight = in_flight.clone();
        let signal = coordinator.member_failure_signal();
        let requester = coordinator.fixture_invalidation_requester();
        let root = root.to_path_buf();
        Arc::new(move || {
            let mut in_flight = in_flight.lock().unwrap();
            if in_flight.is_none() {
                *in_flight = Some(observe_in_flight(&signal, &requester, &root));
            }
        })
    };
    coordinator.persistent_volumes.fixture_before_write = Some(barrier);
    write(coordinator);
    coordinator.persistent_volumes.fixture_before_write = None;
    let seen = in_flight
        .lock()
        .unwrap()
        .take()
        .unwrap_or_else(|| panic!("{label}: the write boundary was not reached"));
    assert_fence_waited(label, &seen);
    assert!(
        write_ended(),
        "{label}: the registered write did not complete"
    );
    let report = joined_report(coordinator, root, label);
    assert_eq!(
        report["complete"], true,
        "{label}: a drained write must leave a normal complete report"
    );
    assert_eq!(
        *ended_at_report.lock().unwrap(),
        Some(true),
        "{label}: the report was started before the registered write ended"
    );
    assert!(
        coordinator
            .member_failure_signal()
            .register_write()
            .is_err(),
        "{label}: a write was admitted after the report"
    );
}

/// A detached association with retained bytes, as purge and reattachment require.
fn detached_association(
    coordinator: &mut EpochCoordinator,
    sandbox_id: &str,
) -> (PathBuf, PathBuf) {
    let (association, volume) =
        stored_association(&coordinator.persistent_volumes, STORAGE_REF, sandbox_id, 1);
    fs::write(volume.join("sentinel"), b"retained worker bytes").unwrap();
    coordinator
        .persistent_volumes
        .release_writer(&WriterAbsenceProof::fixture(Some(sandbox_id)))
        .unwrap();
    (association, volume)
}

fn tomb_of(association: &Path) -> PathBuf {
    association.parent().unwrap().join(format!(
        ".purging-{}",
        association.file_name().unwrap().to_str().unwrap()
    ))
}

fn reattach_request(storage_ref: &str, generation: u64) -> StorageAttachmentRequest {
    StorageAttachmentRequest {
        storage_ref: storage_ref.into(),
        scope_digest: format!("sha256:{}", "b".repeat(64)),
        attachment_generation: generation,
        layout_digest: stored_layout().layout_digest(),
        targets: vec![StorageTargetBinding {
            target: "/workspace".into(),
            volume_ref: format!("{storage_ref}-volume"),
        }],
    }
}

/// Calls the real Create preparation attach for `storage_ref` at `generation`.
fn attach(
    coordinator: &mut EpochCoordinator,
    storage_ref: &str,
    generation: u64,
    admission: StorageAttachAdmission,
) -> Result<Vec<StorageMount>, &'static str> {
    let record = origin_storage_record(coordinator.physical_epoch(), storage_ref, generation);
    let original = OriginalPlacement::from_record(&record).unwrap();
    coordinator.fixture_storage_layout = Some(stored_layout());
    coordinator.prepare_storage(
        original.address,
        &format!("sha256:{}", "a".repeat(64)),
        &reattach_request(storage_ref, generation),
        &original,
        admission,
    )
}

/// Calls the real Create preparation for one credential target inside the retained mount.
fn prepare_credential_target(
    coordinator: &mut EpochCoordinator,
    volume: &Path,
) -> Result<(), &'static str> {
    coordinator.fixture_storage_layout = Some(stored_layout());
    let mut mounts = vec![
        coordinator
            .persistent_volumes
            .fixture_retained_mount(volume, "/sandbox"),
    ];
    let bindings = vec![crate::credential_carrier::CredentialBinding {
        declaration_id: "declaration-one".into(),
        plan_id: "plan-one".into(),
        receipt_id: "receipt-one".into(),
        target_path: "/sandbox/.config/tool/token".into(),
    }];
    coordinator.prepare_credentials(
        "sandbox-one",
        &format!("sha256:{}", "a".repeat(64)),
        bindings,
        &mut mounts,
    )
}

/// The collection fixture's retained volume, attached to `sandbox-one`.
fn fixture_volume(worktree: &Path) -> PathBuf {
    worktree.parent().unwrap().parent().unwrap().to_path_buf()
}

/// Requires that a refused write changed nothing, also after the store is opened again.
fn assert_nothing_written(
    label: &str,
    root: &Path,
    coordinator: EpochCoordinator,
    before: &BTreeMap<PathBuf, Option<Vec<u8>>>,
) {
    assert_eq!(
        &retained_bytes(root),
        before,
        "{label}: a write reached retained storage after the fence"
    );
    drop(coordinator);
    let reopened = test_store(&root.join("volumes"));
    drop(reopened);
    assert_eq!(
        &retained_bytes(root),
        before,
        "{label}: retained metadata, writer or bytes changed after reopen"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn attach_after_fence_writes_nothing_and_healthy_attach_writes() {
    // An existing detached association reaches the metadata write. A new one reaches association creation.
    for (label, storage_ref, generation, admission) in [
        (
            "attach-existing",
            STORAGE_REF,
            2,
            StorageAttachAdmission::ExistingOnly,
        ),
        (
            "attach-new",
            "wst_019af584-9999-7abc-8123-456789abcdef",
            1,
            StorageAttachAdmission::AuthorizedFirstCreate,
        ),
    ] {
        for fenced in [true, false] {
            let root = fresh_root(label);
            let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
            coordinator.fixture_invalidation_reports(&root);
            detached_association(&mut coordinator, ADDRESS);
            let before = retained_bytes(&root);
            if fenced {
                fence_first(&mut coordinator, &root);
            }
            let outcome = attach(&mut coordinator, storage_ref, generation, admission);
            if fenced {
                assert_eq!(outcome.unwrap_err(), STORAGE_WRITE_EPOCH_FENCED, "{label}");
                assert_nothing_written(label, &root, coordinator, &before);
            } else {
                assert_ne!(
                    retained_bytes(&root),
                    before,
                    "{label}: the healthy control did not reach the retained write"
                );
                if storage_ref == STORAGE_REF {
                    outcome.unwrap();
                    let attached = coordinator.inspect_storage(STORAGE_REF, 2);
                    assert_eq!(attached["state"], "attached");
                    assert_eq!(attached["attachment"]["sandboxId"], ADDRESS);
                } else {
                    // The fixture has no private Docker daemon, so seeding stops after the association exists.
                    assert_eq!(
                        outcome.unwrap_err(),
                        "persistent storage seed container failed"
                    );
                }
            }
            fs::remove_dir_all(root).unwrap();
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn credential_target_after_fence_writes_nothing_and_healthy_target_is_created() {
    for fenced in [true, false] {
        let root = fresh_root("credential-target");
        let (mut coordinator, worktree) = EpochCoordinator::collection_fixture(&root);
        coordinator.fixture_invalidation_reports(&root);
        let volume = fixture_volume(&worktree);
        let before = retained_bytes(&root);
        if fenced {
            fence_first(&mut coordinator, &root);
        }
        let outcome = prepare_credential_target(&mut coordinator, &volume);
        if fenced {
            assert_eq!(outcome.unwrap_err(), STORAGE_WRITE_EPOCH_FENCED);
            assert_nothing_written("credential-target", &root, coordinator, &before);
        } else {
            // The fixture has no private mount namespace, so preparation stops after the retained target exists.
            assert_eq!(
                outcome.unwrap_err(),
                "credential backend mount domain unavailable"
            );
            let target = volume.join(".config/tool/token");
            assert!(
                target.is_file() && fs::metadata(&target).unwrap().len() == 0,
                "the healthy control did not create the retained credential target"
            );
        }
        fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn purge_after_fence_writes_nothing_and_healthy_purge_removes() {
    for (label, existing_tomb) in [("purge-rename", false), ("purge-existing-tomb", true)] {
        for fenced in [true, false] {
            let root = fresh_root(label);
            let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
            coordinator.fixture_invalidation_reports(&root);
            let (association, _) = detached_association(&mut coordinator, "original-sandbox");
            let tomb = tomb_of(&association);
            if existing_tomb {
                // An earlier purge stopped after its rename.
                fs::rename(&association, &tomb).unwrap();
            }
            let before = retained_bytes(&root);
            if fenced {
                fence_first(&mut coordinator, &root);
            }
            let outcome = coordinator.purge_storage(STORAGE_REF, 1);
            if fenced {
                assert_eq!(outcome.unwrap_err(), STORAGE_WRITE_EPOCH_FENCED, "{label}");
                assert_nothing_written(label, &root, coordinator, &before);
            } else {
                assert_eq!(outcome.unwrap()["state"], "purged", "{label}");
                assert!(
                    !association.exists() && !tomb.exists(),
                    "{label}: the healthy control did not remove the association"
                );
            }
            fs::remove_dir_all(root).unwrap();
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn sandbox_cleanup_release_after_fence_keeps_the_writer_and_healthy_cleanup_releases() {
    for fenced in [true, false] {
        let root = fresh_root("release-cleanup");
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
        coordinator.fixture_invalidation_reports(&root);
        coordinator.fixture_settle_named_sandbox = true;
        coordinator.fixture_image_probe("/usr/bin/true".into());
        let before = retained_bytes(&root);
        if fenced {
            fence_first(&mut coordinator, &root);
        }
        let outcome = coordinator.settle_definite_sandbox_deletion("sandbox-one");
        if fenced {
            assert_eq!(outcome, Err(EpochFault::IdentityMismatch));
            assert_eq!(
                coordinator.inspect_storage("storage-one", 1)["state"],
                "attached"
            );
            assert_nothing_written("release-cleanup", &root, coordinator, &before);
        } else {
            outcome.unwrap();
            assert_eq!(
                coordinator.inspect_storage("storage-one", 1)["state"],
                "available",
                "the healthy control did not release the writer"
            );
        }
        fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn renewal_release_after_fence_keeps_the_writer_and_healthy_renewal_releases() {
    for fenced in [true, false] {
        let root = fresh_root("release-renewal");
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
        coordinator.fixture_invalidation_reports(&root);
        coordinator.renewed_writer_proof = Some(WriterAbsenceProof::fixture(None));
        let before = retained_bytes(&root);
        if fenced {
            fence_first(&mut coordinator, &root);
        }
        let outcome = coordinator.release_renewed_writers();
        if fenced {
            assert_eq!(outcome, Err("epoch writer renewal readiness unproved"));
            assert!(
                coordinator.renewed_writer_proof.is_some(),
                "a refused release must keep its renewal proof"
            );
            assert_eq!(
                coordinator.inspect_storage("storage-one", 1)["state"],
                "attached"
            );
            assert_nothing_written("release-renewal", &root, coordinator, &before);
        } else {
            outcome.unwrap();
            assert_eq!(
                coordinator.inspect_storage("storage-one", 1)["state"],
                "available",
                "the healthy control did not release the writer"
            );
        }
        fs::remove_dir_all(root).unwrap();
    }
}

/// The readiness commit orders the acknowledgement before the writer release. The monitor can fail between the two. The release is then refused, and the session must end with the member failure, not with a readiness reason.
#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn renewal_release_refused_after_the_acknowledgement_gets_the_member_fault() {
    for fenced in [true, false] {
        let label = "release-renewal-after-ack";
        let root = fresh_root(label);
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
        coordinator.fixture_invalidation_reports(&root);
        coordinator.renewed_writer_proof = Some(WriterAbsenceProof::fixture(None));
        let before = retained_bytes(&root);
        if fenced {
            let signal = coordinator.member_failure_signal();
            let requester = coordinator.fixture_invalidation_requester();
            // Runs after the acknowledgement is committed and before the release registers.
            crate::WRITER_RELEASE_PAUSE.set(Some(Box::new(move || {
                requester
                    .send(Some(EpochFault::MemberExited(None)))
                    .expect("live monitor");
                assert!(wait_until(FLAG_LIMIT, || signal.is_failed()));
            })));
        }
        let committed =
            crate::commit_acknowledged_readiness(&mut coordinator, &mut None, &mut None);
        assert!(
            crate::WRITER_RELEASE_PAUSE.take().is_none(),
            "{label}: the commit did not reach the writer release"
        );
        if fenced {
            assert_eq!(
                committed.expect_err("fenced release").reason(),
                "nanohost epoch member failed",
                "{label}: a release that the failed Epoch refused must end the session with the member failure"
            );
            assert!(
                coordinator.monitor.worker.is_none(),
                "{label}: the member fault was returned before the fence ended"
            );
            assert!(
                coordinator.renewed_writer_proof.is_some(),
                "{label}: a refused release must keep its renewal proof"
            );
            assert_eq!(
                coordinator.inspect_storage("storage-one", 1)["state"],
                "attached"
            );
            assert_nothing_written(label, &root, coordinator, &before);
        } else {
            assert!(
                committed.is_ok(),
                "{label}: the healthy control did not commit"
            );
            assert!(coordinator.renewed_writer_proof.is_none());
            assert_eq!(
                coordinator.inspect_storage("storage-one", 1)["state"],
                "available",
                "{label}: the healthy control did not release the writer"
            );
        }
        fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn paused_registered_purge_ends_before_the_marker_and_the_report() {
    for (label, existing_tomb) in [("purge-rename", false), ("purge-existing-tomb", true)] {
        let root = fresh_root(label);
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
        let (association, _) = detached_association(&mut coordinator, "original-sandbox");
        let tomb = tomb_of(&association);
        if existing_tomb {
            fs::rename(&association, &tomb).unwrap();
        }
        let ended = {
            let (association, tomb) = (association.clone(), tomb.clone());
            Arc::new(move || !association.exists() && !tomb.exists())
        };
        assert_fence_waits_for_storage_write(
            label,
            &root,
            &mut coordinator,
            ended,
            |coordinator| {
                assert_eq!(
                    coordinator.purge_storage(STORAGE_REF, 1).unwrap()["state"],
                    "purged"
                );
            },
        );
        // After the normal marker and report no write of the old Epoch starts.
        let before = retained_bytes(&root);
        assert_eq!(
            coordinator.purge_storage("storage-one", 1).unwrap_err(),
            STORAGE_WRITE_EPOCH_FENCED
        );
        assert_nothing_written(label, &root, coordinator, &before);
        fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn paused_registered_attach_ends_before_the_marker_and_the_report() {
    let root = fresh_root("attach-in-flight");
    let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
    detached_association(&mut coordinator, ADDRESS);
    let observer = test_store(&root.join("volumes"));
    let ended = Arc::new(move || observer.inspect(STORAGE_REF, 2)["state"] == "attached");
    assert_fence_waits_for_storage_write(
        "attach-in-flight",
        &root,
        &mut coordinator,
        ended,
        |coordinator| {
            attach(
                coordinator,
                STORAGE_REF,
                2,
                StorageAttachAdmission::ExistingOnly,
            )
            .unwrap();
        },
    );
    drop(coordinator);
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn paused_registered_credential_target_ends_before_the_marker_and_the_report() {
    let root = fresh_root("credential-in-flight");
    let (mut coordinator, worktree) = EpochCoordinator::collection_fixture(&root);
    let volume = fixture_volume(&worktree);
    let target = volume.join(".config/tool/token");
    let ended = Arc::new(move || target.is_file());
    assert_fence_waits_for_storage_write(
        "credential-in-flight",
        &root,
        &mut coordinator,
        ended,
        |coordinator| {
            assert_eq!(
                prepare_credential_target(coordinator, &volume).unwrap_err(),
                "credential backend mount domain unavailable"
            );
        },
    );
    drop(coordinator);
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn paused_registered_writer_release_ends_before_the_marker_and_the_report() {
    for label in ["release-cleanup-in-flight", "release-renewal-in-flight"] {
        let root = fresh_root(label);
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
        coordinator.fixture_settle_named_sandbox = true;
        coordinator.fixture_image_probe("/usr/bin/true".into());
        coordinator.renewed_writer_proof = Some(WriterAbsenceProof::fixture(None));
        let observer = test_store(&root.join("volumes"));
        let ended = Arc::new(move || observer.inspect("storage-one", 1)["state"] == "available");
        assert_fence_waits_for_storage_write(
            label,
            &root,
            &mut coordinator,
            ended,
            |coordinator| {
                if label == "release-cleanup-in-flight" {
                    coordinator
                        .settle_definite_sandbox_deletion("sandbox-one")
                        .unwrap();
                } else {
                    coordinator.release_renewed_writers().unwrap();
                }
            },
        );
        drop(coordinator);
        fs::remove_dir_all(root).unwrap();
    }
}

/// A baseline collection of the collection fixture's `slotA` worktree.
fn baseline_collection() -> (String, serde_json::Value) {
    let request_id = "ab".repeat(32);
    let input = serde_json::json!({
        "requestId": request_id, "mode": "baseline", "storageRef": "storage-one",
        "scopeDigest": format!("sha256:{}", "b".repeat(64)), "attachmentGeneration": 1,
        "sandboxId": "sandbox-one", "workSlot": "slotA", "collectionId": "baseline",
        "acceptedBase": null, "previousHead": null,
        "checkValues": {"runtimeEnv": [], "loopbackDigests": ["c".repeat(64), "d".repeat(64)]}
    });
    (request_id, input)
}

fn collection_outcome(delivery: &WorkspaceCollectDelivery) -> serde_json::Value {
    serde_json::from_slice::<serde_json::Value>(&delivery.body()).unwrap()["outcome"].clone()
}

/// The one scan store below the fixture's retained scan root.
fn scan_store(scans: &Path) -> PathBuf {
    let mut stores = fs::read_dir(scans).unwrap();
    let store = stores.next().expect("one scan store").unwrap().path();
    assert!(stores.next().is_none(), "one scan store");
    store
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn collect_after_fence_writes_nothing_to_the_scan_store_and_healthy_collect_publishes() {
    for fenced in [true, false] {
        let root = fresh_root("collect");
        let (mut coordinator, worktree) = EpochCoordinator::collection_fixture(&root);
        coordinator.fixture_invalidation_reports(&root);
        fs::write(worktree.join("note.txt"), b"worker bytes").unwrap();
        let scans = coordinator.collection_scan_root().to_path_buf();
        let (request_id, input) = baseline_collection();
        if fenced {
            fence_first(&mut coordinator, &root);
        }
        let delivery = execute_collect(&coordinator, &request_id, &input);
        if fenced {
            assert_eq!(collection_outcome(&delivery), "effect_failed");
            assert!(
                !scans.exists(),
                "a collection wrote to the retained scan store after the fence"
            );
        } else {
            assert_eq!(collection_outcome(&delivery), "baseline");
            assert!(
                scan_store(&scans)
                    .join("git/refs/openkit/protection")
                    .is_file(),
                "the healthy control did not publish its protection ref"
            );
        }
        drop(coordinator);
        fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn paused_registered_collect_prunes_before_the_marker_and_the_report() {
    let label = "collect-in-flight";
    let root = fresh_root(label);
    let (mut coordinator, worktree) = EpochCoordinator::collection_fixture(&root);
    fs::write(worktree.join("note.txt"), b"worker bytes").unwrap();
    let scans = coordinator.collection_scan_root().to_path_buf();
    // Only the prune of this collection removes this unreachable loose object.
    let unreachable = Arc::new(Mutex::new(None::<PathBuf>));
    let pruned = {
        let unreachable = unreachable.clone();
        move || {
            let unreachable = unreachable.lock().unwrap();
            unreachable.as_ref().is_some_and(|object| !object.exists())
        }
    };
    let pruned_at_report = Arc::new(Mutex::new(None));
    let at_report = {
        let (pruned_at_report, pruned) = (pruned_at_report.clone(), pruned.clone());
        Arc::new(move || *pruned_at_report.lock().unwrap() = Some(pruned()))
    };
    install_monitor(&mut coordinator, &root, Vec::new(), Some(at_report));
    let in_flight = Arc::new(Mutex::new(None));
    let pause = {
        let in_flight = in_flight.clone();
        let signal = coordinator.member_failure_signal();
        let requester = coordinator.fixture_invalidation_requester();
        let root = root.clone();
        Box::new(move || {
            let git = scan_store(&scans).join("git");
            let source = root.join("unreachable");
            fs::write(&source, b"unreachable").unwrap();
            let written = Command::new("/usr/bin/git")
                .arg("--git-dir")
                .arg(&git)
                .args(["hash-object", "-w"])
                .arg(&source)
                .output()
                .unwrap();
            let oid = String::from_utf8(written.stdout).unwrap();
            let object = git.join("objects").join(&oid[..2]).join(oid[2..].trim());
            assert!(object.is_file(), "the unreachable object was not written");
            *unreachable.lock().unwrap() = Some(object);
            *in_flight.lock().unwrap() = Some(observe_in_flight(&signal, &requester, &root));
        })
    };
    pause_at_boundary("before-prune", pause);
    let (request_id, input) = baseline_collection();
    let delivery = execute_collect(&coordinator, &request_id, &input);
    let seen = in_flight
        .lock()
        .unwrap()
        .take()
        .unwrap_or_else(|| panic!("{label}: the collection did not reach its prune"));
    assert_fence_waited(label, &seen);
    assert_eq!(
        collection_outcome(&delivery),
        "baseline",
        "{label}: the registered collection did not run to its end"
    );
    assert!(pruned(), "{label}: the registered collection did not prune");
    let report = joined_report(&mut coordinator, &root, label);
    assert_eq!(
        report["complete"], true,
        "{label}: a drained write must leave a normal complete report"
    );
    assert_eq!(
        *pruned_at_report.lock().unwrap(),
        Some(true),
        "{label}: the report was started before the registered collection pruned"
    );
    drop(coordinator);
    fs::remove_dir_all(root).unwrap();
}

/// Runs a baseline collection and then a capture of one changed file, which returns a non-empty candidate.
fn capture_candidate(coordinator: &EpochCoordinator, worktree: &Path) -> WorkspaceCollectDelivery {
    fs::write(worktree.join("note.txt"), b"before").unwrap();
    let (request_id, mut input) = baseline_collection();
    let base = execute_collect(coordinator, &request_id, &input);
    let base: serde_json::Value = serde_json::from_slice(&base.body()).unwrap();
    assert_eq!(base["outcome"], "baseline");
    fs::write(worktree.join("note.txt"), b"after").unwrap();
    let request_id = "cd".repeat(32);
    input["requestId"] = request_id.clone().into();
    input["mode"] = "capture".into();
    input["collectionId"] = "capture".into();
    input["previousHead"] = base["head"].clone();
    input["acceptedBase"] = base["head"].clone();
    execute_collect(coordinator, &request_id, &input)
}

fn candidate_names(store: &Path) -> usize {
    names_below(store)
        .iter()
        .filter(|name| name.to_string_lossy().starts_with("candidate-"))
        .count()
}

/// A delivered candidate outlives its collection and can outlive the Epoch. Its drop must not write to the scan store, which a successor Epoch reads.
#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn collect_candidate_drop_after_the_report_writes_nothing_to_the_scan_store() {
    let label = "collect-candidate-drop";
    let root = fresh_root(label);
    let (mut coordinator, worktree) = EpochCoordinator::collection_fixture(&root);
    coordinator.fixture_invalidation_reports(&root);
    let delivery = capture_candidate(&coordinator, &worktree);
    assert!(
        matches!(delivery, WorkspaceCollectDelivery::Candidate(_)),
        "{label}: the capture returned no candidate"
    );
    let store = scan_store(coordinator.collection_scan_root());
    assert_eq!(
        candidate_names(&store),
        0,
        "{label}: the collection ended while its candidate still had a name in the scan store"
    );
    fence_first(&mut coordinator, &root);
    let reports = read_reports(&root);
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0]["complete"], true);
    // The delivery stays readable after the fence: it needs no name.
    let body = delivery.body();
    assert_eq!(body.len() as u64, delivery.body_len());
    assert!(String::from_utf8_lossy(&body).contains("note.txt"));
    let before = names_below(&store);
    drop(delivery);
    assert_eq!(
        names_below(&store),
        before,
        "{label}: the drop of the delivery changed the scan store after the report"
    );
    drop(coordinator);
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn paused_registered_collect_unlinks_its_candidate_before_the_marker_and_the_report() {
    let label = "collect-candidate-in-flight";
    let root = fresh_root(label);
    let (mut coordinator, worktree) = EpochCoordinator::collection_fixture(&root);
    let scans = coordinator.collection_scan_root().to_path_buf();
    let unlinked_at_report = Arc::new(Mutex::new(None));
    let at_report = {
        let (unlinked_at_report, scans) = (unlinked_at_report.clone(), scans.clone());
        Arc::new(move || {
            *unlinked_at_report.lock().unwrap() = Some(candidate_names(&scan_store(&scans)) == 0)
        })
    };
    install_monitor(&mut coordinator, &root, Vec::new(), Some(at_report));
    let in_flight = Arc::new(Mutex::new(None));
    let pause = {
        let in_flight = in_flight.clone();
        let signal = coordinator.member_failure_signal();
        let requester = coordinator.fixture_invalidation_requester();
        let (root, scans) = (root.clone(), scans.clone());
        Box::new(move || {
            let named = candidate_names(&scan_store(&scans));
            let seen = observe_in_flight(&signal, &requester, &root);
            *in_flight.lock().unwrap() = Some((named, seen));
        })
    };
    pause_at_boundary("before-candidate-unlink", pause);
    let delivery = capture_candidate(&coordinator, &worktree);
    let (named, seen) =
        in_flight.lock().unwrap().take().unwrap_or_else(|| {
            panic!("{label}: the collection did not reach its candidate unlink")
        });
    assert_eq!(
        named, 1,
        "{label}: the candidate had no name at the boundary"
    );
    assert_fence_waited(label, &seen);
    assert!(
        matches!(delivery, WorkspaceCollectDelivery::Candidate(_)),
        "{label}: the registered collection did not run to its end"
    );
    let report = joined_report(&mut coordinator, &root, label);
    assert_eq!(
        report["complete"], true,
        "{label}: a drained write must leave a normal complete report"
    );
    assert_eq!(
        *unlinked_at_report.lock().unwrap(),
        Some(true),
        "{label}: the report was started before the candidate lost its name"
    );
    drop(delivery);
    drop(coordinator);
    fs::remove_dir_all(root).unwrap();
}

/// The content path and the index path of one Image Store entry of the fixture.
fn image_entry(root: &Path, digest: &str) -> (PathBuf, PathBuf) {
    let stem = digest.strip_prefix("sha256:").unwrap();
    (
        root.join("images/content").join(stem),
        root.join("images/index").join(format!("{stem}.meta")),
    )
}

/// Requires that a refused image command changed no name below the fixture root and that the liveness checkpoint, which precedes every effect result, returns the Epoch fault.
fn assert_image_command_refused(
    label: &str,
    root: &Path,
    coordinator: &mut EpochCoordinator,
    before: &BTreeSet<PathBuf>,
) {
    assert_eq!(
        &names_below(root),
        before,
        "{label}: an image command wrote after the fence"
    );
    assert_eq!(
        coordinator.check_member_liveness(),
        Err(EpochFault::IdentityMismatch),
        "{label}: the refusal would be published as a definite effect failure"
    );
}

/// Removes the in-process registry when the test ends.
struct ClearRegistry;

impl Drop for ClearRegistry {
    fn drop(&mut self) {
        clear_registry_fixture();
    }
}

/// Installs an in-process registry that serves one image, and returns the digest of its manifest.
fn install_registry_image() -> String {
    let digest_of = |bytes: &[u8]| format!("sha256:{:x}", Sha256::digest(bytes));
    let config = br#"{"architecture":"arm64","os":"linux"}"#.to_vec();
    let layer = b"layer-bytes".to_vec();
    let manifest = serde_json::to_vec(&serde_json::json!({
        "schemaVersion": 2,
        "mediaType": "application/vnd.oci.image.manifest.v1+json",
        "config": {
            "mediaType": "application/vnd.oci.image.config.v1+json",
            "digest": digest_of(&config), "size": config.len(),
        },
        "layers": [{
            "mediaType": "application/vnd.oci.image.layer.v1.tar",
            "digest": digest_of(&layer), "size": layer.len(),
        }],
    }))
    .unwrap();
    let digest = digest_of(&manifest);
    install_registry_fixture(
        BTreeMap::from([(digest.clone(), manifest)]),
        BTreeMap::from([(digest_of(&config), config), (digest_of(&layer), layer)]),
    );
    digest
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn image_acquire_after_fence_publishes_nothing_and_healthy_acquire_publishes() {
    let _registry = REGISTRY_TEST_LOCK.lock().await;
    let label = "image-publish";
    let _clear = ClearRegistry;
    let digest = install_registry_image();
    for fenced in [true, false] {
        let root = fresh_root(label);
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
        coordinator.fixture_invalidation_reports(&root);
        let (content, index) = image_entry(&root, &digest);
        assert!(!content.exists() && !index.exists());
        if fenced {
            fence_first(&mut coordinator, &root);
        }
        let before = names_below(&root);
        let outcome =
            coordinator.acquire_image("request-one", &format!("ghcr.io/openkit/worker@{digest}"));
        if fenced {
            assert_image_command_refused(label, &root, &mut coordinator, &before);
            assert_eq!(outcome.err(), Some(IMAGE_ACQUIRE_REFUSED), "{label}");
        } else {
            // The fixture has no private Docker daemon, so the command stops at its import, after the publication.
            assert_eq!(
                outcome.err(),
                Some("image.acquire import failed"),
                "{label}"
            );
            assert!(
                content.is_file() && index.is_file(),
                "{label}: the healthy control did not publish the content and the index"
            );
        }
        drop(coordinator);
        fs::remove_dir_all(root).unwrap();
    }
}

/// An acquisition that registered before the failure is ordered before the fence: the marker and the report wait until it has published and ended.
#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn paused_registered_image_acquire_publishes_before_the_marker_and_the_report() {
    let _registry = REGISTRY_TEST_LOCK.lock().await;
    let label = "image-publish-in-flight";
    let _clear = ClearRegistry;
    let digest = install_registry_image();
    let root = fresh_root(label);
    let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
    let (content, index) = image_entry(&root, &digest);
    let published: Arc<dyn Fn() -> bool + Send + Sync> =
        Arc::new(move || content.is_file() && index.is_file());
    let published_at_report = Arc::new(Mutex::new(None));
    let at_report = {
        let (published_at_report, published) = (published_at_report.clone(), published.clone());
        Arc::new(move || *published_at_report.lock().unwrap() = Some(published()))
    };
    install_monitor(&mut coordinator, &root, Vec::new(), Some(at_report));
    let in_flight = Arc::new(Mutex::new(None));
    let pause = {
        let in_flight = in_flight.clone();
        let signal = coordinator.member_failure_signal();
        let requester = coordinator.fixture_invalidation_requester();
        let (root, published) = (root.clone(), published.clone());
        Box::new(move || {
            let early = published();
            let seen = observe_in_flight(&signal, &requester, &root);
            *in_flight.lock().unwrap() = Some((early, seen));
        })
    };
    *REGISTRY_BLOB_PAUSE.lock().unwrap() = Some(pause);
    let outcome =
        coordinator.acquire_image("request-one", &format!("ghcr.io/openkit/worker@{digest}"));
    let (early, seen) =
        in_flight.lock().unwrap().take().unwrap_or_else(|| {
            panic!("{label}: the acquisition did not reach its registry download")
        });
    assert!(
        !early,
        "{label}: the image was published before its download"
    );
    assert_fence_waited(label, &seen);
    // The fixture has no private Docker daemon, so the command stops at its import, after the publication.
    assert_eq!(
        outcome.err(),
        Some("image.acquire import failed"),
        "{label}: the registered acquisition did not run to its import"
    );
    assert!(
        published(),
        "{label}: the registered acquisition did not publish"
    );
    let report = joined_report(&mut coordinator, &root, label);
    assert_eq!(
        report["complete"], true,
        "{label}: a drained write must leave a normal complete report"
    );
    assert_eq!(
        *published_at_report.lock().unwrap(),
        Some(true),
        "{label}: the report was started before the image was published"
    );
    drop(coordinator);
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn image_acquire_after_fence_keeps_damaged_content_and_healthy_acquire_removes_it() {
    for fenced in [true, false] {
        let label = "image-damaged";
        let root = fresh_root(label);
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
        coordinator.fixture_invalidation_reports(&root);
        let archive = test_oci_archive(b"fixture");
        let digest = oci_manifest_digest(&archive).unwrap();
        let source = root.join("fixture.tar");
        fs::write(&source, archive).unwrap();
        coordinator
            .image_store
            .admit_oci_file(
                &digest,
                fs::File::open(&source).unwrap(),
                StoreLineage::LocalArchive(digest.clone()),
                1,
            )
            .unwrap();
        let (content, index) = image_entry(&root, &digest);
        assert!(content.is_file() && index.is_file());
        // The stored bytes no longer match the digest that names them. A verifying read removes such an entry.
        fs::write(&content, b"damaged fixture").unwrap();
        if fenced {
            fence_first(&mut coordinator, &root);
        }
        let before = names_below(&root);
        let outcome = coordinator.acquire_image("request-one", &digest);
        if fenced {
            assert_image_command_refused(label, &root, &mut coordinator, &before);
            assert_eq!(fs::read(&content).unwrap(), b"damaged fixture", "{label}");
            assert_eq!(outcome.err(), Some(IMAGE_ACQUIRE_REFUSED), "{label}");
        } else {
            assert_eq!(
                outcome.err(),
                Some("image.acquire import failed"),
                "{label}"
            );
            assert!(
                !content.exists() && !index.exists(),
                "{label}: the healthy control did not reach the removal of the damaged entry"
            );
        }
        drop(coordinator);
        fs::remove_dir_all(root).unwrap();
    }
}

/// The fixture has no private Docker daemon, so a healthy build stops at its capability probe, before it reads the Store. The control therefore proves only that the same command starts its build while the Epoch is healthy. The registration is at the command entry and precedes every Store operation of the build.
#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn image_build_after_fence_starts_nothing_and_healthy_build_starts() {
    for fenced in [true, false] {
        let label = "image-build";
        let root = fresh_root(label);
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
        coordinator.fixture_invalidation_reports(&root);
        let dockerfile = "FROM scratch\n";
        let definition = BuildDefinition {
            context_ref: EMPTY_BUILD_CONTEXT_REF.into(),
            context_digest: EMPTY_BUILD_CONTEXT_DIGEST.into(),
            dockerfile: dockerfile.into(),
            arguments: Vec::new(),
            egress_grants: BTreeSet::from(["registry.npmjs.org".to_string()]),
            time_limit: Duration::from_secs(600),
            output_limit_bytes: 1024,
            layer_limit: 4,
        };
        if fenced {
            fence_first(&mut coordinator, &root);
        }
        let before = names_below(&root);
        let outcome = coordinator.execute_image_build(
            "request-one",
            &format!("sha256:{:x}", Sha256::digest(dockerfile.as_bytes())),
            &format!("sha256:{:x}", Sha256::digest(b"{}")),
            definition,
        );
        if fenced {
            assert_image_command_refused(label, &root, &mut coordinator, &before);
            assert_eq!(outcome.err(), Some(IMAGE_BUILD_REFUSED), "{label}");
        } else {
            assert_eq!(
                outcome.err(),
                Some("image.build failed"),
                "{label}: the healthy control did not start its build"
            );
        }
        drop(coordinator);
        fs::remove_dir_all(root).unwrap();
    }
}

/// One retained association held by the original writer, with the real SDK client connected to the fixture Gateway peer.
struct Original {
    root: PathBuf,
    coordinator: EpochCoordinator,
    receiver: Arc<CreateGatewayFixture>,
    record: serde_json::Value,
    held: serde_json::Value,
    _tls: ProviderTlsFixture,
}

impl Original {
    async fn connect(label: &str, case: &'static str) -> Self {
        let root = fresh_root(label);
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
        let (_, volume) =
            stored_association(&coordinator.persistent_volumes, STORAGE_REF, ADDRESS, 1);
        fs::write(volume.join("retained"), b"original bytes").unwrap();
        let held = retained_binding_observation(coordinator.inspect_storage(STORAGE_REF, 1));
        assert_eq!(held["state"], "attached");
        coordinator.fixture_invalidation_reports(&root);
        coordinator.fixture_image_probe("/usr/bin/true".into());
        let tls = ProviderTlsFixture::new();
        let mut record = origin_storage_record(coordinator.physical_epoch(), STORAGE_REF, 1);
        record["providerGatewayRef"] = tls.gateway_ref.clone().into();
        record["createPrincipalRef"] = tls.principal_ref.clone().into();
        record["providerWorkspace"] = "original-workspace".into();
        record["createDeadline"] = "2099-01-01T00:00:00Z".into();
        let receiver = tls.receiver(case, Some(record.clone())).await;
        let mut client = tls.provider("different-current-workspace");
        tls.connect(&mut client, &receiver).await.unwrap();
        client.provider_readiness().await.unwrap();
        coordinator.fixture_bound_gateway(client);
        Self {
            root,
            coordinator,
            receiver: Arc::new(receiver),
            record,
            held,
            _tls: tls,
        }
    }

    /// Delivers the writable mounts through the real Create owner.
    fn create(&mut self) -> Result<LifecycleEffectOutput, LifecycleEffectError> {
        let placement = OriginalPlacement::from_record(&self.record).unwrap();
        let request = LifecycleEffectRequest::new(
            placement.create_operation,
            placement.create_attempt,
            ADDRESS,
            LifecycleEffectKind::CreateSandbox,
        );
        self.coordinator.execute_lifecycle_effect(
            &request,
            Some(openshell_sdk::SandboxSpec {
                name: Some(ADDRESS.into()),
                image: Some("fixture-image".into()),
                ..Default::default()
            }),
            Some(openshell_sdk::raw::proto::SandboxPolicy::default()),
            Vec::new(),
            None,
            (
                &placement,
                Some(tokio::time::Instant::now() + Duration::from_secs(3)),
            ),
        )
    }

    /// Starts the original writer again through the real Carry owner.
    fn carry(&mut self) -> Result<LifecycleEffectOutput, LifecycleEffectError> {
        let mut record = self.record.clone();
        record["providerNativeId"] = "native-id".into();
        let placement = OriginalPlacement::from_record(&record).unwrap();
        let request = LifecycleEffectRequest::new(
            "original-open",
            "fixture-integration-binding",
            ADDRESS,
            LifecycleEffectKind::OpenBridge,
        );
        self.coordinator.execute_lifecycle_effect(
            &request,
            None,
            None,
            Vec::new(),
            Some(WorkerBootstrapRequest {
                sandbox_id: "native-id".into(),
                request_id: "original-open".into(),
                sandbox_integration_binding_ref: "fixture-integration-binding".into(),
                sandbox_binding_ref: "fixture-sandbox-binding".into(),
            }),
            (&placement, None),
        )
    }

    /// Imports one valid empty file into the retained `turn-inputs` slot through the real import owner.
    fn import(&mut self) -> Result<EffectCarriage, &'static str> {
        let stage =
            crate::file_transfer::FileStage::create(&self.root.join("import-staging"), 0, 0)
                .unwrap();
        let entry = ImportEntry::File {
            executable: false,
            file: stage.complete(None).unwrap(),
        };
        self.coordinator.import_reference(
            &"a".repeat(64),
            "turn-inputs",
            Path::new("note.txt"),
            &entry,
        )
    }

    fn methods(&self) -> Vec<String> {
        self.receiver
            .calls
            .lock()
            .unwrap()
            .iter()
            .map(|(method, _)| method.clone())
            .collect()
    }

    fn calls(&self, method: &str) -> usize {
        self.methods()
            .iter()
            .filter(|called| called.as_str() == method)
            .count()
    }

    /// Requires the original writer, its retained bytes and the absence of any Delete.
    fn assert_writer_held(&self, label: &str) {
        assert_eq!(
            retained_binding_observation(self.coordinator.inspect_storage(STORAGE_REF, 1)),
            self.held,
            "{label}: the original writer was released"
        );
        assert_eq!(
            self.receiver.delete_arrivals(),
            0,
            "{label}: a Delete was sent"
        );
    }

    /// Ends the peer, drops the coordinator and requires the same writer after reopen.
    fn close(self, label: &str) {
        self.receiver.peer.abort();
        drop(self.coordinator);
        let reopened = test_store(&self.root.join("volumes"));
        assert_eq!(
            retained_binding_observation(reopened.inspect(STORAGE_REF, 1)),
            self.held,
            "{label}: the original writer changed after reopen"
        );
        fs::remove_dir_all(self.root).unwrap();
    }
}

fn sdk_runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap()
}

/// Runs `call` on this thread. A controller waits until `method` reached the peer, fails the real monitor, observes it while the call stays in flight, and then runs `release`.
fn in_flight_sdk_call<T>(
    original: &mut Original,
    method: &'static str,
    release: impl FnOnce(&CreateGatewayFixture) + Send + 'static,
    call: impl FnOnce(&mut Original) -> T,
) -> (T, InFlight) {
    let before = original.calls(method);
    let receiver = original.receiver.clone();
    let signal = original.coordinator.member_failure_signal();
    let requester = original.coordinator.fixture_invalidation_requester();
    let root = original.root.clone();
    let controller = std::thread::spawn(move || {
        let arrived = wait_until(Duration::from_secs(10), || {
            let calls = receiver.calls.lock().unwrap();
            calls.iter().filter(|(called, _)| called == method).count() > before
        });
        if !arrived {
            receiver.peer.abort();
            panic!("{method} did not reach the Gateway peer");
        }
        let seen = observe_in_flight(&signal, &requester, &root);
        release(&receiver);
        seen
    });
    let outcome = call(original);
    (outcome, controller.join().expect("in-flight controller"))
}

#[test]
fn import_after_fence_submits_nothing_and_healthy_import_submits_once() {
    on_create_fixture_stack(|| {
        sdk_runtime().block_on(async {
            for fenced in [true, false] {
                let mut original = Original::connect("import-order", "incarnation-owned").await;
                assert!(original.create().is_ok());
                let before = retained_bytes(&original.root);
                if fenced {
                    fence_first(&mut original.coordinator, &original.root);
                }
                // The peer holds the receipt of a submitted import until this release. Release it in both cases: an import that is submitted after the fence then returns and fails the assertions below.
                original.receiver.release_exec_receipt(EMPTY_FILE_RECEIPT);
                let outcome = original.import();
                if fenced {
                    assert_eq!(outcome.err(), Some("reference.import failed or unknown"));
                    assert_eq!(
                        original.calls("ExecSandboxInteractive"),
                        0,
                        "an import was submitted to the SDK after the fence"
                    );
                    assert_eq!(retained_bytes(&original.root), before);
                } else {
                    assert!(
                        outcome.is_ok(),
                        "the healthy control did not settle its import"
                    );
                    assert_eq!(original.calls("ExecSandboxInteractive"), 1);
                }
                original.assert_writer_held("import-order");
                original.close("import-order");
            }
        });
    });
}

#[test]
fn create_delivery_after_fence_submits_nothing_and_healthy_create_submits() {
    on_create_fixture_stack(|| {
        sdk_runtime().block_on(async {
            for fenced in [true, false] {
                let mut original = Original::connect("create-order", "incarnation-owned").await;
                let before = original.methods();
                if fenced {
                    fence_first(&mut original.coordinator, &original.root);
                }
                let outcome = original.create();
                if fenced {
                    assert!(matches!(
                        outcome,
                        Err(LifecycleEffectError::Epoch(EpochFault::IdentityMismatch))
                    ));
                    assert_eq!(
                        original.methods(),
                        before,
                        "Create reached the SDK after the fence"
                    );
                    assert!(original.coordinator.current_sandbox.is_none());
                } else {
                    assert!(outcome.is_ok());
                    assert_eq!(original.calls("CreateSandbox"), 1);
                }
                original.assert_writer_held("create-order");
                original.close("create-order");
            }
        });
    });
}

#[test]
fn carry_delivery_after_fence_submits_nothing_and_healthy_carry_reaches_start() {
    on_create_fixture_stack(|| {
        sdk_runtime().block_on(async {
            for fenced in [true, false] {
                let mut original =
                    Original::connect("carry-order", "incarnation-carry-start-unavailable").await;
                assert!(original.create().is_ok());
                let before = original.methods();
                if fenced {
                    fence_first(&mut original.coordinator, &original.root);
                }
                let outcome = original.carry();
                if fenced {
                    assert!(matches!(
                        outcome,
                        Err(LifecycleEffectError::Epoch(EpochFault::IdentityMismatch))
                    ));
                    assert_eq!(
                        original.methods(),
                        before,
                        "Carry reached the SDK after the fence"
                    );
                } else {
                    // The fixture refuses the Start, which is the same boundary the fenced case must not reach.
                    assert!(outcome.is_err());
                    assert_eq!(original.calls("ExecSandbox"), 1);
                }
                original.assert_writer_held("carry-order");
                original.close("carry-order");
            }
        });
    });
}

#[test]
fn held_create_and_carry_delivery_keep_the_marker_and_the_report_waiting() {
    on_create_fixture_stack(|| {
        sdk_runtime().block_on(async {
            for (label, case, method) in [
                (
                    "create-in-flight",
                    "incarnation-create-held",
                    "CreateSandbox",
                ),
                (
                    "carry-in-flight",
                    "incarnation-carry-start-held",
                    "ExecSandbox",
                ),
            ] {
                let mut original = Original::connect(label, case).await;
                if method == "ExecSandbox" {
                    assert!(original.create().is_ok());
                }
                let (outcome, seen) = in_flight_sdk_call(
                    &mut original,
                    method,
                    |receiver| receiver.peer.abort(),
                    |original| {
                        if method == "CreateSandbox" {
                            original.create()
                        } else {
                            original.carry()
                        }
                    },
                );
                assert_fence_waited(label, &seen);
                assert!(
                    outcome.is_err(),
                    "{label}: a delivery that lost its reply published success"
                );
                joined_report(&mut original.coordinator, &original.root, label);
                original.assert_writer_held(label);
                original.close(label);
            }
        });
    });
}

#[test]
fn accepted_import_with_normal_receipt_ends_before_the_marker_and_the_report() {
    on_create_fixture_stack(|| {
        sdk_runtime().block_on(async {
            let label = "import-receipt";
            let mut original = Original::connect(label, "incarnation-owned").await;
            let receipt_sent = Arc::new(AtomicBool::new(false));
            let receipt_at_report = Arc::new(Mutex::new(None));
            let at_report = {
                let (sent, seen) = (receipt_sent.clone(), receipt_at_report.clone());
                Arc::new(move || *seen.lock().unwrap() = Some(sent.load(Ordering::SeqCst)))
            };
            install_monitor(
                &mut original.coordinator,
                &original.root,
                Vec::new(),
                Some(at_report),
            );
            assert!(original.create().is_ok());
            let (outcome, seen) = in_flight_sdk_call(
                &mut original,
                "ExecSandboxInteractive",
                move |receiver| {
                    receipt_sent.store(true, Ordering::SeqCst);
                    receiver.release_exec_receipt(EMPTY_FILE_RECEIPT);
                },
                Original::import,
            );
            assert_fence_waited(label, &seen);
            assert!(
                outcome.is_ok(),
                "{label}: an import with its exact terminal receipt did not settle"
            );
            let report = joined_report(&mut original.coordinator, &original.root, label);
            assert_eq!(report["complete"], true);
            assert_eq!(
                *receipt_at_report.lock().unwrap(),
                Some(true),
                "{label}: the report was started before the terminal receipt"
            );
            assert_eq!(original.calls("ExecSandboxInteractive"), 1);
            original.assert_writer_held(label);
            original.close(label);
        });
    });
}

#[test]
fn accepted_import_with_lost_receipt_stays_unknown_and_keeps_the_writer() {
    on_create_fixture_stack(|| {
        sdk_runtime().block_on(async {
            let label = "import-lost-receipt";
            let mut original = Original::connect(label, "incarnation-owned").await;
            assert!(original.create().is_ok());
            let before = retained_bytes(&original.root);
            let receiver = original.receiver.clone();
            let controller = std::thread::spawn(move || {
                let accepted = wait_until(Duration::from_secs(10), || {
                    let calls = receiver.calls.lock().unwrap();
                    calls
                        .iter()
                        .any(|(called, _)| called == "ExecSandboxInteractive")
                });
                std::thread::sleep(Duration::from_millis(100));
                let disconnected = Instant::now();
                receiver.peer.abort();
                (accepted, disconnected)
            });
            let outcome = original.import();
            let returned = Instant::now();
            let (accepted, disconnected) = controller.join().unwrap();
            assert!(accepted, "the SDK did not accept the import");
            assert_eq!(
                outcome.err(),
                Some("reference.import failed or unknown"),
                "a lost terminal receipt must stay unknown"
            );
            // The holder ends its registration before it joins the monitor. A holder that waited for itself would return only after the one-second drain limit.
            assert!(
                returned.duration_since(disconnected) < Duration::from_millis(800),
                "the import holder waited for its own registration"
            );
            assert!(original.root.join("fence-started").exists());
            assert_eq!(read_reports(&original.root).len(), 1);
            assert_eq!(
                original.calls("ExecSandboxInteractive"),
                1,
                "an unknown import was sent again"
            );
            original.assert_writer_held(label);
            assert!(
                original.coordinator.current_sandbox.is_some(),
                "the original Sandbox was dropped"
            );
            // No later owner call of this Epoch may send again or take the writer over.
            assert!(original.import().is_err());
            assert_eq!(
                original
                    .coordinator
                    .settle_definite_sandbox_deletion(ADDRESS),
                Err(EpochFault::IdentityMismatch)
            );
            assert_eq!(original.calls("ExecSandboxInteractive"), 1);
            assert_eq!(read_reports(&original.root).len(), 1);
            original.assert_writer_held(label);
            assert_eq!(retained_bytes(&original.root), before);
            original.close(label);
        });
    });
}

/// Holds only the evidence worker, so the test can observe the shared fence deadline.
#[derive(Default)]
struct ExportGate {
    attempts: AtomicUsize,
    released: Mutex<bool>,
    changed: Condvar,
}

impl ExportGate {
    fn block(&self) {
        self.attempts.fetch_add(1, Ordering::SeqCst);
        let mut released = self.released.lock().unwrap();
        while !*released {
            released = self.changed.wait(released).unwrap();
        }
    }

    fn release(&self) {
        *self.released.lock().unwrap() = true;
        self.changed.notify_all();
    }
}

/// What a test saw of a report that its evidence worker held for [`REPORT_HELD`] before the staged write and sync were judged against the budget.
struct HeldReport {
    /// Published reports when the fence ended.
    at_fence_end: usize,
    /// Time from the first failure, as the marker records it, to the end of the hold.
    resumed_after: Duration,
    report: serde_json::Value,
    /// Names in the report directory after the publication.
    names: usize,
}

/// Time for which [`fence_with_held_report`] holds the staged report: more than the second that is left after a full write drain, and less than the whole shared budget.
const REPORT_HELD: Duration = Duration::from_millis(1500);

/// Fails the real monitor and holds its staged report. With `write_in_flight`, a registered write uses the first second of the shared budget, so the hold ends after the shared deadline.
fn fence_with_held_report(label: &str, write_in_flight: bool) -> HeldReport {
    let root = fresh_root(label);
    let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
    let resumed = Arc::new(Mutex::new(None));
    let hold = {
        let resumed = resumed.clone();
        Arc::new(move || {
            std::thread::sleep(REPORT_HELD);
            *resumed.lock().unwrap() = Some(SystemTime::now());
        })
    };
    install_monitor(&mut coordinator, &root, Vec::new(), Some(hold));
    let signal = coordinator.member_failure_signal();
    let write = write_in_flight.then(|| signal.register_write().expect("healthy Epoch"));
    coordinator
        .fixture_invalidation_requester()
        .send(Some(EpochFault::MemberExited(None)))
        .expect("live monitor");
    assert!(wait_until(FLAG_LIMIT, || signal.is_failed()));
    coordinator
        .check_member_liveness()
        .expect_err("the checkpoint must join the fence");
    let at_fence_end = report_count(&root);
    drop(write);
    assert!(
        wait_until(Duration::from_secs(5), || report_count(&root) == 1),
        "{label}: the held export published no report"
    );
    // The marker holds the one time of the first failure, so this time does not depend on when the test thread ran.
    let first_failure = UNIX_EPOCH
        + Duration::from_nanos(
            fs::read_to_string(root.join("fence-started"))
                .unwrap()
                .parse()
                .unwrap(),
        );
    let resumed_after = resumed
        .lock()
        .unwrap()
        .expect("a published report follows the hold")
        .duration_since(first_failure)
        .expect("the hold ends after the first failure");
    let seen = HeldReport {
        at_fence_end,
        resumed_after,
        report: read_reports(&root).remove(0),
        names: names_below(&root.join("reports")).len(),
    };
    drop(coordinator);
    fs::remove_dir_all(root).unwrap();
    seen
}

/// The staged write and sync finish after the shared deadline, because a registered write used the first second. The fence does not wait for that finish, and the report must not claim that the staged write and sync finished inside the budget.
#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn report_first_published_after_the_shared_deadline_is_incomplete() {
    let seen = fence_with_held_report("late-publication", true);
    assert!(
        seen.resumed_after >= Duration::from_secs(2),
        "the hold ended {:?} after the failure: it did not pass the shared deadline",
        seen.resumed_after
    );
    assert_eq!(
        seen.at_fence_end, 0,
        "the fence waited for the report or a report was published before the hold ended"
    );
    assert_eq!(
        seen.report["complete"], false,
        "a report whose staged write and sync finished after the shared deadline claimed completeness"
    );
    assert_eq!(
        seen.report["fields"],
        serde_json::json!({}),
        "an incomplete report kept the fields of the complete one"
    );
    assert_eq!(seen.names, 1, "the publication left its staged file");
}

/// Control for the test above: the same hold with no write in flight ends inside the shared budget, so the staged write and sync finish inside the budget and the report keeps its claim.
#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn report_published_inside_the_shared_deadline_stays_complete() {
    let seen = fence_with_held_report("publication-control", false);
    assert!(
        seen.resumed_after < Duration::from_secs(2),
        "the hold ended {:?} after the failure: it was not inside the shared budget",
        seen.resumed_after
    );
    assert_eq!(
        seen.at_fence_end, 1,
        "the fence ended before a report that was in time"
    );
    assert_eq!(
        seen.report["complete"], true,
        "a report whose staged write and sync finished inside the budget lost its completeness"
    );
    assert_eq!(seen.names, 1, "the publication left its staged file");
}

/// Exits at the fence deadline with the failure worker held in its write drain.
#[tokio::test]
async fn first_fence_stage_process_child() {
    let Some(root) = std::env::var_os("NANOHOST_FIXTURE_SLOW_DRAIN_ROOT") else {
        return;
    };
    let root = PathBuf::from(root);
    let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
    install_skewed_monitor(
        &mut coordinator,
        &root,
        Vec::new(),
        None,
        Some(("drain-wait-armed", Duration::from_secs(4))),
    );
    let signal = coordinator.member_failure_signal();
    let _write = signal.register_write().expect("healthy Epoch");
    let before = Instant::now();
    coordinator.monitor.fence(EpochFault::IdentityMismatch);
    assert!(before.elapsed() >= crate::epoch_evidence::EXPORT_TIMEOUT);
    std::process::exit(79);
}

/// Recovers the first-failure timestamp after the process stops before the drain returns.
#[tokio::test]
async fn restart_recovers_first_failure_staged_before_a_drain_that_outlasts_the_fence() {
    let root = fresh_root("restart-after-slow-drain");
    let state = root.join("state");
    let run = root.join("run");
    fs::create_dir_all(state.join("epoch-prior")).unwrap();
    fs::create_dir(&run).unwrap();
    let before = SystemTime::now();
    let output = Command::new("setsid")
        .args(["-w", "nice", "-n", "19"])
        .arg(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "epoch_coordinator::write_order_tests::first_fence_stage_process_child",
            "--test-threads=1",
        ])
        .env("NANOHOST_FIXTURE_SLOW_DRAIN_ROOT", &root)
        .output()
        .unwrap();
    assert_eq!(
        output.status.code(),
        Some(79),
        "child: {} {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let marker_path = root.join("fence-started");
    assert!(
        !marker_path.exists(),
        "the worker must still be in its drain at exit"
    );
    let marker = RebuildMarker::new(marker_path);
    let first = crate::epoch_evidence::observe_recovery_at(&state, &marker)
        .unwrap()
        .fence_started
        .expect("restart lost the staged first failure");
    assert!(first >= before && first < SystemTime::now());
    let now = first + Duration::from_secs(301);
    let mut evidence = EpochEvidenceWriter::new(root.join("restart-reports")).unwrap();
    let (reopened, _) =
        crate::prepare_epoch_rebuild(&state, &run, &marker, &mut evidence, now).unwrap();
    assert_eq!(reopened, Some(now));
    assert!(root.join("state-recovery").is_dir());
    fs::remove_dir_all(root).unwrap();
}

/// Holds publication after the staged write, sync, and deadline check. Member termination must finish while publication is still held.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn report_staged_and_synced_inside_budget_stays_complete_after_termination_and_late_publish()
{
    let root = fresh_root("publish-after-termination");
    let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
    let mut evidence = EpochEvidenceWriter::new(root.join("reports")).unwrap();
    let (staged_tx, staged_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let release_rx = Mutex::new(release_rx);
    evidence.schedule_point = Some(Arc::new(move |point| {
        if point == "before-evidence-publish" {
            staged_tx.send(Instant::now()).unwrap();
            release_rx
                .lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(8))
                .unwrap();
        }
    }));
    let member = Command::new("sleep").arg("600").spawn().unwrap();
    let process = PathBuf::from(format!("/proc/{}", member.id()));
    install_evidence_monitor(&mut coordinator, &root, vec![member], evidence);
    assert!(process.exists(), "the fixture member must be observable");
    let requested = Instant::now();
    coordinator
        .fixture_invalidation_requester()
        .send(Some(EpochFault::IdentityMismatch))
        .expect("live monitor");
    let staged = staged_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("staged and synced report");
    assert!(staged.duration_since(requested) < EXPORT_TIMEOUT);
    coordinator
        .check_member_liveness()
        .expect_err("the checkpoint must join the fence");
    assert!(
        !process.exists(),
        "member termination must finish before publication"
    );
    assert_eq!(report_count(&root), 0, "publication must still be held");
    // The first failure preceded staging. Holding for the budget from staging puts release past the actual deadline.
    std::thread::sleep((staged + EXPORT_TIMEOUT).saturating_duration_since(Instant::now()));
    release_tx.send(()).expect("evidence worker is still held");
    assert!(
        wait_until(Duration::from_secs(5), || report_count(&root) == 1),
        "the released worker must publish one report"
    );
    let report = read_reports(&root).remove(0);
    assert_eq!(
        report["complete"], true,
        "publication after the deadline changed staged completeness"
    );
    assert_eq!(names_below(&root.join("reports")).len(), 1);
    drop(coordinator);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn blocked_import_receipt_gets_one_report_attempt_and_the_shared_deadline() {
    assert_blocked_import_receipt_keeps_the_shared_deadline("import-blocked-receipt", None);
}

/// The evidence worker starts 600 ms after the failure. It must measure from the failure, not from its own start.
#[test]
fn blocked_import_receipt_keeps_the_shared_deadline_when_the_evidence_worker_starts_late() {
    assert_blocked_import_receipt_keeps_the_shared_deadline(
        "import-blocked-receipt-late-worker",
        Some(("evidence-worker-start", Duration::from_millis(600))),
    );
}

/// The monitor is descheduled for 950 ms immediately after the failure is visible to other threads. The marker time and the member termination must still be those of the failure: its time is taken before it is published.
#[test]
fn blocked_import_receipt_keeps_the_shared_deadline_when_the_monitor_resumes_late() {
    assert_blocked_import_receipt_keeps_the_shared_deadline(
        "import-blocked-receipt-late-monitor",
        Some(("failure-published", Duration::from_millis(950))),
    );
}

/// The evidence worker is descheduled for 600 ms between the computation of a drain wait and its start. It resumes inside the first second, so the drain must still end at the end of that second.
#[test]
fn blocked_import_receipt_keeps_the_shared_deadline_when_the_drain_wait_starts_late() {
    assert_blocked_import_receipt_keeps_the_shared_deadline(
        "import-blocked-receipt-late-drain-wait",
        Some(("drain-wait-armed", Duration::from_millis(600))),
    );
}

/// The monitor is descheduled for 950 ms between the computation of a termination wait and its start. It resumes about one second before the deadline, so it must not wait for the time that was left before the pause.
#[test]
fn blocked_import_receipt_keeps_the_shared_deadline_when_the_termination_wait_starts_late() {
    assert_blocked_import_receipt_keeps_the_shared_deadline(
        "import-blocked-receipt-late-termination-wait",
        Some(("termination-wait-armed", Duration::from_millis(950))),
    );
}

/// Holds the terminal receipt of an accepted import past the whole budget and requires a write drain that ends with the first second, one report attempt, an incomplete report, the first failure time in the marker, and member termination at the one deadline that starts at the failure.
fn assert_blocked_import_receipt_keeps_the_shared_deadline(
    label: &'static str,
    skew: Option<ScheduleSkew>,
) {
    on_create_fixture_stack(move || {
        sdk_runtime().block_on(async {
            let mut original = Original::connect(label, "incarnation-owned").await;
            let gate = Arc::new(ExportGate::default());
            let member = Command::new("sleep").arg("600").spawn().unwrap();
            let pid = member.id();
            let held_export = gate.clone();
            install_skewed_monitor(
                &mut original.coordinator,
                &original.root,
                vec![member],
                Some(Arc::new(move || held_export.block())),
                skew,
            );
            assert!(original.create().is_ok());
            let receiver = original.receiver.clone();
            let signal = original.coordinator.member_failure_signal();
            let requester = original.coordinator.fixture_invalidation_requester();
            let marker = original.root.join("fence-started");
            let observed_gate = gate.clone();
            let observed_marker = marker.clone();
            let controller = std::thread::spawn(move || {
                let accepted = wait_until(Duration::from_secs(10), || {
                    let calls = receiver.calls.lock().unwrap();
                    calls
                        .iter()
                        .any(|(called, _)| called == "ExecSandboxInteractive")
                });
                requester
                    .send(Some(EpochFault::IdentityMismatch))
                    .expect("live monitor");
                let flagged = wait_until(FLAG_LIMIT, || signal.is_failed());
                let failed = Instant::now();
                let failed_wall = SystemTime::now();
                std::thread::sleep(HELD);
                let marker_while_draining = observed_marker.exists();
                let attempts_while_draining = observed_gate.attempts.load(Ordering::SeqCst);
                let _ = wait_until(Duration::from_secs(3), || observed_marker.exists());
                let drained_after = failed.elapsed();
                let reaped = wait_until(Duration::from_secs(8), || {
                    !Path::new(&format!("/proc/{pid}")).exists()
                });
                let fenced_after = failed.elapsed();
                let attempts_at_fence = observed_gate.attempts.load(Ordering::SeqCst);
                // Member termination ends the Gateway in production. Here the peer ends the held call.
                receiver.peer.abort();
                (
                    accepted && flagged,
                    failed_wall,
                    marker_while_draining,
                    attempts_while_draining,
                    drained_after,
                    reaped,
                    fenced_after,
                    attempts_at_fence,
                )
            });
            let outcome = original.import();
            let (
                failed_in_flight,
                failed_wall,
                marker_while_draining,
                attempts_while_draining,
                drained_after,
                reaped,
                fenced_after,
                attempts_at_fence,
            ) = controller.join().unwrap();
            assert!(
                failed_in_flight,
                "the monitor did not fail while the import was in flight"
            );
            assert!(
                !marker_while_draining && attempts_while_draining == 0,
                "the marker or the report did not wait for the registered import"
            );
            assert!(
                drained_after < Duration::from_millis(1300),
                "the marker was written {drained_after:?} after the first failure: the write drain did not end with the first second"
            );
            assert!(reaped, "the members did not enter termination");
            assert_eq!(
                attempts_at_fence, 1,
                "a drain that reached its limit must still try one report before termination"
            );
            assert!(
                fenced_after >= Duration::from_millis(1500)
                    && fenced_after < Duration::from_millis(2700),
                "the members were terminated {fenced_after:?} after the first failure, not at the shared two-second deadline"
            );
            assert_eq!(
                outcome.err(),
                Some("reference.import failed or unknown"),
                "an import without its terminal receipt published success"
            );
            let recorded = UNIX_EPOCH
                + Duration::from_nanos(fs::read_to_string(&marker).unwrap().parse().unwrap());
            assert!(
                recorded <= failed_wall + Duration::from_millis(250),
                "the marker does not record the first failure time"
            );
            gate.release();
            assert!(
                wait_until(Duration::from_secs(5), || report_count(&original.root) == 1),
                "the held export wrote no report"
            );
            let complete = || {
                fs::read_dir(original.root.join("reports"))
                    .unwrap()
                    .filter_map(|entry| fs::read(entry.unwrap().path()).ok())
                    .filter_map(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
                    .map(|report| report["complete"].clone())
                    .next()
            };
            assert!(wait_until(Duration::from_secs(5), || complete().is_some()));
            assert_eq!(
                complete(),
                Some(serde_json::Value::Bool(false)),
                "a report that passed the shared deadline claimed completeness"
            );
            // A later fence request replays neither the report nor the budget.
            original.coordinator.monitor.fence(EpochFault::IdentityMismatch);
            assert_eq!(gate.attempts.load(Ordering::SeqCst), 1);
            assert_eq!(report_count(&original.root), 1);
            assert_eq!(original.calls("ExecSandboxInteractive"), 1);
            original.assert_writer_held(label);
            original.close(label);
        });
    });
}

/// A complete Core `sandbox.create` command that reattaches the detached association at generation 2, with the real SDK client connected to the fixture Gateway peer.
async fn original_create_command(
    coordinator: &mut EpochCoordinator,
    tls: &ProviderTlsFixture,
) -> (
    crate::nanocore_session::PolledEffectCommand,
    CreateGatewayFixture,
) {
    let layout = stored_layout();
    let payload = serde_json::json!({
        "backendSessionId": "nh-0123456789abcdef-0123456789abcdef",
        "packageSnapshotId": "original-package",
        "leaseId": "attempt_019af584-1234-7abc-8123-456789abcdef",
        "imageDigest": format!("sha256:{}", "a".repeat(64)),
        "credentialBindings": [], "environment": {},
        "policyIntent": {"additionalFilesystemGrants": [], "additionalNetworkEndpoints": []},
        "storage": {
            "storageRef": STORAGE_REF, "scopeDigest": format!("sha256:{}", "b".repeat(64)),
            "attachmentGeneration": 2, "layoutDigest": layout.layout_digest(),
            "targets": [{"target": "/workspace", "volumeRef": format!("{STORAGE_REF}-volume")}],
        },
    });
    // The keys are ASCII and the numbers are safe integers, so these bytes equal Core's canonical payload.
    let digest = format!(
        "sha256:{:x}",
        Sha256::digest(serde_json::to_vec(&payload).unwrap())
    );
    let request_id = "a".repeat(64);
    let mut record = origin_storage_record(coordinator.physical_epoch(), STORAGE_REF, 2);
    record["createPayloadDigest"] = digest.into();
    record["createOperationId"] = request_id.clone().into();
    record["providerGatewayRef"] = tls.gateway_ref.clone().into();
    record["createPrincipalRef"] = tls.principal_ref.clone().into();
    record["createDeadline"] = "2099-01-01T00:00:00Z".into();
    let receiver = tls
        .receiver("incarnation-owned", Some(record.clone()))
        .await;
    let mut client = tls.provider("default");
    tls.connect(&mut client, &receiver).await.unwrap();
    client.provider_readiness().await.unwrap();
    coordinator.fixture_bound_gateway(client);
    coordinator.fixture_storage_layout = Some(layout);
    let mut input = payload;
    input["requestId"] = request_id.clone().into();
    input["placement"] = record;
    let command = crate::nanocore_session::PolledEffectCommand {
        kind: RuntimeEffectKind::CreateSandbox,
        request_id,
        input,
        file_data: None,
        admission_failure: None,
        trace_context: opentelemetry::Context::new(),
    };
    (command, receiver)
}

/// The session loop runs an effect, asks the liveness checkpoint, and only then classifies the effect result. This test runs the first two steps with the real owners. The storage refusal text is one that the classification reports as a definite Create failure, so the checkpoint must return the member fault while the fence is still in progress.
#[test]
fn create_refused_inside_the_fence_gets_the_member_fault_before_any_result() {
    on_create_fixture_stack(|| {
        sdk_runtime().block_on(async {
            for fenced in [true, false] {
                let label = "create-refused-in-fence";
                let root = fresh_root(label);
                let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root);
                detached_association(&mut coordinator, ADDRESS);
                let tls = ProviderTlsFixture::new();
                let (mut command, receiver) =
                    original_create_command(&mut coordinator, &tls).await;
                let creates = || {
                    let calls = receiver.calls.lock().unwrap();
                    calls
                        .iter()
                        .filter(|(method, _)| method == "CreateSandbox")
                        .count()
                };
                let gate = Arc::new(ExportGate::default());
                let held_export = gate.clone();
                install_monitor(
                    &mut coordinator,
                    &root,
                    Vec::new(),
                    Some(Arc::new(move || held_export.block())),
                );
                if !fenced {
                    // The same command is a valid Create while the Epoch is healthy.
                    let executed = crate::execute_effect_command(&mut coordinator, &mut command);
                    assert!(executed.is_ok(), "{label}: the healthy control was refused");
                    assert_eq!(coordinator.check_member_liveness(), Ok(()));
                    assert_eq!(creates(), 1);
                    assert_eq!(
                        coordinator.inspect_storage(STORAGE_REF, 2)["state"],
                        "attached"
                    );
                } else {
                    let signal = coordinator.member_failure_signal();
                    coordinator
                        .fixture_invalidation_requester()
                        .send(Some(EpochFault::MemberExited(None)))
                        .expect("live monitor");
                    assert!(wait_until(FLAG_LIMIT, || signal.is_failed()));
                    // The monitor has decided the failure. It cannot end its fence before the gate opens.
                    assert!(
                        wait_until(Duration::from_secs(2), || {
                            gate.attempts.load(Ordering::SeqCst) == 1
                        }),
                        "{label}: the monitor did not reach its report"
                    );
                    let before = retained_bytes(&root);
                    let executed = crate::execute_effect_command(&mut coordinator, &mut command);
                    assert_eq!(executed.err(), Some(STORAGE_WRITE_EPOCH_FENCED), "{label}");
                    assert_eq!(creates(), 0, "{label}: a Create was submitted after the fence");
                    assert_eq!(
                        retained_bytes(&root),
                        before,
                        "{label}: a write reached retained storage after the fence"
                    );
                    assert_eq!(
                        report_count(&root),
                        0,
                        "{label}: the fence ended before the checkpoint was asked"
                    );
                    let opener = {
                        let gate = gate.clone();
                        std::thread::spawn(move || {
                            std::thread::sleep(HELD);
                            gate.release();
                        })
                    };
                    let liveness = coordinator.check_member_liveness();
                    opener.join().unwrap();
                    assert_eq!(
                        liveness,
                        Err(EpochFault::MemberExited(None)),
                        "{label}: a Create that the failed Epoch refused passed the liveness checkpoint, so its refusal would be published as a definite failure"
                    );
                    assert!(
                        coordinator.monitor.worker.is_none() && report_count(&root) == 1,
                        "{label}: the checkpoint returned before the fence ended"
                    );
                    assert_eq!(
                        coordinator.inspect_storage(STORAGE_REF, 1)["state"],
                        "available"
                    );
                }
                gate.release();
                receiver.peer.abort();
                drop(coordinator);
                fs::remove_dir_all(root).unwrap();
            }
        });
    });
}

/// First-materialization witnesses on the composed Create route; they reuse this file's fixtures.
#[path = "first_materialization_tests.rs"]
mod first_materialization_tests;
