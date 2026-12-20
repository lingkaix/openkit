//! Test-only fixtures for `exec_core::receipt_store`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types, dead_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::sync::Arc;

use arc_swap::ArcSwap;
use serde_json::{Value, json};

use super::{
    AdmitReply, CreateAdmission, CreateOutcome, GuardedReceiptAdmission, GuardedReceiptSettlement,
    RETAINED_PAGE_SIZE, ReadbackError, ReadbackEvidence, ReceiptIndexSnapshot, ReceiptKey,
    ReceiptRecord, ReceiptRetirePermit, ReceiptStore, ReceiptStoreFrame, ReceiptWriterCmd,
    STOP_PENDING_STORAGE_REF, STOP_STORAGE_PENDING_EXT, SettlePermit, SettleReply,
    SettledReceiptEvidence, SettlementPermit, SharedReceiptStore, StopAdmission, StoreIdentity,
    WriterReply, create_request_id, invalid, receipt_key_request_id, required_id, valid_id,
};
use crate::contract::receipt_binding;

impl ReceiptIndexSnapshot {
    /// Test-only empty placeholder snapshot (moved out of production per R2-1 B1).
    pub(crate) fn empty() -> Arc<Self> {
        Arc::new(Self {
            root: Arc::new(ArcSwap::from_pointee(ReceiptStoreFrame::new_healthy(
                StoreIdentity {
                    schema_version: 1,
                    identity_id: String::new(),
                    deployment_id: String::new(),
                    store_instance_id: String::new(),
                    current_physical_epoch: String::new(),
                    last_readiness_generation: 0,
                    retired_in_current_epoch: BTreeSet::new(),
                },
                BTreeMap::new(),
            ))),
            reconnect_gate: None,
        })
    }
}

impl SharedReceiptStore {
    pub(crate) fn committed_version_for_test(&self) -> u64 {
        let frame = self.index.root.load();
        frame.published_version() + u64::from(frame.has_in_progress())
    }

    pub(crate) fn seed_admitted_for_test(
        &self,
        key: &ReceiptKey,
    ) -> Result<GuardedReceiptAdmission, String> {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        self.writer_tx
            .send(ReceiptWriterCmd::WriteAdmitted {
                ctx: None,
                key: key.clone(),
                state: None,
                test_seed: true,
                reply: WriterReply::Sync(tx),
            })
            .map_err(|_| "receipt writer thread unavailable".to_owned())?;
        match rx
            .recv()
            .map_err(|_| "receipt writer thread unavailable".to_owned())?
        {
            AdmitReply::First(permit) => Ok(GuardedReceiptAdmission::First(permit)),
            AdmitReply::PendingInFlight => Ok(GuardedReceiptAdmission::PendingInFlight),
            AdmitReply::Replay(evidence) => Ok(GuardedReceiptAdmission::Replay(evidence)),
            AdmitReply::Aborted(reason) => Err(reason.to_string()),
            AdmitReply::RefusedPreDisk(refusal) => Err(refusal.to_string()),
            AdmitReply::Uncertain(err) => Err(err),
        }
    }

    pub(crate) fn seed_settled_for_test(
        &self,
        key: &ReceiptKey,
        settlement: GuardedReceiptSettlement,
    ) -> Result<(), String> {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        self.writer_tx
            .send(ReceiptWriterCmd::WriteSettled {
                permit: SettlePermit::TestSeed(key.clone()),
                settlement,
                reply: WriterReply::Sync(tx),
            })
            .map_err(|_| "receipt writer thread unavailable".to_owned())?;
        match rx
            .recv()
            .map_err(|_| "receipt writer thread unavailable".to_owned())?
        {
            SettleReply::Settled => Ok(()),
            other => Err(other.to_string()),
        }
    }

