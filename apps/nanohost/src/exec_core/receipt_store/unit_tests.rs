use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

const EPOCH_1: &str = "hepoch_019af584-0000-7abc-8123-456789abcdef";
const EPOCH_2: &str = "hepoch_019af584-0001-7abc-8123-456789abcdef";
const EPOCH_3: &str = "hepoch_019af584-0002-7abc-8123-456789abcdef";
const EPOCH_4: &str = "hepoch_019af584-8888-7abc-8123-456789abcdef";

#[test]
fn receipt_bytes_match_core_and_reject_non_safe_numbers() {
    let vectors: Value =
        serde_json::from_str(include_str!("../../receipt-json-vectors.json")).unwrap();
    for vector in vectors.as_array().unwrap() {
        let mut bytes = String::new();
        canonical_json(&vector["value"], &mut bytes).unwrap();
        assert_eq!(bytes, vector["bytes"].as_str().unwrap());
    }
    for invalid in [
        json!(0.5),
        json!(9_007_199_254_740_992_i64),
        json!(-9_007_199_254_740_992_i64),
    ] {
        let mut command = Fixture::command();
        command["nested"] = json!([{"invalid": invalid}]);
        assert!(create_request_id(&command).is_none());
        assert!(outcome_digest(&command).is_err());
    }
}

