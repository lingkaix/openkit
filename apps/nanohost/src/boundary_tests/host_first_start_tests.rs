//! Nothing that a cut-off first start or an earlier installation left behind blocks the start of the Host.

use std::fs::{self, OpenOptions};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

use super::session_test_peer::FixtureRoot;
use crate::epoch_runtime::EpochCoordinator;
use crate::exec_core::ReceiptStore;

fn leave_private_file(path: &Path, bytes: &[u8]) {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .unwrap();
    fs::write(path, bytes).unwrap();
}

#[tokio::test]
async fn a_cut_off_first_start_goes_on_and_a_store_with_history_does_not_begin_again() {
    let root = FixtureRoot::new("host-first-start");
    let inputs = crate::tests::loopback_session_inputs(&root.0, "http://127.0.0.1:1");
    let (host, _) = EpochCoordinator::collection_fixture(&root.0);
    let open = |receipts: &Path| {
        ReceiptStore::open(
            receipts,
            &root.0.join("no-volumes"),
            &inputs.rebuild_marker,
            &inputs.selection_context,
            host.physical_epoch(),
        )
    };
    for (name, left_behind) in [
        ("lock-only", None),
        ("empty-draft", Some(&b""[..])),
        ("half-draft", Some(&b"{\"schemaVersion\":1,"[..])),
    ] {
        // A real first start makes the folder. Then only what the cut left stays.
        let receipts = root.0.join(name);
        drop(open(&receipts).expect("first start"));
        fs::remove_file(receipts.join(".store-identity.json")).unwrap();
        if let Some(bytes) = left_behind {
            leave_private_file(&receipts.join(".store-identity.tmp"), bytes);
        }

        let store = open(&receipts).expect("the start after the cut");
        let instance = store.instance_id().to_owned();
        drop(store);
        assert_eq!(
            open(&receipts).expect("a later start").instance_id(),
            instance
        );
    }

    // Here the identity was lost after work: a new one would hide the receipts of that work.
    let receipts = root.0.join("with-history");
    drop(open(&receipts).expect("first start"));
    fs::remove_file(receipts.join(".store-identity.json")).unwrap();
    leave_private_file(&receipts.join(format!("{}.json", "a".repeat(64))), b"{}");
    assert!(open(&receipts).is_err());
}

#[tokio::test]
async fn missing_store_identity_with_external_history_refuses_a_new_instance() {
    let root = FixtureRoot::new("external-history");
    let inputs = crate::tests::loopback_session_inputs(&root.0, "http://127.0.0.1:1");
    let (host, _) = EpochCoordinator::collection_fixture(&root.0);
    let volumes = root.0.join("volume-root");
    for (name, fenced) in [("marker", true), ("volume", false)] {
        let receipts = root.0.join(name);
        let open = || {
            ReceiptStore::open(
                &receipts,
                &volumes,
                &inputs.rebuild_marker,
                &inputs.selection_context,
                host.physical_epoch(),
            )
        };
        drop(open().expect("first start"));
        if fenced {
            crate::epoch_runtime::record_fence_started_at(
                &inputs.rebuild_marker,
                std::time::SystemTime::now(),
            )
            .unwrap();
        } else {
            let store = crate::durable_store::tests::test_store(&volumes);
            crate::durable_store::tests::stored_association(
                &store,
                "storage-one",
                "sandbox-one",
                1,
            );
        }
        let identity = receipts.join(".store-identity.json");
        fs::remove_file(&identity).unwrap();
        assert!(
            open().is_err(),
            "{name} history must prevent a fresh identity"
        );
        assert!(!identity.exists());
        if fenced {
            crate::epoch_runtime::clear_fence_started_at(&inputs.rebuild_marker).unwrap();
        }
    }
}