    pub(crate) fn ack_verified_for_test(
        &self,
        key: &ReceiptKey,
        expected_origin_epoch: &str,
    ) -> std::io::Result<()> {
        let Some(expected) = self
            .snapshot()
            .settled_record_identity_for_key(key, expected_origin_epoch)
        else {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "receipt is not settled for the requested owner",
            ));
        };
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        self.writer_tx
            .send(ReceiptWriterCmd::Retire {
                permit: ReceiptRetirePermit::mint_from_t18(key.clone(), expected),
                reply: WriterReply::Sync(tx),
            })
            .map_err(|_| std::io::Error::other("receipt writer thread unavailable"))?;
        rx.recv()
            .map_err(|_| std::io::Error::other("receipt writer thread unavailable"))?
    }

    /// Private test-only sync readiness helper for `receipt_store/unit_tests.rs`
    /// (deleted from production `SharedReceiptStore` per session clean room 2 Rule 5).
    pub(super) fn record_readiness(&self, generation: u64) -> io::Result<()> {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        self.writer_tx
            .send(ReceiptWriterCmd::RecordReadiness {
                generation,
                reply: WriterReply::Sync(tx),
            })
            .map_err(|_| io::Error::other("receipt writer thread unavailable"))?;
        rx.recv()
            .map_err(|_| io::Error::other("receipt writer thread unavailable"))?
    }

    /// Private test-only helper for `receipt_store/unit_tests.rs` (deleted from prod per R3).
    #[allow(clippy::too_many_arguments)]
    pub(super) fn is_settled_unmaterialized_create(
        &self,
        request_id: &str,
        origin_physical_epoch: &str,
        lease_id: &str,
        sandbox_id: &str,
        incarnation_id: &str,
        storage_ref: &str,
        attachment_generation: u64,
    ) -> Result<bool, ReadbackError> {
        self.index
            .settled_unmaterialized_create_evidence_typed(
                request_id,
                origin_physical_epoch,
                lease_id,
                sandbox_id,
                incarnation_id,
                storage_ref,
                attachment_generation,
            )
            .map(|ev| ev.is_some())
    }
}

