//! NanoHost's durable admission and outcome evidence for one keyed Sandbox Create.

// Owner of durable receipt store file I/O and writer-thread coordination locks.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use std::sync::atomic::{AtomicU8, AtomicU64, Ordering as AtomicOrdering};
use std::sync::Arc;

use super::capabilities::CredentialSelectionContext;
#[cfg(test)]
use super::fixtures::ReconnectGateHook;
#[cfg(test)]
use super::kernel::{HostKernel, KernelAction, KernelEvent};
use crate::contract::StorageAttachmentRequest;
#[cfg(test)]
use crate::contract::receipt_binding;

/// Host-side receipt keys — strictly scoped to `Create` and `Stop` (Delta 1 D6 / R2-1).
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub enum ReceiptKey {
    Create {
        request_id: String,
        attempt_id: String,
        sandbox_id: String,
        incarnation_id: String,
        storage_ref: String,
        attachment_generation: u64,
    },
    Stop {
        delete_request_id: String,
        sandbox_id: String,
        incarnation_id: String,
    },
}

/// Settled evidence carried in a replayed receipt or returned by `readback(Key) -> Evidence`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SettledReceiptEvidence {
    Create(CreateOutcome),
    StopDeleted {
        storage_ref: String,
        scope_digest: String,
        attachment_generation: u64,
        outcome_digest: String,
    },
}

/// Result of writing `Admitted` to the Host receipt store on the dedicated writer thread (U9).
///
/// Non-`Clone`: `First` carries the unique, non-`Clone` `SettlementPermit` bound to the
/// original `ReceiptKey`.
#[derive(Debug)]
pub enum GuardedReceiptAdmission {
    /// First admission recorded and synced; caller holds the unique `SettlementPermit`.
    First(SettlementPermit),
    /// Receipt already exists and is still pending/in-flight — NEVER treated as proved deletion.
    PendingInFlight,
    /// Receipt already settled with exact durable evidence.
    Replay(SettledReceiptEvidence),
}

/// Durable readback state returned by `GuardedMutation::readback(Key) -> Evidence` (Delta 1).
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ReadbackEvidence {
    Absent,
    PendingAdmitted,
    Settled(SettledReceiptEvidence),
}

/// Settlement payload consumed alongside a `SettlementPermit` or `RecoveryPermit`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum GuardedReceiptSettlement {
    CreateCreated {
        outcome_digest: String,
    },
    CreatePreDispatchFailed {
        storage_evidence: StorageEvidence,
        outcome_digest: String,
    },
    StopDeleted {
        storage_ref: String,
        scope_digest: String,
        attachment_generation: u64,
        outcome_digest: String,
    },
}

/// RAII ownership release sent back to the single receipt writer thread when a `SettlementPermit`
/// or `RecoveryPermit` ends without settling (U9 / H3).
#[derive(Debug)]
struct OwnerReleaseGuard {
    req_id: String,
    owner_id: u64,
    release_tx: Option<tokio::sync::mpsc::WeakUnboundedSender<ReceiptWriterCmd>>,
}

impl OwnerReleaseGuard {
    fn new(
        req_id: String,
        owner_id: u64,
        release_tx: tokio::sync::mpsc::WeakUnboundedSender<ReceiptWriterCmd>,
    ) -> Self {
        Self {
            req_id,
            owner_id,
            release_tx: Some(release_tx),
        }
    }

    fn take_owner_id(&mut self) -> u64 {
        self.release_tx = None;
        self.owner_id
    }
}

impl Drop for OwnerReleaseGuard {
    fn drop(&mut self) {
        if let Some(weak) = self.release_tx.take()
            && let Some(tx) = weak.upgrade()
        {
            let _ = tx.send(ReceiptWriterCmd::ReleaseOwner {
                req_id: std::mem::take(&mut self.req_id),
                owner_id: self.owner_id,
            });
        }
    }
}

/// Unforgeable settlement right minted ONLY by the receipt writer on `First` admission (U9).
///
/// Non-`Clone`, non-`Default`, non-`Deserialize`, private fields. Consumed by settlement.
#[derive(Debug)]
pub struct SettlementPermit {
    key: ReceiptKey,
    owner_guard: Option<OwnerReleaseGuard>,
    _sealed: (),
}

impl SettlementPermit {
    fn new(key: ReceiptKey) -> Self {
        Self {
            key,
            owner_guard: None,
            _sealed: (),
        }
    }

    fn attach_owner(&mut self, guard: OwnerReleaseGuard) {
        self.owner_guard = Some(guard);
    }

    fn take_owner_id(&mut self) -> Option<u64> {
        self.owner_guard.as_mut().map(OwnerReleaseGuard::take_owner_id)
    }

    pub fn key(&self) -> &ReceiptKey {
        &self.key
    }
}

/// Limited recovery right minted ONLY by the receipt writer after proving the record is
/// `PendingAdmitted` and original responsibility has ended (U9).
///
/// Non-`Clone`, non-`Default`, non-`Deserialize`, private fields. Consumed by recovery settlement.
#[derive(Debug)]
pub struct RecoveryPermit {
    key: ReceiptKey,
    owner_guard: Option<OwnerReleaseGuard>,
    _sealed: (),
}

impl RecoveryPermit {
    fn new(key: ReceiptKey) -> Self {
        Self {
            key,
            owner_guard: None,
            _sealed: (),
        }
    }

    fn attach_owner(&mut self, guard: OwnerReleaseGuard) {
        self.owner_guard = Some(guard);
    }

    fn take_owner_id(&mut self) -> Option<u64> {
        self.owner_guard.as_mut().map(OwnerReleaseGuard::take_owner_id)
    }

    pub fn key(&self) -> &ReceiptKey {
        &self.key
    }
}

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
pub enum StorageEvidence {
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
pub enum CreateOutcome {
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
                outcome_digest
                    .strip_prefix("sha256:")
                    .is_some_and(crate::contract::Contract::hex_id)
            }
        }
    }
}

/// Minimal retained Host commitment for one command, excluding its launch inputs.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReceiptRecord {
    schema_version: u32,
    request_id: String,
    operation: String,
    attempt_id: String,
    identity_id: String,
    deployment_id: String,
    origin_physical_epoch: String,
    sandbox_id: String,
    incarnation_id: String,
    storage_ref: String,
    attachment_generation: u64,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    outcome: Option<CreateOutcome>,
    extensions: serde_json::Map<String, Value>,
}

/// Admission either authorizes a first effect or returns an already settled decision.
#[cfg(test)]
enum CreateAdmission {
    First,
    Replay(CreateOutcome),
}

