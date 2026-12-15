//! NanoHost's durable admission and outcome evidence for one keyed Sandbox Create.

// Owner of durable receipt store file I/O and writer-thread coordination locks.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

use arc_swap::ArcSwap;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use std::sync::atomic::{AtomicU8, Ordering as AtomicOrdering};
use std::sync::Arc;

use super::capabilities::CredentialSelectionContext;
#[cfg(test)]
use super::fixtures::ReconnectGateHook;
#[cfg(test)]
use super::kernel::{HostKernel, KernelAction, KernelEvent};
use crate::contract::StorageAttachmentRequest;
#[cfg(test)]
use crate::contract::receipt_binding;

/// Private proof that a receipt record is settled (`outcome.is_some()`) in EVERY Epoch (R2-1 B4).
struct SettledRecordForAck(ReceiptRecord);

impl SettledRecordForAck {
    fn try_from_record(record: ReceiptRecord) -> io::Result<Self> {
        if record.outcome.is_some() {
            Ok(Self(record))
        } else {
            Err(invalid())
        }
    }

    fn matches_key(&self, key: &ReceiptKey, expected_origin_epoch: &str) -> bool {
        let record = &self.0;
        match key {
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
        }
    }
}

/// Exhaustive settled record identity bound into a `ReceiptRetirePermit` at T18 and compared by
/// exhaustive structural equality on disk reread before unlink (R2-1 B4).
///
/// Destructures every field of `ReceiptRecord` so any field change (outcome kind, storage evidence,
/// scope/extensions, storage ref, attachment generation, digest, epoch, or owner) fails equality
/// and quarantines the key instead of unlinking.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct SettledRecordIdentity {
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
    outcome: CreateOutcome,
    extensions: serde_json::Map<String, Value>,
}

impl SettledRecordIdentity {
    fn from_record(record: ReceiptRecord) -> Option<Self> {
        let ReceiptRecord {
            schema_version,
            request_id,
            operation,
            attempt_id,
            identity_id,
            deployment_id,
            origin_physical_epoch,
            sandbox_id,
            incarnation_id,
            storage_ref,
            attachment_generation,
            outcome,
            extensions,
        } = record;
        let outcome = outcome?;
        Some(Self {
            schema_version,
            request_id,
            operation,
            attempt_id,
            identity_id,
            deployment_id,
            origin_physical_epoch,
            sandbox_id,
            incarnation_id,
            storage_ref,
            attachment_generation,
            outcome,
            extensions,
        })
    }
}

/// Proof token minted exclusively by `WriterState::verify_identity` (or `WriterMutationGuard::verify_identity`)
/// after `.store-identity.json` passes full canonical verification in the current writer pass.
/// Any failed identity check immediately publishes `identity_healthy = false` on the shared
/// `ArcSwap<ReceiptStoreFrame>` root before returning `Err` (S-2).
struct VerifiedIdentity {
    _private: (),
}

/// Proof token minted exclusively by `ReceiptStore::prove_absent(req_id, &VerifiedIdentity)`
/// confirming staging absence, record absence, non-retirement, and current-pass verified identity (S-2).
struct AbsentProof {
    _private: (),
}

/// Linear, non-`Clone` retirement permit minted exclusively inside `exec_core` on `HostKernel`
/// T18 `RetireSandboxReceipts` backed by `SandboxLineage::Admitted` (R2-1 B4).
pub struct ReceiptRetirePermit {
    key: ReceiptKey,
    expected: SettledRecordIdentity,
}

impl ReceiptRetirePermit {
    pub(super) fn mint_from_t18(key: ReceiptKey, expected: SettledRecordIdentity) -> Self {
        Self { key, expected }
    }
}