#[test]
fn stop_digest_excludes_only_the_diagnostic_summary() {
    let mut result = json!({
        "state": "deleted", "proofKind": "exact",
        "writerObservation": {"attachmentGeneration": 1}
    });
    let digest = outcome_digest(&result).unwrap();
    result["resourceSummary"] = json!({"cpuSeconds": 0.125});
    assert_eq!(stop_outcome_digest(&result).unwrap(), digest);
    assert_eq!(result["resourceSummary"]["cpuSeconds"], 0.125);
    result["writerObservation"]["attachmentGeneration"] = json!(2);
    assert_ne!(stop_outcome_digest(&result).unwrap(), digest);
    result["writerObservation"]["attachmentGeneration"] = json!(2.5);
    assert!(stop_outcome_digest(&result).is_err());
}

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let root = std::env::temp_dir().join(format!(
            "openkit-create-receipt-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&root).unwrap();
        Self(root)
    }

    fn open(&self, epoch: &str) -> io::Result<ReceiptStore> {
        ReceiptStore::open(
            &self.0.join("receipts"),
            &self.0.join("volumes"),
            &self.0.join("fence"),
            &CredentialSelectionContext {
                identity_id: "identity".into(),
                deployment_id: "deployment".into(),
            },
            epoch,
        )
    }

    fn command() -> Value {
        json!({
            "incarnationId": "sbxi_019af584-1234-7abc-8123-456789abcdef",
            "backendSessionId": "sbxi_019af584-1234-7abc-8123-456789abcdef",
            "leaseId": "attempt-one",
            "packageSnapshotId": "package-one",
            "sandboxId": "sbxi_019af584-1234-7abc-8123-456789abcdef",
            "environment": {"WITNESS": "transient value"},
            "storage": {"storageRef": "storage-one", "attachmentGeneration": 1}
        })
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn incarnation_receipt_replays_the_original_host_binding() {
    let fixture = Fixture::new();
    let id = "sbxi_019af584-1234-7abc-8123-456789abcdef";
    let mut original = Fixture::command();
    original["sandboxId"] = json!(id);
    original["backendSessionId"] = json!(id);
    original["incarnationId"] = json!(id);
    original["packageSnapshotId"] = json!("snapshot_producer_pin");
    let q = create_request_id(&original).unwrap();
    let mut store = fixture.open(EPOCH_1).unwrap();
    assert!(matches!(
        store.admit(&q, EPOCH_1, &original).unwrap(),
        CreateAdmission::First
    ));
    let outcome = CreateOutcome::Created {
        outcome_digest: outcome_digest(&json!("created")).unwrap(),
    };
    store.settle(&q, outcome.clone()).unwrap();
    assert!(matches!(
        store.admit(&q, EPOCH_1, &original).unwrap(),
        CreateAdmission::Replay(value) if value == outcome
    ));
    let report = store.report(&[q]);
    let record = &report["reports"][0]["record"];
    assert_eq!(record["sandboxId"], id);
    assert_eq!(
        record["extensions"]["hostBinding"],
        json!({
            "mappingVersion": 1,
            "locator": "nh-keplbp5c6sa3ohuf",
            "backendSessionId": format!("{id}-4ee8b09a747f9257")
        })
    );
}

#[test]
fn committed_ack_does_not_resurrect_the_create_on_rollover() {
    let fixture = Fixture::new();
    let original = Fixture::command();
    let q = create_request_id(&original).unwrap();
    let mut first = fixture.open(EPOCH_1).unwrap();
    assert!(matches!(
        first.admit(&q, EPOCH_1, &original).unwrap(),
        CreateAdmission::First
    ));
    first
        .settle(
            &q,
            CreateOutcome::Created {
                outcome_digest: outcome_digest(&json!("original Create accepted")).unwrap(),
            },
        )
        .unwrap();
    // Cut ACK immediately after committing the retirement marker.
    let mut retired = first.identity.clone();
    retired.retired_in_current_epoch.insert(q.clone());
    first.write_identity(retired).unwrap();
    assert!(first.record_path(&q).is_file());
    assert_eq!(
        first.report(std::slice::from_ref(&q))["reports"][0]["status"],
        "retired"
    );
    drop(first);

    let rollover = fixture.open(EPOCH_2).unwrap();
    assert_eq!(
        rollover.report(std::slice::from_ref(&q))["reports"][0]["status"],
        "absent"
    );
    assert!(rollover.retained_page(&mut None).unwrap().is_empty());
    assert!(!rollover.record_path(&q).exists());
    assert!(rollover.identity.retired_in_current_epoch.is_empty());
    drop(rollover);
    let successor = fixture.open(EPOCH_3).unwrap();
    assert_eq!(successor.report(&[q])["reports"][0]["status"], "absent");
}

#[test]
fn ack_retires_an_older_received_q_before_clearing_on_rollover() {
    let fixture = Fixture::new();
    let original = Fixture::command();
    let q = create_request_id(&original).unwrap();
    let mut first = fixture.open(EPOCH_1).unwrap();
    first.admit(&q, EPOCH_1, &original).unwrap();
    first
        .settle(
            &q,
            CreateOutcome::Created {
                outcome_digest: outcome_digest(&json!("original Create accepted")).unwrap(),
            },
        )
        .unwrap();
    assert_eq!(first.lookup(&q).0, "settled");
    drop(first);
    let mut second = fixture.open(EPOCH_2).unwrap();
    let create_key = ReceiptKey::Create {
        request_id: q.clone(),
        attempt_id: original["leaseId"].as_str().unwrap().to_owned(),
        sandbox_id: original["sandboxId"].as_str().unwrap().to_owned(),
        incarnation_id: original["incarnationId"].as_str().unwrap().to_owned(),
        storage_ref: original["storage"]["storageRef"]
            .as_str()
            .unwrap()
            .to_owned(),
        attachment_generation: original["storage"]["attachmentGeneration"]
            .as_u64()
            .unwrap(),
    };
    second.ack_verified(&create_key, EPOCH_1).unwrap();
    assert_eq!(second.lookup(&q).0, "retired");
    assert!(!second.record_path(&q).exists());
    drop(second);
    let reopened = fixture.open(EPOCH_2).unwrap();
    assert_eq!(reopened.lookup(&q).0, "retired");
    drop(reopened);
    let third = fixture.open(EPOCH_3).unwrap();
    assert_eq!(third.lookup(&q).0, "absent");
}

#[test]
fn admission_survives_restart_without_reexecution_or_retaining_input() {
    let fixture = Fixture::new();
    let epoch = EPOCH_1;
    let mut store = fixture.open(epoch).unwrap();
    assert!(
        fixture.open(epoch).is_err(),
        "a second writer cannot open the store"
    );
    let input = Fixture::command();
    let key = create_request_id(&input).unwrap();
    assert!(matches!(
        store.admit(&key, epoch, &input),
        Ok(CreateAdmission::First)
    ));
    let bytes = fs::read(store.record_path(&key)).unwrap();
    assert!(
        !String::from_utf8(bytes)
            .unwrap()
            .contains("transient value")
    );
    drop(store);

    let mut reopened = fixture.open(epoch).unwrap();
    assert_eq!(
        reopened.report(std::slice::from_ref(&key))["reports"][0]["status"],
        "admitted"
    );
    assert!(reopened.admit(&key, epoch, &input).is_err());
    let successor = EPOCH_2;
    drop(reopened);
    let mut new_epoch = fixture.open(successor).unwrap();
    assert!(new_epoch.admit(&key, epoch, &input).is_err());
    assert_eq!(new_epoch.report(&[key])["reports"][0]["status"], "admitted");
}

#[test]
fn compact_settlement_of_large_escaped_outcome_replays_exact_digest_then_retires() {
    let fixture = Fixture::new();
    let epoch = EPOCH_1;
    let input = Fixture::command();
    let key = create_request_id(&input).unwrap();
    let mut store = fixture.open(epoch).unwrap();
    store.admit(&key, epoch, &input).unwrap();
    let admitted_bytes = fs::metadata(store.record_path(&key)).unwrap().len();
    let paths: Vec<_> = (0..32)
        .map(|index| {
            json!({
                "target": format!("/volume/{index:02}/{}", "\"\\".repeat(2040)),
                "volumeRef": format!("volume-{index}"),
                "initialized": true
            })
        })
        .collect();
    let complete =
        json!({"sandboxId": input["sandboxId"], "state": "created", "storage": {"targets": paths}});
    assert!(serde_json::to_vec(&complete).unwrap().len() > MAX_RECEIPT_BYTES);
    let outcome = CreateOutcome::Created {
        outcome_digest: outcome_digest(&complete).unwrap(),
    };
    store.settle(&key, outcome.clone()).unwrap();
    assert!(fs::metadata(store.record_path(&key)).unwrap().len() <= admitted_bytes);
    drop(store);

    let mut reopened = fixture.open(epoch).unwrap();
    assert!(
        matches!(reopened.admit(&key, epoch, &input), Ok(CreateAdmission::Replay(replay)) if replay == outcome)
    );
    let mut changed = input.clone();
    changed["environment"]["WITNESS"] = json!("different");
    assert!(reopened.admit(&key, epoch, &changed).is_err());
    let create_key = ReceiptKey::Create {
        request_id: key.clone(),
        attempt_id: input["leaseId"].as_str().unwrap().to_owned(),
        sandbox_id: input["sandboxId"].as_str().unwrap().to_owned(),
        incarnation_id: input["incarnationId"].as_str().unwrap().to_owned(),
        storage_ref: input["storage"]["storageRef"].as_str().unwrap().to_owned(),
        attachment_generation: input["storage"]["attachmentGeneration"].as_u64().unwrap(),
    };
    reopened.ack_verified(&create_key, epoch).unwrap();
    assert_eq!(
        reopened.report(std::slice::from_ref(&key))["reports"][0]["status"],
        "retired"
    );
    assert!(reopened.admit(&key, epoch, &input).is_err());
    assert!(is_missing(&reopened.record_path(&key)).unwrap());
}

#[test]
fn interrupted_identity_writes_preserve_the_committed_pin_and_receipt() {
    for cut in [
        "retirement",
        "older-retirement",
        "empty",
        "last-brace",
        "readiness",
        "epoch-rollover",
        "conflicting-pin",
    ] {
        let fixture = Fixture::new();
        let epoch = EPOCH_1;
        let input = Fixture::command();
        let key = create_request_id(&input).unwrap();
        let mut store = fixture.open(epoch).unwrap();
        store.record_readiness(1).unwrap();
        store.admit(&key, epoch, &input).unwrap();
        let outcome = CreateOutcome::Created {
            outcome_digest: format!("sha256:{}", "a".repeat(64)),
        };
        store.settle(&key, outcome).unwrap();
        if cut == "older-retirement" {
            drop(store);
            store = fixture.open(EPOCH_2).unwrap();
        }
        let pin = store.instance_id().to_owned();
        let committed = fs::read(store.root.join(IDENTITY)).unwrap();
        let receipt = fs::read(store.record_path(&key)).unwrap();
        let staging = store.root.join(IDENTITY_STAGING);
        let mut next = store.identity.clone();
        match cut {
            "retirement" | "older-retirement" | "empty" | "last-brace" => {
                next.retired_in_current_epoch.insert(key.clone());
            }
            "readiness" => {
                next.last_readiness_generation += 1;
            }
            "epoch-rollover" => {
                next.current_physical_epoch = EPOCH_2.to_owned();
            }
            _ => {
                next.store_instance_id = "f".repeat(64);
            }
        }
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&staging)
            .unwrap();
        let bytes = serde_json::to_vec(&next).unwrap();
        let length = match cut {
            "empty" => 0,
            "last-brace" => bytes.len() - 1,
            _ => bytes.len(),
        };
        file.write_all(&bytes[..length]).unwrap();
        file.sync_all().unwrap();
        drop(file);
        drop(store);

        if cut == "conflicting-pin" {
            assert!(fixture.open(EPOCH_2).is_err());
            assert_eq!(
                fs::read(staging.parent().unwrap().join(IDENTITY)).unwrap(),
                committed
            );
            assert!(staging.is_file());
            continue;
        }
        for successor in [EPOCH_3, EPOCH_4] {
            let reopened = fixture.open(successor).expect(cut);
            assert_eq!(reopened.instance_id(), pin);
            assert_eq!(reopened.identity.last_readiness_generation, 1);
            assert_eq!(fs::read(reopened.record_path(&key)).unwrap(), receipt);
            assert_eq!(reopened.lookup(&key).0, "settled");
            assert!(!staging.exists());
        }
    }
}

#[test]
fn interrupted_receipt_writes_preserve_the_committed_outcome_and_inventory() {
    for completed in [false, true] {
        let fixture = Fixture::new();
        let epoch = EPOCH_1;
        let input = Fixture::command();
        let key = create_request_id(&input).unwrap();
        let mut store = fixture.open(epoch).unwrap();
        store.admit(&key, epoch, &input).unwrap();
        let mut staged = store.read_record(&key).unwrap();
        let outcome = CreateOutcome::Created {
            outcome_digest: format!("sha256:{}", "a".repeat(64)),
        };
        if completed {
            store.settle(&key, outcome.clone()).unwrap();
        }
        staged.outcome = Some(outcome);
        let bytes = serde_json::to_vec(&staged).unwrap();
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(store.staging_path(&key))
            .unwrap();
        file.write_all(if completed {
            &bytes[..bytes.len() - 1]
        } else {
            &bytes
        })
        .unwrap();
        file.sync_all().unwrap();
        let committed = fs::read(store.record_path(&key)).unwrap();
        let inventory = store.retained_page(&mut None).unwrap();
        assert_eq!(inventory.len(), 1);
        assert_eq!(store.lookup(&key).0, "unknown");
        drop(file);
        drop(store);

        let successor = fixture.open(EPOCH_2).unwrap();
        assert_eq!(successor.retained_page(&mut None).unwrap(), inventory);
        assert_eq!(fs::read(successor.record_path(&key)).unwrap(), committed);
        assert_eq!(
            successor.lookup(&key).0,
            if completed { "settled" } else { "admitted" }
        );
    }
}

#[test]
fn rr_s1_commit_path_g_duplicate_stop_joins_pending_original_and_replays_its_proof() {
    let fixture = Fixture::new();
    let key = "a".repeat(64);
    let scope = format!("sha256:{}", "b".repeat(64));
    let digest = format!("sha256:{}", "c".repeat(64));
    let mut store = fixture.open(EPOCH_1).unwrap();
    let admit = |store: &mut ReceiptStore| {
        store.admit_stop(
            &key,
            EPOCH_1,
            "sbxi_019af584-1234-7abc-8123-456789abcdef",
            "sbxi_019af584-1234-7abc-8123-456789abcdef",
            "volume-a",
            &scope,
            1,
        )
    };
    assert!(matches!(admit(&mut store).unwrap(), StopAdmission::First));
    let committed = fs::read(store.record_path(&key)).unwrap();
    assert!(matches!(
        admit(&mut store).unwrap(),
        StopAdmission::InFlight
    ));
    assert_eq!(fs::read(store.record_path(&key)).unwrap(), committed);
    store.settle_stop(&key, &digest).unwrap();
    assert!(matches!(
        admit(&mut store).unwrap(),
        StopAdmission::Replay { attachment_generation: 1, outcome_digest, .. }
            if outcome_digest == digest
    ));

    // R6: the kernel owns physical dispatch now. An accepted newer
    // snapshot may repeat absent while the same Stop is still pending.
    use super::{HostKernel, KernelAction, KernelEvent};
    use crate::contract::{HostDesiredSet, canonical_json_string};
    let mut input = Fixture::command();
    input["imageDigest"] = json!(format!("sha256:{}", "d".repeat(64)));
    input["policyIntent"] = json!({});
    input["storage"] = json!({
        "storageRef":"volume-a", "scopeDigest":scope, "attachmentGeneration":1,
        "layoutDigest":format!("sha256:{}", "e".repeat(64)),
        "targets":[{"target":"/workspace","volumeRef":"volume-a-root"}],
    });
    input["requestId"] = json!(create_request_id(&input).unwrap());
    let mut object = json!({
        "id": input["incarnationId"],
        "kind": "sandbox",
        "want": "run",
        "spec": {
            "incarnationId": input["incarnationId"],
            "sandboxId": input["sandboxId"],
            "attemptId": input.get("attemptId").and_then(Value::as_str).unwrap_or("attempt-one"),
            "leaseId": input["leaseId"],
            "packageSnapshotId": input["packageSnapshotId"],
            "backendSessionId": input["backendSessionId"],
            "originPhysicalEpoch": EPOCH_1,
            "createRequestId": input["requestId"],
            "deleteRequestId": key,
            "imageDigest": input["imageDigest"],
            "sandboxBindingRef": input.get("sandboxBindingRef").and_then(Value::as_str).unwrap_or("binding-one"),
            "sandboxIntegrationBindingRef": input.get("sandboxIntegrationBindingRef").and_then(Value::as_str).unwrap_or("integration-one"),
            "policyIntent": input["policyIntent"],
            "storage": input["storage"],
        },
    });
    object["spec"]["deleteRequestId"] = json!(key);
    let id = object["id"].as_str().unwrap().to_owned();
    let desired = |revision: u64, object: &Value| {
        let message = json!({
            "schemaVersion":1, "revision":revision,
            "session":{"physicalEpoch":EPOCH_1,"connectionGeneration":1},
            "objects":[object],
        });
        KernelEvent::DesiredReceived {
            canonical_bytes: canonical_json_string(&message),
            desired: serde_json::from_value::<HostDesiredSet>(message).unwrap(),
        }
    };
    let mut kernel = HostKernel::new(1, 0);
    kernel.decide(
        KernelEvent::SessionConnected {
            physical_epoch: EPOCH_1.into(),
            connection_generation: 1,
            receipt_store_id: "b".repeat(64),
        },
        0,
    );
    let start = kernel.decide(desired(1, &object), 1);
    assert!(start.iter().any(|action| matches!(action,
        KernelAction::StartObject { id: started, attempt: 1, .. } if started == &id)));
    kernel.decide(
        KernelEvent::ExecutorRunning {
            id: id.clone(),
            attempt: 1,
            facts: json!({}),
        },
        2,
    );
    object["want"] = json!("absent");
    for revision in [2, 3] {
        let actions = kernel.decide(desired(revision, &object), revision + 1);
        assert_eq!(kernel.applied_revision(), revision);
        let stops = actions
            .iter()
            .filter(|action| {
                matches!(action,
                    KernelAction::StopObject { id: stopped, spec, .. }
                        if stopped == &id && spec["deleteRequestId"] == key
                )
            })
            .count();
        assert_eq!(stops, usize::from(revision == 2), "duplicate physical Stop");
    }
}

#[test]
fn retained_page_reaches_the_129th_key_without_retiring_any_other_key() {
    let fixture = Fixture::new();
    let epoch = EPOCH_1;
    let mut store = fixture.open(epoch).unwrap();
    let mut keys = Vec::new();
    for index in 0..129 {
        let mut input = Fixture::command();
        input["leaseId"] = json!(format!("attempt-{index}"));
        let key = create_request_id(&input).unwrap();
        store.admit(&key, epoch, &input).unwrap();
        keys.push(key);
    }
    keys.sort();
    let mut cursor = None;
    assert_eq!(store.retained_page(&mut cursor).unwrap().len(), 64);
    assert_eq!(store.retained_page(&mut cursor).unwrap().len(), 64);
    let last = store.retained_page(&mut cursor).unwrap();
    assert_eq!(last.len(), 1);
    assert_eq!(last[0]["requestId"], keys[128]);
    assert!(cursor.is_none());
    assert_eq!(
        store.retained_page(&mut cursor).unwrap()[0]["requestId"],
        keys[0]
    );
}

#[test]
fn staged_or_unreadable_receipt_and_lost_store_identity_fail_closed() {
    let fixture = Fixture::new();
    let epoch = EPOCH_1;
    let input = Fixture::command();
    let key = create_request_id(&input).unwrap();
    let store = fixture.open(epoch).unwrap();
    assert_eq!(
        store.report(std::slice::from_ref(&key))["reports"][0]["status"],
        "absent"
    );
    fs::write(store.staging_path(&key), b"uncertain").unwrap();
    assert_eq!(
        store.report(std::slice::from_ref(&key))["reports"][0]["status"],
        "unknown"
    );
    fs::remove_file(store.staging_path(&key)).unwrap();
    fs::write(store.record_path(&key), b"unreadable").unwrap();
    assert_eq!(store.report(&[key])["reports"][0]["status"], "unknown");
    fs::remove_file(store.root.join(IDENTITY)).unwrap();
    drop(store);
    assert!(fixture.open(epoch).is_err());
}

#[test]
fn interrupted_stop_settlement_from_pending_storage_recovers_pending_admission() {
    let fixture = Fixture::new();
    let epoch = EPOCH_1;
    let stop_id = "8".repeat(64);
    let sandbox_id = "sbxi_019af584-1234-7abc-8123-456789abcdef";
    let stop_key = ReceiptKey::Stop {
        delete_request_id: stop_id.clone(),
        sandbox_id: sandbox_id.to_owned(),
        incarnation_id: sandbox_id.to_owned(),
    };
    let mut store = fixture.open(epoch).unwrap();
    assert!(matches!(
        store.guarded_write_admitted(&stop_key).unwrap(),
        GuardedReceiptAdmission::First(_)
    ));
    let mut staged = store.read_record(&stop_id).unwrap();
    staged.extensions.remove(STOP_STORAGE_PENDING_EXT);
    staged.storage_ref = "vol-final".to_owned();
    staged.attachment_generation = 5;
    staged.extensions.insert(
        "scopeDigest".to_owned(),
        Value::String(format!("sha256:{}", "c".repeat(64))),
    );
    staged.outcome = Some(CreateOutcome::Created {
        outcome_digest: format!("sha256:{}", "d".repeat(64)),
    });
    let bytes = serde_json::to_vec(&staged).unwrap();
    let mut tmp = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(store.staging_path(&stop_id))
        .unwrap();
    tmp.write_all(&bytes).unwrap();
    tmp.sync_all().unwrap();
    drop(tmp);
    // While uncommitted staging exists, readback fails closed.
    assert!(store.guarded_readback(&stop_key).is_err());
    drop(store);

    // Reopening discards uncommitted staged settlement and preserves PendingAdmitted.
    let reopened = fixture.open(epoch).unwrap();
    assert_eq!(
        reopened.guarded_readback(&stop_key).unwrap(),
        ReadbackEvidence::PendingAdmitted
    );
    assert!(is_missing(&reopened.staging_path(&stop_id)).unwrap());
}

#[test]
fn shared_receipt_store_exposes_identity_readiness_and_unmaterialized_create_checks() {
    let fixture = Fixture::new();
    let store =
        SharedReceiptStore::try_new(fixture.open(EPOCH_1).unwrap()).expect("open shared store");
    assert_eq!(store.instance_id().unwrap().len(), 64);
    store.check_identity().unwrap();
    store.record_readiness(2).unwrap();

    let req_id = "9".repeat(64);
    let sandbox_id = "sbxi_019af584-1234-7abc-8123-456789abcdef";
    let key = ReceiptKey::Create {
        request_id: req_id.clone(),
        attempt_id: "lease-9".to_owned(),
        sandbox_id: sandbox_id.to_owned(),
        incarnation_id: sandbox_id.to_owned(),
        storage_ref: "vol-9".to_owned(),
        attachment_generation: 1,
    };
    assert!(matches!(
        store.seed_admitted_for_test(&key).unwrap(),
        GuardedReceiptAdmission::First(_)
    ));
    assert_eq!(store.lookup_receipt(&req_id).0, "admitted");
    store
        .seed_settled_for_test(
            &key,
            GuardedReceiptSettlement::CreatePreDispatchFailed {
                storage_evidence: StorageEvidence::NotTouched,
                outcome_digest: format!("sha256:{}", "a".repeat(64)),
            },
        )
        .unwrap();
    assert_eq!(
        store.is_settled_unmaterialized_create(
            &req_id, EPOCH_1, "lease-9", sandbox_id, sandbox_id, "vol-9", 1
        ),
        Ok(true)
    );
    assert_eq!(
        store.is_settled_unmaterialized_create(
            "not-a-hex-id",
            EPOCH_1,
            "lease-9",
            sandbox_id,
            sandbox_id,
            "vol-9",
            1,
        ),
        Err(ReadbackError::InvalidKey)
    );
    assert!(store.confirm_live_creates(&[]).unwrap().is_empty());
    fs::remove_file(fixture.0.join("receipts").join(".store-identity.json")).unwrap();
    assert!(store.check_identity().is_err());
    assert_eq!(
        store.is_settled_unmaterialized_create(
            &req_id, EPOCH_1, "lease-9", sandbox_id, sandbox_id, "vol-9", 1
        ),
        Err(ReadbackError::IdentityUncertain)
    );
}

#[test]
fn r2_01_current_create_stays_pending_across_reopen() {
    check_unsettled_retirement(false, EPOCH_1);
}

#[test]
fn r2_01_prior_create_stays_pending_across_reopen() {
    check_unsettled_retirement(false, EPOCH_2);
}

#[test]
fn r2_01_current_stop_stays_pending_across_reopen() {
    check_unsettled_retirement(true, EPOCH_1);
}

#[test]
fn r2_01_prior_stop_stays_pending_across_reopen() {
    check_unsettled_retirement(true, EPOCH_2);
}

fn check_unsettled_retirement(stop: bool, epoch: &str) {
    let fixture = Fixture::new();
    let command = Fixture::command();
    let id = command["incarnationId"].as_str().unwrap();
    let mut first = fixture.open(EPOCH_1).unwrap();
    let (q, key) = if stop {
        let q = "ab".repeat(32);
        let admission = first
            .admit_stop(
                &q,
                EPOCH_1,
                id,
                id,
                "storage-one",
                &format!("sha256:{}", "b".repeat(64)),
                1,
            )
            .unwrap();
        assert!(matches!(admission, StopAdmission::First));
        let key = ReceiptStore::stop_key(q.clone(), id.into(), id.into());
        (q, key)
    } else {
        let q = create_request_id(&command).unwrap();
        assert!(matches!(
            first.admit(&q, EPOCH_1, &command).unwrap(),
            CreateAdmission::First
        ));
        let key = ReceiptStore::create_key(
            q.clone(),
            command["leaseId"].as_str().unwrap().into(),
            command["sandboxId"].as_str().unwrap().into(),
            id.into(),
            command["storage"]["storageRef"].as_str().unwrap().into(),
            command["storage"]["attachmentGeneration"].as_u64().unwrap(),
        );
        (q, key)
    };
    let path = first.record_path(&q);
    let original = fs::read(&path).unwrap();
    drop(first);

    let mut store = fixture.open(epoch).unwrap();
    assert_eq!(store.lookup(&q).0, "admitted");
    let ack = store.ack_verified(&key, EPOCH_1);
    drop(store);
    let reopened = fixture.open(epoch).unwrap();
    assert!(ack.is_err(), "retirement accepted an unsettled receipt");
    assert_eq!(reopened.lookup(&q).0, "admitted");
    assert_eq!(fs::read(path).unwrap(), original);
}