/// Durable stop admission either authorizes first teardown, reports in-flight, or replays (G5).
#[cfg(test)]
enum StopAdmission {
    First,
    InFlight,
    Replay {
        #[allow(dead_code)]
        storage_ref: String,
        #[allow(dead_code)]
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
pub struct ReceiptStore {
    root: PathBuf,
    directory: File,
    _lock: File,
    identity: StoreIdentity,
    #[cfg(test)]
    pub reconnect_gate: Option<Arc<dyn ReconnectGateHook>>,
}

impl ReceiptStore {
    /// Opens the fixed Host directory, allowing a new identity only before any retained history.
    pub fn open_fixed(
        context: &CredentialSelectionContext,
        rebuild_marker: &Path,
        epoch: &str,
    ) -> io::Result<Self> {
        Self::open(
            Path::new(ROOT),
            Path::new(crate::contract::Contract::PERSISTENT_VOLUME_ROOT),
            rebuild_marker,
            context,
            epoch,
        )
    }

    pub fn open(
        root: &Path,
        volume_root: &Path,
        rebuild_marker: &Path,
        context: &CredentialSelectionContext,
        epoch: &str,
    ) -> io::Result<Self> {
        if !crate::contract::Contract::is_physical_epoch(epoch) {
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
                    && crate::contract::Contract::hex_id(&identity.store_instance_id)
                    && crate::contract::Contract::is_physical_epoch(
                        &identity.current_physical_epoch,
                    )
                    && identity
                        .retired_in_current_epoch
                        .iter()
                        .all(|key| crate::contract::Contract::hex_id(key)) =>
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
    pub fn instance_id(&self) -> &str {
        &self.identity.store_instance_id
    }

    /// Advances the attestation only after Core acknowledged this readiness.
    pub fn record_readiness(&mut self, generation: u64) -> io::Result<()> {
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
    fn admit(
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
            incarnation_id: required_id(input, "incarnationId")?.to_owned(),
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

    /// Worker-thread guarded Create/Stop admission implementing D6 + Delta 1.
    ///
    /// Host receipts are strictly scoped to `Create` and `Stop`. A pending `Stop`
    /// returns `PendingInFlight` and is never read as proved deletion.
    pub(super) fn guarded_write_admitted(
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
                incarnation_id,
                storage_ref,
                attachment_generation,
            } => {
                if !crate::contract::Contract::hex_id(request_id)
                    || !valid_id(attempt_id)
                    || !crate::contract::Contract::is_incarnation(sandbox_id)
                    || !crate::contract::Contract::is_incarnation(incarnation_id)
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
                    incarnation_id: incarnation_id.clone(),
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
                            || previous.incarnation_id != *incarnation_id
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
                        Ok(GuardedReceiptAdmission::First(SettlementPermit::new(
                            key.clone(),
                        )))
                    }
                    Err(err) => Err(format!("create receipt read failed: {err}")),
                }
            }
            ReceiptKey::Stop {
                delete_request_id,
                sandbox_id,
                incarnation_id,
            } => {
                if !crate::contract::Contract::hex_id(delete_request_id)
                    || !crate::contract::Contract::is_incarnation(sandbox_id)
                    || !crate::contract::Contract::is_incarnation(incarnation_id)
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
                            || previous.incarnation_id != *incarnation_id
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
                            incarnation_id: incarnation_id.clone(),
                            storage_ref: STOP_PENDING_STORAGE_REF.to_owned(),
                            attachment_generation: 1,
                            outcome: None,
                            extensions,
                        };
                        self.write_record(&record)
                            .map_err(|e| format!("stop receipt admission write failed: {e}"))?;
                        Ok(GuardedReceiptAdmission::First(SettlementPermit::new(
                            key.clone(),
                        )))
                    }
                    Err(err) => Err(format!("stop receipt read failed: {err}")),
                }
            }
        }
    }

    /// Worker-thread guarded Create/Stop settlement implementing D6 + Delta 1.
    pub(super) fn guarded_write_settled(
        &self,
        key: &ReceiptKey,
        settlement: GuardedReceiptSettlement,
    ) -> Result<(), String> {
        self.check_identity()
            .map_err(|_| "receipt store identity invalid".to_owned())?;
        match (key, settlement) {
            (
                ReceiptKey::Create { .. },
                GuardedReceiptSettlement::CreateCreated { outcome_digest },
            ) => self.guarded_settle_create_record(key, CreateOutcome::Created { outcome_digest }),
            (
                ReceiptKey::Create { .. },
                GuardedReceiptSettlement::CreatePreDispatchFailed {
                    storage_evidence,
                    outcome_digest,
                },
            ) => self.guarded_settle_create_record(
                key,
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
                if !crate::contract::Contract::hex_id(delete_request_id)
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
                    || record.incarnation_id != *incarnation_id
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
        key: &ReceiptKey,
        outcome: CreateOutcome,
    ) -> Result<(), String> {
        let ReceiptKey::Create {
            request_id,
            attempt_id,
            sandbox_id,
            incarnation_id,
            storage_ref,
            attachment_generation,
        } = key
        else {
            return Err("receipt settlement kind does not match receipt key".to_owned());
        };
        if !crate::contract::Contract::hex_id(request_id)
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
            || record.attempt_id != *attempt_id
            || record.sandbox_id != *sandbox_id
            || record.incarnation_id != *incarnation_id
            || record.storage_ref != *storage_ref
            || record.attachment_generation != *attachment_generation
            || record.outcome.is_some()
        {
            return Err("create receipt settlement key or state mismatch".to_owned());
        }
        record.outcome = Some(outcome);
        self.write_record(&record)
            .map_err(|e| format!("create receipt settlement write failed: {e}"))
    }

    /// Worker-thread durable readback for a `Create` or `Stop` key (`readback(Key) -> Evidence`).
    pub(super) fn guarded_readback(&self, key: &ReceiptKey) -> Result<ReadbackEvidence, String> {
        self.check_identity()
            .map_err(|_| "receipt store identity invalid".to_owned())?;
        let request_id = match key {
            ReceiptKey::Create { request_id, .. } => request_id.as_str(),
            ReceiptKey::Stop {
                delete_request_id, ..
            } => delete_request_id.as_str(),
        };
        if !crate::contract::Contract::hex_id(request_id) {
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
                    && let Some(hook) = &self.reconnect_gate
                {
                    hook.missing_stop();
                }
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

    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    /// Commits durable Stop retirement admission keyed by original tuple before mutation (r07, G5).
    fn admit_stop(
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

    #[cfg(test)]
    /// Persists proved Stop retirement evidence before replying on any connection (r07, G5).
    fn settle_stop(&self, request_id: &str, outcome_digest: &str) -> io::Result<()> {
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

    #[cfg(test)]
    /// Persists a proved outcome before the caller can publish it on any connection.
    fn settle(&self, request_id: &str, outcome: CreateOutcome) -> io::Result<()> {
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
    fn report(&self, request_ids: &[String]) -> Value {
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

    #[cfg(test)]
    fn lookup(&self, key: &str) -> (&'static str, Option<ReceiptRecord>) {
        if !crate::contract::Contract::hex_id(key) || !matches!(is_missing(&self.staging_path(key)), Ok(true)) {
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
    fn retained_page(&self, cursor: &mut Option<String>) -> io::Result<Vec<Value>> {
        let mut keys = Vec::new();
        for entry in fs::read_dir(&self.root)? {
            let name = entry?.file_name();
            if let Some(key) = name.to_str().and_then(|name| name.strip_suffix(".json"))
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

    /// Retires a receipt key ONLY after checking that the stored record matches the complete
    /// typed original (`operation`, `request_id`, `sandbox_id`, `origin_physical_epoch`,
    /// `attempt_id`, and for Create also `storage_ref` and `attachment_generation`; U2 / U9 / H1).
    pub(super) fn ack_verified(
        &mut self,
        key: &ReceiptKey,
        expected_origin_epoch: &str,
    ) -> io::Result<()> {
        self.check_identity()?;
        let request_id = receipt_key_request_id(key);
        if !crate::contract::Contract::hex_id(request_id)
            || !is_missing(&self.staging_path(request_id))?
        {
            return Err(invalid());
        }
        match self.read_record(request_id) {
            Ok(record) => {
                // R2-1 / H1: never retire an unsettled same-Epoch receipt (prior-Epoch crash
                // residue retired after Epoch rollover is allowed only with full exact identity).
                let settled_or_prior_epoch = record.outcome.is_some()
                    || record.origin_physical_epoch != self.identity.current_physical_epoch;
                let matches = settled_or_prior_epoch
                    && match key {
                        ReceiptKey::Create {
                            request_id,
                            attempt_id,
                            sandbox_id,
                            incarnation_id,
                            storage_ref,
                            attachment_generation,
                        } => {
                            record.request_id == *request_id
                                && record.operation == "sandbox.create"
                                && record.origin_physical_epoch == expected_origin_epoch
                                && record.sandbox_id == *sandbox_id
                                && record.incarnation_id == *incarnation_id
                                && record.attempt_id == *attempt_id
                                && record.storage_ref == *storage_ref
                                && record.attachment_generation == *attachment_generation
                        }
                        ReceiptKey::Stop {
                            delete_request_id,
                            sandbox_id,
                            incarnation_id,
                        } => {
                            record.request_id == *delete_request_id
                                && record.operation == "sandbox.delete"
                                && record.origin_physical_epoch == expected_origin_epoch
                                && record.sandbox_id == *sandbox_id
                                && record.incarnation_id == *incarnation_id
                                && record.attempt_id == *incarnation_id
                        }
                    };
                if !matches {
                    return Err(invalid());
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        }
        if !self.identity.retired_in_current_epoch.contains(request_id) {
            let mut next = self.identity.clone();
            next.retired_in_current_epoch.insert(request_id.to_owned());
            self.write_identity(next)?;
        }
        fs::remove_file(self.record_path(request_id))?;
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
            || !crate::contract::Contract::is_physical_epoch(&next.current_physical_epoch)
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
                    crate::contract::Contract::hex_id(key)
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
                .filter(|key| crate::contract::Contract::hex_id(key))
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

    pub fn check_identity(&self) -> io::Result<()> {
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
            || !crate::contract::Contract::is_physical_epoch(&record.origin_physical_epoch)
            || !valid_id(&record.attempt_id)
            || !crate::contract::Contract::is_incarnation(&record.sandbox_id)
            || !crate::contract::Contract::is_incarnation(&record.incarnation_id)
            || (record.operation == "sandbox.delete" && record.attempt_id != record.incarnation_id)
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

    /// Builds an in-memory snapshot of committed records, staging anomalies, quarantined keys,
    /// and store identity at open (U8 / U9 / Ruling 3):
    /// - Shared identity unreadable or directory enumeration error => refuse start (`Err`).
    /// - One unreadable record `<hex>.json` => quarantine that key (shown as unknown/quarantined,
    ///   never `Absent`, re-verified from original disk record on recovery); healthy keys proceed.
    fn build_memory_index(&self) -> Result<ReceiptIndexSnapshot, String> {
        self.check_identity()
            .map_err(|err| format!("receipt store identity unreadable: {err}"))?;
        let mut records = BTreeMap::new();
        let mut staged_keys = BTreeSet::new();
        let mut quarantined_keys = BTreeSet::new();
        let entries = fs::read_dir(&self.root)
            .map_err(|err| format!("receipt store index scan failed: {err}"))?;
        for entry in entries {
            let entry =
                entry.map_err(|err| format!("receipt store index entry scan failed: {err}"))?;
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            if let Some(key) = name_str
                .strip_prefix('.')
                .and_then(|s| s.strip_suffix(".tmp"))
                .filter(|key| crate::contract::Contract::hex_id(key))
            {
                staged_keys.insert(key.to_owned());
                continue;
            }
            if let Some(key) = name_str
                .strip_suffix(".json")
                .filter(|key| crate::contract::Contract::hex_id(key))
            {
                match self.read_record(key) {
                    Ok(record) => {
                        records.insert(key.to_owned(), record);
                    }
                    Err(_) => {
                        quarantined_keys.insert(key.to_owned());
                    }
                }
            }
        }
        Ok(ReceiptIndexSnapshot {
            version: 0,
            committed_version: Arc::new(AtomicU64::new(0)),
            identity: self.identity.clone(),
            records,
            staged_keys,
            quarantined_keys,
            #[cfg(test)]
            reconnect_gate: self.reconnect_gate.clone(),
        })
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
impl ReceiptStore {
    pub fn live_create_candidate(
        id: String,
        original_request: String,
        attempt: String,
        storage: StorageAttachmentRequest,
    ) -> LiveCreateCandidate {
        LiveCreateCandidate {
            id,
            original_request,
            attempt,
            storage,
        }
    }

    pub fn create_key(
        request_id: String,
        attempt_id: String,
        sandbox_id: String,
        incarnation_id: String,
        storage_ref: String,
        attachment_generation: u64,
    ) -> ReceiptKey {
        ReceiptKey::Create {
            request_id,
            attempt_id,
            sandbox_id,
            incarnation_id,
            storage_ref,
            attachment_generation,
        }
    }

    pub fn stop_key(
        delete_request_id: String,
        sandbox_id: String,
        incarnation_id: String,
    ) -> ReceiptKey {
        ReceiptKey::Stop {
            delete_request_id,
            sandbox_id,
            incarnation_id,
        }
    }

    pub fn create_request_id(input: &Value) -> Option<String> {
        create_request_id(input)
    }

    pub fn outcome_digest(value: &Value) -> Result<String, &'static str> {
        outcome_digest(value)
    }

    pub fn stop_outcome_digest(result: &Value) -> io::Result<String> {
        stop_outcome_digest(result)
    }
}

pub fn create_request_id(input: &Value) -> Option<String> {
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
pub fn stop_outcome_digest(result: &Value) -> io::Result<String> {
    let mut proof = result.clone();
    proof
        .as_object_mut()
        .ok_or_else(invalid)?
        .remove("resourceSummary");
    outcome_digest(&proof).map_err(|_| invalid())
}

/// Hashes a complete canonical proof without storing its unbounded target array.
pub fn outcome_digest(value: &Value) -> Result<String, &'static str> {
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

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 512
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
}

/// Reads a bounded receipt or historical Stop identifier carried by Core.
#[cfg(test)]
fn required_id<'a>(value: &'a Value, name: &str) -> io::Result<&'a str> {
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
/// Candidate submitted to the single-writer receipt actor for readiness confirmation (C7, A11).
pub struct LiveCreateCandidate {
    pub id: String,
    pub original_request: String,
    pub attempt: String,
    pub storage: StorageAttachmentRequest,
}

/// Immutable read-only snapshot of `ReceiptStore`'s committed records (U8 / U9 / Ruling 7).
///
/// Built ONLY by `ReceiptStore::build_memory_index` and the dedicated writer thread after each
/// durable disk commit. Has ZERO write methods. The driver owns its own `Arc<ReceiptIndexSnapshot>`
/// updated via a channel from the writer (zero `RwLock`, zero lock shared with writer/workers).
#[derive(Clone)]
pub struct ReceiptIndexSnapshot {
    version: u64,
    committed_version: Arc<AtomicU64>,
    identity: StoreIdentity,
    records: BTreeMap<String, ReceiptRecord>,
    staged_keys: BTreeSet<String>,
    quarantined_keys: BTreeSet<String>,
    #[cfg(test)]
    reconnect_gate: Option<Arc<dyn ReconnectGateHook>>,
}

#[allow(dead_code)]
impl ReceiptIndexSnapshot {
    /// Empty placeholder snapshot (version 0, no records) before a store is attached.
    pub fn empty() -> Arc<Self> {
        Arc::new(Self {
            version: 0,
            committed_version: Arc::new(AtomicU64::new(0)),
            identity: StoreIdentity {
                schema_version: 1,
                identity_id: String::new(),
                deployment_id: String::new(),
                store_instance_id: String::new(),
                current_physical_epoch: String::new(),
                last_readiness_generation: 0,
                retired_in_current_epoch: BTreeSet::new(),
            },
            records: BTreeMap::new(),
            staged_keys: BTreeSet::new(),
            quarantined_keys: BTreeSet::new(),
            #[cfg(test)]
            reconnect_gate: None,
        })
    }

    /// Monotonic durable commit version of this snapshot.
    pub fn version(&self) -> u64 {
        self.version
    }

    /// Store instance ID pin from the committed identity.
    pub fn instance_id(&self) -> &str {
        &self.identity.store_instance_id
    }

    /// Current physical Epoch from the committed store identity.
    pub(super) fn current_physical_epoch(&self) -> &str {
        &self.identity.current_physical_epoch
    }

    /// Returns true if `key` was quarantined due to an unreadable/corrupt disk record (U9).
    pub(super) fn is_quarantined(&self, key: &str) -> bool {
        self.quarantined_keys.contains(key)
    }

    /// Closed read-only lookup of a receipt key from this immutable snapshot.
    pub fn lookup(&self, key: &str) -> (&'static str, Option<ReceiptRecord>) {
        if !crate::contract::Contract::hex_id(key)
            || self.staged_keys.contains(key)
            || self.quarantined_keys.contains(key)
        {
            return ("unknown", None);
        }
        if self.identity.retired_in_current_epoch.contains(key) {
            return ("retired", None);
        }
        match self.records.get(key) {
            Some(record) if record.outcome.is_some() => ("settled", Some(record.clone())),
            Some(record) => ("admitted", Some(record.clone())),
            None => {
                // U8 / U9 / H4: while any durable commit is not yet covered by this
                // snapshot version, a negative answer must be `unknown`, never `absent`.
                if self.committed_version.load(AtomicOrdering::SeqCst) > self.version {
                    ("unknown", None)
                } else {
                    ("absent", None)
                }
            }
        }
    }

    /// Read-only settled Stop evidence lookup used by `HostKernel::schedule` before counting
    /// `exec:aggregate` capacity (U2 / U8). Zero locks, zero disk I/O.
    pub(super) fn settled_stop_evidence(&self, key: &ReceiptKey) -> Option<(String, String, u64)> {
        match self.readback_inner(key) {
            Ok(ReadbackEvidence::Settled(SettledReceiptEvidence::StopDeleted {
                storage_ref,
                scope_digest,
                attachment_generation,
                outcome_digest,
            })) if !outcome_digest.is_empty() => {
                Some((storage_ref, scope_digest, attachment_generation))
            }
            _ => None,
        }
    }

    /// Readback used by workers (triggers test reconnect gate when Stop receipt is missing).
    pub fn readback(&self, key: &ReceiptKey) -> Result<ReadbackEvidence, String> {
        let res = self.readback_inner(key);
        #[cfg(test)]
        if matches!(res, Ok(ReadbackEvidence::Absent))
            && matches!(key, ReceiptKey::Stop { .. })
            && let Some(hook) = &self.reconnect_gate
        {
            hook.missing_stop();
        }
        res
    }

    fn readback_inner(&self, key: &ReceiptKey) -> Result<ReadbackEvidence, String> {
        let request_id = match key {
            ReceiptKey::Create { request_id, .. } => request_id.as_str(),
            ReceiptKey::Stop {
                delete_request_id, ..
            } => delete_request_id.as_str(),
        };
        if !crate::contract::Contract::hex_id(request_id) {
            return Err("receipt readback key invalid".to_owned());
        }
        if self.staged_keys.contains(request_id) {
            return Err("receipt has uncommitted staging file".to_owned());
        }
        if self.quarantined_keys.contains(request_id) {
            return Err("receipt key quarantined: unreadable record".to_owned());
        }
        if self.identity.retired_in_current_epoch.contains(request_id) {
            return Err("receipt key retired in current epoch".to_owned());
        }
        let Some(record) = self.records.get(request_id) else {
            // U8 / U9 / H4: never answer `Absent` while a durable commit is unpublished.
            if self.committed_version.load(AtomicOrdering::SeqCst) > self.version {
                return Err("receipt index snapshot lags committed version".to_owned());
            }
            return Ok(ReadbackEvidence::Absent);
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
                Ok(match &record.outcome {
                    None => ReadbackEvidence::PendingAdmitted,
                    Some(outcome) => {
                        ReadbackEvidence::Settled(SettledReceiptEvidence::Create(outcome.clone()))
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
                match &record.outcome {
                    None => Ok(ReadbackEvidence::PendingAdmitted),
                    Some(CreateOutcome::Created { outcome_digest }) => Ok(
                        ReadbackEvidence::Settled(SettledReceiptEvidence::StopDeleted {
                            storage_ref: record.storage_ref.clone(),
                            scope_digest,
                            attachment_generation: record.attachment_generation,
                            outcome_digest: outcome_digest.clone(),
                        }),
                    ),
                    Some(CreateOutcome::EffectFailed { .. }) => {
                        Err("stop receipt contains invalid effect_failed outcome".to_owned())
                    }
                }
            }
        }
    }

    pub(super) fn confirms_live_create(
        &self,
        request_id: &str,
        attempt_id: &str,
        sandbox_id: &str,
        storage: &StorageAttachmentRequest,
    ) -> bool {
        match self.lookup(request_id) {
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

    #[allow(clippy::too_many_arguments)]
    pub fn settled_unmaterialized_create_evidence(
        &self,
        request_id: &str,
        origin_physical_epoch: &str,
        lease_id: &str,
        sandbox_id: &str,
        incarnation_id: &str,
        storage_ref: &str,
        attachment_generation: u64,
    ) -> Option<StorageEvidence> {
        match self.lookup(request_id) {
            ("settled", Some(record))
                if record.operation == "sandbox.create"
                    && record.origin_physical_epoch == origin_physical_epoch
                    && record.origin_physical_epoch == self.identity.current_physical_epoch
                    && record.attempt_id == lease_id
                    && record.sandbox_id == sandbox_id
                    && record.incarnation_id == incarnation_id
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
}

enum WriterReply<T> {
    Sync(std::sync::mpsc::SyncSender<T>),
    Async(tokio::sync::oneshot::Sender<T>),
}

impl<T> WriterReply<T> {
    fn send(self, value: T) {
        match self {
            Self::Sync(tx) => {
                let _ = tx.send(value);
            }
            Self::Async(tx) => {
                let _ = tx.send(value);
            }
        }
    }
}

const WRITER_CMD_QUEUED: u8 = 0;
const WRITER_CMD_STARTED: u8 = 1;
const WRITER_CMD_CANCELLED: u8 = 2;

enum ReceiptWriterCmd {
    WriteAdmitted {
        ctx: super::exec_ctx::ExecCtx,
        key: ReceiptKey,
        state: Option<Arc<AtomicU8>>,
        reply: WriterReply<
            Result<Result<GuardedReceiptAdmission, super::exec_ctx::ExecAbortReason>, String>,
        >,
    },
    /// Consumes a `SettlementPermit` minted by `First` admission (U9).
    WriteSettled {
        permit: SettlementPermit,
        settlement: GuardedReceiptSettlement,
        reply: WriterReply<Result<(), String>>,
    },
    /// Re-verifies the original disk record (including quarantined keys) and mints a limited
    /// `RecoveryPermit` only if the record is `PendingAdmitted` (U9).
    AcquireRecoveryPermit {
        ctx: super::exec_ctx::ExecCtx,
        key: ReceiptKey,
        reply: WriterReply<Result<Result<RecoveryPermit, super::exec_ctx::ExecAbortReason>, String>>,
    },
    /// Consumes a `RecoveryPermit` minted by `AcquireRecoveryPermit` (U9).
    WriteSettledRecovered {
        permit: RecoveryPermit,
        settlement: GuardedReceiptSettlement,
        reply: WriterReply<Result<(), String>>,
    },
    /// Test-only before-scenario seeding admission (SUP-HOST-CFGTEST-BOUNDARY-1214).
    #[cfg(test)]
    SeedAdmittedForTest {
        key: ReceiptKey,
        reply: WriterReply<Result<GuardedReceiptAdmission, String>>,
    },
    /// Test-only before-scenario seeding settlement (SUP-HOST-CFGTEST-BOUNDARY-1214).
    #[cfg(test)]
    SeedSettledForTest {
        key: ReceiptKey,
        settlement: GuardedReceiptSettlement,
        reply: WriterReply<Result<(), String>>,
    },
    RecordReadiness {
        generation: u64,
        reply: WriterReply<io::Result<()>>,
    },
    AckVerified {
        key: ReceiptKey,
        expected_origin_epoch: String,
        reply: WriterReply<io::Result<()>>,
    },
    CheckIdentity {
        reply: WriterReply<io::Result<()>>,
    },
    SubscribeDriverIndex {
        tx: tokio::sync::mpsc::UnboundedSender<Arc<ReceiptIndexSnapshot>>,
    },
    /// Releases live-owner responsibility when a `SettlementPermit` or `RecoveryPermit` drops
    /// without settling (U9 / H3).
    ReleaseOwner {
        req_id: String,
        owner_id: u64,
    },
}

fn receipt_key_request_id(key: &ReceiptKey) -> &str {
    match key {
        ReceiptKey::Create { request_id, .. } => request_id.as_str(),
        ReceiptKey::Stop {
            delete_request_id, ..
        } => delete_request_id.as_str(),
    }
}

/// Shared handle to `ReceiptStore` uniting ONE dedicated writer thread with immutable published
/// `Arc<ReceiptIndexSnapshot>` versions (U8 / U9 / Ruling 7).
///
/// The driver receives immutable snapshots over its own `mpsc` channel and NEVER acquires any lock
/// shared with workers or the writer. Workers read the latest immutable snapshot without blocking
/// the driver. All durable writes serialize on the single writer thread; settlement requires a
/// non-`Clone` `SettlementPermit` or `RecoveryPermit` minted exclusively by the writer.
#[derive(Clone)]
pub struct SharedReceiptStore {
    latest: tokio::sync::watch::Receiver<Arc<ReceiptIndexSnapshot>>,
    #[cfg_attr(not(test), allow(dead_code))]
    committed_version: Arc<AtomicU64>,
    writer_tx: tokio::sync::mpsc::UnboundedSender<ReceiptWriterCmd>,
}

#[allow(dead_code)]
impl SharedReceiptStore {
    /// Opens the initial immutable index snapshot and dedicated writer thread.
    /// Refuses start (`Err`) if directory enumeration or shared identity read fails;
    /// quarantines individual unreadable record keys while healthy keys proceed (U9 / Ruling 3).
    pub fn try_new(store: ReceiptStore) -> Result<Self, String> {
        let initial = store.build_memory_index()?;
        Ok(Self::spawn_writer(store, initial))
    }

    fn spawn_writer(mut store: ReceiptStore, mut current: ReceiptIndexSnapshot) -> Self {
        let committed_version = Arc::new(AtomicU64::new(0));
        current.committed_version = Arc::clone(&committed_version);
        let initial_arc = Arc::new(current.clone());
        let (watch_tx, watch_rx) = tokio::sync::watch::channel(Arc::clone(&initial_arc));
        let committed_version_writer = Arc::clone(&committed_version);
        let (writer_tx, mut writer_rx) =
            tokio::sync::mpsc::unbounded_channel::<ReceiptWriterCmd>();
        let writer_tx_weak = writer_tx.downgrade();
        let _ = super::exec_ctx::spawn_epoch_thread("nanohost-receipt-writer", move || {
            let mut driver_subs: Vec<tokio::sync::mpsc::UnboundedSender<Arc<ReceiptIndexSnapshot>>> =
                Vec::new();
            let mut live_owners: BTreeMap<String, u64> = BTreeMap::new();
            let mut next_owner_id: u64 = 1;
            // R2-2 / H4: advance `committed_version` strictly BEFORE every disk-mutating writer
            // command so no reader (`ReceiptIndexSnapshot::lookup` or `readback_inner`) can ever
            // observe `Absent` once a write may touch disk. Fail-closed guarantee: if this writer
            // thread panics or exits between `begin_disk_mutation` and `publish_snapshot`,
            // `committed_version > snapshot.version` holds permanently on every existing snapshot
            // and both `lookup` (`receipt_store.rs:1731`) and `readback_inner` (`:1790`) keep
            // answering `"unknown"` / `Err("receipt index snapshot lags committed version")`.
            let begin_disk_mutation = |current: &ReceiptIndexSnapshot,
                                       committed_version_writer: &AtomicU64|
             -> u64 {
                let next_version = current.version.saturating_add(1);
                committed_version_writer.store(next_version, AtomicOrdering::SeqCst);
                next_version
            };
            let publish_snapshot = |next_version: u64,
                                    current: &mut ReceiptIndexSnapshot,
                                    watch_tx: &tokio::sync::watch::Sender<Arc<ReceiptIndexSnapshot>>,
                                    driver_subs: &mut Vec<
                tokio::sync::mpsc::UnboundedSender<Arc<ReceiptIndexSnapshot>>,
            >| {
                current.version = next_version;
                let snapshot = Arc::new(current.clone());
                #[cfg(test)]
                super::test_points::hit_writer_before_index_publish_blocking();
                let _ = watch_tx.send(Arc::clone(&snapshot));
                #[cfg(test)]
                super::test_points::hit_writer_index_before_driver_copy_blocking();
                driver_subs.retain(|tx| tx.send(Arc::clone(&snapshot)).is_ok());
            };
            let refresh_and_publish_key =
                |req_id: &str,
                 next_version: u64,
                 write_succeeded: bool,
                 store: &ReceiptStore,
                 current: &mut ReceiptIndexSnapshot,
                 watch_tx: &tokio::sync::watch::Sender<Arc<ReceiptIndexSnapshot>>,
                 driver_subs: &mut Vec<
                    tokio::sync::mpsc::UnboundedSender<Arc<ReceiptIndexSnapshot>>,
                >| {
                    if crate::contract::Contract::hex_id(req_id) {
                        match store.read_record(req_id) {
                            Ok(record) => {
                                current.records.insert(req_id.to_owned(), record);
                                current.staged_keys.remove(req_id);
                                current.quarantined_keys.remove(req_id);
                            }
                            Err(err)
                                if !write_succeeded && err.kind() == io::ErrorKind::NotFound =>
                            {
                                current.records.remove(req_id);
                                current.staged_keys.remove(req_id);
                            }
                            Err(_) => {
                                // U8 / U9 / H4: a failed post-write reread or unreadable record
                                // MUST NEVER skip publication or leave the key reading as absent.
                                current.records.remove(req_id);
                                current.staged_keys.remove(req_id);
                                current.quarantined_keys.insert(req_id.to_owned());
                            }
                        }
                    }
                    publish_snapshot(next_version, current, watch_tx, driver_subs);
                };

            while let Some(cmd) = writer_rx.blocking_recv() {
                match cmd {
                    ReceiptWriterCmd::WriteAdmitted {
                        ctx,
                        key,
                        state,
                        reply,
                    } => {
                        if let Some(state) = &state
                            && state
                                .compare_exchange(
                                    WRITER_CMD_QUEUED,
                                    WRITER_CMD_STARTED,
                                    AtomicOrdering::AcqRel,
                                    AtomicOrdering::Acquire,
                                )
                                .is_err()
                        {
                            continue;
                        }
                        #[cfg(test)]
                        super::test_points::hit_writer_before_admission_blocking();
                        if let Err(reason) = ctx.check() {
                            reply.send(Ok(Err(reason)));
                            continue;
                        }
                        let req_id = receipt_key_request_id(&key);
                        let next_version =
                            begin_disk_mutation(&current, &committed_version_writer);
                        let mut res = store.guarded_write_admitted(&key);
                        let wrote_first =
                            matches!(res, Ok(GuardedReceiptAdmission::First(_)));
                        if let Ok(GuardedReceiptAdmission::First(ref mut permit)) = res {
                            #[cfg(test)]
                            super::test_points::hit_writer_after_disk_commit_blocking();
                            let owner_id = next_owner_id;
                            next_owner_id = next_owner_id.saturating_add(1);
                            live_owners.insert(req_id.to_owned(), owner_id);
                            permit.attach_owner(OwnerReleaseGuard::new(
                                req_id.to_owned(),
                                owner_id,
                                writer_tx_weak.clone(),
                            ));
                        }
                        refresh_and_publish_key(
                            req_id,
                            next_version,
                            wrote_first,
                            &store,
                            &mut current,
                            &watch_tx,
                            &mut driver_subs,
                        );
                        reply.send(res.map(Ok));
                    }
                    ReceiptWriterCmd::WriteSettled {
                        mut permit,
                        settlement,
                        reply,
                    } => {
                        let key = permit.key().clone();
                        let req_id = receipt_key_request_id(&key);
                        if let Some(owner_id) = permit.take_owner_id()
                            && live_owners.get(req_id) == Some(&owner_id)
                        {
                            live_owners.remove(req_id);
                        }
                        let next_version =
                            begin_disk_mutation(&current, &committed_version_writer);
                        let res = store.guarded_write_settled(&key, settlement);
                        refresh_and_publish_key(
                            req_id,
                            next_version,
                            res.is_ok(),
                            &store,
                            &mut current,
                            &watch_tx,
                            &mut driver_subs,
                        );
                        reply.send(res);
                    }
                    ReceiptWriterCmd::AcquireRecoveryPermit { ctx, key, reply } => {
                        #[cfg(test)]
                        super::test_points::hit_writer_before_admission_blocking();
                        if let Err(reason) = ctx.check() {
                            reply.send(Ok(Err(reason)));
                            continue;
                        }
                        let req_id = receipt_key_request_id(&key);
                        // U9 / H3: refuse recovery while the original submit, Stop, or an active
                        // recovery owner still holds responsibility for this key.
                        if live_owners.contains_key(req_id) {
                            reply.send(Err(
                                "receipt key still has an active live owner".to_owned()
                            ));
                            continue;
                        }
                        // Re-verify from the original record on disk (including quarantined keys, U9).
                        match store.guarded_readback(&key) {
                            Ok(ReadbackEvidence::PendingAdmitted) => {
                                if let Ok(record) = store.read_record(req_id) {
                                    let next_version = begin_disk_mutation(
                                        &current,
                                        &committed_version_writer,
                                    );
                                    current.records.insert(req_id.to_owned(), record);
                                    current.quarantined_keys.remove(req_id);
                                    publish_snapshot(
                                        next_version,
                                        &mut current,
                                        &watch_tx,
                                        &mut driver_subs,
                                    );
                                }
                                let req_id_owned = req_id.to_owned();
                                let owner_id = next_owner_id;
                                next_owner_id = next_owner_id.saturating_add(1);
                                live_owners.insert(req_id_owned.clone(), owner_id);
                                let mut permit = RecoveryPermit::new(key);
                                permit.attach_owner(OwnerReleaseGuard::new(
                                    req_id_owned,
                                    owner_id,
                                    writer_tx_weak.clone(),
                                ));
                                reply.send(Ok(Ok(permit)));
                            }
                            Ok(ReadbackEvidence::Settled(_)) => {
                                if let Ok(record) = store.read_record(req_id) {
                                    let next_version = begin_disk_mutation(
                                        &current,
                                        &committed_version_writer,
                                    );
                                    current.records.insert(req_id.to_owned(), record);
                                    current.quarantined_keys.remove(req_id);
                                    publish_snapshot(
                                        next_version,
                                        &mut current,
                                        &watch_tx,
                                        &mut driver_subs,
                                    );
                                }
                                reply.send(Err("receipt already settled".to_owned()));
                            }
                            Ok(ReadbackEvidence::Absent) => {
                                reply.send(Err("no pending receipt to recover".to_owned()));
                            }
                            Err(err) => {
                                reply.send(Err(err));
                            }
                        }
                    }
                    ReceiptWriterCmd::WriteSettledRecovered {
                        mut permit,
                        settlement,
                        reply,
                    } => {
                        let key = permit.key().clone();
                        let req_id = receipt_key_request_id(&key);
                        if let Some(owner_id) = permit.take_owner_id()
                            && live_owners.get(req_id) == Some(&owner_id)
                        {
                            live_owners.remove(req_id);
                        }
                        let next_version =
                            begin_disk_mutation(&current, &committed_version_writer);
                        let res = store.guarded_write_settled(&key, settlement);
                        refresh_and_publish_key(
                            req_id,
                            next_version,
                            res.is_ok(),
                            &store,
                            &mut current,
                            &watch_tx,
                            &mut driver_subs,
                        );
                        reply.send(res);
                    }
                    #[cfg(test)]
                    ReceiptWriterCmd::SeedAdmittedForTest { key, reply } => {
                        let req_id = receipt_key_request_id(&key);
                        let next_version =
                            begin_disk_mutation(&current, &committed_version_writer);
                        let res = store.guarded_write_admitted(&key);
                        let wrote_first =
                            matches!(res, Ok(GuardedReceiptAdmission::First(_)));
                        refresh_and_publish_key(
                            req_id,
                            next_version,
                            wrote_first,
                            &store,
                            &mut current,
                            &watch_tx,
                            &mut driver_subs,
                        );
                        reply.send(res);
                    }
                    #[cfg(test)]
                    ReceiptWriterCmd::SeedSettledForTest {
                        key,
                        settlement,
                        reply,
                    } => {
                        let req_id = receipt_key_request_id(&key);
                        let next_version =
                            begin_disk_mutation(&current, &committed_version_writer);
                        let res = store.guarded_write_settled(&key, settlement);
                        refresh_and_publish_key(
                            req_id,
                            next_version,
                            res.is_ok(),
                            &store,
                            &mut current,
                            &watch_tx,
                            &mut driver_subs,
                        );
                        reply.send(res);
                    }
                    ReceiptWriterCmd::RecordReadiness { generation, reply } => {
                        let next_version =
                            begin_disk_mutation(&current, &committed_version_writer);
                        let res = store.record_readiness(generation);
                        if res.is_ok() {
                            current.identity = store.identity.clone();
                        }
                        publish_snapshot(
                            next_version,
                            &mut current,
                            &watch_tx,
                            &mut driver_subs,
                        );
                        reply.send(res);
                    }
                    ReceiptWriterCmd::AckVerified {
                        key,
                        expected_origin_epoch,
                        reply,
                    } => {
                        let req_id = receipt_key_request_id(&key);
                        let next_version =
                            begin_disk_mutation(&current, &committed_version_writer);
                        let res = store.ack_verified(&key, &expected_origin_epoch);
                        if res.is_ok() {
                            current.identity = store.identity.clone();
                            current.records.remove(req_id);
                            current.staged_keys.remove(req_id);
                            current.quarantined_keys.remove(req_id);
                            publish_snapshot(
                                next_version,
                                &mut current,
                                &watch_tx,
                                &mut driver_subs,
                            );
                        } else {
                            refresh_and_publish_key(
                                req_id,
                                next_version,
                                false,
                                &store,
                                &mut current,
                                &watch_tx,
                                &mut driver_subs,
                            );
                        }
                        reply.send(res);
                    }
                    ReceiptWriterCmd::CheckIdentity { reply } => {
                        reply.send(store.check_identity());
                    }
                    ReceiptWriterCmd::SubscribeDriverIndex { tx } => {
                        let _ = tx.send(Arc::new(current.clone()));
                        driver_subs.push(tx);
                    }
                    ReceiptWriterCmd::ReleaseOwner { req_id, owner_id } => {
                        if live_owners.get(&req_id) == Some(&owner_id) {
                            live_owners.remove(&req_id);
                        }
                    }
                }
            }
        });
        Self {
            latest: watch_rx,
            committed_version,
            writer_tx,
        }
    }

    /// Returns a cloned `Arc` to the latest immutable `ReceiptIndexSnapshot` (read-only view).
    pub fn snapshot(&self) -> Arc<ReceiptIndexSnapshot> {
        Arc::clone(&*self.latest.borrow())
    }

    /// Subscribes the driver to immutable `Arc<ReceiptIndexSnapshot>` updates published by the
    /// writer after each durable commit (U8: zero lock shared with writer on the driver thread).
    pub fn subscribe_driver_index(
        &self,
    ) -> (
        Arc<ReceiptIndexSnapshot>,
        tokio::sync::mpsc::UnboundedReceiver<Arc<ReceiptIndexSnapshot>>,
    ) {
        let initial = self.snapshot();
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let _ = self
            .writer_tx
            .send(ReceiptWriterCmd::SubscribeDriverIndex { tx });
        (initial, rx)
    }

    /// Returns the store pin for authenticated readiness from the latest immutable snapshot.
    pub fn instance_id(&self) -> Result<String, String> {
        Ok(self.snapshot().instance_id().to_owned())
    }

    /// Advances the readiness attestation synchronously on the dedicated writer thread.
    pub fn record_readiness(&self, generation: u64) -> io::Result<()> {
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

    /// Advances the readiness attestation asynchronously on the dedicated writer thread (H-P6).
    pub async fn record_readiness_async(&self, generation: u64) -> io::Result<()> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.writer_tx
            .send(ReceiptWriterCmd::RecordReadiness {
                generation,
                reply: WriterReply::Async(tx),
            })
            .map_err(|_| io::Error::other("receipt writer thread unavailable"))?;
        rx.await
            .map_err(|_| io::Error::other("receipt writer thread unavailable"))?
    }

    /// Verifies the store identity file is intact on disk via the dedicated writer thread.
    pub fn check_identity(&self) -> io::Result<()> {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        self.writer_tx
            .send(ReceiptWriterCmd::CheckIdentity {
                reply: WriterReply::Sync(tx),
            })
            .map_err(|_| io::Error::other("receipt writer thread unavailable"))?;
        rx.recv()
            .map_err(|_| io::Error::other("receipt writer thread unavailable"))?
    }

    /// Enqueues T18 receipt retirement verified against the complete typed original (U2 / U9 / H1).
    pub fn enqueue_ack_verified(&self, key: ReceiptKey, expected_origin_epoch: String) {
        let (tx, _rx) = tokio::sync::oneshot::channel();
        let _ = self.writer_tx.send(ReceiptWriterCmd::AckVerified {
            key,
            expected_origin_epoch,
            reply: WriterReply::Async(tx),
        });
    }

    /// Returns the closed receipt status and optional retained record from the immutable snapshot.
    pub fn lookup_receipt(&self, key: &str) -> (&'static str, Option<ReceiptRecord>) {
        self.snapshot().lookup(key)
    }

    /// Confirms which live-Create candidates match settled or retired receipts from snapshot.
    pub fn confirm_live_creates(
        &self,
        candidates: &[LiveCreateCandidate],
    ) -> Result<Vec<String>, String> {
        let idx = self.snapshot();
        Ok(candidates
            .iter()
            .filter(|candidate| {
                idx.confirms_live_create(
                    &candidate.original_request,
                    &candidate.attempt,
                    &candidate.id,
                    &candidate.storage,
                )
            })
            .map(|candidate| candidate.id.clone())
            .collect())
    }

    /// Returns settled `StorageEvidence` when a Create request settled as an unmaterialized failure.
    #[allow(clippy::too_many_arguments)]
    pub fn settled_unmaterialized_create_evidence(
        &self,
        request_id: &str,
        origin_physical_epoch: &str,
        lease_id: &str,
        sandbox_id: &str,
        incarnation_id: &str,
        storage_ref: &str,
        attachment_generation: u64,
    ) -> Option<StorageEvidence> {
        self.snapshot().settled_unmaterialized_create_evidence(
            request_id,
            origin_physical_epoch,
            lease_id,
            sandbox_id,
            incarnation_id,
            storage_ref,
            attachment_generation,
        )
    }

    /// Checks whether a Create request settled as an unmaterialized pre-dispatch failure.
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
    ) -> bool {
        self.settled_unmaterialized_create_evidence(
            request_id,
            origin_physical_epoch,
            lease_id,
            sandbox_id,
            incarnation_id,
            storage_ref,
            attachment_generation,
        )
        .is_some()
    }
}

impl super::kernel::SettledStopLookup for Arc<ReceiptIndexSnapshot> {
    fn settled_stop_evidence(
        &self,
        delete_request_id: &str,
        sandbox_id: &str,
        incarnation_id: &str,
    ) -> Option<(String, String, u64)> {
        <ReceiptIndexSnapshot as super::kernel::SettledStopLookup>::settled_stop_evidence(
            self.as_ref(),
            delete_request_id,
            sandbox_id,
            incarnation_id,
        )
    }
}

impl super::kernel::SettledStopLookup for ReceiptIndexSnapshot {
    fn settled_stop_evidence(
        &self,
        delete_request_id: &str,
        sandbox_id: &str,
        incarnation_id: &str,
    ) -> Option<(String, String, u64)> {
        let key = ReceiptKey::Stop {
            delete_request_id: delete_request_id.to_owned(),
            sandbox_id: sandbox_id.to_owned(),
            incarnation_id: incarnation_id.to_owned(),
        };
        self.settled_stop_evidence(&key)
    }
}

impl SharedReceiptStore {
    #[allow(clippy::type_complexity)]
    pub(super) fn write_admitted_async<'a>(
        &'a self,
        ctx: &'a super::exec_ctx::ExecCtx,
        key: &'a ReceiptKey,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<
                    Output = Result<
                        Result<GuardedReceiptAdmission, super::exec_ctx::ExecAbortReason>,
                        String,
                    >,
                > + Send
                + 'a,
        >,
    > {
        let writer_tx = self.writer_tx.clone();
        let ctx_owned = ctx.clone();
        let key_owned = key.clone();
        Box::pin(async move {
            if let Err(reason) = ctx.check() {
                return Ok(Err(reason));
            }
            let state = Arc::new(AtomicU8::new(WRITER_CMD_QUEUED));
            let (tx, mut rx) = tokio::sync::oneshot::channel();
            writer_tx
                .send(ReceiptWriterCmd::WriteAdmitted {
                    ctx: ctx_owned,
                    key: key_owned,
                    state: Some(Arc::clone(&state)),
                    reply: WriterReply::Async(tx),
                })
                .map_err(|_| "receipt writer thread unavailable".to_owned())?;
            tokio::select! {
                biased;
                res = &mut rx => res.map_err(|_| "receipt writer thread unavailable".to_owned())?,
                reason = ctx.wait_until_aborted() => {
                    if state
                        .compare_exchange(
                            WRITER_CMD_QUEUED,
                            WRITER_CMD_CANCELLED,
                            AtomicOrdering::AcqRel,
                            AtomicOrdering::Acquire,
                        )
                        .is_ok()
                    {
                        Ok(Err(reason))
                    } else {
                        rx.await
                            .map_err(|_| "receipt writer thread unavailable".to_owned())?
                    }
                }
            }
        })
    }

    pub(super) fn write_settled_async<'a>(
        &'a self,
        permit: SettlementPermit,
        settlement: GuardedReceiptSettlement,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
        let writer_tx = self.writer_tx.clone();
        Box::pin(async move {
            let (tx, rx) = tokio::sync::oneshot::channel();
            writer_tx
                .send(ReceiptWriterCmd::WriteSettled {
                    permit,
                    settlement,
                    reply: WriterReply::Async(tx),
                })
                .map_err(|_| "receipt writer thread unavailable".to_owned())?;
            rx.await
                .map_err(|_| "receipt writer thread unavailable".to_owned())?
        })
    }

    #[allow(clippy::type_complexity)]
    pub(super) fn acquire_recovery_permit_async<'a>(
        &'a self,
        ctx: &'a super::exec_ctx::ExecCtx,
        key: &'a ReceiptKey,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<
                    Output = Result<
                        Result<RecoveryPermit, super::exec_ctx::ExecAbortReason>,
                        String,
                    >,
                > + Send
                + 'a,
        >,
    > {
        let writer_tx = self.writer_tx.clone();
        let ctx_owned = ctx.clone();
        let key_owned = key.clone();
        Box::pin(async move {
            if let Err(reason) = ctx.check() {
                return Ok(Err(reason));
            }
            let (tx, rx) = tokio::sync::oneshot::channel();
            writer_tx
                .send(ReceiptWriterCmd::AcquireRecoveryPermit {
                    ctx: ctx_owned,
                    key: key_owned,
                    reply: WriterReply::Async(tx),
                })
                .map_err(|_| "receipt writer thread unavailable".to_owned())?;
            rx.await
                .map_err(|_| "receipt writer thread unavailable".to_owned())?
        })
    }

    pub(super) fn write_settled_recovered_async<'a>(
        &'a self,
        permit: RecoveryPermit,
        settlement: GuardedReceiptSettlement,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
        let writer_tx = self.writer_tx.clone();
        Box::pin(async move {
            let (tx, rx) = tokio::sync::oneshot::channel();
            writer_tx
                .send(ReceiptWriterCmd::WriteSettledRecovered {
                    permit,
                    settlement,
                    reply: WriterReply::Async(tx),
                })
                .map_err(|_| "receipt writer thread unavailable".to_owned())?;
            rx.await
                .map_err(|_| "receipt writer thread unavailable".to_owned())?
        })
    }

    pub(super) fn readback(&self, key: &ReceiptKey) -> Result<ReadbackEvidence, String> {
        self.snapshot().readback(key)
    }
}

#[cfg(test)]
mod fixtures;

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
            serde_json::from_str(include_str!("../receipt-json-vectors.json")).unwrap();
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
        let create_key = ReceiptKey::Create {
            request_id: key.clone(),
            attempt_id: input["leaseId"].as_str().unwrap().to_owned(),
            sandbox_id: input["sandboxId"].as_str().unwrap().to_owned(),
            incarnation_id: input["incarnationId"].as_str().unwrap().to_owned(),
            storage_ref: input["storage"]["storageRef"]
                .as_str()
                .unwrap()
                .to_owned(),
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
            "id": input["sandboxId"],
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
        let store = SharedReceiptStore::try_new(fixture.open(EPOCH_1).unwrap()).expect("open shared store");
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
        assert!(store.is_settled_unmaterialized_create(
            &req_id, EPOCH_1, "lease-9", sandbox_id, sandbox_id, "vol-9", 1
        ));
        assert!(store.confirm_live_creates(&[]).unwrap().is_empty());
    }
}