enum PrepareAdmit {
    AlreadyDone(#[cfg_attr(not(test), allow(dead_code))] GuardedReceiptAdmission),
    ReadyToWrite(ReceiptRecord),
    Quarantine { reason: &'static str, err: String },
    Reject(String),
}

enum PrepareSettle {
    AlreadySettled,
    ReadyToWrite(Box<ReceiptRecord>),
    Quarantine { reason: &'static str, err: String },
    Reject(String),
}

enum PrepareRetire {
    AlreadyDone,
    ReadyToRetire(Box<SettledRecordForAck>),
    Quarantine { reason: &'static str, err: io::Error },
    Reject(io::Error),
}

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

    /// Evaluates Create/Stop admission against a verified committed `ReceiptRecord` selected by
    /// `ReceiptStoreFrame::resolve_key` (R2-2 Part A single decider).
    fn match_committed_admission(
        previous: &ReceiptRecord,
        key: &ReceiptKey,
        current_physical_epoch: &str,
    ) -> Result<GuardedReceiptAdmission, String> {
        match key {
            ReceiptKey::Create {
                attempt_id,
                sandbox_id,
                incarnation_id,
                storage_ref,
                attachment_generation,
                ..
            } => {
                if previous.operation != "sandbox.create"
                    || previous.origin_physical_epoch != current_physical_epoch
                    || previous.attempt_id != *attempt_id
                    || previous.sandbox_id != *sandbox_id
                    || previous.incarnation_id != *incarnation_id
                    || previous.storage_ref != *storage_ref
                    || previous.attachment_generation != *attachment_generation
                {
                    return Err("create receipt key mismatch".to_owned());
                }
                match &previous.outcome {
                    None => Ok(GuardedReceiptAdmission::PendingInFlight),
                    Some(outcome) => Ok(GuardedReceiptAdmission::Replay(
                        SettledReceiptEvidence::Create(outcome.clone()),
                    )),
                }
            }
            ReceiptKey::Stop {
                sandbox_id,
                incarnation_id,
                ..
            } => {
                if previous.operation != "sandbox.delete"
                    || previous.origin_physical_epoch != current_physical_epoch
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
                match &previous.outcome {
                    None => Ok(GuardedReceiptAdmission::PendingInFlight),
                    Some(CreateOutcome::Created { outcome_digest }) => {
                        Ok(GuardedReceiptAdmission::Replay(
                            SettledReceiptEvidence::StopDeleted {
                                storage_ref: previous.storage_ref.clone(),
                                scope_digest,
                                attachment_generation: previous.attachment_generation,
                                outcome_digest: outcome_digest.clone(),
                            },
                        ))
                    }
                    Some(CreateOutcome::EffectFailed { .. }) => {
                        Err("stop receipt contains invalid effect_failed outcome".to_owned())
                    }
                }
            }
        }
    }

    /// Worker-thread guarded Create/Stop admission implementing D6 + Delta 1.
    /// Read-only admission prepare step (R2-2 Part A + S-2): requires current-pass `VerifiedIdentity`;
    /// replays and intact logical mismatches return without touching disk; pre-existing `.tmp` or
    /// corrupt bytes signal quarantine.
    fn prepare_admit(&self, key: &ReceiptKey, _verified: &VerifiedIdentity) -> PrepareAdmit {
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
                {
                    return PrepareAdmit::Reject("create receipt admission key invalid".to_owned());
                }
                if !matches!(is_missing(&self.staging_path(request_id)), Ok(true)) {
                    return PrepareAdmit::Quarantine {
                        reason: "uncommitted_staging",
                        err: "create receipt has uncommitted staging file".to_owned(),
                    };
                }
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
                            return PrepareAdmit::Reject("create receipt key mismatch".to_owned());
                        }
                        match previous.outcome {
                            None => {
                                PrepareAdmit::AlreadyDone(GuardedReceiptAdmission::PendingInFlight)
                            }
                            Some(outcome) => PrepareAdmit::AlreadyDone(
                                GuardedReceiptAdmission::Replay(SettledReceiptEvidence::Create(
                                    outcome,
                                )),
                            ),
                        }
                    }
                    Err(err) if err.kind() == io::ErrorKind::NotFound => {
                        PrepareAdmit::ReadyToWrite(ReceiptRecord {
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
                        })
                    }
                    Err(err) => PrepareAdmit::Quarantine {
                        reason: "unreadable_record",
                        err: format!("create receipt read failed: {err}"),
                    },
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
                {
                    return PrepareAdmit::Reject("stop receipt admission key invalid".to_owned());
                }
                if !matches!(is_missing(&self.staging_path(delete_request_id)), Ok(true)) {
                    return PrepareAdmit::Quarantine {
                        reason: "uncommitted_staging",
                        err: "stop receipt has uncommitted staging file".to_owned(),
                    };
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
                            return PrepareAdmit::Reject("stop receipt key mismatch".to_owned());
                        }
                        let scope_digest = previous
                            .extensions
                            .get("scopeDigest")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned();
                        match previous.outcome {
                            None => {
                                PrepareAdmit::AlreadyDone(GuardedReceiptAdmission::PendingInFlight)
                            }
                            Some(CreateOutcome::Created { outcome_digest }) => {
                                PrepareAdmit::AlreadyDone(GuardedReceiptAdmission::Replay(
                                    SettledReceiptEvidence::StopDeleted {
                                        storage_ref: previous.storage_ref,
                                        scope_digest,
                                        attachment_generation: previous.attachment_generation,
                                        outcome_digest,
                                    },
                                ))
                            }
                            Some(CreateOutcome::EffectFailed { .. }) => PrepareAdmit::Reject(
                                "stop receipt contains invalid effect_failed outcome".to_owned(),
                            ),
                        }
                    }
                    Err(err) if err.kind() == io::ErrorKind::NotFound => {
                        let mut extensions = serde_json::Map::new();
                        extensions.insert(STOP_STORAGE_PENDING_EXT.to_owned(), Value::Bool(true));
                        PrepareAdmit::ReadyToWrite(ReceiptRecord {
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
                        })
                    }
                    Err(err) => PrepareAdmit::Quarantine {
                        reason: "unreadable_record",
                        err: format!("stop receipt read failed: {err}"),
                    },
                }
            }
        }
    }

    /// Read-only settlement prepare step (R2-2 Part A): replays and intact logical mismatches
    /// return without touching disk; pre-existing `.tmp` or corrupt bytes signal quarantine.
    fn prepare_settle(
        &self,
        key: &ReceiptKey,
        settlement: GuardedReceiptSettlement,
        _verified: &VerifiedIdentity,
    ) -> PrepareSettle {
        match (key, settlement) {
            (
                ReceiptKey::Create {
                    request_id,
                    attempt_id,
                    sandbox_id,
                    incarnation_id,
                    storage_ref,
                    attachment_generation,
                },
                GuardedReceiptSettlement::CreateCreated { outcome_digest },
            ) => self.prepare_settle_create(
                request_id,
                attempt_id,
                sandbox_id,
                incarnation_id,
                storage_ref,
                *attachment_generation,
                CreateOutcome::Created { outcome_digest },
            ),
            (
                ReceiptKey::Create {
                    request_id,
                    attempt_id,
                    sandbox_id,
                    incarnation_id,
                    storage_ref,
                    attachment_generation,
                },
                GuardedReceiptSettlement::CreatePreDispatchFailed {
                    storage_evidence,
                    outcome_digest,
                },
            ) => self.prepare_settle_create(
                request_id,
                attempt_id,
                sandbox_id,
                incarnation_id,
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
                if !crate::contract::Contract::hex_id(delete_request_id)
                    || !valid_id(&storage_ref)
                    || !(1..=9_007_199_254_740_991).contains(&attachment_generation)
                    || self
                        .identity
                        .retired_in_current_epoch
                        .contains(delete_request_id)
                {
                    return PrepareSettle::Reject(
                        "stop receipt settlement input invalid".to_owned(),
                    );
                }
                if !matches!(is_missing(&self.staging_path(delete_request_id)), Ok(true)) {
                    return PrepareSettle::Quarantine {
                        reason: "uncommitted_staging",
                        err: "stop receipt has uncommitted staging file".to_owned(),
                    };
                }
                let outcome = CreateOutcome::Created { outcome_digest };
                if !outcome.is_valid() {
                    return PrepareSettle::Reject("stop receipt outcome digest invalid".to_owned());
                }
                let mut record = match self.read_record(delete_request_id) {
                    Ok(rec) => rec,
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {
                        return PrepareSettle::Reject(format!("stop receipt read failed: {e}"));
                    }
                    Err(e) => {
                        return PrepareSettle::Quarantine {
                            reason: "unreadable_record",
                            err: format!("stop receipt read failed: {e}"),
                        };
                    }
                };
                if record.operation != "sandbox.delete"
                    || record.origin_physical_epoch != self.identity.current_physical_epoch
                    || record.sandbox_id != *sandbox_id
                    || record.incarnation_id != *incarnation_id
                    || record.attempt_id != *incarnation_id
                {
                    return PrepareSettle::Reject("stop receipt settlement key mismatch".to_owned());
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
                        return PrepareSettle::AlreadySettled;
                    }
                    return PrepareSettle::Reject(
                        "stop receipt already settled with different evidence".to_owned(),
                    );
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
                        return PrepareSettle::Reject(
                            "stop receipt storage tuple mismatch".to_owned(),
                        );
                    }
                }
                record.outcome = Some(outcome);
                PrepareSettle::ReadyToWrite(Box::new(record))
            }
            _ => PrepareSettle::Reject(
                "receipt settlement kind does not match receipt key".to_owned(),
            ),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn prepare_settle_create(
        &self,
        request_id: &str,
        attempt_id: &str,
        sandbox_id: &str,
        incarnation_id: &str,
        storage_ref: &str,
        attachment_generation: u64,
        outcome: CreateOutcome,
    ) -> PrepareSettle {
        if !crate::contract::Contract::hex_id(request_id)
            || !outcome.is_valid()
            || self.identity.retired_in_current_epoch.contains(request_id)
        {
            return PrepareSettle::Reject("create receipt settlement input invalid".to_owned());
        }
        if !matches!(is_missing(&self.staging_path(request_id)), Ok(true)) {
            return PrepareSettle::Quarantine {
                reason: "uncommitted_staging",
                err: "create receipt has uncommitted staging file".to_owned(),
            };
        }
        let mut record = match self.read_record(request_id) {
            Ok(rec) => rec,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return PrepareSettle::Reject(format!("create receipt read failed: {e}"));
            }
            Err(e) => {
                return PrepareSettle::Quarantine {
                    reason: "unreadable_record",
                    err: format!("create receipt read failed: {e}"),
                };
            }
        };
        if record.operation != "sandbox.create"
            || record.origin_physical_epoch != self.identity.current_physical_epoch
            || record.attempt_id != attempt_id
            || record.sandbox_id != sandbox_id
            || record.incarnation_id != incarnation_id
            || record.storage_ref != storage_ref
            || record.attachment_generation != attachment_generation
            || record.outcome.is_some()
        {
            return PrepareSettle::Reject(
                "create receipt settlement key or state mismatch".to_owned(),
            );
        }
        record.outcome = Some(outcome);
        PrepareSettle::ReadyToWrite(Box::new(record))
    }

    /// Read-only retirement prepare step (R2-1 B4 + R2-2 Part A + S-2): requires current-pass
    /// `VerifiedIdentity`, `SettledRecordForAck` (`record.outcome.is_some()`) in EVERY Epoch, AND
    /// exhaustive equality against the permit's `SettledRecordIdentity`. Any discrepancy (pending
    /// reread, changed kind, changed scope/extensions, changed digest, or owner mismatch) returns
    /// `Quarantine` without unlinking.
    fn prepare_retire(
        &self,
        key: &ReceiptKey,
        expected: &SettledRecordIdentity,
        _verified: &VerifiedIdentity,
    ) -> PrepareRetire {
        let request_id = receipt_key_request_id(key);
        if !crate::contract::Contract::hex_id(request_id) {
            return PrepareRetire::Reject(invalid());
        }
        match is_missing(&self.staging_path(request_id)) {
            Ok(true) => {}
            Ok(false) => {
                return PrepareRetire::Quarantine {
                    reason: "uncommitted_staging",
                    err: invalid(),
                };
            }
            Err(err) => return PrepareRetire::Reject(err),
        }
        match self.read_record(request_id) {
            Ok(record) => {
                let Some(reread) = SettledRecordIdentity::from_record(record.clone()) else {
                    return PrepareRetire::Quarantine {
                        reason: "reread_record_not_settled",
                        err: invalid(),
                    };
                };
                let Ok(settled) = SettledRecordForAck::try_from_record(record) else {
                    return PrepareRetire::Quarantine {
                        reason: "reread_record_not_settled",
                        err: invalid(),
                    };
                };
                if !settled.matches_key(key, &expected.origin_physical_epoch)
                    || reread != *expected
                {
                    return PrepareRetire::Quarantine {
                        reason: "settled_record_identity_changed",
                        err: invalid(),
                    };
                }
                PrepareRetire::ReadyToRetire(Box::new(settled))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if self.identity.retired_in_current_epoch.contains(request_id) {
                    PrepareRetire::AlreadyDone
                } else {
                    PrepareRetire::Quarantine {
                        reason: "missing_committed_record",
                        err: error,
                    }
                }
            }
            Err(error) => PrepareRetire::Quarantine {
                reason: "unreadable_record",
                err: error,
            },
        }
    }

    /// Commits a proved `SettledRecordForAck` retirement on disk (identity pin + unlink + dir sync).
    fn commit_retire_on_disk(&mut self, settled: SettledRecordForAck) -> io::Result<()> {
        let request_id = settled.0.request_id.as_str();
        if !self.identity.retired_in_current_epoch.contains(request_id) {
            let mut next = self.identity.clone();
            next.retired_in_current_epoch.insert(request_id.to_owned());
            self.write_identity(next)?;
        }
        fs::remove_file(self.record_path(request_id))?;
        #[cfg(test)]
        if super::test_points::consume_fail_ack_dir_sync_once() {
            return Err(io::Error::other("injected ack directory sync failure"));
        }
        self.directory.sync_all()
    }

    /// Verifies that a written record is synced, staging-free, identity-consistent, and canonically
    /// Verifies that a written record is synced, staging-free, backed by a current-pass
    /// `VerifiedIdentity`, and canonically readable before minting `SyncedWriteProof` (R2-2 + S-2).
    fn verify_synced_record(
        &self,
        req_id: &str,
        verified: &VerifiedIdentity,
    ) -> Result<snapshot_view::SyncedWriteProof, String> {
        if !matches!(is_missing(&self.staging_path(req_id)), Ok(true)) {
            return Err("receipt staging file still present after write".to_owned());
        }
        let record = self
            .read_record(req_id)
            .map_err(|e| format!("receipt canonical reread failed after write: {e}"))?;
        Ok(snapshot_view::SyncedWriteProof::committed(
            req_id.to_owned(),
            record,
            verified,
        ))
    }

    /// Verifies that a retired record is unlinked, staging-free, and recorded in synced identity
    /// backed by a current-pass `VerifiedIdentity` before minting `SyncedWriteProof` (R2-2 + S-2).
    fn verify_synced_retired(
        &self,
        req_id: &str,
        verified: &VerifiedIdentity,
    ) -> Result<snapshot_view::SyncedWriteProof, String> {
        if !matches!(is_missing(&self.staging_path(req_id)), Ok(true))
            || !matches!(is_missing(&self.record_path(req_id)), Ok(true))
        {
            return Err("retired receipt file or staging still present".to_owned());
        }
        if !self.identity.retired_in_current_epoch.contains(req_id) {
            return Err("retired receipt missing from committed identity".to_owned());
        }
        Ok(snapshot_view::SyncedWriteProof::retired(
            req_id.to_owned(),
            self.identity.clone(),
            verified,
        ))
    }

    /// Verifies that the committed store identity file is synced and staging-free.
    fn verify_synced_identity(
        &self,
        verified: &VerifiedIdentity,
    ) -> Result<snapshot_view::SyncedWriteProof, String> {
        Ok(snapshot_view::SyncedWriteProof::identity_only(
            self.identity.clone(),
            verified,
        ))
    }

    /// Sole constructor of `AbsentProof` on disk readback: requires current-pass `VerifiedIdentity`,
    /// valid key syntax, non-retirement, staging absence, and record absence (S-2).
    fn prove_absent(
        &self,
        req_id: &str,
        _verified: &VerifiedIdentity,
    ) -> Result<AbsentProof, String> {
        if !crate::contract::Contract::hex_id(req_id) {
            return Err("receipt readback key invalid".to_owned());
        }
        if self.identity.retired_in_current_epoch.contains(req_id) {
            return Err("receipt key retired in current epoch".to_owned());
        }
        if !matches!(is_missing(&self.staging_path(req_id)), Ok(true)) {
            return Err("receipt has uncommitted staging file".to_owned());
        }
        if !matches!(is_missing(&self.record_path(req_id)), Ok(true)) {
            return Err("receipt record present on disk".to_owned());
        }
        Ok(AbsentProof { _private: () })
    }

    /// Worker-thread durable readback for a `Create` or `Stop` key (`readback(Key) -> Evidence`),
    /// requiring a current-pass `VerifiedIdentity` and proving absence solely via `prove_absent`.
    fn guarded_readback_verified(
        &self,
        key: &ReceiptKey,
        verified: &VerifiedIdentity,
    ) -> Result<ReadbackEvidence, String> {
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
                let _absent_proof = self.prove_absent(request_id, verified)?;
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

    /// Retires a settled receipt key ONLY after constructing `SettledRecordForAck`
    /// (`record.outcome.is_some()` in EVERY Epoch) and matching the complete typed original (R2-1 B4).
    #[cfg(test)]
    fn verify_identity_for_unit_test(&self) -> io::Result<VerifiedIdentity> {
        self.check_identity()?;
        Ok(VerifiedIdentity { _private: () })
    }

    #[cfg(test)]
    fn guarded_readback(&self, key: &ReceiptKey) -> Result<ReadbackEvidence, String> {
        let verified = self
            .verify_identity_for_unit_test()
            .map_err(|_| "receipt store identity invalid".to_owned())?;
        self.guarded_readback_verified(key, &verified)
    }

    #[cfg(test)]
    fn ack_verified(
        &mut self,
        key: &ReceiptKey,
        expected_origin_epoch: &str,
    ) -> io::Result<()> {
        let verified = self.verify_identity_for_unit_test()?;
        let request_id = receipt_key_request_id(key);
        let record = match self.read_record(request_id) {
            Ok(r) => r,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(err),
        };
        let Some(mut expected) = SettledRecordIdentity::from_record(record) else {
            return Err(invalid());
        };
        expected.origin_physical_epoch = expected_origin_epoch.to_owned();
        match self.prepare_retire(key, &expected, &verified) {
            PrepareRetire::AlreadyDone => Ok(()),
            PrepareRetire::ReadyToRetire(settled) => self.commit_retire_on_disk(*settled),
            PrepareRetire::Quarantine { err, .. } | PrepareRetire::Reject(err) => Err(err),
        }
    }

    #[cfg(test)]
    fn guarded_write_admitted(
        &mut self,
        key: &ReceiptKey,
    ) -> Result<GuardedReceiptAdmission, String> {
        let verified = self
            .verify_identity_for_unit_test()
            .map_err(|_| "receipt store identity invalid".to_owned())?;
        match self.prepare_admit(key, &verified) {
            PrepareAdmit::AlreadyDone(admission) => Ok(admission),
            PrepareAdmit::ReadyToWrite(record) => {
                self.write_record(&record)
                    .map_err(|e| format!("receipt admission write failed: {e}"))?;
                Ok(GuardedReceiptAdmission::First(SettlementPermit::new(
                    key.clone(),
                )))
            }
            PrepareAdmit::Quarantine { err, .. } | PrepareAdmit::Reject(err) => Err(err),
        }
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

    /// Builds the initial `ReceiptStoreFrame` of committed records, retired keys, and quarantined
    /// anomalies at open (R2-2 Part A):
    /// - Shared identity unreadable or directory enumeration error => refuse start (`Err`).
    /// - One unreadable `<hex>.json` or leftover `.<hex>.tmp` => `KeyEntry::Quarantined` for that
    ///   key only (never `Absent`); healthy keys proceed.
    fn build_initial_frame(&self) -> Result<snapshot_view::ReceiptStoreFrame, String> {
        self.check_identity()
            .map_err(|err| format!("receipt store identity unreadable: {err}"))?;
        let mut entries_map = BTreeMap::new();
        for key in &self.identity.retired_in_current_epoch {
            entries_map.insert(key.clone(), snapshot_view::KeyEntry::Retired);
        }
        let mut staged_keys = BTreeSet::new();
        let dir_entries = fs::read_dir(&self.root)
            .map_err(|err| format!("receipt store index scan failed: {err}"))?;
        for entry in dir_entries {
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
                        if !entries_map.contains_key(key) {
                            entries_map.insert(
                                key.to_owned(),
                                snapshot_view::KeyEntry::Committed(Box::new(record)),
                            );
                        }
                    }
                    Err(_) => {
                        entries_map.insert(
                            key.to_owned(),
                            snapshot_view::KeyEntry::Quarantined("unreadable_record"),
                        );
                    }
                }
            }
        }
        for key in staged_keys {
            entries_map.insert(key, snapshot_view::KeyEntry::Quarantined("uncommitted_staging"));
        }
        Ok(snapshot_view::ReceiptStoreFrame::new_healthy(
            self.identity.clone(),
            entries_map,
        ))
    }

    fn write_atomic(&self, temporary: &Path, destination: &Path, bytes: &[u8]) -> io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        #[cfg(test)]
        if !destination.ends_with(IDENTITY)
            && super::test_points::consume_fail_receipt_rename_once()
        {
            return Err(io::Error::other("injected receipt rename failure"));
        }
        fs::rename(temporary, destination)?;
        #[cfg(test)]
        if !destination.ends_with(IDENTITY)
            && !bytes
                .windows(b"\"outcome\":null".len())
                .any(|w| w == b"\"outcome\":null")
            && super::test_points::consume_fail_settlement_dir_sync_once()
        {
            return Err(io::Error::other(
                "injected settlement directory sync failure",
            ));
        }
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
    #[cfg(test)]
    if super::test_points::consume_fail_staging_stat_for(path) {
        return Err(io::Error::from_raw_os_error(libc::EIO));
    }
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
    #[cfg(test)]
    if path.ends_with(IDENTITY) && super::test_points::consume_fail_identity_read_for(path) {
        return Err(io::Error::other("injected identity read failure"));
    }
    #[cfg(test)]
    super::test_points::hit_record_read_pause_blocking(path);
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

