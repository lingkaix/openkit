//! NanoHost's durable admission and outcome evidence for one keyed Sandbox Create.

use std::collections::BTreeSet;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use std::sync::{Arc, Mutex};

use crate::credential_slots::CredentialSelectionContext;
use crate::guarded_mutation::{
    GuardedReceiptAdmission, GuardedReceiptSettlement, ReadbackEvidence, ReceiptKey,
    ReceiptStoreAccess, SettledReceiptEvidence,
};

const ROOT: &str = "/var/lib/openkit/nanohost-receipts";
const IDENTITY: &str = ".store-identity.json";
const IDENTITY_STAGING: &str = ".store-identity.tmp";
const STOP_STORAGE_PENDING_EXT: &str = "stopStoragePending";
const STOP_PENDING_STORAGE_REF: &str = "pending";
const MAX_RECEIPT_BYTES: usize = 16 * 1024;
#[cfg(test)]
const RETAINED_PAGE_SIZE: usize = 64;
const RESERVED_OUTCOME_BYTES: usize = 192;

/// Storage evidence for a definite Create failure.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum StorageEvidence {
    NotTouched,
    PriorAvailable,
    DetachedAvailable,
    Unusable,
}

/// Fixed-size decision; the digest covers the complete canonical observed outcome.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum CreateOutcome {
    Created {
        outcome_digest: String,
    },
    EffectFailed {
        storage_evidence: StorageEvidence,
        outcome_digest: String,
    },
}

impl CreateOutcome {
    fn is_valid(&self) -> bool {
        match self {
            Self::Created { outcome_digest } | Self::EffectFailed { outcome_digest, .. } => {
                outcome_digest.strip_prefix("sha256:").is_some_and(hex_id)
            }
        }
    }
}

/// Minimal retained Host commitment for one command, excluding its launch inputs.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ReceiptRecord {
    schema_version: u32,
    request_id: String,
    operation: String,
    attempt_id: String,
    identity_id: String,
    deployment_id: String,
    origin_physical_epoch: String,
    sandbox_id: String,
    storage_ref: String,
    attachment_generation: u64,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    outcome: Option<CreateOutcome>,
    extensions: serde_json::Map<String, Value>,
}

/// Admission either authorizes a first effect or returns an already settled decision.
pub(crate) enum CreateAdmission {
    First,
    Replay(CreateOutcome),
}

/// Durable stop admission either authorizes first teardown, reports in-flight, or replays (G5).
pub(crate) enum StopAdmission {
    First,
    InFlight,
    Replay {
        storage_ref: String,
        scope_digest: String,
        attachment_generation: u64,
        outcome_digest: String,
    },
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoreIdentity {
    schema_version: u32,
    identity_id: String,
    deployment_id: String,
    store_instance_id: String,
    current_physical_epoch: String,
    last_readiness_generation: u64,
    retired_in_current_epoch: BTreeSet<String>,
}

/// The sole writer holds the root lock for the lifetime of the NanoHost process.
pub(crate) struct ReceiptStore {
    root: PathBuf,
    directory: File,
    _lock: File,
    identity: StoreIdentity,
    #[cfg(test)]
    pub(crate) reconnect_gate: Option<std::sync::Arc<crate::release_recut_tests::ReconnectGate>>,
}

impl ReceiptStore {
    /// Opens the fixed Host directory, allowing a new identity only before any retained history.
    pub(crate) fn open_fixed(
        context: &CredentialSelectionContext,
        rebuild_marker: &Path,
        epoch: &str,
    ) -> io::Result<Self> {
        Self::open(
            Path::new(ROOT),
            Path::new(crate::persistent_volume::PERSISTENT_VOLUME_ROOT),
            rebuild_marker,
            context,
            epoch,
        )
    }

    pub(crate) fn open(
        root: &Path,
        volume_root: &Path,
        rebuild_marker: &Path,
        context: &CredentialSelectionContext,
        epoch: &str,
    ) -> io::Result<Self> {
        if !crate::nanocore_session::is_physical_epoch(epoch) {
            return Err(invalid());
        }
        match DirBuilder::new().mode(0o700).create(root) {
            Ok(()) => File::open(root.parent().ok_or_else(invalid)?)?.sync_all()?,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
        let directory = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(root)?;
        check_mode(&directory, 0o700, true)?;
        directory.sync_all()?;
        let fresh_lock = is_missing(&root.join(".lock"))?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(root.join(".lock"))?;
        check_mode(&lock, 0o600, false)?;
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(io::Error::last_os_error());
        }
        let identity = match read_json::<StoreIdentity>(&root.join(IDENTITY), None) {
            Ok(identity)
                if identity.schema_version == 1
                    && identity.identity_id == context.identity_id
                    && identity.deployment_id == context.deployment_id
                    && hex_id(&identity.store_instance_id)
                    && crate::nanocore_session::is_physical_epoch(
                        &identity.current_physical_epoch,
                    )
                    && identity
                        .retired_in_current_epoch
                        .iter()
                        .all(|key| hex_id(key)) =>
            {
                identity
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if !fresh_lock
                    || !is_missing(rebuild_marker)?
                    || !directory_empty_or_missing(volume_root)?
                    || fs::read_dir(root)?
                        .any(|entry| entry.is_err() || entry.unwrap().file_name() != ".lock")
                {
                    return Err(invalid());
                }
                let mut bytes = [0; 32];
                SystemRandom::new()
                    .fill(&mut bytes)
                    .map_err(|_| invalid())?;
                StoreIdentity {
                    schema_version: 1,
                    identity_id: context.identity_id.clone(),
                    deployment_id: context.deployment_id.clone(),
                    store_instance_id: bytes.iter().map(|byte| format!("{byte:02x}")).collect(),
                    current_physical_epoch: epoch.to_owned(),
                    last_readiness_generation: 0,
                    retired_in_current_epoch: BTreeSet::new(),
                }
            }
            _ => return Err(invalid()),
        };
        let mut store = Self {
            root: root.to_owned(),
            directory,
            _lock: lock,
            identity,
            #[cfg(test)]
            reconnect_gate: None,
        };
        if is_missing(&root.join(IDENTITY))? {
            store.write_identity(store.identity.clone())?;
        } else {
            store.discard_uncommitted_identity()?;
            store.check_identity()?;
            store.discard_uncommitted_receipts()?;
            store.finish_retired_unlinks()?;
            if store.identity.current_physical_epoch != epoch {
                let mut next = store.identity.clone();
                next.current_physical_epoch = epoch.to_owned();
                next.retired_in_current_epoch.clear();
                store.write_identity(next)?;
            }
        }
        Ok(store)
    }

    /// Returns the store pin for authenticated readiness.
    pub(crate) fn instance_id(&self) -> &str {
        &self.identity.store_instance_id
    }

    /// Advances the attestation only after Core acknowledged this readiness.
    pub(crate) fn record_readiness(&mut self, generation: u64) -> io::Result<()> {
        self.check_identity()?;
        if generation < self.identity.last_readiness_generation {
            return Err(invalid());
        }
        let mut next = self.identity.clone();
        next.last_readiness_generation = generation;
        self.write_identity(next)
    }