#[tokio::test]
async fn reopening_requires_the_original_deployment_and_identity() {
    let root = FixtureRoot::new("receipt-installation");
    let inputs = crate::tests::loopback_session_inputs(&root.0, "http://127.0.0.1:1");
    let (host, _) = EpochCoordinator::collection_fixture(&root.0);
    let open = |context: &crate::exec_core::CredentialSelectionContext| {
        ReceiptStore::open(
            &root.0.join("receipts"),
            &root.0.join("no-volumes"),
            &inputs.rebuild_marker,
            context,
            host.physical_epoch(),
        )
    };
    let original = &inputs.selection_context;
    let instance = open(original).unwrap().instance_id().to_owned();
    let mut deployment = original.clone();
    deployment.deployment_id = "deployment-other".to_owned();
    let mut identity = original.clone();
    identity.identity_id = "integration_nanohost_other".to_owned();
    for wrong in [deployment, identity] {
        assert!(open(&wrong).is_err());
        assert_eq!(open(original).unwrap().instance_id(), instance);
    }
}

#[tokio::test]
async fn interrupted_or_unreadable_receipt_is_unknown_after_writer_restart() {
    use crate::exec_core::{GuardedReceiptAdmission, ReceiptKey, SharedReceiptStore};

    let root = FixtureRoot::new("receipt-recovery");
    let inputs = crate::tests::loopback_session_inputs(&root.0, "http://127.0.0.1:1");
    let (host, _) = EpochCoordinator::collection_fixture(&root.0);
    let request_id = "1".repeat(64);
    let incarnation = "sbxi_019af584-0000-7abc-8123-456789abcdef";
    let key = ReceiptKey::Stop {
        delete_request_id: request_id.clone(),
        sandbox_id: incarnation.to_owned(),
        incarnation_id: incarnation.to_owned(),
    };
    for (name, staged) in [("interrupted", true), ("unreadable", false)] {
        let receipts = root.0.join(name);
        let open = || {
            ReceiptStore::open(
                &receipts,
                &root.0.join("no-volumes"),
                &inputs.rebuild_marker,
                &inputs.selection_context,
                host.physical_epoch(),
            )
        };
        let writer = SharedReceiptStore::try_new(open().unwrap()).unwrap();
        assert!(matches!(
            writer.seed_admitted_for_test(&key).unwrap(),
            GuardedReceiptAdmission::First(_)
        ));
        assert_eq!(writer.snapshot().lookup(&request_id).0, "admitted");
        drop(writer);

        // Wait for the real writer to relinquish its lock before damaging its receipt.
        let store = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                match open() {
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        tokio::task::yield_now().await;
                    }
                    result => break result.expect("reopen after writer exit"),
                }
            }
        })
        .await
        .expect("writer released the store");
        drop(store);

        let committed = receipts.join(format!("{request_id}.json"));
        if staged {
            fs::rename(committed, receipts.join(format!(".{request_id}.tmp"))).unwrap();
        } else {
            OpenOptions::new()
                .write(true)
                .open(committed)
                .unwrap()
                .set_len(0)
                .unwrap();
        }

        let recovered = SharedReceiptStore::try_new(open().unwrap()).unwrap();
        let snapshot = recovered.snapshot();
        assert_eq!(snapshot.lookup(&request_id), ("unknown", None), "{name}");
        assert_eq!(snapshot.lookup(&"2".repeat(64)), ("absent", None));
        assert!(snapshot.readback(&key).is_err());
    }
}

#[tokio::test]
async fn a_new_host_starts_beside_what_an_earlier_installation_left() {
    let root = FixtureRoot::new("host-beside-earlier");
    let inputs = crate::tests::loopback_session_inputs(&root.0, "http://127.0.0.1:1");
    let (host, _) = EpochCoordinator::collection_fixture(&root.0);
    let run = root.0.join("earlier-run");
    fs::create_dir_all(run.join("epoch-earlier")).unwrap();
    crate::prepare_epoch_rebuild(
        &root.0.join("new-state"),
        &run,
        &inputs.rebuild_marker,
        true,
        std::time::SystemTime::now(),
    )
    .expect("the preparation of a first start");
    ReceiptStore::open(
        &root.0.join("new-receipts"),
        &root.0.join("no-volumes"),
        &inputs.rebuild_marker,
        &inputs.selection_context,
        host.physical_epoch(),
    )
    .expect("the first start");
    assert!(!run.join("epoch-earlier").exists());
}