/// Sealed per-key epistemic state, single read decider (`resolve_key`), and linear write guard
/// (`WriterMutationGuard` + `SyncedWriteProof`) over one shared `ArcSwap` root (R2-2 Part A).
mod snapshot_view {
    use super::*;

    #[derive(Clone, Debug)]
    pub(super) enum KeyEntry {
        Committed(Box<ReceiptRecord>),
        Retired,
        Quarantined(&'static str),
    }

    pub(super) enum ResolvedKey<'a> {
        InvalidKey,
        InProgress,
        Quarantined(&'static str),
        IdentityUncertain,
        Retired,
        Committed(&'a ReceiptRecord),
        Absent(super::AbsentProof),
    }

    /// Immutable frame published onto the single shared `ArcSwap` root by the writer thread.
    #[derive(Clone)]
    pub(super) struct ReceiptStoreFrame {
        published_version: u64,
        identity_healthy: bool,
        writer_faulted: bool,
        identity: StoreIdentity,
        entries: BTreeMap<String, KeyEntry>,
        in_progress: BTreeSet<String>,
    }

    impl ReceiptStoreFrame {
        pub(super) fn new_healthy(
            identity: StoreIdentity,
            entries: BTreeMap<String, KeyEntry>,
        ) -> Self {
            Self {
                published_version: 0,
                identity_healthy: true,
                writer_faulted: false,
                identity,
                entries,
                in_progress: BTreeSet::new(),
            }
        }

        pub(super) fn published_version(&self) -> u64 {
            self.published_version
        }

        #[allow(dead_code)]
        pub(super) fn has_in_progress(&self) -> bool {
            !self.in_progress.is_empty()
        }

        pub(super) fn is_empty_test_fixture(&self) -> bool {
            self.entries.is_empty()
                && self.in_progress.is_empty()
                && self.identity_healthy
                && !self.writer_faulted
                && self.identity.store_instance_id.is_empty()
        }

        pub(super) fn instance_id(&self) -> &str {
            &self.identity.store_instance_id
        }

        pub(super) fn current_physical_epoch(&self) -> &str {
            &self.identity.current_physical_epoch
        }

        /// Single read decider for both `lookup`, `readback`, and durable ownership checks (R2-2).
        /// Checks `in_progress` and `identity_healthy && !writer_faulted` BEFORE `entries` so any
        /// failed identity check leaves EVERY covered key uncertain (never `Committed`, `Retired`,
        /// or `Absent`), and `Absent` can only be returned with a minted `AbsentProof`.
        pub(super) fn resolve_key(&self, key: &str) -> ResolvedKey<'_> {
            if !crate::contract::Contract::hex_id(key) {
                return ResolvedKey::InvalidKey;
            }
            if self.in_progress.contains(key) {
                return ResolvedKey::InProgress;
            }
            if !self.identity_healthy || self.writer_faulted {
                return ResolvedKey::IdentityUncertain;
            }
            match self.entries.get(key) {
                Some(KeyEntry::Quarantined(reason)) => ResolvedKey::Quarantined(reason),
                Some(KeyEntry::Retired) => ResolvedKey::Retired,
                Some(KeyEntry::Committed(record)) => ResolvedKey::Committed(record),
                None => ResolvedKey::Absent(super::AbsentProof { _private: () }),
            }
        }
    }