    /// Checks original command identity and commits admission before any local effect.
    #[cfg(test)]
    pub(crate) fn admit(
        &mut self,
        request_id: &str,
        origin_epoch: &str,
        input: &Value,
    ) -> io::Result<CreateAdmission> {
        self.check_identity()?;
        if origin_epoch != self.identity.current_physical_epoch
            || !hex_id(request_id)
            || create_request_id(input).as_deref() != Some(request_id)
            || self.identity.retired_in_current_epoch.contains(request_id)
            || !is_missing(&self.staging_path(request_id))?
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
            storage_ref: required_id(&input["storage"], "storageRef")?.to_owned(),
            attachment_generation: input["storage"]["attachmentGeneration"]
                .as_u64()
                .filter(|value| (1..=9_007_199_254_740_991).contains(value))
                .ok_or_else(invalid)?,
            outcome: None,
            extensions: serde_json::Map::new(),
        };
        // A conflicting tuple of current IDs can settle only as a typed no-effect refusal.
        // Non-Core identities cannot even enter the receipt store.
        for key in ["incarnationId", "sandboxId", "backendSessionId"] {
            if !crate::openshell_address::is_incarnation(required_id(input, key)?) {
                return Err(invalid());
            }
        }
        if let Some(binding) = crate::openshell_address::receipt_binding(input) {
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

    /// Worker-thread guarded Create/Stop admission implementing D6 + Delta 1.
    ///
    /// Host receipts are strictly scoped to `Create` and `Stop`. A pending `Stop`
    /// returns `PendingInFlight` and is never read as proved deletion.
    pub(crate) fn guarded_write_admitted(
        &mut self,
        key: &ReceiptKey,
    ) -> Result<GuardedReceiptAdmission, String> {
        self.check_identity()
            .map_err(|_| "receipt store identity invalid".to_owned())?;
        match key {
            ReceiptKey::Create {
                request_id,
                attempt_id,
                sandbox_id,
                storage_ref,
                attachment_generation,
            } => {
                if !hex_id(request_id)
                    || !valid_id(attempt_id)
                    || !crate::openshell_address::is_incarnation(sandbox_id)
                    || !valid_id(storage_ref)
                    || !(1..=9_007_199_254_740_991).contains(attachment_generation)
                    || self.identity.retired_in_current_epoch.contains(request_id)
                    || !matches!(is_missing(&self.staging_path(request_id)), Ok(true))
                {
                    return Err("create receipt admission key invalid".to_owned());
                }
                let record = ReceiptRecord {
                    schema_version: 1,
                    request_id: request_id.clone(),
                    operation: "sandbox.create".to_owned(),
                    attempt_id: attempt_id.clone(),
                    identity_id: self.identity.identity_id.clone(),
                    deployment_id: self.identity.deployment_id.clone(),
                    origin_physical_epoch: self.identity.current_physical_epoch.clone(),
                    sandbox_id: sandbox_id.clone(),
                    storage_ref: storage_ref.clone(),
                    attachment_generation: *attachment_generation,
                    outcome: None,
                    extensions: serde_json::Map::new(),
                };
                match self.read_record(request_id) {
                    Ok(previous) => {
                        if previous.operation != "sandbox.create"
                            || previous.origin_physical_epoch
                                != self.identity.current_physical_epoch
                            || previous.attempt_id != *attempt_id
                            || previous.sandbox_id != *sandbox_id
                            || previous.storage_ref != *storage_ref
                            || previous.attachment_generation != *attachment_generation
                        {
                            return Err("create receipt key mismatch".to_owned());
                        }
                        match previous.outcome {
                            None => Ok(GuardedReceiptAdmission::PendingInFlight),
                            Some(outcome) => Ok(GuardedReceiptAdmission::Replay(
                                SettledReceiptEvidence::Create(outcome),
                            )),
                        }
                    }
                    Err(err) if err.kind() == io::ErrorKind::NotFound => {
                        self.write_record(&record)
                            .map_err(|e| format!("create receipt admission write failed: {e}"))?;
                        Ok(GuardedReceiptAdmission::First)
                    }
                    Err(err) => Err(format!("create receipt read failed: {err}")),
                }
            }
            ReceiptKey::Stop {
                delete_request_id,
                sandbox_id,
                incarnation_id,
            } => {
                if !hex_id(delete_request_id)
                    || !crate::openshell_address::is_incarnation(sandbox_id)
                    || sandbox_id != incarnation_id
                    || self
                        .identity
                        .retired_in_current_epoch
                        .contains(delete_request_id)
                    || !matches!(is_missing(&self.staging_path(delete_request_id)), Ok(true))
                {
                    return Err("stop receipt admission key invalid".to_owned());
                }
                match self.read_record(delete_request_id) {
                    Ok(previous) => {
                        if previous.operation != "sandbox.delete"
                            || previous.origin_physical_epoch
                                != self.identity.current_physical_epoch
                            || previous.sandbox_id != *sandbox_id
                            || previous.attempt_id != *incarnation_id
                        {
                            return Err("stop receipt key mismatch".to_owned());
                        }
                        let scope_digest = previous
                            .extensions
                            .get("scopeDigest")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned();
                        match previous.outcome {
                            None => Ok(GuardedReceiptAdmission::PendingInFlight),
                            Some(CreateOutcome::Created { outcome_digest }) => {
                                Ok(GuardedReceiptAdmission::Replay(
                                    SettledReceiptEvidence::StopDeleted {
                                        storage_ref: previous.storage_ref,
                                        scope_digest,
                                        attachment_generation: previous.attachment_generation,
                                        outcome_digest,
                                    },
                                ))
                            }
                            Some(CreateOutcome::EffectFailed { .. }) => {
                                Err("stop receipt contains invalid effect_failed outcome".to_owned())
                            }
                        }
                    }
                    Err(err) if err.kind() == io::ErrorKind::NotFound => {
                        let mut extensions = serde_json::Map::new();
                        extensions.insert(STOP_STORAGE_PENDING_EXT.to_owned(), Value::Bool(true));
                        let record = ReceiptRecord {
                            schema_version: 1,
                            request_id: delete_request_id.clone(),
                            operation: "sandbox.delete".to_owned(),
                            attempt_id: incarnation_id.clone(),
                            identity_id: self.identity.identity_id.clone(),
                            deployment_id: self.identity.deployment_id.clone(),
                            origin_physical_epoch: self.identity.current_physical_epoch.clone(),
                            sandbox_id: sandbox_id.clone(),
                            storage_ref: STOP_PENDING_STORAGE_REF.to_owned(),
                            attachment_generation: 1,
                            outcome: None,
                            extensions,
                        };
                        self.write_record(&record)
                            .map_err(|e| format!("stop receipt admission write failed: {e}"))?;
                        Ok(GuardedReceiptAdmission::First)
                    }
                    Err(err) => Err(format!("stop receipt read failed: {err}")),
                }
            }
        }
    }

    /// Worker-thread guarded Create/Stop settlement implementing D6 + Delta 1.
    pub(crate) fn guarded_write_settled(
        &self,
        key: &ReceiptKey,
        settlement: GuardedReceiptSettlement,
    ) -> Result<(), String> {
        self.check_identity()
            .map_err(|_| "receipt store identity invalid".to_owned())?;
        match (key, settlement) {
            (
                ReceiptKey::Create {
                    request_id,
                    attempt_id,
                    sandbox_id,
                    storage_ref,
                    attachment_generation,
                },
                GuardedReceiptSettlement::CreateCreated { outcome_digest },
            ) => self.guarded_settle_create_record(
                request_id,
                attempt_id,
                sandbox_id,
                storage_ref,
                *attachment_generation,
                CreateOutcome::Created { outcome_digest },
            ),
            (
                ReceiptKey::Create {
                    request_id,
                    attempt_id,
                    sandbox_id,
                    storage_ref,
                    attachment_generation,
                },
                GuardedReceiptSettlement::CreatePreDispatchFailed {
                    storage_evidence,
                    outcome_digest,
                },
            ) => self.guarded_settle_create_record(
                request_id,
                attempt_id,
                sandbox_id,
                storage_ref,
                *attachment_generation,
                CreateOutcome::EffectFailed {
                    storage_evidence,
                    outcome_digest,
                },
            ),
            (
                ReceiptKey::Stop {
                    delete_request_id,
                    sandbox_id,
                    incarnation_id,
                },
                GuardedReceiptSettlement::StopDeleted {
                    storage_ref,
                    scope_digest,
                    attachment_generation,
                    outcome_digest,
                },
            ) => {
                if !hex_id(delete_request_id)
                    || !valid_id(&storage_ref)
                    || !(1..=9_007_199_254_740_991).contains(&attachment_generation)
                    || self
                        .identity
                        .retired_in_current_epoch
                        .contains(delete_request_id)
                    || !matches!(is_missing(&self.staging_path(delete_request_id)), Ok(true))
                {
                    return Err("stop receipt settlement input invalid".to_owned());
                }
                let outcome = CreateOutcome::Created { outcome_digest };
                if !outcome.is_valid() {
                    return Err("stop receipt outcome digest invalid".to_owned());
                }
                let mut record = self
                    .read_record(delete_request_id)
                    .map_err(|e| format!("stop receipt read failed: {e}"))?;
                if record.operation != "sandbox.delete"
                    || record.origin_physical_epoch != self.identity.current_physical_epoch
                    || record.sandbox_id != *sandbox_id
                    || record.attempt_id != *incarnation_id
                {
                    return Err("stop receipt settlement key mismatch".to_owned());
                }
                if let Some(existing) = &record.outcome {
                    let existing_scope = record
                        .extensions
                        .get("scopeDigest")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    if existing == &outcome
                        && record.storage_ref == storage_ref
                        && record.attachment_generation == attachment_generation
                        && existing_scope == scope_digest
                    {
                        return Ok(());
                    }
                    return Err("stop receipt already settled with different evidence".to_owned());
                }
                if record.extensions.remove(STOP_STORAGE_PENDING_EXT).is_some() {
                    record.storage_ref = storage_ref;
                    record.attachment_generation = attachment_generation;
                    record
                        .extensions
                        .insert("scopeDigest".to_owned(), Value::String(scope_digest));
                } else {
                    let existing_scope = record
                        .extensions
                        .get("scopeDigest")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    if record.storage_ref != storage_ref
                        || record.attachment_generation != attachment_generation
                        || existing_scope != scope_digest
                    {
                        return Err("stop receipt storage tuple mismatch".to_owned());
                    }
                }
                record.outcome = Some(outcome);
                self.write_record(&record)
                    .map_err(|e| format!("stop receipt settlement write failed: {e}"))
            }
            _ => Err("receipt settlement kind does not match receipt key".to_owned()),
        }
    }

    fn guarded_settle_create_record(
        &self,
        request_id: &str,
        attempt_id: &str,
        sandbox_id: &str,
        storage_ref: &str,
        attachment_generation: u64,
        outcome: CreateOutcome,
    ) -> Result<(), String> {
        if !hex_id(request_id)
            || !outcome.is_valid()
            || self.identity.retired_in_current_epoch.contains(request_id)
            || !matches!(is_missing(&self.staging_path(request_id)), Ok(true))
        {
            return Err("create receipt settlement input invalid".to_owned());
        }
        let mut record = self
            .read_record(request_id)
            .map_err(|e| format!("create receipt read failed: {e}"))?;
        if record.operation != "sandbox.create"
            || record.origin_physical_epoch != self.identity.current_physical_epoch
            || record.attempt_id != attempt_id
            || record.sandbox_id != sandbox_id
            || record.storage_ref != storage_ref
            || record.attachment_generation != attachment_generation
            || record.outcome.is_some()
        {
            return Err("create receipt settlement key or state mismatch".to_owned());
        }
        record.outcome = Some(outcome);
        self.write_record(&record)
            .map_err(|e| format!("create receipt settlement write failed: {e}"))
    }

    /// Worker-thread durable readback for a `Create` or `Stop` key (`readback(Key) -> Evidence`).
    pub(crate) fn guarded_readback(&self, key: &ReceiptKey) -> Result<ReadbackEvidence, String> {
        self.check_identity()
            .map_err(|_| "receipt store identity invalid".to_owned())?;
        let request_id = match key {
            ReceiptKey::Create { request_id, .. } => request_id.as_str(),
            ReceiptKey::Stop {
                delete_request_id, ..
            } => delete_request_id.as_str(),
        };
        if !hex_id(request_id) {
            return Err("receipt readback key invalid".to_owned());
        }
        if !matches!(is_missing(&self.staging_path(request_id)), Ok(true)) {
            return Err("receipt has uncommitted staging file".to_owned());
        }
        if self.identity.retired_in_current_epoch.contains(request_id) {
            return Err("receipt key retired in current epoch".to_owned());
        }
        let record = match self.read_record(request_id) {
            Ok(record) => record,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                #[cfg(test)]
                if matches!(key, ReceiptKey::Stop { .. })
                    && let Some(gate) = &self.reconnect_gate
                {
                    gate.missing_stop_receipt();
                }
                return Ok(ReadbackEvidence::Absent);
            }
            Err(err) => return Err(format!("receipt readback failed: {err}")),
        };
        match key {
            ReceiptKey::Create {
                attempt_id,
                sandbox_id,
                storage_ref,
                attachment_generation,
                ..
            } => {
                if record.operation != "sandbox.create"
                    || record.origin_physical_epoch != self.identity.current_physical_epoch
                    || record.attempt_id != *attempt_id
                    || record.sandbox_id != *sandbox_id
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

    // L4-DELETE: superseded by `SharedReceiptStore` + `GuardedMutation::guarded`
    /// Replays an already-settled decision or checks `allow_new` immediately before committing new admission (C7, A3).
    pub(crate) fn admit_if_permitted(
        &mut self,
        request_id: &str,
        origin_epoch: &str,
        input: &Value,
        allow_new: impl FnOnce() -> Result<(), crate::epoch_coordinator::GateAbort>,
    ) -> Result<CreateAdmission, AdmitCreateError> {
        self.check_identity().map_err(|_| AdmitCreateError::Refused)?;
        if origin_epoch != self.identity.current_physical_epoch
            || !hex_id(request_id)
            || create_request_id(input).as_deref() != Some(request_id)
            || self.identity.retired_in_current_epoch.contains(request_id)
            || !matches!(is_missing(&self.staging_path(request_id)), Ok(true))
        {
            return Err(AdmitCreateError::Refused);
        }
        let mut record = ReceiptRecord {
            schema_version: 1,
            request_id: request_id.to_owned(),
            operation: "sandbox.create".to_owned(),
            attempt_id: required_id(input, "leaseId")
                .map_err(|_| AdmitCreateError::Refused)?
                .to_owned(),
            identity_id: self.identity.identity_id.clone(),
            deployment_id: self.identity.deployment_id.clone(),
            origin_physical_epoch: origin_epoch.to_owned(),
            sandbox_id: required_id(input, "sandboxId")
                .map_err(|_| AdmitCreateError::Refused)?
                .to_owned(),
            storage_ref: required_id(&input["storage"], "storageRef")
                .map_err(|_| AdmitCreateError::Refused)?
                .to_owned(),
            attachment_generation: input["storage"]["attachmentGeneration"]
                .as_u64()
                .filter(|value| (1..=9_007_199_254_740_991).contains(value))
                .ok_or(AdmitCreateError::Refused)?,
            outcome: None,
            extensions: serde_json::Map::new(),
        };
        for key in ["incarnationId", "sandboxId", "backendSessionId"] {
            if !crate::openshell_address::is_incarnation(
                required_id(input, key).map_err(|_| AdmitCreateError::Refused)?,
            ) {
                return Err(AdmitCreateError::Refused);
            }
        }
        if let Some(binding) = crate::openshell_address::receipt_binding(input) {
            record.extensions.insert("hostBinding".to_owned(), binding);
        }
        match self.read_record(request_id) {
            Ok(mut previous) => {
                let outcome = previous.outcome.take().ok_or(AdmitCreateError::Refused)?;
                previous.extensions.retain(|key, _| key == "hostBinding");
                if previous != record {
                    return Err(AdmitCreateError::Refused);
                }
                Ok(CreateAdmission::Replay(outcome))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                allow_new().map_err(AdmitCreateError::Aborted)?;
                self.write_record(&record)
                    .map_err(|_| AdmitCreateError::Refused)?;
                Ok(CreateAdmission::First)
            }
            Err(_) => Err(AdmitCreateError::Refused),
        }
    }

    // L4-DELETE: superseded by `GuardedMutation::readback` / `SharedReceiptStore`
    /// Looks up a settled durable Stop replay by original key without requiring live storage (G5).
    pub(crate) fn lookup_stop_replay(
        &self,
        request_id: &str,
        origin_epoch: &str,
        sandbox_id: &str,
        incarnation_id: &str,
    ) -> io::Result<Option<StopAdmission>> {
        self.check_identity()?;
        if origin_epoch != self.identity.current_physical_epoch
            || !hex_id(request_id)
            || !crate::openshell_address::is_incarnation(sandbox_id)
            || sandbox_id != incarnation_id
        {
            return Ok(None);
        }
        match self.read_record(request_id) {
            Ok(previous) => {
                if previous.operation != "sandbox.delete"
                    || previous.origin_physical_epoch != origin_epoch
                    || previous.sandbox_id != sandbox_id
                    || previous.attempt_id != incarnation_id
                {
                    return Err(invalid());
                }
                let scope_digest = previous
                    .extensions
                    .get("scopeDigest")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                match previous.outcome {
                    Some(CreateOutcome::Created { outcome_digest }) => {
                        Ok(Some(StopAdmission::Replay {
                            storage_ref: previous.storage_ref,
                            scope_digest,
                            attachment_generation: previous.attachment_generation,
                            outcome_digest,
                        }))
                    }
                    None => Ok(Some(StopAdmission::InFlight)),
                    Some(CreateOutcome::EffectFailed { .. }) => Err(invalid()),
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                #[cfg(test)]
                if let Some(gate) = &self.reconnect_gate {
                    gate.missing_stop_receipt();
                }
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    // L4-DELETE: superseded by `SharedReceiptStore` + `GuardedMutation::guarded`
    /// Commits durable Stop retirement admission keyed by original tuple before mutation (r07, G5).
    pub(crate) fn admit_stop(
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
            || !hex_id(request_id)
            || !crate::openshell_address::is_incarnation(sandbox_id)
            || sandbox_id != incarnation_id
            || !valid_id(storage_ref)
            || !(1..=9_007_199_254_740_991).contains(&attachment_generation)
            || self.identity.retired_in_current_epoch.contains(request_id)
            || !is_missing(&self.staging_path(request_id))?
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

    // L4-DELETE: superseded by `SharedReceiptStore` + `GuardedMutation::guarded`
    /// Persists proved Stop retirement evidence before replying on any connection (r07, G5).
    pub(crate) fn settle_stop(&self, request_id: &str, outcome_digest: &str) -> io::Result<()> {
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

    // L4-DELETE: superseded by `SharedReceiptStore` + `GuardedMutation::guarded`
    /// Persists a proved outcome before the caller can publish it on any connection.
    pub(crate) fn settle(&self, request_id: &str, outcome: CreateOutcome) -> io::Result<()> {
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

    /// Forms one bounded attestation with a closed disposition for each requested key.
    #[cfg(test)]
    pub(crate) fn report(&self, request_ids: &[String]) -> Value {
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
                    // Older Hosts wrote this local-only extension. It has no wire meaning.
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

    /// Reconciles an Epoch-local admission with its durable first decision or ACK tombstone.
    pub(crate) fn confirms_live_create(
        &self,
        request_id: &str,
        attempt_id: &str,
        sandbox_id: &str,
        storage: &crate::persistent_volume::StorageAttachmentRequest,
    ) -> bool {
        match self.lookup(request_id) {
            // ACK can unlink the receipt; the same Epoch still owns its exact reservation.
            ("retired", None) => true,
            ("settled", Some(record)) => {
                record.operation == "sandbox.create"
                    && record.origin_physical_epoch == self.identity.current_physical_epoch
                    && record.attempt_id == attempt_id
                    && record.sandbox_id == sandbox_id
                    && record.storage_ref == storage.storage_ref
                    && record.attachment_generation == storage.attachment_generation
                    && matches!(record.outcome, Some(CreateOutcome::Created { .. }))
            }
            _ => false,
        }
    }

    /// Returns the closed receipt status and optional retained record for one request key (R5).
    pub(crate) fn lookup_receipt(&self, key: &str) -> (&'static str, Option<ReceiptRecord>) {
        if self.check_identity().is_err() {
            return ("unknown", None);
        }
        self.lookup(key)
    }

    /// Returns the settled `StorageEvidence` when the exact original Create request durably
    /// settled as a definite pre-materialization failure (`NotTouched`, `PriorAvailable`, or
    /// `DetachedAvailable`) in this physical Epoch.
    pub(crate) fn settled_unmaterialized_create_evidence(
        &self,
        request_id: &str,
        origin_physical_epoch: &str,
        lease_id: &str,
        sandbox_id: &str,
        storage_ref: &str,
        attachment_generation: u64,
    ) -> Option<StorageEvidence> {
        match self.lookup_receipt(request_id) {
            ("settled", Some(record))
                if record.operation == "sandbox.create"
                    && record.origin_physical_epoch == origin_physical_epoch
                    && record.origin_physical_epoch == self.identity.current_physical_epoch
                    && record.attempt_id == lease_id
                    && record.sandbox_id == sandbox_id
                    && record.storage_ref == storage_ref
                    && record.attachment_generation == attachment_generation =>
            {
                match record.outcome {
                    Some(CreateOutcome::EffectFailed {
                        storage_evidence:
                            ev @ (StorageEvidence::NotTouched
                            | StorageEvidence::PriorAvailable
                            | StorageEvidence::DetachedAvailable),
                        ..
                    }) => Some(ev),
                    _ => None,
                }
            }
            _ => None,
        }
    }

    /// Returns true when the exact original Create request durably settled as a definite
    /// pre-materialization failure (`NotTouched`, `PriorAvailable`, or `DetachedAvailable`)
    /// in this physical Epoch, so `sandbox.release` can prove absence without an admitted slot.
    pub(crate) fn is_settled_unmaterialized_create(
        &self,
        request_id: &str,
        origin_physical_epoch: &str,
        lease_id: &str,
        sandbox_id: &str,
        storage_ref: &str,
        attachment_generation: u64,
    ) -> bool {
        self.settled_unmaterialized_create_evidence(
            request_id,
            origin_physical_epoch,
            lease_id,
            sandbox_id,
            storage_ref,
            attachment_generation,
        )
        .is_some()
    }

    fn lookup(&self, key: &str) -> (&'static str, Option<ReceiptRecord>) {
        if !hex_id(key) || !matches!(is_missing(&self.staging_path(key)), Ok(true)) {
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

    /// Advances a wrapping ASCII cursor without letting unreadable or retained keys starve later keys.
    #[cfg(test)]
    pub(crate) fn retained_page(&self, cursor: &mut Option<String>) -> io::Result<Vec<Value>> {
        let mut keys = Vec::new();
        for entry in fs::read_dir(&self.root)? {
            let name = entry?.file_name();
            if let Some(key) = name.to_str().and_then(|name| name.strip_suffix(".json"))
                && hex_id(key)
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

    /// Retires a verified key before unlinking its receipt, including an older still-retained Q.
    pub(crate) fn ack(&mut self, key: &str) -> io::Result<()> {
        self.check_identity()?;
        if !hex_id(key) || !is_missing(&self.staging_path(key))? {
            return Err(invalid());
        }
        match self.read_record(key) {
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        }
        if !self.identity.retired_in_current_epoch.contains(key) {
            let mut next = self.identity.clone();
            next.retired_in_current_epoch.insert(key.to_owned());
            self.write_identity(next)?;
        }
        fs::remove_file(self.record_path(key))?;
        self.directory.sync_all()
    }

    /// Completes interrupted ACKs before a rollover can discard the committed retirement set.
    fn finish_retired_unlinks(&self) -> io::Result<()> {
        if self.identity.retired_in_current_epoch.is_empty() {
            return Ok(());
        }
        for key in &self.identity.retired_in_current_epoch {
            match fs::remove_file(self.record_path(key)) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
        self.directory.sync_all()
    }

    /// Rolls back a verified staging write before opening a new writer under the store lock.
    fn discard_uncommitted_identity(&self) -> io::Result<()> {
        let staging = self.root.join(IDENTITY_STAGING);
        if is_missing(&staging)? {
            return Ok(());
        }
        let Some(next) = read_staging::<StoreIdentity>(&staging, None)? else {
            return self.discard_staging(&staging);
        };
        let committed = &self.identity;
        if next.schema_version != committed.schema_version
            || next.identity_id != committed.identity_id
            || next.deployment_id != committed.deployment_id
            || next.store_instance_id != committed.store_instance_id
            || !crate::nanocore_session::is_physical_epoch(&next.current_physical_epoch)
        {
            return Err(invalid());
        }
        let valid = if next.current_physical_epoch != committed.current_physical_epoch {
            next.last_readiness_generation == committed.last_readiness_generation
                && next.retired_in_current_epoch.is_empty()
        } else if next.retired_in_current_epoch == committed.retired_in_current_epoch {
            next.last_readiness_generation >= committed.last_readiness_generation
        } else {
            let mut added = next
                .retired_in_current_epoch
                .difference(&committed.retired_in_current_epoch);
            next.last_readiness_generation == committed.last_readiness_generation
                && committed
                    .retired_in_current_epoch
                    .is_subset(&next.retired_in_current_epoch)
                && added.next().is_some_and(|key| {
                    hex_id(key)
                        && is_missing(&self.staging_path(key)).is_ok_and(|missing| missing)
                        && self.read_record(key).is_ok()
                })
                && added.next().is_none()
        };
        if !valid {
            return Err(invalid());
        }
        self.discard_staging(&staging)
    }

    /// Rolls back staged settlement when the original committed receipt is still readable.
    fn discard_uncommitted_receipts(&self) -> io::Result<()> {
        for entry in fs::read_dir(&self.root)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(key) = name
                .to_str()
                .and_then(|name| name.strip_prefix('.'))
                .and_then(|name| name.strip_suffix(".tmp"))
                .filter(|key| hex_id(key))
            else {
                continue;
            };
            // Without a committed Q, staging cannot distinguish interrupted admission from lost history.
            let Ok(mut committed) = self.read_record(key) else {
                continue;
            };
            let staging = entry.path();
            let recoverable = match read_staging::<ReceiptRecord>(&staging, Some(MAX_RECEIPT_BYTES))
            {
                Ok(None) => true,
                Ok(Some(next)) if committed.outcome.is_none() => {
                    if committed.operation == "sandbox.delete"
                        && committed.extensions.get(STOP_STORAGE_PENDING_EXT)
                            == Some(&Value::Bool(true))
                    {
                        next.schema_version == committed.schema_version
                            && next.request_id == committed.request_id
                            && next.operation == committed.operation
                            && next.attempt_id == committed.attempt_id
                            && next.identity_id == committed.identity_id
                            && next.deployment_id == committed.deployment_id
                            && next.origin_physical_epoch == committed.origin_physical_epoch
                            && next.sandbox_id == committed.sandbox_id
                            && valid_id(&next.storage_ref)
                            && (1..=9_007_199_254_740_991).contains(&next.attachment_generation)
                            && matches!(
                                next.outcome.as_ref(),
                                Some(CreateOutcome::Created { .. })
                            )
                            && next.outcome.as_ref().is_some_and(CreateOutcome::is_valid)
                    } else {
                        committed.outcome = next.outcome.clone();
                        committed == next
                            && committed
                                .outcome
                                .as_ref()
                                .is_some_and(CreateOutcome::is_valid)
                    }
                }
                _ => false,
            };
            if recoverable {
                self.discard_staging(&staging)?;
            }
        }
        Ok(())
    }

    /// Keeps the last renamed file authoritative and syncs removal of uncommitted bytes.
    fn discard_staging(&self, staging: &Path) -> io::Result<()> {
        fs::remove_file(staging)?;
        self.directory.sync_all()
    }

    pub(crate) fn check_identity(&self) -> io::Result<()> {
        if !is_missing(&self.root.join(IDENTITY_STAGING))?
            || read_json::<StoreIdentity>(&self.root.join(IDENTITY), None)? != self.identity
        {
            return Err(invalid());
        }
        Ok(())
    }

    fn read_record(&self, key: &str) -> io::Result<ReceiptRecord> {
        let record: ReceiptRecord = read_json(&self.record_path(key), Some(MAX_RECEIPT_BYTES))?;
        if record.schema_version != 1
            || record.request_id != key
            || (record.operation != "sandbox.create" && record.operation != "sandbox.delete")
            || record.identity_id != self.identity.identity_id
            || record.deployment_id != self.identity.deployment_id
            || !crate::nanocore_session::is_physical_epoch(&record.origin_physical_epoch)
            || !valid_id(&record.attempt_id)
            || !crate::openshell_address::is_incarnation(&record.sandbox_id)
            || (record.operation == "sandbox.delete" && record.attempt_id != record.sandbox_id)
            || !valid_id(&record.storage_ref)
            || !(1..=9_007_199_254_740_991).contains(&record.attachment_generation)
            || record
                .outcome
                .as_ref()
                .is_some_and(|outcome| !outcome.is_valid())
        {
            return Err(invalid());
        }
        Ok(record)
    }

    fn record_path(&self, key: &str) -> PathBuf {
        self.root.join(format!("{key}.json"))
    }

    fn staging_path(&self, key: &str) -> PathBuf {
        self.root.join(format!(".{key}.tmp"))
    }

    fn write_record(&self, record: &ReceiptRecord) -> io::Result<()> {
        let mut bytes = serde_json::to_vec(record).map_err(io::Error::other)?;
        if record.outcome.is_none() {
            bytes.resize(bytes.len() + RESERVED_OUTCOME_BYTES, b' ');
        }
        if bytes.len() > MAX_RECEIPT_BYTES {
            return Err(invalid());
        }
        self.write_atomic(
            &self.staging_path(&record.request_id),
            &self.record_path(&record.request_id),
            &bytes,
        )
    }

    fn write_identity(&mut self, identity: StoreIdentity) -> io::Result<()> {
        self.write_atomic(
            &self.root.join(IDENTITY_STAGING),
            &self.root.join(IDENTITY),
            &serde_json::to_vec(&identity).map_err(io::Error::other)?,
        )?;
        self.identity = identity;
        Ok(())
    }

    fn write_atomic(&self, temporary: &Path, destination: &Path, bytes: &[u8]) -> io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(temporary, destination)?;
        self.directory.sync_all()
    }
}

/// Recreates Core's complete canonical command hash from the private carriage.
pub(crate) fn create_request_id(input: &Value) -> Option<String> {
    let identity = |name| input.get(name)?.as_str();
    canonical_hash(&json!({
        "backendSessionId": identity("backendSessionId")?,
        "input": input,
        "leaseId": identity("leaseId")?,
        "operation": "sandbox.create",
        "packageSnapshotId": identity("packageSnapshotId")?,
    }))
    .ok()
}

/// Stop replay proves the same writer observation, not the live resource counters.
pub(crate) fn stop_outcome_digest(result: &Value) -> io::Result<String> {
    let mut proof = result.clone();
    proof
        .as_object_mut()
        .ok_or_else(invalid)?
        .remove("resourceSummary");
    outcome_digest(&proof).map_err(|_| invalid())
}

/// Hashes a complete canonical proof without storing its unbounded target array.
pub(crate) fn outcome_digest(value: &Value) -> Result<String, &'static str> {
    Ok(format!("sha256:{}", canonical_hash(value)?))
}

fn canonical_hash(value: &Value) -> Result<String, &'static str> {
    let mut json = String::new();
    canonical_json(value, &mut json)?;
    Ok(format!("{:x}", Sha256::digest(json.as_bytes())))
}

fn canonical_json(value: &Value, output: &mut String) -> Result<(), &'static str> {
    match value {
        Value::Object(object) => {
            output.push('{');
            let mut entries: Vec<_> = object.iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            for (index, (key, value)) in entries.into_iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                output.push_str(&serde_json::to_string(key).expect("JSON string"));
                output.push(':');
                canonical_json(value, output)?;
            }
            output.push('}');
        }
        Value::Array(items) => {
            output.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    output.push(',');
                }
                canonical_json(item, output)?;
            }
            output.push(']');
        }
        Value::Number(number) => {
            let integer = number
                .as_i64()
                .filter(|n| n.unsigned_abs() <= 9_007_199_254_740_991)
                .ok_or("receipt number outside safe integer range")?;
            output.push_str(&integer.to_string());
        }
        value => output.push_str(&value.to_string()),
    }
    Ok(())
}

/// NanoHost effect identities and digests use unprefixed lowercase SHA-256.
pub(crate) fn hex_id(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 512
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
}

/// Reads a bounded receipt or historical Stop identifier carried by Core.
pub(crate) fn required_id<'a>(value: &'a Value, name: &str) -> io::Result<&'a str> {
    value
        .get(name)
        .and_then(Value::as_str)
        .filter(|id| valid_id(id))
        .ok_or_else(invalid)
}

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "NanoHost receipt evidence invalid",
    )
}

fn directory_empty_or_missing(path: &Path) -> io::Result<bool> {
    if is_missing(path)? {
        return Ok(true);
    }
    if !fs::symlink_metadata(path)?.is_dir() {
        return Err(invalid());
    }
    Ok(fs::read_dir(path)?.next().transpose()?.is_none())
}

fn is_missing(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(false),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(true),
        Err(error) => Err(error),
    }
}

fn check_mode(file: &File, mode: u32, directory: bool) -> io::Result<()> {
    let metadata = file.metadata()?;
    if (directory && !metadata.is_dir())
        || (!directory && !metadata.is_file())
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o777 != mode
    {
        return Err(invalid());
    }
    Ok(())
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path, max: Option<usize>) -> io::Result<T> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    check_mode(&file, 0o600, false)?;
    let mut bytes = Vec::new();
    if let Some(limit) = max {
        file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
        if bytes.len() > limit {
            return Err(invalid());
        }
    } else {
        (&file).read_to_end(&mut bytes)?;
    }
    serde_json::from_slice(&bytes).map_err(io::Error::other)
}

/// A parse failure in a verified staging file is an interrupted write, not a committed record.
fn read_staging<T: serde::de::DeserializeOwned>(
    path: &Path,
    max: Option<usize>,
) -> io::Result<Option<T>> {
    match read_json(path, max) {
        Ok(value) => Ok(Some(value)),
        Err(error)
            if error.get_ref().is_some_and(|cause| {
                cause
                    .downcast_ref::<serde_json::Error>()
                    .is_some_and(|parse| !parse.is_io())
            }) =>
        {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

/// Outcome of attempting to authorize a new Create receipt vs replaying a settled one (C7, A3).
pub(crate) enum AdmitCreateError {
    Aborted(crate::epoch_coordinator::GateAbort),
    Refused,
}

/// Candidate submitted to the single-writer receipt actor for readiness confirmation (C7, A11).
pub(crate) struct LiveCreateCandidate {
    pub(crate) id: String,
    pub(crate) original_request: String,
    pub(crate) attempt: String,
    pub(crate) storage: crate::persistent_volume::StorageAttachmentRequest,
}

#[allow(dead_code)]
enum ReceiptCommand {
    LookupReceipt {
        key: String,
        reply: tokio::sync::oneshot::Sender<(&'static str, Option<Value>)>,
    },
    AdmitCreate {
        request_id: String,
        origin_epoch: String,
        input: Value,
        ctx: crate::epoch_coordinator::ExecutionContext,
        reply: tokio::sync::oneshot::Sender<Result<CreateAdmission, AdmitCreateError>>,
    },
    SettleCreate {
        request_id: String,
        outcome: CreateOutcome,
        reply: tokio::sync::oneshot::Sender<Result<(), &'static str>>,
    },
    LookupStopReplay {
        request_id: String,
        origin_epoch: String,
        sandbox_id: String,
        incarnation_id: String,
        reply: tokio::sync::oneshot::Sender<io::Result<Option<StopAdmission>>>,
    },
    AdmitStop {
        delete_request_id: String,
        origin_epoch: String,
        sandbox_id: String,
        incarnation_id: String,
        storage: Option<(String, String, u64)>,
        create_request_id: String,
        lease_id: String,
        fallback_storage: (String, String, u64),
        ctx: crate::epoch_coordinator::ExecutionContext,
        reply: tokio::sync::oneshot::Sender<
            Result<Result<Option<StopAdmission>, &'static str>, crate::epoch_coordinator::GateAbort>,
        >,
    },
    IsSettledUnmaterializedCreate {
        request_id: String,
        origin_epoch: String,
        lease_id: String,
        sandbox_id: String,
        storage_ref: String,
        attachment_generation: u64,
        reply: tokio::sync::oneshot::Sender<bool>,
    },
    SettleStop {
        request_id: String,
        proof_json: Value,
        reply: tokio::sync::oneshot::Sender<Result<(), &'static str>>,
    },
    Ack {
        create_request_id: String,
        delete_request_id: String,
    },
    RecordReadiness {
        generation: u64,
        reply: tokio::sync::oneshot::Sender<io::Result<()>>,
    },
    CheckIdentity {
        reply: tokio::sync::oneshot::Sender<io::Result<()>>,
    },
    ConfirmLiveCreates {
        candidates: Vec<LiveCreateCandidate>,
        reply: tokio::sync::oneshot::Sender<Vec<String>>,
    },
}

fn handle_receipt_command(store: &mut ReceiptStore, command: ReceiptCommand) {
    match command {
        ReceiptCommand::LookupReceipt { key, reply } => {
            let (status, record) = store.lookup_receipt(&key);
            let _ = reply.send((status, record.and_then(|r| serde_json::to_value(r).ok())));
        }
        ReceiptCommand::AdmitCreate {
            request_id,
            origin_epoch,
            input,
            ctx,
            reply,
        } => {
            if reply.is_closed() {
                return;
            }
            let result =
                store.admit_if_permitted(&request_id, &origin_epoch, &input, || ctx.check_gate());
            let _ = reply.send(result);
        }
        ReceiptCommand::SettleCreate {
            request_id,
            outcome,
            reply,
        } => {
            let result = store
                .settle(&request_id, outcome)
                .map_err(|_| "sandbox Create receipt settlement unavailable");
            let _ = reply.send(result);
        }
        ReceiptCommand::LookupStopReplay {
            request_id,
            origin_epoch,
            sandbox_id,
            incarnation_id,
            reply,
        } => {
            if reply.is_closed() {
                return;
            }
            let result =
                store.lookup_stop_replay(&request_id, &origin_epoch, &sandbox_id, &incarnation_id);
            let _ = reply.send(result);
        }
        ReceiptCommand::AdmitStop {
            delete_request_id,
            origin_epoch,
            sandbox_id,
            incarnation_id,
            storage,
            create_request_id,
            lease_id,
            fallback_storage,
            ctx,
            reply,
        } => {
            if reply.is_closed() {
                return;
            }
            let result = (|| {
                if let Some(existing) = store
                    .lookup_stop_replay(
                        &delete_request_id,
                        &origin_epoch,
                        &sandbox_id,
                        &incarnation_id,
                    )
                    .map_err(|_| "sandbox Stop receipt lookup refused")
                    .transpose()
                {
                    return Ok(existing.map(Some));
                }
                ctx.check_gate()?;
                if let Some((storage_ref, scope_digest, attachment_generation)) = storage {
                    let admitted = store
                        .admit_stop(
                            &delete_request_id,
                            &origin_epoch,
                            &sandbox_id,
                            &incarnation_id,
                            &storage_ref,
                            &scope_digest,
                            attachment_generation,
                        )
                        .map_err(|_| "sandbox Stop admission refused");
                    return Ok(admitted.map(Some));
                }
                if store.is_settled_unmaterialized_create(
                    &create_request_id,
                    &origin_epoch,
                    &lease_id,
                    &sandbox_id,
                    &fallback_storage.0,
                    fallback_storage.2,
                ) {
                    let admitted = store
                        .admit_stop(
                            &delete_request_id,
                            &origin_epoch,
                            &sandbox_id,
                            &incarnation_id,
                            &fallback_storage.0,
                            &fallback_storage.1,
                            fallback_storage.2,
                        )
                        .map_err(|_| "sandbox Stop admission refused");
                    return Ok(admitted.map(Some));
                }
                Ok(Ok(None))
            })();
            let _ = reply.send(result);
        }
        ReceiptCommand::IsSettledUnmaterializedCreate {
            request_id,
            origin_epoch,
            lease_id,
            sandbox_id,
            storage_ref,
            attachment_generation,
            reply,
        } => {
            let ok = store.is_settled_unmaterialized_create(
                &request_id,
                &origin_epoch,
                &lease_id,
                &sandbox_id,
                &storage_ref,
                attachment_generation,
            );
            let _ = reply.send(ok);
        }
        ReceiptCommand::SettleStop {
            request_id,
            proof_json,
            reply,
        } => {
            let result = stop_outcome_digest(&proof_json)
                .and_then(|digest| store.settle_stop(&request_id, &digest))
                .map_err(|_| "sandbox_stop_receipt_settlement_unavailable");
            let _ = reply.send(result);
        }
        ReceiptCommand::Ack {
            create_request_id,
            delete_request_id,
        } => {
            let _ = store.ack(&create_request_id);
            let _ = store.ack(&delete_request_id);
        }
        ReceiptCommand::RecordReadiness { generation, reply } => {
            let _ = reply.send(store.record_readiness(generation));
        }
        ReceiptCommand::CheckIdentity { reply } => {
            let _ = reply.send(store.check_identity());
        }
        ReceiptCommand::ConfirmLiveCreates { candidates, reply } => {
            let confirmed = candidates
                .into_iter()
                .filter(|candidate| {
                    store.confirms_live_create(
                        &candidate.original_request,
                        &candidate.attempt,
                        &candidate.id,
                        &candidate.storage,
                    )
                })
                .map(|candidate| candidate.id)
                .collect();
            let _ = reply.send(confirmed);
        }
    }
}

#[derive(Clone)]
enum ReceiptBackend {
    Actor(std::sync::mpsc::Sender<ReceiptCommand>),
    Shared(SharedReceiptStore),
    #[cfg(test)]
    TestPool(std::sync::Arc<tokio::sync::Mutex<ReceiptStore>>),
}

impl ReceiptBackend {
    fn dispatch(&self, command: ReceiptCommand) -> Result<(), ()> {
        match self {
            Self::Actor(tx) => tx.send(command).map_err(|_| ()),
            Self::Shared(shared) => {
                let inner = Arc::clone(&shared.inner);
                let _ = crate::attempt_runtime::spawn_epoch_blocking("legacy-receipt-cmd", move || {
                    if let Ok(mut guard) = inner.lock() {
                        handle_receipt_command(&mut guard, command);
                    }
                });
                Ok(())
            }
            #[cfg(test)]
            Self::TestPool(store) => {
                // Queue directly onto Tokio's blocking pool without locking `store` first, so
                // queued receipt I/O never starves readiness census and preserves strict FIFO order.
                let store = std::sync::Arc::clone(store);
                let _ = tokio::task::spawn_blocking(move || {
                    let mut guard = store.blocking_lock();
                    handle_receipt_command(&mut guard, command);
                });
                Ok(())
            }
        }
    }
}

impl ReceiptStoreAccess for Mutex<ReceiptStore> {
    fn write_admitted(&self, key: &ReceiptKey) -> Result<GuardedReceiptAdmission, String> {
        let mut store = self
            .lock()
            .map_err(|_| "receipt store mutex poisoned".to_owned())?;
        store.guarded_write_admitted(key)
    }

    fn write_settled(
        &self,
        key: &ReceiptKey,
        settlement: GuardedReceiptSettlement,
    ) -> Result<(), String> {
        let store = self
            .lock()
            .map_err(|_| "receipt store mutex poisoned".to_owned())?;
        store.guarded_write_settled(key, settlement)
    }

    fn readback(&self, key: &ReceiptKey) -> Result<ReadbackEvidence, String> {
        let store = self
            .lock()
            .map_err(|_| "receipt store mutex poisoned".to_owned())?;
        store.guarded_readback(key)
    }
}

/// Worker-thread handle to `ReceiptStore` using a short store-level exclusion (D6 / EP4).
///
/// The lock is acquired strictly inside each individual atomic disk operation (`write_admitted`,
/// `write_settled`, `readback`, `ack`, readiness attestation) and is NEVER held on the control
/// loop or across any backend call.
#[derive(Clone)]
pub(crate) struct SharedReceiptStore {
    inner: Arc<Mutex<ReceiptStore>>,
}

#[allow(dead_code)]
impl SharedReceiptStore {
    /// Wraps an opened `ReceiptStore` for worker-thread guarded mutations.
    pub(crate) fn new(store: ReceiptStore) -> Self {
        Self {
            inner: Arc::new(Mutex::new(store)),
        }
    }

    /// Returns the store pin for authenticated readiness.
    pub(crate) fn instance_id(&self) -> Result<String, String> {
        let store = self
            .inner
            .lock()
            .map_err(|_| "receipt store mutex poisoned".to_owned())?;
        Ok(store.instance_id().to_owned())
    }

    /// Advances the readiness attestation after Core acknowledges readiness.
    pub(crate) fn record_readiness(&self, generation: u64) -> io::Result<()> {
        let mut store = self
            .inner
            .lock()
            .map_err(|_| io::Error::other("receipt store mutex poisoned"))?;
        store.record_readiness(generation)
    }

    /// Verifies the store identity file is intact on disk.
    pub(crate) fn check_identity(&self) -> io::Result<()> {
        let store = self
            .inner
            .lock()
            .map_err(|_| io::Error::other("receipt store mutex poisoned"))?;
        store.check_identity()
    }

    /// Retires a verified receipt key after Core ACK.
    pub(crate) fn ack(&self, key: &str) -> io::Result<()> {
        let mut store = self
            .inner
            .lock()
            .map_err(|_| io::Error::other("receipt store mutex poisoned"))?;
        store.ack(key)
    }

    /// Returns the closed receipt status and optional retained record for one request key.
    pub(crate) fn lookup_receipt(&self, key: &str) -> (&'static str, Option<ReceiptRecord>) {
        let Ok(store) = self.inner.lock() else {
            return ("unknown", None);
        };
        store.lookup_receipt(key)
    }

    /// Confirms which live-Create candidates match settled or retired receipts in this epoch.
    pub(crate) fn confirm_live_creates(&self, candidates: &[LiveCreateCandidate]) -> Result<Vec<String>, String> {
        let store = self
            .inner
            .lock()
            .map_err(|_| "receipt store mutex poisoned".to_owned())?;
        Ok(candidates
            .iter()
            .filter(|candidate| {
                store.confirms_live_create(
                    &candidate.original_request,
                    &candidate.attempt,
                    &candidate.id,
                    &candidate.storage,
                )
            })
            .map(|candidate| candidate.id.clone())
            .collect())
    }

    /// Returns the settled `StorageEvidence` when a Create request settled as an unmaterialized
    /// pre-dispatch failure in this Epoch (`NotTouched`, `PriorAvailable`, or `DetachedAvailable`).
    pub(crate) fn settled_unmaterialized_create_evidence(
        &self,
        request_id: &str,
        origin_physical_epoch: &str,
        lease_id: &str,
        sandbox_id: &str,
        storage_ref: &str,
        attachment_generation: u64,
    ) -> Option<StorageEvidence> {
        let Ok(store) = self.inner.lock() else {
            return None;
        };
        store.settled_unmaterialized_create_evidence(
            request_id,
            origin_physical_epoch,
            lease_id,
            sandbox_id,
            storage_ref,
            attachment_generation,
        )
    }

    /// Checks whether a Create request settled as an unmaterialized pre-dispatch failure.
    pub(crate) fn is_settled_unmaterialized_create(
        &self,
        request_id: &str,
        origin_physical_epoch: &str,
        lease_id: &str,
        sandbox_id: &str,
        storage_ref: &str,
        attachment_generation: u64,
    ) -> bool {
        let Ok(store) = self.inner.lock() else {
            return false;
        };
        store.is_settled_unmaterialized_create(
            request_id,
            origin_physical_epoch,
            lease_id,
            sandbox_id,
            storage_ref,
            attachment_generation,
        )
    }
}

impl ReceiptStoreAccess for SharedReceiptStore {
    fn write_admitted(&self, key: &ReceiptKey) -> Result<GuardedReceiptAdmission, String> {
        self.inner.write_admitted(key)
    }

    fn write_settled(
        &self,
        key: &ReceiptKey,
        settlement: GuardedReceiptSettlement,
    ) -> Result<(), String> {
        self.inner.write_settled(key, settlement)
    }

    fn readback(&self, key: &ReceiptKey) -> Result<ReadbackEvidence, String> {
        self.inner.readback(key)
    }
}

// L4-DELETE: legacy actor handle superseded by `SharedReceiptStore` + `GuardedMutation`
/// Lock-free by-value handle to the single dedicated off-loop `ReceiptWriter` actor (C7, Boundary #3).
#[derive(Clone)]
pub(crate) struct ReceiptWriterHandle {
    backend: ReceiptBackend,
}

#[allow(dead_code)]
impl ReceiptWriterHandle {
    /// Shares an existing `SharedReceiptStore` during the L4a/L4b transition window.
    pub(crate) fn from_shared(shared: SharedReceiptStore) -> Self {
        Self {
            backend: ReceiptBackend::Shared(shared),
        }
    }

    /// Spawns the sole production receipt-writer thread owning `ReceiptStore` with zero mutexes.
    #[allow(dead_code)]
    pub(crate) fn spawn(mut store: ReceiptStore) -> Self {
        let (tx, rx) = std::sync::mpsc::channel::<ReceiptCommand>();
        let _ = std::thread::Builder::new()
            .name("nanohost-receipt-writer".to_owned())
            .spawn(move || {
                while let Ok(command) = rx.recv() {
                    handle_receipt_command(&mut store, command);
                }
            });
        Self {
            backend: ReceiptBackend::Actor(tx),
        }
    }

    /// Test-only adapter bridging immutable witness fixtures that pass `Arc<tokio::sync::Mutex<ReceiptStore>>`.
    #[cfg(test)]
    pub(crate) fn spawn_test_adapter(
        store: std::sync::Arc<tokio::sync::Mutex<ReceiptStore>>,
    ) -> Self {
        Self {
            backend: ReceiptBackend::TestPool(store),
        }
    }

    pub(crate) async fn lookup_receipt(
        &self,
        key: String,
        ctx: &crate::epoch_coordinator::ExecutionContext,
    ) -> Result<(&'static str, Option<Value>), crate::epoch_coordinator::GateAbort> {
        ctx.check_gate()?;
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        if self
            .backend
            .dispatch(ReceiptCommand::LookupReceipt {
                key,
                reply: reply_tx,
            })
            .is_err()
        {
            return Ok(("unknown", None));
        }
        match ctx.run_cancellable(reply_rx).await? {
            Ok(pair) => Ok(pair),
            Err(_) => Ok(("unknown", None)),
        }
    }

    pub(crate) async fn admit_create(
        &self,
        request_id: String,
        origin_epoch: String,
        input: Value,
        ctx: &crate::epoch_coordinator::ExecutionContext,
    ) -> Result<CreateAdmission, AdmitCreateError> {
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        if self
            .backend
            .dispatch(ReceiptCommand::AdmitCreate {
                request_id,
                origin_epoch,
                input,
                ctx: ctx.clone(),
                reply: reply_tx,
            })
            .is_err()
        {
            return Err(AdmitCreateError::Refused);
        }
        match ctx.run_cancellable(reply_rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(AdmitCreateError::Refused),
            Err(abort) => Err(AdmitCreateError::Aborted(abort)),
        }
    }

    pub(crate) async fn settle_create(
        &self,
        request_id: String,
        outcome: CreateOutcome,
    ) -> Result<(), &'static str> {
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        self.backend
            .dispatch(ReceiptCommand::SettleCreate {
                request_id,
                outcome,
                reply: reply_tx,
            })
            .map_err(|_| "sandbox Create receipt settlement unavailable")?;
        reply_rx
            .await
            .map_err(|_| "sandbox Create receipt settlement unavailable")?
    }

    pub(crate) async fn lookup_stop_replay(
        &self,
        request_id: String,
        origin_epoch: String,
        sandbox_id: String,
        incarnation_id: String,
        ctx: &crate::epoch_coordinator::ExecutionContext,
    ) -> Result<io::Result<Option<StopAdmission>>, crate::epoch_coordinator::GateAbort> {
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        if self
            .backend
            .dispatch(ReceiptCommand::LookupStopReplay {
                request_id,
                origin_epoch,
                sandbox_id,
                incarnation_id,
                reply: reply_tx,
            })
            .is_err()
        {
            return Ok(Err(io::Error::other("receipt writer unavailable")));
        }
        // AS-13: an already-settled Stop proof may be read even if the deadline just elapsed,
        // while staying strictly bounded and interruptible by cancellation or Epoch failure (A11).
        let notified = ctx.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let bound = ctx.remaining().max(std::time::Duration::from_millis(250));
        tokio::select! {
            biased;
            () = &mut notified => Err(crate::epoch_coordinator::GateAbort::Cancelled),
            () = ctx.epoch_failed.cancelled() => Err(crate::epoch_coordinator::GateAbort::EpochFailed),
            () = tokio::time::sleep(bound) => Err(crate::epoch_coordinator::GateAbort::DeadlineExceeded),
            res = reply_rx => match res {
                Ok(res) => Ok(res),
                Err(_) => Ok(Err(io::Error::other("receipt writer unavailable"))),
            },
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn admit_stop(
        &self,
        delete_request_id: String,
        origin_epoch: String,
        sandbox_id: String,
        incarnation_id: String,
        storage: Option<(String, String, u64)>,
        create_request_id: String,
        lease_id: String,
        fallback_storage: (String, String, u64),
        ctx: &crate::epoch_coordinator::ExecutionContext,
    ) -> Result<Result<Option<StopAdmission>, &'static str>, crate::epoch_coordinator::GateAbort>
    {
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        if self
            .backend
            .dispatch(ReceiptCommand::AdmitStop {
                delete_request_id,
                origin_epoch,
                sandbox_id,
                incarnation_id,
                storage,
                create_request_id,
                lease_id,
                fallback_storage,
                ctx: ctx.clone(),
                reply: reply_tx,
            })
            .is_err()
        {
            return Ok(Err("sandbox Stop admission refused"));
        }
        match ctx.run_cancellable(reply_rx).await? {
            Ok(res) => res,
            Err(_) => Ok(Err("sandbox Stop admission refused")),
        }
    }

    pub(crate) async fn is_settled_unmaterialized_create(
        &self,
        request_id: String,
        origin_epoch: String,
        lease_id: String,
        sandbox_id: String,
        storage_ref: String,
        attachment_generation: u64,
    ) -> bool {
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        if self
            .backend
            .dispatch(ReceiptCommand::IsSettledUnmaterializedCreate {
                request_id,
                origin_epoch,
                lease_id,
                sandbox_id,
                storage_ref,
                attachment_generation,
                reply: reply_tx,
            })
            .is_err()
        {
            return false;
        }
        reply_rx.await.unwrap_or(false)
    }

    pub(crate) async fn settle_stop(
        &self,
        request_id: String,
        proof_json: Value,
    ) -> Result<(), &'static str> {
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        self.backend
            .dispatch(ReceiptCommand::SettleStop {
                request_id,
                proof_json,
                reply: reply_tx,
            })
            .map_err(|_| "sandbox_stop_receipt_settlement_unavailable")?;
        reply_rx
            .await
            .map_err(|_| "sandbox_stop_receipt_settlement_unavailable")?
    }

    pub(crate) fn ack(&self, create_request_id: String, delete_request_id: String) {
        let _ = self.backend.dispatch(ReceiptCommand::Ack {
            create_request_id,
            delete_request_id,
        });
    }

    pub(crate) async fn record_readiness(&self, generation: u64) -> io::Result<()> {
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        self.backend
            .dispatch(ReceiptCommand::RecordReadiness {
                generation,
                reply: reply_tx,
            })
            .map_err(|_| io::Error::other("receipt writer unavailable"))?;
        reply_rx
            .await
            .map_err(|_| io::Error::other("receipt writer unavailable"))?
    }

    pub(crate) async fn check_identity(&self) -> io::Result<()> {
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        self.backend
            .dispatch(ReceiptCommand::CheckIdentity { reply: reply_tx })
            .map_err(|_| io::Error::other("receipt writer unavailable"))?;
        reply_rx
            .await
            .map_err(|_| io::Error::other("receipt writer unavailable"))?
    }

    pub(crate) async fn confirm_live_creates(
        &self,
        candidates: Vec<LiveCreateCandidate>,
    ) -> Result<Vec<String>, &'static str> {
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        self.backend
            .dispatch(ReceiptCommand::ConfirmLiveCreates {
                candidates,
                reply: reply_tx,
            })
            .map_err(|_| "Sandbox readiness receipt store unavailable")?;
        reply_rx
            .await
            .map_err(|_| "Sandbox readiness receipt store unavailable")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const EPOCH_1: &str = "hepoch_019af584-0000-7abc-8123-456789abcdef";
    const EPOCH_2: &str = "hepoch_019af584-0001-7abc-8123-456789abcdef";
    const EPOCH_3: &str = "hepoch_019af584-0002-7abc-8123-456789abcdef";
    const EPOCH_4: &str = "hepoch_019af584-8888-7abc-8123-456789abcdef";

    #[test]
    fn receipt_bytes_match_core_and_reject_non_safe_numbers() {
        let vectors: Value =
            serde_json::from_str(include_str!("receipt-json-vectors.json")).unwrap();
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
        assert_eq!(record["extensions"]["hostBinding"], json!({
            "mappingVersion": 1,
            "locator": "nh-keplbp5c6sa3ohuf",
            "backendSessionId": format!("{id}-4ee8b09a747f9257")
        }));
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
        drop(first);
        let mut second = fixture.open(EPOCH_2).unwrap();
        second.ack(&q).unwrap();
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
        let complete = json!({"sandboxId": input["sandboxId"], "state": "created", "storage": {"targets": paths}});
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
        reopened.ack(&key).unwrap();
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
        use crate::host_kernel::{HostKernel, KernelAction, KernelEvent};
        use crate::object_contract::{HostDesiredSet, canonical_json_string};
        let mut input = Fixture::command();
        input["imageDigest"] = json!(format!("sha256:{}", "d".repeat(64)));
        input["policyIntent"] = json!({});
        input["storage"] = json!({
            "storageRef":"volume-a", "scopeDigest":scope, "attachmentGeneration":1,
            "layoutDigest":format!("sha256:{}", "e".repeat(64)),
            "targets":[{"target":"/workspace","volumeRef":"volume-a-root"}],
        });
        input["requestId"] = json!(create_request_id(&input).unwrap());
        let mut object = crate::create_receipt_witness_tests::sandbox_object(input, EPOCH_1);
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
        assert_eq!(
            store.guarded_write_admitted(&stop_key).unwrap(),
            GuardedReceiptAdmission::First
        );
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
        let store = SharedReceiptStore::new(fixture.open(EPOCH_1).unwrap());
        assert_eq!(store.instance_id().unwrap().len(), 64);
        store.check_identity().unwrap();
        store.record_readiness(2).unwrap();

        let req_id = "9".repeat(64);
        let sandbox_id = "sbxi_019af584-1234-7abc-8123-456789abcdef";
        let key = ReceiptKey::Create {
            request_id: req_id.clone(),
            attempt_id: "lease-9".to_owned(),
            sandbox_id: sandbox_id.to_owned(),
            storage_ref: "vol-9".to_owned(),
            attachment_generation: 1,
        };
        assert_eq!(
            store.write_admitted(&key).unwrap(),
            GuardedReceiptAdmission::First
        );
        assert_eq!(store.lookup_receipt(&req_id).0, "admitted");
        store
            .write_settled(
                &key,
                GuardedReceiptSettlement::CreatePreDispatchFailed {
                    storage_evidence: StorageEvidence::NotTouched,
                    outcome_digest: format!("sha256:{}", "a".repeat(64)),
                },
            )
            .unwrap();
        assert!(store.is_settled_unmaterialized_create(
            &req_id, EPOCH_1, "lease-9", sandbox_id, "vol-9", 1
        ));
        assert!(store.confirm_live_creates(&[]).unwrap().is_empty());
    }
}