/// Private test-only disk-format helpers for `receipt_store/unit_tests.rs` (moved out of
/// production `receipt_store.rs` per Clean Room 3).
impl ReceiptStore {
    pub(super) fn admit(
        &mut self,
        request_id: &str,
        origin_epoch: &str,
        input: &Value,
    ) -> io::Result<CreateAdmission> {
        self.check_identity()?;
        if origin_epoch != self.identity.current_physical_epoch
            || !crate::contract::Contract::hex_id(request_id)
            || create_request_id(input).as_deref() != Some(request_id)
            || self.identity.retired_in_current_epoch.contains(request_id)
            || !self.fs.is_missing(&self.staging_path(request_id))?
        {
            return Err(invalid());
        }
        let mut record = ReceiptRecord {
            schema_version: 1,
            request_id: request_id.to_owned(),
            operation: "sandbox.create".to_owned(),
            attempt_id: required_id(input, "leaseId")?.to_owned(),
            identity_id: self.identity.identity_id.clone(),
            deployment_id: self.identity.deployment_id.clone(),
            origin_physical_epoch: origin_epoch.to_owned(),
            sandbox_id: required_id(input, "sandboxId")?.to_owned(),
            incarnation_id: required_id(input, "incarnationId")?.to_owned(),
            storage_ref: required_id(&input["storage"], "storageRef")?.to_owned(),
            attachment_generation: input["storage"]["attachmentGeneration"]
                .as_u64()
                .filter(|value| (1..=9_007_199_254_740_991).contains(value))
                .ok_or_else(invalid)?,
            outcome: None,
            extensions: serde_json::Map::new(),
        };
        for key in ["incarnationId", "sandboxId", "backendSessionId"] {
            if !crate::contract::Contract::is_incarnation(required_id(input, key)?) {
                return Err(invalid());
            }
        }
        if let Some(binding) = receipt_binding(input) {
            record.extensions.insert("hostBinding".to_owned(), binding);
        }
        match self.read_record(request_id) {
            Ok(mut previous) => {
                let outcome = previous.outcome.take().ok_or_else(invalid)?;
                previous.extensions.retain(|key, _| key == "hostBinding");
                if previous != record {
                    return Err(invalid());
                }
                Ok(CreateAdmission::Replay(outcome))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                self.write_record(&record)?;
                Ok(CreateAdmission::First)
            }
            Err(error) => Err(error),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn admit_stop(
        &mut self,
        request_id: &str,
        origin_epoch: &str,
        sandbox_id: &str,
        incarnation_id: &str,
        storage_ref: &str,
        scope_digest: &str,
        attachment_generation: u64,
    ) -> io::Result<StopAdmission> {
        self.check_identity()?;
        if origin_epoch != self.identity.current_physical_epoch
            || !crate::contract::Contract::hex_id(request_id)
            || !crate::contract::Contract::is_incarnation(sandbox_id)
            || !crate::contract::Contract::is_incarnation(incarnation_id)
            || !valid_id(storage_ref)
            || !(1..=9_007_199_254_740_991).contains(&attachment_generation)
            || self.identity.retired_in_current_epoch.contains(request_id)
            || !self.fs.is_missing(&self.staging_path(request_id))?
        {
            return Err(invalid());
        }
        let mut extensions = serde_json::Map::new();
        extensions.insert(
            "scopeDigest".to_owned(),
            Value::String(scope_digest.to_owned()),
        );
        let record = ReceiptRecord {
            schema_version: 1,
            request_id: request_id.to_owned(),
            operation: "sandbox.delete".to_owned(),
            attempt_id: incarnation_id.to_owned(),
            identity_id: self.identity.identity_id.clone(),
            deployment_id: self.identity.deployment_id.clone(),
            origin_physical_epoch: origin_epoch.to_owned(),
            sandbox_id: sandbox_id.to_owned(),
            incarnation_id: incarnation_id.to_owned(),
            storage_ref: storage_ref.to_owned(),
            attachment_generation,
            outcome: None,
            extensions,
        };
        match self.read_record(request_id) {
            Ok(mut previous) => {
                let outcome = previous.outcome.take();
                let prev_scope = previous
                    .extensions
                    .get("scopeDigest")
                    .and_then(Value::as_str)
                    .unwrap_or(scope_digest)
                    .to_owned();
                previous.extensions.clear();
                let mut expected = record;
                expected.extensions.clear();
                if previous != expected {
                    return Err(invalid());
                }
                match outcome {
                    Some(CreateOutcome::Created { outcome_digest }) => Ok(StopAdmission::Replay {
                        storage_ref: previous.storage_ref,
                        scope_digest: prev_scope,
                        attachment_generation: previous.attachment_generation,
                        outcome_digest,
                    }),
                    None => Ok(StopAdmission::InFlight),
                    Some(CreateOutcome::EffectFailed { .. }) => Err(invalid()),
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                self.write_record(&record)?;
                Ok(StopAdmission::First)
            }
            Err(error) => Err(error),
        }
    }

    pub(super) fn settle_stop(&self, request_id: &str, outcome_digest: &str) -> io::Result<()> {
        self.check_identity()?;
        if self.identity.retired_in_current_epoch.contains(request_id) {
            return Err(invalid());
        }
        let mut record = self.read_record(request_id)?;
        let outcome = CreateOutcome::Created {
            outcome_digest: outcome_digest.to_owned(),
        };
        if record.operation != "sandbox.delete"
            || record.origin_physical_epoch != self.identity.current_physical_epoch
            || !outcome.is_valid()
        {
            return Err(invalid());
        }
        if record.outcome.is_some() {
            return Ok(());
        }
        record.outcome = Some(outcome);
        self.write_record(&record)
    }

    pub(super) fn settle(&self, request_id: &str, outcome: CreateOutcome) -> io::Result<()> {
        self.check_identity()?;
        if self.identity.retired_in_current_epoch.contains(request_id) {
            return Err(invalid());
        }
        let mut record = self.read_record(request_id)?;
        if record.origin_physical_epoch != self.identity.current_physical_epoch
            || record.outcome.is_some()
            || !outcome.is_valid()
        {
            return Err(invalid());
        }
        record.outcome = Some(outcome);
        self.write_record(&record)
    }

    pub(super) fn report(&self, request_ids: &[String]) -> Value {
        let intact = self.check_identity().is_ok();
        let reports: Vec<_> = request_ids
            .iter()
            .map(|key| {
                let (status, mut record) = if intact {
                    self.lookup(key)
                } else {
                    ("unknown", None)
                };
                if let Some(record) = &mut record {
                    record.extensions.remove("stopScopeDigest");
                }
                json!({"requestId": key, "status": status, "record": record})
            })
            .collect();
        json!({
            "schemaVersion": 1,
            "storeInstanceId": self.identity.store_instance_id,
            "currentPhysicalEpoch": self.identity.current_physical_epoch,
            "lastReadinessGeneration": self.identity.last_readiness_generation,
            "reports": reports
        })
    }

    pub(super) fn lookup(&self, key: &str) -> (&'static str, Option<ReceiptRecord>) {
        if !crate::contract::Contract::hex_id(key)
            || !matches!(self.fs.is_missing(&self.staging_path(key)), Ok(true))
        {
            return ("unknown", None);
        }
        if self.identity.retired_in_current_epoch.contains(key) {
            return ("retired", None);
        }
        match self.read_record(key) {
            Ok(record) if record.outcome.is_some() => ("settled", Some(record)),
            Ok(record) => ("admitted", Some(record)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => ("absent", None),
            Err(_) => ("unknown", None),
        }
    }

    pub(super) fn retained_page(&self, cursor: &mut Option<String>) -> io::Result<Vec<Value>> {
        let mut keys = Vec::new();
        for name in self.fs.read_dir_names(&self.root)? {
            if let Some(key) = name.strip_suffix(".json")
                && crate::contract::Contract::hex_id(key)
                && !self.identity.retired_in_current_epoch.contains(key)
            {
                keys.push(key.to_owned());
            }
        }
        keys.sort_unstable();
        let start = cursor
            .as_ref()
            .map_or(0, |previous| keys.partition_point(|key| key <= previous));
        let start = if start == keys.len() { 0 } else { start };
        let end = (start + RETAINED_PAGE_SIZE).min(keys.len());
        *cursor = (end < keys.len()).then(|| keys[end - 1].clone());
        Ok(keys[start..end]
            .iter()
            .filter_map(|key| self.read_record(key).ok())
            .map(|record| json!({"requestId": record.request_id, "attemptId": record.attempt_id}))
            .collect())
    }

    pub(super) fn guarded_readback(&self, key: &ReceiptKey) -> Result<ReadbackEvidence, String> {
        self.check_identity()
            .map_err(|_| "receipt store identity invalid".to_owned())?;
        let req_id = receipt_key_request_id(key);
        if !crate::contract::Contract::hex_id(req_id) {
            return Err("receipt readback key invalid".to_owned());
        }
        if !matches!(self.fs.is_missing(&self.staging_path(req_id)), Ok(true)) {
            return Err("receipt has uncommitted staging file".to_owned());
        }
        if self.identity.retired_in_current_epoch.contains(req_id) {
            return Err("receipt key retired in current epoch".to_owned());
        }
        let record = match self.read_record(req_id) {
            Ok(r) => r,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                return Ok(ReadbackEvidence::Absent);
            }
            Err(err) => return Err(format!("receipt readback failed: {err}")),
        };
        match key {
            ReceiptKey::Create {
                attempt_id,
                sandbox_id,
                incarnation_id,
                storage_ref,
                attachment_generation,
                ..
            } => {
                if record.operation != "sandbox.create"
                    || record.origin_physical_epoch != self.identity.current_physical_epoch
                    || record.attempt_id != *attempt_id
                    || record.sandbox_id != *sandbox_id
                    || record.incarnation_id != *incarnation_id
                    || record.storage_ref != *storage_ref
                    || record.attachment_generation != *attachment_generation
                {
                    return Err("create receipt readback key mismatch".to_owned());
                }
                Ok(match record.outcome {
                    None => ReadbackEvidence::PendingAdmitted,
                    Some(outcome) => {
                        ReadbackEvidence::Settled(SettledReceiptEvidence::Create(outcome))
                    }
                })
            }
            ReceiptKey::Stop {
                sandbox_id,
                incarnation_id,
                ..
            } => {
                if record.operation != "sandbox.delete"
                    || record.origin_physical_epoch != self.identity.current_physical_epoch
                    || record.sandbox_id != *sandbox_id
                    || record.incarnation_id != *incarnation_id
                    || record.attempt_id != *incarnation_id
                {
                    return Err("stop receipt readback key mismatch".to_owned());
                }
                let scope_digest = record
                    .extensions
                    .get("scopeDigest")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                match record.outcome {
                    None => Ok(ReadbackEvidence::PendingAdmitted),
                    Some(CreateOutcome::Created { outcome_digest }) => Ok(
                        ReadbackEvidence::Settled(SettledReceiptEvidence::StopDeleted {
                            storage_ref: record.storage_ref,
                            scope_digest,
                            attachment_generation: record.attachment_generation,
                            outcome_digest,
                        }),
                    ),
                    Some(CreateOutcome::EffectFailed { .. }) => {
                        Err("stop receipt contains invalid effect_failed outcome".to_owned())
                    }
                }
            }
        }
    }

    pub(super) fn ack_verified(
        &mut self,
        key: &ReceiptKey,
        expected_origin_epoch: &str,
    ) -> io::Result<()> {
        self.check_identity()?;
        let req_id = receipt_key_request_id(key);
        if !crate::contract::Contract::hex_id(req_id)
            || !self.fs.is_missing(&self.staging_path(req_id))?
        {
            return Err(invalid());
        }
        let record = match self.read_record(req_id) {
            Ok(r) => r,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(err),
        };
        if record.outcome.is_none()
            || !super::record_matches_key(&record, key, expected_origin_epoch)
        {
            return Err(invalid());
        }
        self.commit_retire_on_disk(req_id).map_err(|(_, err)| err)
    }

    pub(super) fn guarded_write_admitted(
        &mut self,
        key: &ReceiptKey,
    ) -> Result<GuardedReceiptAdmission, String> {
        self.check_identity()
            .map_err(|_| "receipt store identity invalid".to_owned())?;
        let req_id = receipt_key_request_id(key);
        if !crate::contract::Contract::hex_id(req_id)
            || self.identity.retired_in_current_epoch.contains(req_id)
            || !matches!(self.fs.is_missing(&self.staging_path(req_id)), Ok(true))
        {
            return Err("receipt admission invalid or staged".to_owned());
        }
        let record = match key {
            ReceiptKey::Create {
                request_id,
                attempt_id,
                sandbox_id,
                incarnation_id,
                storage_ref,
                attachment_generation,
            } => ReceiptRecord {
                schema_version: 1,
                request_id: request_id.clone(),
                operation: "sandbox.create".to_owned(),
                attempt_id: attempt_id.clone(),
                identity_id: self.identity.identity_id.clone(),
                deployment_id: self.identity.deployment_id.clone(),
                origin_physical_epoch: self.identity.current_physical_epoch.clone(),
                sandbox_id: sandbox_id.clone(),
                incarnation_id: incarnation_id.clone(),
                storage_ref: storage_ref.clone(),
                attachment_generation: *attachment_generation,
                outcome: None,
                extensions: serde_json::Map::new(),
            },
            ReceiptKey::Stop {
                delete_request_id,
                sandbox_id,
                incarnation_id,
            } => {
                let mut extensions = serde_json::Map::new();
                extensions.insert(STOP_STORAGE_PENDING_EXT.to_owned(), Value::Bool(true));
                ReceiptRecord {
                    schema_version: 1,
                    request_id: delete_request_id.clone(),
                    operation: "sandbox.delete".to_owned(),
                    attempt_id: incarnation_id.clone(),
                    identity_id: self.identity.identity_id.clone(),
                    deployment_id: self.identity.deployment_id.clone(),
                    origin_physical_epoch: self.identity.current_physical_epoch.clone(),
                    sandbox_id: sandbox_id.clone(),
                    incarnation_id: incarnation_id.clone(),
                    storage_ref: STOP_PENDING_STORAGE_REF.to_owned(),
                    attachment_generation: 1,
                    outcome: None,
                    extensions,
                }
            }
        };
        self.write_record(&record)
            .map_err(|e| format!("receipt admission write failed: {e}"))?;
        Ok(GuardedReceiptAdmission::First(SettlementPermit::new(
            key.clone(),
        )))
    }
}