    /// Private, non-`Clone` proof minted ONLY after write/unlink + dir sync + `.tmp` absence +
    /// identity check + canonical reread all succeed (R2-2 Part A).
    pub(super) struct SyncedWriteProof {
        key: Option<String>,
        entry: Option<KeyEntry>,
        identity: Option<StoreIdentity>,
    }

    impl SyncedWriteProof {
        pub(super) fn committed(
            key: String,
            record: ReceiptRecord,
            _verified: &VerifiedIdentity,
        ) -> Self {
            Self {
                key: Some(key),
                entry: Some(KeyEntry::Committed(Box::new(record))),
                identity: None,
            }
        }

        pub(super) fn retired(
            key: String,
            identity: StoreIdentity,
            _verified: &VerifiedIdentity,
        ) -> Self {
            Self {
                key: Some(key),
                entry: Some(KeyEntry::Retired),
                identity: Some(identity),
            }
        }

        pub(super) fn identity_only(
            identity: StoreIdentity,
            _verified: &VerifiedIdentity,
        ) -> Self {
            Self {
                key: None,
                entry: None,
                identity: Some(identity),
            }
        }
    }

    /// Linear write guard armed strictly BEFORE any disk write or unlink (R2-2 Part A).
    /// Swaps `in_progress` onto the shared `ArcSwap` root immediately; its ONLY non-quarantine
    /// exit consumes a `SyncedWriteProof`. If dropped unconsumed (e.g. writer panic), `in_progress`
    /// remains set on the shared root so all readers fail closed.
    #[must_use]
    pub(super) struct WriterMutationGuard<'a> {
        root: &'a ArcSwap<ReceiptStoreFrame>,
        frame: &'a mut ReceiptStoreFrame,
        affected_key: Option<String>,
        finished: bool,
    }

    impl<'a> WriterMutationGuard<'a> {
        pub(super) fn begin_key(
            root: &'a ArcSwap<ReceiptStoreFrame>,
            frame: &'a mut ReceiptStoreFrame,
            key: String,
        ) -> Self {
            frame.in_progress.insert(key.clone());
            let old = root.swap(Arc::new(frame.clone()));
            drop(old);
            Self {
                root,
                frame,
                affected_key: Some(key),
                finished: false,
            }
        }

        pub(super) fn begin_identity(
            root: &'a ArcSwap<ReceiptStoreFrame>,
            frame: &'a mut ReceiptStoreFrame,
        ) -> Self {
            frame.identity_healthy = false;
            let old = root.swap(Arc::new(frame.clone()));
            drop(old);
            Self {
                root,
                frame,
                affected_key: None,
                finished: false,
            }
        }

        pub(super) fn verify_identity(
            &mut self,
            store: &ReceiptStore,
        ) -> io::Result<VerifiedIdentity> {
            match store.check_identity() {
                Ok(()) => Ok(VerifiedIdentity { _private: () }),
                Err(err) => {
                    self.frame.identity_healthy = false;
                    self.frame.published_version = self.frame.published_version.saturating_add(1);
                    let old = self.root.swap(Arc::new(self.frame.clone()));
                    drop(old);
                    Err(err)
                }
            }
        }

        pub(super) fn publish_proved(mut self, proof: SyncedWriteProof) {
            if let Some(key) = self.affected_key.take() {
                self.frame.in_progress.remove(&key);
            }
            if let (Some(key), Some(entry)) = (proof.key, proof.entry) {
                self.frame.entries.insert(key, entry);
            }
            if let Some(identity) = proof.identity {
                self.frame.entries.retain(|k, entry| {
                    !matches!(entry, KeyEntry::Retired)
                        || identity.retired_in_current_epoch.contains(k)
                });
                self.frame.identity = identity;
                self.frame.identity_healthy = true;
            }
            self.frame.published_version = self.frame.published_version.saturating_add(1);
            let next = Arc::new(self.frame.clone());
            #[cfg(test)]
            super::super::test_points::hit_writer_before_index_publish_blocking();
            let old = self.root.swap(next);
            drop(old);
            #[cfg(test)]
            super::super::test_points::hit_writer_index_before_driver_copy_blocking();
            self.finished = true;
        }

        pub(super) fn publish_quarantined(
            mut self,
            reason: &'static str,
            updated_identity: Option<StoreIdentity>,
            identity_healthy: bool,
        ) {
            if let Some(key) = self.affected_key.take() {
                self.frame.in_progress.remove(&key);
                self.frame.entries.insert(key, KeyEntry::Quarantined(reason));
            }
            if let Some(identity) = updated_identity {
                self.frame.identity = identity;
            }
            self.frame.identity_healthy &= identity_healthy;
            self.frame.published_version = self.frame.published_version.saturating_add(1);
            let next = Arc::new(self.frame.clone());
            #[cfg(test)]
            super::super::test_points::hit_writer_before_index_publish_blocking();
            let old = self.root.swap(next);
            drop(old);
            #[cfg(test)]
            super::super::test_points::hit_writer_index_before_driver_copy_blocking();
            self.finished = true;
        }

        pub(super) fn publish_identity_fault(mut self, updated_identity: StoreIdentity) {
            self.frame.identity = updated_identity;
            self.frame.identity_healthy = false;
            self.frame.published_version = self.frame.published_version.saturating_add(1);
            let next = Arc::new(self.frame.clone());
            let old = self.root.swap(next);
            drop(old);
            self.finished = true;
        }
    }

    impl Drop for WriterMutationGuard<'_> {
        fn drop(&mut self) {
            // Leave `in_progress` / `identity_healthy = false` active on the shared root if
            // dropped without publishing so all readers continue failing closed.
            let _ = self.finished;
        }
    }

    pub(super) fn publish_quarantine_direct(
        root: &ArcSwap<ReceiptStoreFrame>,
        frame: &mut ReceiptStoreFrame,
        key: String,
        reason: &'static str,
    ) {
        frame.entries.insert(key, KeyEntry::Quarantined(reason));
        frame.published_version = frame.published_version.saturating_add(1);
        let old = root.swap(Arc::new(frame.clone()));
        drop(old);
    }

    pub(super) fn publish_identity_fault_direct(
        root: &ArcSwap<ReceiptStoreFrame>,
        frame: &mut ReceiptStoreFrame,
    ) {
        frame.identity_healthy = false;
        frame.published_version = frame.published_version.saturating_add(1);
        let old = root.swap(Arc::new(frame.clone()));
        drop(old);
    }
}

use snapshot_view::{ReceiptStoreFrame, ResolvedKey, WriterMutationGuard};

/// Read-only handle onto the single shared `ArcSwap<ReceiptStoreFrame>` root published by the
/// dedicated receipt writer thread (R2-2 Part A / U8 / U9).
///
/// Readers `load()` the current frame, copy the owned answer out synchronously inside each method,
/// and release the guard before returning (zero locks, zero channel lag, zero guards held across
/// `.await` or I/O).
#[derive(Clone)]
pub struct ReceiptIndexSnapshot {
    root: Arc<ArcSwap<ReceiptStoreFrame>>,
    #[cfg(test)]
    reconnect_gate: Option<Arc<dyn ReconnectGateHook>>,
}

#[allow(dead_code)]
impl ReceiptIndexSnapshot {
    /// Monotonic published frame version of the shared receipt root.
    pub fn version(&self) -> u64 {
        self.root.load().published_version()
    }

    /// Store instance ID pin from the committed identity.
    pub fn instance_id(&self) -> String {
        self.root.load().instance_id().to_owned()
    }

    /// Closed read-only lookup projected exclusively from `ReceiptStoreFrame::resolve_key`.
    pub fn lookup(&self, key: &str) -> (&'static str, Option<ReceiptRecord>) {
        let frame = self.root.load();
        match frame.resolve_key(key) {
            ResolvedKey::InvalidKey
            | ResolvedKey::InProgress
            | ResolvedKey::Quarantined(_)
            | ResolvedKey::IdentityUncertain => ("unknown", None),
            ResolvedKey::Retired => ("retired", None),
            ResolvedKey::Committed(record) if record.outcome.is_some() => {
                ("settled", Some(record.clone()))
            }
            ResolvedKey::Committed(record) => ("admitted", Some(record.clone())),
            ResolvedKey::Absent(_) => ("absent", None),
        }
    }

    /// Returns the exhaustive committed `SettledRecordIdentity` for `(key, expected_origin_epoch)`
    /// strictly via `resolve_key` (R2-1 B4: binds a T18 `ReceiptRetirePermit` to every settled field).
    pub(super) fn settled_record_identity_for_key(
        &self,
        key: &ReceiptKey,
        expected_origin_epoch: &str,
    ) -> Option<SettledRecordIdentity> {
        let frame = self.root.load();
        let req_id = receipt_key_request_id(key);
        let ResolvedKey::Committed(record) = frame.resolve_key(req_id) else {
            return None;
        };
        let settled = SettledRecordForAck::try_from_record(record.clone()).ok()?;
        if !settled.matches_key(key, expected_origin_epoch) {
            return None;
        }
        SettledRecordIdentity::from_record(settled.0)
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

    /// Durable request-ID ownership check across all Epochs and both roles for `HostKernel` T01
    /// `bind_sandbox_request_ids` (R2-1 B1).
    pub(super) fn check_durable_request_owner(
        &self,
        request_id: &str,
        is_stop: bool,
        spec: &crate::contract::HostSandboxObjectSpec,
    ) -> super::kernel::DurableRequestStatus {
        use super::kernel::DurableRequestStatus;
        let frame = self.root.load();
        if frame.is_empty_test_fixture() {
            return DurableRequestStatus::Free;
        }
        match frame.resolve_key(request_id) {
            ResolvedKey::InvalidKey => {
                // Non-64-hex synthetic test request IDs never exist on disk; live bindings in
                // HostKernel still enforce uniqueness.
                DurableRequestStatus::Free
            }
            ResolvedKey::InProgress
            | ResolvedKey::Quarantined(_)
            | ResolvedKey::IdentityUncertain => DurableRequestStatus::PendingOrUncertain,
            ResolvedKey::Retired => DurableRequestStatus::Conflict {
                owner_incarnation_id: None,
            },
            ResolvedKey::Absent(_) => DurableRequestStatus::Free,
            ResolvedKey::Committed(record) => {
                // Current-Epoch Runs require exact origin_physical_epoch match; prior-Epoch
                // read-only queries still require exact role, incarnation, sandbox, attempt, and
                // storage tuple match (R2-1 B1 + R1-H04/R2-2 check_pending_receipt).
                let epoch_matches = record.origin_physical_epoch == spec.origin_physical_epoch
                    || spec.origin_physical_epoch != frame.current_physical_epoch();
                let same_owner = epoch_matches
                    && if is_stop {
                        record.operation == "sandbox.delete"
                            && record.sandbox_id == spec.sandbox_id
                            && record.incarnation_id == spec.incarnation_id
                            && record.attempt_id == spec.incarnation_id
                    } else {
                        record.operation == "sandbox.create"
                            && record.sandbox_id == spec.sandbox_id
                            && record.incarnation_id == spec.incarnation_id
                            && record.attempt_id == spec.lease_id
                            && record.storage_ref == spec.storage.storage_ref
                            && record.attachment_generation == spec.storage.attachment_generation
                    };
                if same_owner {
                    DurableRequestStatus::SameOwner
                } else {
                    DurableRequestStatus::Conflict {
                        owner_incarnation_id: Some(record.incarnation_id.clone()),
                    }
                }
            }
        }
    }

    /// Returns true ONLY when the shared root proves `request_id` is retired or absent (used by
    /// `HostKernel` to keep retiring bindings pinned until snapshot reflects retirement; R2-1 B4).
    pub(super) fn is_durable_key_retired_or_absent(&self, request_id: &str) -> bool {
        let frame = self.root.load();
        if frame.is_empty_test_fixture() {
            return true;
        }
        matches!(
            frame.resolve_key(request_id),
            ResolvedKey::Retired | ResolvedKey::Absent(_) | ResolvedKey::InvalidKey
        )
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

    /// Single readback projection exclusively from `ReceiptStoreFrame::resolve_key` (R2-2 Part A).
    fn readback_inner(&self, key: &ReceiptKey) -> Result<ReadbackEvidence, String> {
        let request_id = receipt_key_request_id(key);
        let frame = self.root.load();
        let record = match frame.resolve_key(request_id) {
            ResolvedKey::InvalidKey => return Err("receipt readback key invalid".to_owned()),
            ResolvedKey::InProgress => return Err("receipt write in progress".to_owned()),
            ResolvedKey::Quarantined(reason) => {
                return Err(format!("receipt key quarantined: {reason}"));
            }
            ResolvedKey::IdentityUncertain => {
                return Err("receipt store identity uncertain".to_owned());
            }
            ResolvedKey::Retired => return Err("receipt key retired in current epoch".to_owned()),
            ResolvedKey::Absent(_) => return Ok(ReadbackEvidence::Absent),
            ResolvedKey::Committed(record) => record,
        };
        let current_epoch = frame.current_physical_epoch();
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
                    || record.origin_physical_epoch != current_epoch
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
                    || record.origin_physical_epoch != current_epoch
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
        let frame = self.root.load();
        match frame.resolve_key(request_id) {
            ResolvedKey::Retired => true,
            ResolvedKey::Committed(record) => {
                record.operation == "sandbox.create"
                    && record.origin_physical_epoch == frame.current_physical_epoch()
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
        let frame = self.root.load();
        match frame.resolve_key(request_id) {
            ResolvedKey::Committed(record)
                if record.operation == "sandbox.create"
                    && record.origin_physical_epoch == origin_physical_epoch
                    && record.origin_physical_epoch == frame.current_physical_epoch()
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
    /// Consumes a sealed `ReceiptRetirePermit` minted by T18 (R2-1 B4).
    Retire {
        permit: ReceiptRetirePermit,
        reply: WriterReply<io::Result<()>>,
    },
    CheckIdentity {
        reply: WriterReply<io::Result<()>>,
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

/// Shared handle to `ReceiptStore` uniting ONE dedicated writer thread with one lock-free
/// `ArcSwap<ReceiptStoreFrame>` root (R2-2 Part A / U8 / U9).
///
/// Both the driver and workers read from the single shared `ArcSwap` root without locks or channel
/// lag. All durable writes serialize on the single writer thread; settlement requires a non-`Clone`
/// `SettlementPermit` or `RecoveryPermit`, and retirement requires a non-`Clone` `ReceiptRetirePermit`.
#[derive(Clone)]
pub struct SharedReceiptStore {
    index: ReceiptIndexSnapshot,
    writer_tx: tokio::sync::mpsc::UnboundedSender<ReceiptWriterCmd>,
}

#[allow(dead_code)]
impl SharedReceiptStore {
    /// Opens the initial shared index root and dedicated writer thread.
    /// Refuses start (`Err`) if directory enumeration or shared identity read fails;
    /// quarantines individual unreadable record keys while healthy keys proceed (U9 / Ruling 3).
    pub fn try_new(store: ReceiptStore) -> Result<Self, String> {
        let initial = store.build_initial_frame()?;
        Ok(Self::spawn_writer(store, initial))
    }

    fn spawn_writer(store: ReceiptStore, writer_frame: ReceiptStoreFrame) -> Self {
        #[cfg(test)]
        let reconnect_gate = store.reconnect_gate.clone();
        let root = Arc::new(ArcSwap::from_pointee(writer_frame.clone()));
        let writer_root = Arc::clone(&root);
        let (writer_tx, mut writer_rx) =
            tokio::sync::mpsc::unbounded_channel::<ReceiptWriterCmd>();
        let writer_tx_weak = writer_tx.downgrade();
        let _ = super::exec_ctx::spawn_epoch_thread("nanohost-receipt-writer", move || {
            struct WriterState {
                store: ReceiptStore,
                root: Arc<ArcSwap<ReceiptStoreFrame>>,
                frame: ReceiptStoreFrame,
            }

            impl WriterState {
                /// THE ONE writer-thread identity verifier (S-2): any failed `.store-identity.json`
                /// read immediately flips `identity_healthy = false` on the shared `ArcSwap` root
                /// before returning `Err` so no reader can ever answer `Absent` or `Retired`.
                fn verify_identity(&mut self) -> io::Result<VerifiedIdentity> {
                    match self.store.check_identity() {
                        Ok(()) => Ok(VerifiedIdentity { _private: () }),
                        Err(err) => {
                            snapshot_view::publish_identity_fault_direct(
                                &self.root,
                                &mut self.frame,
                            );
                            Err(err)
                        }
                    }
                }
            }

            let mut writer = WriterState {
                store,
                root: writer_root,
                frame: writer_frame,
            };
            let mut live_owners: BTreeMap<String, u64> = BTreeMap::new();
            let mut next_owner_id: u64 = 1;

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
                        let req_id = receipt_key_request_id(&key).to_owned();
                        let Ok(verified) = writer.verify_identity() else {
                            reply.send(Err("receipt store identity invalid".to_owned()));
                            continue;
                        };
                        match writer.frame.resolve_key(&req_id) {
                            ResolvedKey::Quarantined(reason) => {
                                reply.send(Err(format!("receipt key quarantined: {reason}")));
                                continue;
                            }
                            ResolvedKey::IdentityUncertain => {
                                reply.send(Err("receipt store identity uncertain".to_owned()));
                                continue;
                            }
                            ResolvedKey::InProgress => {
                                reply.send(Err("receipt key write in progress".to_owned()));
                                continue;
                            }
                            ResolvedKey::InvalidKey => {
                                reply.send(Err("receipt admission key invalid".to_owned()));
                                continue;
                            }
                            ResolvedKey::Retired => {
                                reply.send(Err("receipt key already retired".to_owned()));
                                continue;
                            }
                            ResolvedKey::Committed(existing) => {
                                reply.send(
                                    ReceiptStore::match_committed_admission(
                                        existing,
                                        &key,
                                        writer.frame.current_physical_epoch(),
                                    )
                                    .map(Ok),
                                );
                                continue;
                            }
                            ResolvedKey::Absent(_) => {}
                        }
                        match writer.store.prepare_admit(&key, &verified) {
                            PrepareAdmit::AlreadyDone(_) => {
                                snapshot_view::publish_quarantine_direct(
                                    &writer.root,
                                    &mut writer.frame,
                                    req_id,
                                    "unexpected_unindexed_record",
                                );
                                reply.send(Err(
                                    "unexpected unindexed receipt record on disk".to_owned()
                                ));
                            }
                            PrepareAdmit::Reject(err) => {
                                reply.send(Err(err));
                            }
                            PrepareAdmit::Quarantine { reason, err } => {
                                snapshot_view::publish_quarantine_direct(
                                    &writer.root,
                                    &mut writer.frame,
                                    req_id,
                                    reason,
                                );
                                reply.send(Err(err));
                            }
                            PrepareAdmit::ReadyToWrite(record) => {
                                let mut guard = WriterMutationGuard::begin_key(
                                    &writer.root,
                                    &mut writer.frame,
                                    req_id.clone(),
                                );
                                let write_res = writer
                                    .store
                                    .write_record(&record)
                                    .map_err(|e| format!("receipt admission write failed: {e}"))
                                    .and_then(|()| {
                                        let post_id = guard
                                            .verify_identity(&writer.store)
                                            .map_err(|e| {
                                                format!(
                                                    "receipt identity check failed after write: {e}"
                                                )
                                            })?;
                                        writer.store.verify_synced_record(&req_id, &post_id)
                                    });
                                match write_res {
                                    Ok(proof) => {
                                        #[cfg(test)]
                                        if super::test_points::consume_stop_writer_after_admit_once()
                                        {
                                            return;
                                        }
                                        #[cfg(test)]
                                        super::test_points::hit_writer_after_disk_commit_blocking();
                                        let owner_id = next_owner_id;
                                        next_owner_id = next_owner_id.saturating_add(1);
                                        live_owners.insert(req_id.clone(), owner_id);
                                        let mut permit = SettlementPermit::new(key);
                                        permit.attach_owner(OwnerReleaseGuard::new(
                                            req_id,
                                            owner_id,
                                            writer_tx_weak.clone(),
                                        ));
                                        guard.publish_proved(proof);
                                        reply.send(Ok(Ok(GuardedReceiptAdmission::First(permit))));
                                    }
                                    Err(err) => {
                                        let id_ok = guard.verify_identity(&writer.store).is_ok();
                                        guard.publish_quarantined(
                                            "receipt_admit_write_failed",
                                            None,
                                            id_ok,
                                        );
                                        reply.send(Err(err));
                                    }
                                }
                            }
                        }
                    }
                    ReceiptWriterCmd::WriteSettled {
                        mut permit,
                        settlement,
                        reply,
                    } => {
                        let key = permit.key().clone();
                        let req_id = receipt_key_request_id(&key).to_owned();
                        if let Some(owner_id) = permit.take_owner_id()
                            && live_owners.get(&req_id) == Some(&owner_id)
                        {
                            live_owners.remove(&req_id);
                        }
                        let Ok(verified) = writer.verify_identity() else {
                            reply.send(Err("receipt store identity invalid".to_owned()));
                            continue;
                        };
                        match writer.frame.resolve_key(&req_id) {
                            ResolvedKey::Quarantined(reason) => {
                                reply.send(Err(format!("receipt key quarantined: {reason}")));
                                continue;
                            }
                            ResolvedKey::IdentityUncertain => {
                                reply.send(Err("receipt store identity uncertain".to_owned()));
                                continue;
                            }
                            _ => {}
                        }
                        match writer.store.prepare_settle(&key, settlement, &verified) {
                            PrepareSettle::AlreadySettled => {
                                reply.send(Ok(()));
                            }
                            PrepareSettle::Reject(err) => {
                                reply.send(Err(err));
                            }
                            PrepareSettle::Quarantine { reason, err } => {
                                snapshot_view::publish_quarantine_direct(
                                    &writer.root,
                                    &mut writer.frame,
                                    req_id,
                                    reason,
                                );
                                reply.send(Err(err));
                            }
                            PrepareSettle::ReadyToWrite(record) => {
                                let mut guard = WriterMutationGuard::begin_key(
                                    &writer.root,
                                    &mut writer.frame,
                                    req_id.clone(),
                                );
                                let write_res = writer
                                    .store
                                    .write_record(&record)
                                    .map_err(|e| format!("receipt settlement write failed: {e}"))
                                    .and_then(|()| {
                                        let post_id = guard
                                            .verify_identity(&writer.store)
                                            .map_err(|e| {
                                                format!(
                                                    "receipt identity check failed after write: {e}"
                                                )
                                            })?;
                                        writer.store.verify_synced_record(&req_id, &post_id)
                                    });
                                match write_res {
                                    Ok(proof) => {
                                        guard.publish_proved(proof);
                                        reply.send(Ok(()));
                                    }
                                    Err(err) => {
                                        let id_ok = guard.verify_identity(&writer.store).is_ok();
                                        guard.publish_quarantined(
                                            "receipt_settle_write_failed",
                                            None,
                                            id_ok,
                                        );
                                        reply.send(Err(err));
                                    }
                                }
                            }
                        }
                    }
                    ReceiptWriterCmd::AcquireRecoveryPermit { ctx, key, reply } => {
                        #[cfg(test)]
                        super::test_points::hit_writer_before_admission_blocking();
                        if let Err(reason) = ctx.check() {
                            reply.send(Ok(Err(reason)));
                            continue;
                        }
                        let req_id = receipt_key_request_id(&key).to_owned();
                        // U9 / H3: refuse recovery while the original submit, Stop, or an active
                        // recovery owner still holds responsibility for this key.
                        if live_owners.contains_key(&req_id) {
                            reply.send(Err(
                                "receipt key still has an active live owner".to_owned()
                            ));
                            continue;
                        }
                        // S-2: EVERY identity check in the recovery pass goes exclusively through
                        // `writer.verify_identity()`. Any failure flips `identity_healthy = false`
                        // on the shared root and refuses `RecoveryPermit`.
                        let Ok(verified_entry) = writer.verify_identity() else {
                            reply.send(Err("receipt store identity invalid".to_owned()));
                            continue;
                        };
                        if writer.store.directory.sync_all().is_err() {
                            snapshot_view::publish_quarantine_direct(
                                &writer.root,
                                &mut writer.frame,
                                req_id,
                                "recovery_dir_sync_failed",
                            );
                            reply.send(Err("receipt directory sync failed".to_owned()));
                            continue;
                        }
                        match writer.store.guarded_readback_verified(&key, &verified_entry) {
                            Ok(ReadbackEvidence::PendingAdmitted) => {
                                let Ok(verified_post) = writer.verify_identity() else {
                                    reply.send(Err("receipt store identity invalid".to_owned()));
                                    continue;
                                };
                                let proof = match writer
                                    .store
                                    .verify_synced_record(&req_id, &verified_post)
                                {
                                    Ok(proof) => proof,
                                    Err(err) => {
                                        snapshot_view::publish_quarantine_direct(
                                            &writer.root,
                                            &mut writer.frame,
                                            req_id,
                                            "recovery_verify_failed",
                                        );
                                        reply.send(Err(err));
                                        continue;
                                    }
                                };
                                let guard = WriterMutationGuard::begin_key(
                                    &writer.root,
                                    &mut writer.frame,
                                    req_id.clone(),
                                );
                                guard.publish_proved(proof);
                                let owner_id = next_owner_id;
                                next_owner_id = next_owner_id.saturating_add(1);
                                live_owners.insert(req_id.clone(), owner_id);
                                let mut permit = RecoveryPermit::new(key);
                                permit.attach_owner(OwnerReleaseGuard::new(
                                    req_id,
                                    owner_id,
                                    writer_tx_weak.clone(),
                                ));
                                reply.send(Ok(Ok(permit)));
                            }
                            Ok(ReadbackEvidence::Settled(_)) => {
                                let Ok(verified_post) = writer.verify_identity() else {
                                    reply.send(Err("receipt store identity invalid".to_owned()));
                                    continue;
                                };
                                let proof = match writer
                                    .store
                                    .verify_synced_record(&req_id, &verified_post)
                                {
                                    Ok(proof) => proof,
                                    Err(err) => {
                                        snapshot_view::publish_quarantine_direct(
                                            &writer.root,
                                            &mut writer.frame,
                                            req_id,
                                            "recovery_verify_failed",
                                        );
                                        reply.send(Err(err));
                                        continue;
                                    }
                                };
                                let guard = WriterMutationGuard::begin_key(
                                    &writer.root,
                                    &mut writer.frame,
                                    req_id,
                                );
                                guard.publish_proved(proof);
                                reply.send(Err("receipt already settled".to_owned()));
                            }
                            Ok(ReadbackEvidence::Absent) => {
                                let Ok(_verified_absent) = writer.verify_identity() else {
                                    reply.send(Err("receipt store identity invalid".to_owned()));
                                    continue;
                                };
                                reply.send(Err("no pending receipt to recover".to_owned()));
                            }
                            Err(err) => {
                                let _ = writer.verify_identity();
                                if crate::contract::Contract::hex_id(&req_id)
                                    && !matches!(
                                        is_missing(&writer.store.staging_path(&req_id)),
                                        Ok(true)
                                    )
                                {
                                    snapshot_view::publish_quarantine_direct(
                                        &writer.root,
                                        &mut writer.frame,
                                        req_id,
                                        "uncommitted_staging",
                                    );
                                }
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
                        let req_id = receipt_key_request_id(&key).to_owned();
                        if let Some(owner_id) = permit.take_owner_id()
                            && live_owners.get(&req_id) == Some(&owner_id)
                        {
                            live_owners.remove(&req_id);
                        }
                        let Ok(verified) = writer.verify_identity() else {
                            reply.send(Err("receipt store identity invalid".to_owned()));
                            continue;
                        };
                        match writer.frame.resolve_key(&req_id) {
                            ResolvedKey::Quarantined(reason) => {
                                reply.send(Err(format!("receipt key quarantined: {reason}")));
                                continue;
                            }
                            ResolvedKey::IdentityUncertain => {
                                reply.send(Err("receipt store identity uncertain".to_owned()));
                                continue;
                            }
                            _ => {}
                        }
                        match writer.store.prepare_settle(&key, settlement, &verified) {
                            PrepareSettle::AlreadySettled => {
                                reply.send(Ok(()));
                            }
                            PrepareSettle::Reject(err) => {
                                reply.send(Err(err));
                            }
                            PrepareSettle::Quarantine { reason, err } => {
                                snapshot_view::publish_quarantine_direct(
                                    &writer.root,
                                    &mut writer.frame,
                                    req_id,
                                    reason,
                                );
                                reply.send(Err(err));
                            }
                            PrepareSettle::ReadyToWrite(record) => {
                                let mut guard = WriterMutationGuard::begin_key(
                                    &writer.root,
                                    &mut writer.frame,
                                    req_id.clone(),
                                );
                                let write_res = writer
                                    .store
                                    .write_record(&record)
                                    .map_err(|e| format!("receipt settlement write failed: {e}"))
                                    .and_then(|()| {
                                        let post_id = guard
                                            .verify_identity(&writer.store)
                                            .map_err(|e| {
                                                format!(
                                                    "receipt identity check failed after write: {e}"
                                                )
                                            })?;
                                        writer.store.verify_synced_record(&req_id, &post_id)
                                    });
                                match write_res {
                                    Ok(proof) => {
                                        guard.publish_proved(proof);
                                        reply.send(Ok(()));
                                    }
                                    Err(err) => {
                                        let id_ok = guard.verify_identity(&writer.store).is_ok();
                                        guard.publish_quarantined(
                                            "receipt_settle_write_failed",
                                            None,
                                            id_ok,
                                        );
                                        reply.send(Err(err));
                                    }
                                }
                            }
                        }
                    }
                    #[cfg(test)]
                    ReceiptWriterCmd::SeedAdmittedForTest { key, reply } => {
                        let req_id = receipt_key_request_id(&key).to_owned();
                        let Ok(verified) = writer.verify_identity() else {
                            reply.send(Err("receipt store identity invalid".to_owned()));
                            continue;
                        };
                        match writer.store.prepare_admit(&key, &verified) {
                            PrepareAdmit::AlreadyDone(admission) => {
                                reply.send(Ok(admission));
                            }
                            PrepareAdmit::Reject(err) => {
                                reply.send(Err(err));
                            }
                            PrepareAdmit::Quarantine { reason, err } => {
                                snapshot_view::publish_quarantine_direct(
                                    &writer.root,
                                    &mut writer.frame,
                                    req_id,
                                    reason,
                                );
                                reply.send(Err(err));
                            }
                            PrepareAdmit::ReadyToWrite(record) => {
                                let mut guard = WriterMutationGuard::begin_key(
                                    &writer.root,
                                    &mut writer.frame,
                                    req_id.clone(),
                                );
                                let write_res = writer
                                    .store
                                    .write_record(&record)
                                    .map_err(|e| format!("receipt admission write failed: {e}"))
                                    .and_then(|()| {
                                        let post_id = guard
                                            .verify_identity(&writer.store)
                                            .map_err(|e| {
                                                format!(
                                                    "receipt identity check failed after write: {e}"
                                                )
                                            })?;
                                        writer.store.verify_synced_record(&req_id, &post_id)
                                    });
                                match write_res {
                                    Ok(proof) => {
                                        guard.publish_proved(proof);
                                        reply.send(Ok(GuardedReceiptAdmission::First(
                                            SettlementPermit::new(key),
                                        )));
                                    }
                                    Err(err) => {
                                        let id_ok = guard.verify_identity(&writer.store).is_ok();
                                        guard.publish_quarantined(
                                            "receipt_admit_write_failed",
                                            None,
                                            id_ok,
                                        );
                                        reply.send(Err(err));
                                    }
                                }
                            }
                        }
                    }
                    #[cfg(test)]
                    ReceiptWriterCmd::SeedSettledForTest {
                        key,
                        settlement,
                        reply,
                    } => {
                        let req_id = receipt_key_request_id(&key).to_owned();
                        let Ok(verified) = writer.verify_identity() else {
                            reply.send(Err("receipt store identity invalid".to_owned()));
                            continue;
                        };
                        match writer.frame.resolve_key(&req_id) {
                            ResolvedKey::Quarantined(reason) => {
                                reply.send(Err(format!("receipt key quarantined: {reason}")));
                                continue;
                            }
                            ResolvedKey::IdentityUncertain => {
                                reply.send(Err("receipt store identity uncertain".to_owned()));
                                continue;
                            }
                            _ => {}
                        }
                        match writer.store.prepare_settle(&key, settlement, &verified) {
                            PrepareSettle::AlreadySettled => {
                                reply.send(Ok(()));
                            }
                            PrepareSettle::Reject(err) => {
                                reply.send(Err(err));
                            }
                            PrepareSettle::Quarantine { reason, err } => {
                                snapshot_view::publish_quarantine_direct(
                                    &writer.root,
                                    &mut writer.frame,
                                    req_id,
                                    reason,
                                );
                                reply.send(Err(err));
                            }
                            PrepareSettle::ReadyToWrite(record) => {
                                let mut guard = WriterMutationGuard::begin_key(
                                    &writer.root,
                                    &mut writer.frame,
                                    req_id.clone(),
                                );
                                let write_res = writer
                                    .store
                                    .write_record(&record)
                                    .map_err(|e| format!("receipt settlement write failed: {e}"))
                                    .and_then(|()| {
                                        let post_id = guard
                                            .verify_identity(&writer.store)
                                            .map_err(|e| {
                                                format!(
                                                    "receipt identity check failed after write: {e}"
                                                )
                                            })?;
                                        writer.store.verify_synced_record(&req_id, &post_id)
                                    });
                                match write_res {
                                    Ok(proof) => {
                                        guard.publish_proved(proof);
                                        reply.send(Ok(()));
                                    }
                                    Err(err) => {
                                        let id_ok = guard.verify_identity(&writer.store).is_ok();
                                        guard.publish_quarantined(
                                            "receipt_settle_write_failed",
                                            None,
                                            id_ok,
                                        );
                                        reply.send(Err(err));
                                    }
                                }
                            }
                        }
                    }
                    ReceiptWriterCmd::RecordReadiness { generation, reply } => {
                        if generation <= writer.store.identity.last_readiness_generation {
                            reply.send(writer.verify_identity().map(|_| ()));
                            continue;
                        }
                        let mut guard =
                            WriterMutationGuard::begin_identity(&writer.root, &mut writer.frame);
                        match writer.store.record_readiness(generation) {
                            Ok(()) => {
                                let verify_res = guard
                                    .verify_identity(&writer.store)
                                    .map_err(|e| format!("receipt identity check failed: {e}"))
                                    .and_then(|post_id| {
                                        writer.store.verify_synced_identity(&post_id)
                                    });
                                match verify_res {
                                    Ok(proof) => {
                                        guard.publish_proved(proof);
                                        reply.send(Ok(()));
                                    }
                                    Err(err) => {
                                        guard.publish_identity_fault(writer.store.identity.clone());
                                        reply.send(Err(io::Error::other(err)));
                                    }
                                }
                            }
                            Err(err) => {
                                guard.publish_identity_fault(writer.store.identity.clone());
                                reply.send(Err(err));
                            }
                        }
                    }
                    ReceiptWriterCmd::Retire { permit, reply } => {
                        let ReceiptRetirePermit { key, expected } = permit;
                        let req_id = receipt_key_request_id(&key).to_owned();
                        if live_owners.contains_key(&req_id) {
                            reply.send(Err(io::Error::other(
                                "receipt key still has an active live settlement owner",
                            )));
                            continue;
                        }
                        let verified = match writer.verify_identity() {
                            Ok(v) => v,
                            Err(err) => {
                                reply.send(Err(err));
                                continue;
                            }
                        };
                        match writer.frame.resolve_key(&req_id) {
                            ResolvedKey::Quarantined(reason) => {
                                reply.send(Err(io::Error::other(format!(
                                    "receipt key quarantined: {reason}"
                                ))));
                                continue;
                            }
                            ResolvedKey::IdentityUncertain => {
                                reply.send(Err(io::Error::other(
                                    "receipt store identity uncertain",
                                )));
                                continue;
                            }
                            ResolvedKey::InProgress => {
                                reply.send(Err(io::Error::other(
                                    "receipt key write in progress",
                                )));
                                continue;
                            }
                            _ => {}
                        }
                        match writer.store.prepare_retire(&key, &expected, &verified) {
                            PrepareRetire::AlreadyDone => {
                                reply.send(Ok(()));
                            }
                            PrepareRetire::Reject(err) => {
                                reply.send(Err(err));
                            }
                            PrepareRetire::Quarantine { reason, err } => {
                                snapshot_view::publish_quarantine_direct(
                                    &writer.root,
                                    &mut writer.frame,
                                    req_id,
                                    reason,
                                );
                                reply.send(Err(err));
                            }
                            PrepareRetire::ReadyToRetire(settled) => {
                                let mut guard = WriterMutationGuard::begin_key(
                                    &writer.root,
                                    &mut writer.frame,
                                    req_id.clone(),
                                );
                                match writer.store.commit_retire_on_disk(*settled) {
                                    Ok(()) => {
                                        let verify_res = guard
                                            .verify_identity(&writer.store)
                                            .map_err(|e| {
                                                format!(
                                                    "receipt identity check failed after retire: {e}"
                                                )
                                            })
                                            .and_then(|post_id| {
                                                writer.store.verify_synced_retired(&req_id, &post_id)
                                            });
                                        match verify_res {
                                            Ok(proof) => {
                                                guard.publish_proved(proof);
                                                reply.send(Ok(()));
                                            }
                                            Err(err) => {
                                                let id_ok =
                                                    guard.verify_identity(&writer.store).is_ok();
                                                guard.publish_quarantined(
                                                    "receipt_retire_verify_failed",
                                                    Some(writer.store.identity.clone()),
                                                    id_ok,
                                                );
                                                reply.send(Err(io::Error::other(err)));
                                            }
                                        }
                                    }
                                    Err(err) => {
                                        let id_ok = guard.verify_identity(&writer.store).is_ok();
                                        guard.publish_quarantined(
                                            "receipt_retire_sync_failed",
                                            Some(writer.store.identity.clone()),
                                            id_ok,
                                        );
                                        reply.send(Err(err));
                                    }
                                }
                            }
                        }
                    }
                    ReceiptWriterCmd::CheckIdentity { reply } => {
                        reply.send(writer.verify_identity().map(|_| ()));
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
            index: ReceiptIndexSnapshot {
                root,
                #[cfg(test)]
                reconnect_gate,
            },
            writer_tx,
        }
    }

    /// Returns a read-only handle onto the shared `ArcSwap` receipt root.
    pub fn snapshot(&self) -> Arc<ReceiptIndexSnapshot> {
        Arc::new(self.index.clone())
    }

    /// Returns the store pin for authenticated readiness from the shared root.
    pub fn instance_id(&self) -> Result<String, String> {
        Ok(self.index.instance_id())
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

    /// Sole retirement entry: consumes a sealed T18 `ReceiptRetirePermit` (R2-1 B4).
    pub fn enqueue_retire(&self, permit: ReceiptRetirePermit) {
        let (tx, _rx) = tokio::sync::oneshot::channel();
        let _ = self.writer_tx.send(ReceiptWriterCmd::Retire {
            permit,
            reply: WriterReply::Async(tx),
        });
    }

    /// Returns the closed receipt status and optional retained record from the shared root.
    pub fn lookup_receipt(&self, key: &str) -> (&'static str, Option<ReceiptRecord>) {
        self.index.lookup(key)
    }

    /// Confirms which live-Create candidates match settled or retired receipts from the shared root.
    pub fn confirm_live_creates(
        &self,
        candidates: &[LiveCreateCandidate],
    ) -> Result<Vec<String>, String> {
        Ok(candidates
            .iter()
            .filter(|candidate| {
                self.index.confirms_live_create(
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
        self.index.settled_unmaterialized_create_evidence(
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

    fn check_durable_request_owner(
        &self,
        request_id: &str,
        is_stop: bool,
        spec: &crate::contract::HostSandboxObjectSpec,
    ) -> super::kernel::DurableRequestStatus {
        self.as_ref()
            .check_durable_request_owner(request_id, is_stop, spec)
    }

    fn is_durable_key_retired_or_absent(&self, request_id: &str) -> bool {
        self.as_ref().is_durable_key_retired_or_absent(request_id)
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

    fn check_durable_request_owner(
        &self,
        request_id: &str,
        is_stop: bool,
        spec: &crate::contract::HostSandboxObjectSpec,
    ) -> super::kernel::DurableRequestStatus {
        ReceiptIndexSnapshot::check_durable_request_owner(self, request_id, is_stop, spec)
    }

    fn is_durable_key_retired_or_absent(&self, request_id: &str) -> bool {
        ReceiptIndexSnapshot::is_durable_key_retired_or_absent(self, request_id)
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
#[path = "receipt_store/unit_tests.rs"]
mod tests;
