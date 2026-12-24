//! NanoHost's durable admission and outcome evidence for one keyed Sandbox Create.

// Owner of durable receipt store file I/O and writer-thread coordination locks.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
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

use std::sync::Arc;
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering as AtomicOrdering};

use super::capabilities::CredentialSelectionContext;
#[cfg(test)]
use super::fixtures::ReconnectGateHook;
use crate::contract::StorageAttachmentRequest;

/// Single filesystem abstraction for all `ReceiptStore` disk operations (Clean Room 3).
///
/// Production uses `OsReceiptFs` with a monotonic call counter; under `#[cfg(test)]` every
/// primitive routes through `exec_core::test_points::intercept_receipt_fs_call` for exhaustive
/// step-by-step fault and mutation sweeps.
trait ReceiptFs: Send + Sync {
    fn is_missing(&self, path: &Path) -> io::Result<bool>;
    fn read_file(&self, path: &Path, max: Option<usize>) -> io::Result<Vec<u8>>;
    fn write_staging_file(&self, path: &Path, bytes: &[u8]) -> io::Result<()>;
    fn rename(&self, from: &Path, to: &Path) -> io::Result<()>;
    fn remove_file(&self, path: &Path) -> io::Result<()>;
    fn sync_dir(&self, root: &Path, directory: &File) -> io::Result<()>;
    fn read_dir_names(&self, dir: &Path) -> io::Result<Vec<String>>;
    #[allow(dead_code)]
    fn call_count(&self) -> usize;
}

struct OsReceiptFs {
    calls: AtomicUsize,
}

impl OsReceiptFs {
    fn new() -> Self {
        Self {
            calls: AtomicUsize::new(0),
        }
    }
}

impl ReceiptFs for OsReceiptFs {
    fn is_missing(&self, path: &Path) -> io::Result<bool> {
        self.calls.fetch_add(1, AtomicOrdering::SeqCst);
        #[cfg(test)]
        if let Some(res) = super::test_points::intercept_fs_is_missing(path) {
            return res;
        }
        is_missing(path)
    }

    fn read_file(&self, path: &Path, max: Option<usize>) -> io::Result<Vec<u8>> {
        self.calls.fetch_add(1, AtomicOrdering::SeqCst);
        #[cfg(test)]
        if let Some(res) = super::test_points::intercept_fs_read_file(path) {
            return res;
        }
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
        Ok(bytes)
    }

    fn write_staging_file(&self, path: &Path, bytes: &[u8]) -> io::Result<()> {
        self.calls.fetch_add(1, AtomicOrdering::SeqCst);
        #[cfg(test)]
        if let Some(res) = super::test_points::intercept_fs_write_staging(path) {
            return res;
        }
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)?;
        file.write_all(bytes)?;
        file.sync_all()
    }

    fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        self.calls.fetch_add(1, AtomicOrdering::SeqCst);
        #[cfg(test)]
        if let Some(res) = super::test_points::intercept_fs_rename(to) {
            return res;
        }
        #[cfg(test)]
        if !to.ends_with(IDENTITY) && super::test_points::consume_fail_receipt_rename_once() {
            return Err(io::Error::other("injected receipt rename failure"));
        }
        fs::rename(from, to)
    }

    fn remove_file(&self, path: &Path) -> io::Result<()> {
        self.calls.fetch_add(1, AtomicOrdering::SeqCst);
        #[cfg(test)]
        if let Some(res) = super::test_points::intercept_fs_remove(path) {
            return res;
        }
        fs::remove_file(path)
    }

    fn sync_dir(&self, root: &Path, directory: &File) -> io::Result<()> {
        self.calls.fetch_add(1, AtomicOrdering::SeqCst);
        #[cfg(test)]
        if let Some(res) = super::test_points::intercept_fs_sync_dir(root) {
            return res;
        }
        let _ = root;
        directory.sync_all()
    }

    fn read_dir_names(&self, dir: &Path) -> io::Result<Vec<String>> {
        self.calls.fetch_add(1, AtomicOrdering::SeqCst);
        #[cfg(test)]
        if let Some(res) = super::test_points::intercept_fs_read_dir(dir) {
            return res;
        }
        let mut names = Vec::new();
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            if let Some(name) = entry.file_name().to_str() {
                names.push(name.to_owned());
            }
        }
        Ok(names)
    }

    fn call_count(&self) -> usize {
        self.calls.load(AtomicOrdering::SeqCst)
    }
}

fn record_matches_key(
    record: &ReceiptRecord,
    key: &ReceiptKey,
    expected_origin_epoch: &str,
) -> bool {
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

/// Single role-aware settled-record decoder (Clean Room 3 Rule 7 / F3).
///
/// Used by `readback_inner`, `match_committed_admission`, `AcquireRecoveryPermit` (`AlreadySettled`),
/// `ReceiptIndexSnapshot::lookup`, `SettledRecordIdentity::from_record`, `build_initial_frame`,
/// and reopen `finish_retired_unlinks`. Rejects pending records (`outcome: None`), Stop records
/// with `CreateOutcome::EffectFailed`, invalid digests, and unknown operations.
fn decode_settled_record(record: &ReceiptRecord) -> Result<SettledReceiptEvidence, &'static str> {
    match record.operation.as_str() {
        "sandbox.create" => match &record.outcome {
            Some(outcome) if outcome.is_valid() => {
                Ok(SettledReceiptEvidence::Create(outcome.clone()))
            }
            Some(_) => Err("create receipt outcome invalid"),
            None => Err("create receipt not settled"),
        },
        "sandbox.delete" => {
            let scope_digest = record
                .extensions
                .get("scopeDigest")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            match &record.outcome {
                Some(outcome @ CreateOutcome::Created { outcome_digest }) if outcome.is_valid() => {
                    Ok(SettledReceiptEvidence::StopDeleted {
                        storage_ref: record.storage_ref.clone(),
                        scope_digest,
                        attachment_generation: record.attachment_generation,
                        outcome_digest: outcome_digest.clone(),
                    })
                }
                Some(CreateOutcome::Created { .. }) => Err("stop receipt outcome invalid"),
                Some(CreateOutcome::EffectFailed { .. }) => {
                    Err("stop receipt contains invalid effect_failed outcome")
                }
                None => Err("stop receipt not settled"),
            }
        }
        _ => Err("receipt operation unknown"),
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
        decode_settled_record(&record).ok()?;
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

    fn into_record(self) -> ReceiptRecord {
        let Self {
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
        } = self;
        ReceiptRecord {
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
            outcome: Some(outcome),
            extensions,
        }
    }
}

/// Exhaustive 13-field record identity covering both Pending (`outcome: None`) and Settled
/// (`outcome: Some(..)`) records (Clean Room 3 Rule 2). Adding a field to `ReceiptRecord` without
/// comparing it here is a compile error (no `..` wildcard).
#[derive(Clone, Debug, Eq, PartialEq)]
struct RecordIdentity<'a> {
    schema_version: u32,
    request_id: &'a str,
    operation: &'a str,
    attempt_id: &'a str,
    identity_id: &'a str,
    deployment_id: &'a str,
    origin_physical_epoch: &'a str,
    sandbox_id: &'a str,
    incarnation_id: &'a str,
    storage_ref: &'a str,
    attachment_generation: u64,
    outcome: Option<&'a CreateOutcome>,
    extensions: &'a serde_json::Map<String, Value>,
}

impl<'a> RecordIdentity<'a> {
    fn of(record: &'a ReceiptRecord) -> Self {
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
        Self {
            schema_version: *schema_version,
            request_id: request_id.as_str(),
            operation: operation.as_str(),
            attempt_id: attempt_id.as_str(),
            identity_id: identity_id.as_str(),
            deployment_id: deployment_id.as_str(),
            origin_physical_epoch: origin_physical_epoch.as_str(),
            sandbox_id: sandbox_id.as_str(),
            incarnation_id: incarnation_id.as_str(),
            storage_ref: storage_ref.as_str(),
            attachment_generation: *attachment_generation,
            outcome: outcome.as_ref(),
            extensions,
        }
    }
}

/// Proof token minted exclusively by `WriterState::verify_identity` (or `WriterMutationGuard::verify_identity`)
/// after `.store-identity.json` passes full canonical verification in the current writer pass.
/// Any failed identity check immediately publishes `identity_healthy = false` on the shared
/// `ArcSwap<ReceiptStoreFrame>` root before returning `Err` (S-2).
struct VerifiedIdentity {
    _private: (),
}

/// Proof token minted exclusively by `ReceiptStoreFrame::resolve_key` on a verified healthy
/// frame with a live writer (`identity_healthy && !writer_faulted`) and no write in progress (S-2).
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

/// Closed typed refusal reasons decided purely from memory before touching disk (Clean Room 3 Rule 4).
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum AdmitRefusal {
    InvalidKey,
    KeyMismatch,
    Retired,
}

impl fmt::Display for AdmitRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidKey => write!(f, "receipt admission key invalid"),
            Self::KeyMismatch => write!(f, "receipt key mismatch"),
            Self::Retired => write!(f, "receipt key already retired"),
        }
    }
}

/// Closed typed reply for `WriteAdmitted` (Clean Room 3 Rule 4).
pub(super) enum AdmitReply {
    First(SettlementPermit),
    PendingInFlight,
    Replay(SettledReceiptEvidence),
    Aborted(super::exec_ctx::ExecAbortReason),
    RefusedPreDisk(AdmitRefusal),
    Uncertain(String),
}

/// Closed typed reply for unified `WriteSettled` (Clean Room 3 Rules 4 & 5).
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum SettleReply {
    Settled,
    InvalidPermit,
    Refused(String),
    Uncertain(String),
}

impl fmt::Display for SettleReply {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Settled => write!(f, "settled"),
            Self::InvalidPermit => write!(f, "invalid or mismatched settlement permit"),
            Self::Refused(msg) => write!(f, "{msg}"),
            Self::Uncertain(msg) => write!(f, "{msg}"),
        }
    }
}

/// Unified permit carrier for `ReceiptWriterCmd::WriteSettled` (Clean Room 3 Rule 5).
pub(super) enum SettlePermit {
    Settlement(SettlementPermit),
    Recovery(RecoveryPermit),
    #[cfg(test)]
    TestSeed(ReceiptKey),
}

/// Closed typed refusal reasons for `AcquireRecoveryPermit` (Clean Room 3 Rule 4).
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum RecoveryRefusal {
    InvalidKey,
    KeyMismatch,
    Retired,
    LiveOwnerActive,
}

impl fmt::Display for RecoveryRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidKey => write!(f, "receipt recovery key invalid"),
            Self::KeyMismatch => write!(f, "receipt recovery key mismatch"),
            Self::Retired => write!(f, "receipt key retired in current epoch"),
            Self::LiveOwnerActive => write!(f, "receipt key still has an active live owner"),
        }
    }
}

/// Closed typed reply for `AcquireRecoveryPermit` (Clean Room 3 Rule 4).
pub(super) enum RecoveryReply {
    Permit(RecoveryPermit),
    Aborted(super::exec_ctx::ExecAbortReason),
    AlreadySettled(SettledReceiptEvidence),
    Absent,
    Refused(RecoveryRefusal),
    Uncertain(String),
}

/// Closed typed readback error replacing string-inspection decisions in `GuardedMutation` (Rule 4).
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum ReadbackError {
    InvalidKey,
    InProgress,
    Quarantined(&'static str),
    IdentityUncertain,
    Retired,
    KeyMismatch(&'static str),
    InvalidOutcome(&'static str),
}

impl fmt::Display for ReadbackError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidKey => write!(f, "receipt readback key invalid"),
            Self::InProgress => write!(f, "receipt write in progress"),
            Self::Quarantined(reason) => write!(f, "receipt key quarantined: {reason}"),
            Self::IdentityUncertain => write!(f, "receipt store identity uncertain"),
            Self::Retired => write!(f, "receipt key retired in current epoch"),
            Self::KeyMismatch(msg) | Self::InvalidOutcome(msg) => write!(f, "{msg}"),
        }
    }
}

/// Private proof that two disk reads matched identically, matched `key`, matched any committed
/// in-memory record, and confirmed `outcome.is_none()` (Clean Room 3 Rule 3).
struct SyncedPendingProof {
    _private: (),
}

impl SyncedPendingProof {
    /// Sole constructor of `SyncedPendingProof` (Clean Room 3 Rule 3 / F1):
    /// requires a `SyncedWriteProof` minted by `verify_exact_record` (proving `r1 == r2`),
    /// a committed in-memory `expected_mem: &ReceiptRecord` (non-`Option`), `outcome.is_none()`,
    /// exact key & current-epoch match, and 13-field equality with `expected_mem`.
    fn mint(
        record: &ReceiptRecord,
        expected_mem: &ReceiptRecord,
        key: &ReceiptKey,
        current_physical_epoch: &str,
        _exact_proof: &snapshot_view::SyncedWriteProof,
    ) -> Result<Self, &'static str> {
        if record.outcome.is_some() || expected_mem.outcome.is_some() {
            return Err("recovery_record_already_settled");
        }
        if !record_matches_key(record, key, current_physical_epoch) {
            return Err("recovery_record_key_mismatch");
        }
        if RecordIdentity::of(record) != RecordIdentity::of(expected_mem) {
            return Err("recovery_record_memory_mismatch");
        }
        Ok(Self { _private: () })
    }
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
#[cfg_attr(not(test), allow(dead_code))]
#[derive(Debug)]
pub enum GuardedReceiptAdmission {
    /// First admission recorded and synced; caller holds the unique `SettlementPermit`.
    First(#[allow(dead_code)] SettlementPermit),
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
        self.owner_guard
            .as_mut()
            .map(OwnerReleaseGuard::take_owner_id)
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
    fn mint_from_verified_pending(
        key: ReceiptKey,
        _committed_mem: &ReceiptRecord,
        _proof: SyncedPendingProof,
        owner_guard: OwnerReleaseGuard,
    ) -> Self {
        Self {
            key,
            owner_guard: Some(owner_guard),
            _sealed: (),
        }
    }

    #[allow(dead_code)]
    fn take_owner_id(&mut self) -> Option<u64> {
        self.owner_guard
            .as_mut()
            .map(OwnerReleaseGuard::take_owner_id)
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
    Replay,
}

/// Durable stop admission either authorizes first teardown, reports in-flight, or replays (G5).
#[cfg(test)]
enum StopAdmission {
    First,
    InFlight,
    Replay,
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
    lock: Option<File>,
    identity: StoreIdentity,
    fs: Arc<dyn ReceiptFs>,
    quarantined_on_open: BTreeSet<String>,
    #[cfg(test)]
    pub reconnect_gate: Option<Arc<dyn ReconnectGateHook>>,
}

impl ReceiptStore {
    /// Whether the fixed Host directory has its identity. Without one, this is a first start.
    pub fn was_opened_before() -> io::Result<bool> {
        Ok(!is_missing(&Path::new(ROOT).join(IDENTITY))?)
    }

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
                // A first start that was cut off leaves the lock and at most the staged identity.
                let mut names = fs::read_dir(root)?;
                if !is_missing(rebuild_marker)?
                    || !directory_empty_or_missing(volume_root)?
                    || names.any(|entry| {
                        entry.map_or(true, |entry| {
                            entry.file_name() != ".lock" && entry.file_name() != IDENTITY_STAGING
                        })
                    })
                {
                    // The identity is lost and not new. A new one would hide the receipts of that work.
                    return Err(io::ErrorKind::NotFound.into());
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
        let fs_impl: Arc<dyn ReceiptFs> = Arc::new(OsReceiptFs::new());
        let mut store = Self {
            root: root.to_owned(),
            directory,
            lock: Some(lock),
            identity,
            fs: fs_impl,
            quarantined_on_open: BTreeSet::new(),
            #[cfg(test)]
            reconnect_gate: None,
        };
        if store.fs.is_missing(&root.join(IDENTITY))? {
            let staging = root.join(IDENTITY_STAGING);
            if !store.fs.is_missing(&staging)? {
                store.discard_staging(&staging)?;
            }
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

    /// Moves the sole `.lock` handle out of `ReceiptStore` into `WriterExitGuard` when
    /// spawning the dedicated writer thread (Clean Room 3 Rule 6 / G2: lock owners == 1).
    fn take_lock(&mut self) -> Result<File, String> {
        self.lock
            .take()
            .ok_or_else(|| "receipt store lock already transferred".to_owned())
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
                if previous.outcome.is_none() {
                    Ok(GuardedReceiptAdmission::PendingInFlight)
                } else {
                    decode_settled_record(previous)
                        .map(GuardedReceiptAdmission::Replay)
                        .map_err(str::to_owned)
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
                if previous.outcome.is_none() {
                    Ok(GuardedReceiptAdmission::PendingInFlight)
                } else {
                    decode_settled_record(previous)
                        .map(GuardedReceiptAdmission::Replay)
                        .map_err(str::to_owned)
                }
            }
        }
    }

    /// Pure-memory admission record builder (Clean Room 3 Rule 1 — zero disk calls).
    fn build_admitted_record(&self, key: &ReceiptKey) -> Result<ReceiptRecord, ()> {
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
                {
                    return Err(());
                }
                Ok(ReceiptRecord {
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
            ReceiptKey::Stop {
                delete_request_id,
                sandbox_id,
                incarnation_id,
            } => {
                if !crate::contract::Contract::hex_id(delete_request_id)
                    || !crate::contract::Contract::is_incarnation(sandbox_id)
                    || !crate::contract::Contract::is_incarnation(incarnation_id)
                {
                    return Err(());
                }
                let mut extensions = serde_json::Map::new();
                extensions.insert(STOP_STORAGE_PENDING_EXT.to_owned(), Value::Bool(true));
                Ok(ReceiptRecord {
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
        }
    }

    /// Sole way to mint `SyncedWriteProof::committed` (Clean Room 3 Rule 2):
    /// requires no staging file (`is_missing == Ok(true)`) and a disk reread matching `expected`
    /// across all 13 fields via exhaustive `RecordIdentity`.
    fn verify_exact_record(
        &self,
        req_id: &str,
        expected: &ReceiptRecord,
        verified: &VerifiedIdentity,
    ) -> Result<snapshot_view::SyncedWriteProof, &'static str> {
        match self.fs.is_missing(&self.staging_path(req_id)) {
            Ok(true) => {}
            Ok(false) => return Err("uncommitted_staging"),
            Err(_) => return Err("staging_stat_failed"),
        }
        let reread = self.read_record(req_id).map_err(|_| "reread_failed")?;
        if RecordIdentity::of(&reread) != RecordIdentity::of(expected) {
            return Err("reread_record_mismatch");
        }
        Ok(snapshot_view::SyncedWriteProof::committed(
            req_id.to_owned(),
            reread,
            verified,
        ))
    }

    /// Commits a proved retirement on disk (identity pin + unlink + dir sync) via `ReceiptFs`,
    /// distinguishing an identity-write failure (which makes the shared identity uncertain for
    /// every key) from a post-identity receipt unlink/sync failure.
    fn commit_retire_on_disk(&mut self, request_id: &str) -> Result<(), (bool, io::Error)> {
        if !self.identity.retired_in_current_epoch.contains(request_id) {
            let mut next = self.identity.clone();
            next.retired_in_current_epoch.insert(request_id.to_owned());
            self.write_identity(next).map_err(|err| (true, err))?;
        }
        self.fs
            .remove_file(&self.record_path(request_id))
            .map_err(|err| (false, err))?;
        #[cfg(test)]
        if super::test_points::consume_fail_ack_dir_sync_once() {
            return Err((
                false,
                io::Error::other("injected ack directory sync failure"),
            ));
        }
        self.fs
            .sync_dir(&self.root, &self.directory)
            .map_err(|err| (false, err))
    }

    /// Verifies that a retired record is unlinked, staging-free, and recorded in synced identity
    /// backed by a current-pass `VerifiedIdentity` before minting `SyncedWriteProof` (R2-2 + S-2).
    fn verify_synced_retired(
        &self,
        req_id: &str,
        verified: &VerifiedIdentity,
    ) -> Result<snapshot_view::SyncedWriteProof, String> {
        if !matches!(self.fs.is_missing(&self.staging_path(req_id)), Ok(true))
            || !matches!(self.fs.is_missing(&self.record_path(req_id)), Ok(true))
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

    /// Completes interrupted ACKs before a rollover can discard the committed retirement set
    /// (Clean Room 3 Rule 7): unlinks ONLY a residual that parses as a settled record of that
    /// retired id with no staging file; anything else stays untouched on disk and is quarantined.
    fn finish_retired_unlinks(&mut self) -> io::Result<()> {
        if self.identity.retired_in_current_epoch.is_empty() {
            return Ok(());
        }
        let retired: Vec<String> = self
            .identity
            .retired_in_current_epoch
            .iter()
            .cloned()
            .collect();
        for key in retired {
            if !matches!(self.fs.is_missing(&self.staging_path(&key)), Ok(true)) {
                self.quarantined_on_open.insert(key);
                continue;
            }
            match self.read_record(&key) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Ok(record)
                    if record.request_id == key && decode_settled_record(&record).is_ok() =>
                {
                    match self.fs.remove_file(&self.record_path(&key)) {
                        Ok(()) => {}
                        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                        Err(error) => return Err(error),
                    }
                }
                Ok(_) | Err(_) => {
                    self.quarantined_on_open.insert(key);
                }
            }
        }
        self.fs.sync_dir(&self.root, &self.directory)
    }

    fn read_json_via_fs<T: serde::de::DeserializeOwned>(
        &self,
        path: &Path,
        max: Option<usize>,
    ) -> io::Result<T> {
        let bytes = self.fs.read_file(path, max)?;
        serde_json::from_slice(&bytes).map_err(io::Error::other)
    }

    fn read_staging_via_fs<T: serde::de::DeserializeOwned>(
        &self,
        path: &Path,
        max: Option<usize>,
    ) -> io::Result<Option<T>> {
        match self.read_json_via_fs(path, max) {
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

    /// Rolls back a verified staging write before opening a new writer under the store lock.
    fn discard_uncommitted_identity(&self) -> io::Result<()> {
        let staging = self.root.join(IDENTITY_STAGING);
        if self.fs.is_missing(&staging)? {
            return Ok(());
        }
        let Some(next) = self.read_staging_via_fs::<StoreIdentity>(&staging, None)? else {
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
                        && self
                            .fs
                            .is_missing(&self.staging_path(key))
                            .is_ok_and(|missing| missing)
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
        for name_str in self.fs.read_dir_names(&self.root)? {
            let Some(key) = name_str
                .strip_prefix('.')
                .and_then(|name| name.strip_suffix(".tmp"))
                .filter(|key| crate::contract::Contract::hex_id(key))
            else {
                continue;
            };
            // Without a committed Q, staging cannot distinguish interrupted admission from lost history.
            let Ok(mut committed) = self.read_record(key) else {
                continue;
            };
            let staging = self.root.join(&name_str);
            let recoverable = match self
                .read_staging_via_fs::<ReceiptRecord>(&staging, Some(MAX_RECEIPT_BYTES))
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
                            && decode_settled_record(&next).is_ok()
                    } else {
                        committed.outcome = next.outcome.clone();
                        committed == next && decode_settled_record(&next).is_ok()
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
        self.fs.remove_file(staging)?;
        self.fs.sync_dir(&self.root, &self.directory)
    }

    pub fn check_identity(&self) -> io::Result<()> {
        if !self.fs.is_missing(&self.root.join(IDENTITY_STAGING))?
            || self.read_json_via_fs::<StoreIdentity>(&self.root.join(IDENTITY), None)?
                != self.identity
        {
            return Err(invalid());
        }
        Ok(())
    }

    fn read_record(&self, key: &str) -> io::Result<ReceiptRecord> {
        let record: ReceiptRecord =
            self.read_json_via_fs(&self.record_path(key), Some(MAX_RECEIPT_BYTES))?;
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
        let dir_names = self
            .fs
            .read_dir_names(&self.root)
            .map_err(|err| format!("receipt store index scan failed: {err}"))?;
        for name_str in dir_names {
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
                    Ok(record)
                        if record.outcome.is_none() || decode_settled_record(&record).is_ok() =>
                    {
                        if !entries_map.contains_key(key) {
                            entries_map.insert(
                                key.to_owned(),
                                snapshot_view::KeyEntry::Committed(Box::new(record)),
                            );
                        }
                    }
                    Ok(_) => {
                        entries_map.insert(
                            key.to_owned(),
                            snapshot_view::KeyEntry::Quarantined("invalid_settled_record"),
                        );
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
            entries_map.insert(
                key,
                snapshot_view::KeyEntry::Quarantined("uncommitted_staging"),
            );
        }
        for key in &self.quarantined_on_open {
            entries_map.insert(
                key.clone(),
                snapshot_view::KeyEntry::Quarantined("reopen_retired_residual_invalid"),
            );
        }
        Ok(snapshot_view::ReceiptStoreFrame::new_healthy(
            self.identity.clone(),
            entries_map,
        ))
    }

    fn write_atomic(&self, temporary: &Path, destination: &Path, bytes: &[u8]) -> io::Result<()> {
        self.fs.write_staging_file(temporary, bytes)?;
        self.fs.rename(temporary, destination)?;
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
        self.fs.sync_dir(&self.root, &self.directory)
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

    /// Key resolution returned ONLY after `WriterState::resolve_key_with_prologue` has proved
    /// `identity_healthy == true` (SUP-HOST-RECEIPT-R3-FIX1-1215 F1): no `IdentityUncertain`
    /// variant exists, so per-command `IdentityUncertain` branches are impossible by type.
    pub(super) enum HealthyResolvedKey<'a> {
        InvalidKey,
        InProgress,
        Quarantined(&'static str),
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
        /// THE ONE place in the codebase that sets `identity_healthy = true` (G1).
        fn mark_identity_healthy(&mut self) {
            self.identity_healthy = true;
        }

        pub(super) fn new_healthy(
            identity: StoreIdentity,
            entries: BTreeMap<String, KeyEntry>,
        ) -> Self {
            let mut frame = Self {
                published_version: 0,
                identity_healthy: false,
                writer_faulted: false,
                identity,
                entries,
                in_progress: BTreeSet::new(),
            };
            frame.mark_identity_healthy();
            frame
        }

        pub(super) fn published_version(&self) -> u64 {
            self.published_version
        }

        #[allow(dead_code)]
        pub(super) fn has_in_progress(&self) -> bool {
            !self.in_progress.is_empty()
        }

        #[allow(dead_code)]
        pub(super) fn is_empty_test_fixture(&self) -> bool {
            cfg!(test)
                && self.entries.is_empty()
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

        pub(super) fn is_identity_healthy(&self) -> bool {
            self.identity_healthy && !self.writer_faulted
        }

        pub(super) fn resolve_key_healthy(
            &self,
            key: &str,
            _prologue: &HealthyIdentityProof,
        ) -> HealthyResolvedKey<'_> {
            match self.resolve_key(key) {
                ResolvedKey::IdentityUncertain => {
                    unreachable!("shared writer prologue guarantees identity_healthy == true")
                }
                ResolvedKey::InvalidKey => HealthyResolvedKey::InvalidKey,
                ResolvedKey::InProgress => HealthyResolvedKey::InProgress,
                ResolvedKey::Quarantined(r) => HealthyResolvedKey::Quarantined(r),
                ResolvedKey::Retired => HealthyResolvedKey::Retired,
                ResolvedKey::Committed(rec) => HealthyResolvedKey::Committed(rec),
                ResolvedKey::Absent(proof) => HealthyResolvedKey::Absent(proof),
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

        pub(super) fn identity_only(identity: StoreIdentity, _verified: &VerifiedIdentity) -> Self {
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

        /// Guard for a healthy identity recheck or generation-only `RecordReadiness` when
        /// `identity_healthy` is already `true` (avoids flickering `identity_healthy = false` for
        /// concurrent readers; flips `false` immediately on `Err`, and `WriterExitGuard::drop`
        /// publishes stopped before `.lock` release on unwind).
        pub(super) fn begin_identity_recheck(
            root: &'a ArcSwap<ReceiptStoreFrame>,
            frame: &'a mut ReceiptStoreFrame,
        ) -> Self {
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
            let _had_key = if let Some(key) = self.affected_key.take() {
                self.frame.in_progress.remove(&key);
                true
            } else {
                false
            };
            if let (Some(key), Some(entry)) = (proof.key, proof.entry) {
                self.frame.entries.insert(key, entry);
            }
            if let Some(identity) = proof.identity {
                self.frame.entries.retain(|k, entry| {
                    !matches!(entry, KeyEntry::Retired)
                        || identity.retired_in_current_epoch.contains(k)
                });
                self.frame.identity = identity;
            }
            self.frame.mark_identity_healthy();
            self.frame.published_version = self.frame.published_version.saturating_add(1);
            let next = Arc::new(self.frame.clone());
            #[cfg(test)]
            if _had_key {
                super::super::test_points::hit_writer_before_index_publish_blocking();
            }
            let old = self.root.swap(next);
            drop(old);
            #[cfg(test)]
            if _had_key {
                super::super::test_points::hit_writer_index_before_driver_copy_blocking();
            }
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
                self.frame
                    .entries
                    .insert(key, KeyEntry::Quarantined(reason));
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

    /// Proof minted ONLY by the shared writer-loop identity prologue confirming
    /// `writer.frame.is_identity_healthy() == true` before any command body executes (G1).
    pub(super) struct HealthyIdentityProof {
        _private: (),
    }

    impl HealthyIdentityProof {
        pub(super) fn from_healthy_frame(frame: &ReceiptStoreFrame) -> Option<Self> {
            frame.is_identity_healthy().then_some(Self { _private: () })
        }
    }

    /// Publishes a permanently stopped frame on ANY exit of the receipt writer thread (normal
    /// channel close, test early return, or panic unwind; Clean Room 3 Rule 6 / F2).
    pub(super) fn publish_writer_stopped(root: &ArcSwap<ReceiptStoreFrame>) {
        let mut stopped = (**root.load()).clone();
        stopped.writer_faulted = true;
        stopped.identity_healthy = false;
        stopped.published_version = stopped.published_version.saturating_add(1);
        let old = root.swap(Arc::new(stopped));
        drop(old);
    }
}

use snapshot_view::{
    HealthyIdentityProof, HealthyResolvedKey, ReceiptStoreFrame, ResolvedKey, WriterMutationGuard,
};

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
            ResolvedKey::Committed(record) if record.outcome.is_none() => {
                ("admitted", Some(record.clone()))
            }
            ResolvedKey::Committed(record) => match decode_settled_record(record) {
                Ok(_) => ("settled", Some(record.clone())),
                Err(_) => ("unknown", None),
            },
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
        if !record_matches_key(record, key, expected_origin_epoch) {
            return None;
        }
        SettledRecordIdentity::from_record(record.clone())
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
        #[cfg(test)]
        if frame.is_empty_test_fixture() {
            return DurableRequestStatus::Free;
        }
        match frame.resolve_key(request_id) {
            ResolvedKey::InvalidKey => {
                // Production fails closed on invalid keys (Clean Room 3 Rule 6); synthetic unit
                // test IDs are non-64-hex and checked only under #[cfg(test)].
                #[cfg(test)]
                {
                    DurableRequestStatus::Free
                }
                #[cfg(not(test))]
                {
                    DurableRequestStatus::PendingOrUncertain
                }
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
        #[cfg(test)]
        if frame.is_empty_test_fixture() {
            return true;
        }
        match frame.resolve_key(request_id) {
            ResolvedKey::Retired | ResolvedKey::Absent(_) => true,
            ResolvedKey::InvalidKey => {
                #[cfg(test)]
                {
                    true
                }
                #[cfg(not(test))]
                {
                    false
                }
            }
            _ => false,
        }
    }

    /// Readback used by workers (triggers test reconnect gate when Stop receipt is missing).
    pub fn readback(&self, key: &ReceiptKey) -> Result<ReadbackEvidence, String> {
        self.readback_typed(key).map_err(|err| err.to_string())
    }

    /// Closed typed readback used by `GuardedMutation` (Clean Room 3 Rule 4).
    pub(super) fn readback_typed(
        &self,
        key: &ReceiptKey,
    ) -> Result<ReadbackEvidence, ReadbackError> {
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
    fn readback_inner(&self, key: &ReceiptKey) -> Result<ReadbackEvidence, ReadbackError> {
        let request_id = receipt_key_request_id(key);
        let frame = self.root.load();
        let record = match frame.resolve_key(request_id) {
            ResolvedKey::InvalidKey => return Err(ReadbackError::InvalidKey),
            ResolvedKey::InProgress => return Err(ReadbackError::InProgress),
            ResolvedKey::Quarantined(reason) => return Err(ReadbackError::Quarantined(reason)),
            ResolvedKey::IdentityUncertain => return Err(ReadbackError::IdentityUncertain),
            ResolvedKey::Retired => return Err(ReadbackError::Retired),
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
                    return Err(ReadbackError::KeyMismatch(
                        "create receipt readback key mismatch",
                    ));
                }
                if record.outcome.is_none() {
                    Ok(ReadbackEvidence::PendingAdmitted)
                } else {
                    decode_settled_record(record)
                        .map(ReadbackEvidence::Settled)
                        .map_err(ReadbackError::InvalidOutcome)
                }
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
                    return Err(ReadbackError::KeyMismatch(
                        "stop receipt readback key mismatch",
                    ));
                }
                if record.outcome.is_none() {
                    Ok(ReadbackEvidence::PendingAdmitted)
                } else {
                    decode_settled_record(record)
                        .map(ReadbackEvidence::Settled)
                        .map_err(ReadbackError::InvalidOutcome)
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
    ) -> Result<Option<StorageEvidence>, String> {
        self.settled_unmaterialized_create_evidence_typed(
            request_id,
            origin_physical_epoch,
            lease_id,
            sandbox_id,
            incarnation_id,
            storage_ref,
            attachment_generation,
        )
        .map_err(|err| err.to_string())
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn settled_unmaterialized_create_evidence_typed(
        &self,
        request_id: &str,
        origin_physical_epoch: &str,
        lease_id: &str,
        sandbox_id: &str,
        incarnation_id: &str,
        storage_ref: &str,
        attachment_generation: u64,
    ) -> Result<Option<StorageEvidence>, ReadbackError> {
        let frame = self.root.load();
        match frame.resolve_key(request_id) {
            ResolvedKey::InvalidKey => Err(ReadbackError::InvalidKey),
            ResolvedKey::InProgress => Err(ReadbackError::InProgress),
            ResolvedKey::Quarantined(reason) => Err(ReadbackError::Quarantined(reason)),
            ResolvedKey::IdentityUncertain => Err(ReadbackError::IdentityUncertain),
            ResolvedKey::Absent(_) | ResolvedKey::Retired => Ok(None),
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
                    }) => Ok(Some(ev)),
                    _ => Ok(None),
                }
            }
            ResolvedKey::Committed(_) => Ok(None),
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
        ctx: Option<super::exec_ctx::ExecCtx>,
        key: ReceiptKey,
        state: Option<Arc<AtomicU8>>,
        #[cfg(test)]
        test_seed: bool,
        reply: WriterReply<AdmitReply>,
    },
    /// Unified settlement command for `SettlementPermit`, `RecoveryPermit`, and test seeds (Rule 5).
    WriteSettled {
        permit: SettlePermit,
        settlement: GuardedReceiptSettlement,
        reply: WriterReply<SettleReply>,
    },
    /// Re-verifies the disk record under guard and mints a proof-gated `RecoveryPermit` (Rule 3).
    AcquireRecoveryPermit {
        ctx: super::exec_ctx::ExecCtx,
        key: ReceiptKey,
        reply: WriterReply<RecoveryReply>,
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
/// `ArcSwap<ReceiptStoreFrame>` root (R2-2 Part A / U8 / U9 / Clean Room 3).
#[derive(Clone)]
pub struct SharedReceiptStore {
    index: ReceiptIndexSnapshot,
    writer_tx: tokio::sync::mpsc::UnboundedSender<ReceiptWriterCmd>,
}

#[allow(dead_code)]
impl SharedReceiptStore {
    /// Opens the initial shared index root and dedicated writer thread.
    /// Refuses start (`Err`) if directory enumeration, shared identity read, or writer thread
    /// spawn fails (Clean Room 3 Rule 6).
    pub fn try_new(store: ReceiptStore) -> Result<Self, String> {
        let initial = store.build_initial_frame()?;
        Self::spawn_writer(store, initial)
    }

    fn spawn_writer(
        mut store: ReceiptStore,
        writer_frame: ReceiptStoreFrame,
    ) -> Result<Self, String> {
        #[cfg(test)]
        let reconnect_gate = store.reconnect_gate.clone();
        let store_lock = store.take_lock()?;
        let root = Arc::new(ArcSwap::from_pointee(writer_frame.clone()));
        let writer_root = Arc::clone(&root);
        let (writer_tx, mut writer_rx) = tokio::sync::mpsc::unbounded_channel::<ReceiptWriterCmd>();
        let writer_tx_weak = writer_tx.downgrade();
        super::exec_ctx::spawn_epoch_thread("nanohost-receipt-writer", move || {
            /// Sole owner of the receipt store `.lock` handle for the lifetime of the writer
            /// thread (Clean Room 3 Rule 6 / G2). On EVERY exit (normal channel close, test early
            /// return, or panic unwind), `Drop` publishes the stopped frame FIRST and releases the
            /// `.lock` handle AFTER so no successor can open before old readers see stopped.
            struct WriterExitGuard {
                root: Arc<ArcSwap<ReceiptStoreFrame>>,
                lock: Option<File>,
            }

            impl Drop for WriterExitGuard {
                fn drop(&mut self) {
                    #[cfg(test)]
                    super::test_points::hit_writer_before_stopped_publish_blocking();
                    snapshot_view::publish_writer_stopped(&self.root);
                    #[cfg(test)]
                    super::test_points::hit_writer_after_stopped_publish_blocking();
                    drop(self.lock.take());
                }
            }

            let _writer_exit_guard = WriterExitGuard {
                root: Arc::clone(&writer_root),
                lock: Some(store_lock),
            };

            enum SettlePlan {
                AlreadySettled,
                Ready {
                    expected_pending: Box<ReceiptRecord>,
                    expected_settled: Box<ReceiptRecord>,
                },
                Refused(String),
            }

            fn plan_settle_in_memory(
                mem: &ReceiptRecord,
                key: &ReceiptKey,
                settlement: GuardedReceiptSettlement,
                current_epoch: &str,
            ) -> SettlePlan {
                match (key, settlement) {
                    (
                        ReceiptKey::Create { .. },
                        GuardedReceiptSettlement::CreateCreated { outcome_digest },
                    ) => {
                        let outcome = CreateOutcome::Created { outcome_digest };
                        if !outcome.is_valid() {
                            return SettlePlan::Refused(
                                "create receipt outcome digest invalid".to_owned(),
                            );
                        }
                        if !record_matches_key(mem, key, current_epoch) || mem.outcome.is_some() {
                            return SettlePlan::Refused(
                                "create receipt settlement key or state mismatch".to_owned(),
                            );
                        }
                        let mut settled = mem.clone();
                        settled.outcome = Some(outcome);
                        SettlePlan::Ready {
                            expected_pending: Box::new(mem.clone()),
                            expected_settled: Box::new(settled),
                        }
                    }
                    (
                        ReceiptKey::Create { .. },
                        GuardedReceiptSettlement::CreatePreDispatchFailed {
                            storage_evidence,
                            outcome_digest,
                        },
                    ) => {
                        let outcome = CreateOutcome::EffectFailed {
                            storage_evidence,
                            outcome_digest,
                        };
                        if !outcome.is_valid() {
                            return SettlePlan::Refused(
                                "create receipt outcome digest invalid".to_owned(),
                            );
                        }
                        if !record_matches_key(mem, key, current_epoch) || mem.outcome.is_some() {
                            return SettlePlan::Refused(
                                "create receipt settlement key or state mismatch".to_owned(),
                            );
                        }
                        let mut settled = mem.clone();
                        settled.outcome = Some(outcome);
                        SettlePlan::Ready {
                            expected_pending: Box::new(mem.clone()),
                            expected_settled: Box::new(settled),
                        }
                    }
                    (
                        ReceiptKey::Stop { .. },
                        GuardedReceiptSettlement::StopDeleted {
                            storage_ref,
                            scope_digest,
                            attachment_generation,
                            outcome_digest,
                        },
                    ) => {
                        if !valid_id(&storage_ref)
                            || !(1..=9_007_199_254_740_991).contains(&attachment_generation)
                        {
                            return SettlePlan::Refused(
                                "stop receipt settlement input invalid".to_owned(),
                            );
                        }
                        let outcome = CreateOutcome::Created { outcome_digest };
                        if !outcome.is_valid() {
                            return SettlePlan::Refused(
                                "stop receipt outcome digest invalid".to_owned(),
                            );
                        }
                        if !record_matches_key(mem, key, current_epoch) {
                            return SettlePlan::Refused(
                                "stop receipt settlement key mismatch".to_owned(),
                            );
                        }
                        if let Some(existing) = &mem.outcome {
                            let existing_scope = mem
                                .extensions
                                .get("scopeDigest")
                                .and_then(Value::as_str)
                                .unwrap_or_default();
                            if existing == &outcome
                                && mem.storage_ref == storage_ref
                                && mem.attachment_generation == attachment_generation
                                && existing_scope == scope_digest
                            {
                                return SettlePlan::AlreadySettled;
                            }
                            return SettlePlan::Refused(
                                "stop receipt already settled with different evidence".to_owned(),
                            );
                        }
                        let mut settled = mem.clone();
                        if settled
                            .extensions
                            .remove(STOP_STORAGE_PENDING_EXT)
                            .is_some()
                        {
                            settled.storage_ref = storage_ref;
                            settled.attachment_generation = attachment_generation;
                            settled
                                .extensions
                                .insert("scopeDigest".to_owned(), Value::String(scope_digest));
                        } else {
                            let existing_scope = settled
                                .extensions
                                .get("scopeDigest")
                                .and_then(Value::as_str)
                                .unwrap_or_default();
                            if settled.storage_ref != storage_ref
                                || settled.attachment_generation != attachment_generation
                                || existing_scope != scope_digest
                            {
                                return SettlePlan::Refused(
                                    "stop receipt storage tuple mismatch".to_owned(),
                                );
                            }
                        }
                        settled.outcome = Some(outcome);
                        SettlePlan::Ready {
                            expected_pending: Box::new(mem.clone()),
                            expected_settled: Box::new(settled),
                        }
                    }
                    _ => SettlePlan::Refused(
                        "receipt settlement kind does not match receipt key".to_owned(),
                    ),
                }
            }

            struct WriterState {
                store: ReceiptStore,
                root: Arc<ArcSwap<ReceiptStoreFrame>>,
                frame: ReceiptStoreFrame,
            }

            impl WriterState {
                /// THE ONE shared identity prologue executed before `match cmd` for EVERY command
                /// that touches the store (`WriteAdmitted`, `WriteSettled`, `AcquireRecoveryPermit`,
                /// `RecordReadiness`, `Retire`, `CheckIdentity`; G1).
                ///
                /// When `identity_healthy` is `false` OR `force_disk_check` is `true`
                /// (`CheckIdentity` / same-generation `RecordReadiness`), proves `.store-identity.json`
                /// under `WriterMutationGuard`: `Ok` restores health via the single
                /// `guard.publish_proved` path; `Err` publishes `identity_healthy = false`.
                fn run_identity_prologue(
                    &mut self,
                    force_disk_check: bool,
                ) -> io::Result<HealthyIdentityProof> {
                    if !force_disk_check
                        && let Some(proof) = HealthyIdentityProof::from_healthy_frame(&self.frame)
                    {
                        return Ok(proof);
                    }
                    let mut guard = if self.frame.is_identity_healthy() {
                        WriterMutationGuard::begin_identity_recheck(&self.root, &mut self.frame)
                    } else {
                        WriterMutationGuard::begin_identity(&self.root, &mut self.frame)
                    };
                    let res = guard.verify_identity(&self.store).and_then(|verified| {
                        self.store
                            .verify_synced_identity(&verified)
                            .map_err(io::Error::other)
                    });
                    match res {
                        Ok(proof) => {
                            guard.publish_proved(proof);
                            HealthyIdentityProof::from_healthy_frame(&self.frame)
                                .ok_or_else(|| io::Error::other("receipt store identity uncertain"))
                        }
                        Err(err) => {
                            guard.publish_identity_fault(self.store.identity.clone());
                            Err(err)
                        }
                    }
                }
            }

            fn reply_prologue_error(cmd: ReceiptWriterCmd, err: io::Error) {
                match cmd {
                    ReceiptWriterCmd::WriteAdmitted { reply, .. } => {
                        reply.send(AdmitReply::Uncertain(
                            "receipt store identity uncertain".to_owned(),
                        ));
                    }
                    ReceiptWriterCmd::WriteSettled { reply, .. } => {
                        reply.send(SettleReply::Uncertain(
                            "receipt store identity uncertain".to_owned(),
                        ));
                    }
                    ReceiptWriterCmd::AcquireRecoveryPermit { reply, .. } => {
                        reply.send(RecoveryReply::Uncertain(
                            "receipt store identity uncertain".to_owned(),
                        ));
                    }
                    ReceiptWriterCmd::RecordReadiness { reply, .. } => {
                        reply.send(Err(err));
                    }
                    ReceiptWriterCmd::Retire { reply, .. } => {
                        reply.send(Err(io::Error::other("receipt store identity uncertain")));
                    }
                    ReceiptWriterCmd::CheckIdentity { reply } => {
                        reply.send(Err(err));
                    }
                    ReceiptWriterCmd::ReleaseOwner { .. } => {}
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
                // Only `ReleaseOwner` does not touch the store (pure in-memory live_owners cleanup).
                if let ReceiptWriterCmd::ReleaseOwner { req_id, owner_id } = cmd {
                    if live_owners.get(&req_id) == Some(&owner_id) {
                        live_owners.remove(&req_id);
                    }
                    continue;
                }
                // Pre-command cancellation/pause check before touching the store (zero disk I/O).
                match &cmd {
                    ReceiptWriterCmd::WriteAdmitted {
                        ctx,
                        state,
                        #[cfg(test)]
                        test_seed,
                        ..
                    } => {
                        if let Some(state) = state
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
                        if !*test_seed {
                            super::test_points::hit_writer_before_admission_blocking();
                        }
                        if let Some(ctx) = ctx
                            && let Err(reason) = ctx.check()
                        {
                            if let ReceiptWriterCmd::WriteAdmitted { reply, .. } = cmd {
                                reply.send(AdmitReply::Aborted(reason));
                            }
                            continue;
                        }
                    }
                    ReceiptWriterCmd::AcquireRecoveryPermit { ctx, .. } => {
                        #[cfg(test)]
                        super::test_points::hit_writer_before_admission_blocking();
                        if let Err(reason) = ctx.check() {
                            if let ReceiptWriterCmd::AcquireRecoveryPermit { reply, .. } = cmd {
                                reply.send(RecoveryReply::Aborted(reason));
                            }
                            continue;
                        }
                    }
                    _ => {}
                }
                // G1: ONE shared identity prologue before the command match for EVERY store command.
                let force_disk_check = matches!(cmd, ReceiptWriterCmd::CheckIdentity { .. })
                    || matches!(
                        cmd,
                        ReceiptWriterCmd::RecordReadiness { generation, .. }
                            if generation <= writer.store.identity.last_readiness_generation
                    );
                let healthy_prologue = match writer.run_identity_prologue(force_disk_check) {
                    Ok(proof) => proof,
                    Err(err) => {
                        reply_prologue_error(cmd, err);
                        continue;
                    }
                };
                match cmd {
                    ReceiptWriterCmd::WriteAdmitted {
                        key,
                        #[cfg(test)]
                        test_seed,
                        reply,
                        ..
                    } => {
                        // Rule 1: Pure-memory pre-check (zero disk calls).
                        let req_id = receipt_key_request_id(&key).to_owned();
                        let Ok(expected_record) = writer.store.build_admitted_record(&key) else {
                            reply.send(AdmitReply::RefusedPreDisk(AdmitRefusal::InvalidKey));
                            continue;
                        };
                        let current_epoch = writer.frame.current_physical_epoch().to_owned();
                        match writer.frame.resolve_key_healthy(&req_id, &healthy_prologue) {
                            HealthyResolvedKey::InvalidKey => {
                                reply.send(AdmitReply::RefusedPreDisk(AdmitRefusal::InvalidKey));
                                continue;
                            }
                            HealthyResolvedKey::Retired => {
                                reply.send(AdmitReply::RefusedPreDisk(AdmitRefusal::Retired));
                                continue;
                            }
                            HealthyResolvedKey::Quarantined(reason) => {
                                reply.send(AdmitReply::Uncertain(format!(
                                    "receipt key quarantined: {reason}"
                                )));
                                continue;
                            }
                            HealthyResolvedKey::InProgress => {
                                reply.send(AdmitReply::Uncertain(
                                    "receipt key write in progress".to_owned(),
                                ));
                                continue;
                            }
                            HealthyResolvedKey::Committed(existing) => {
                                match ReceiptStore::match_committed_admission(
                                    existing,
                                    &key,
                                    &current_epoch,
                                ) {
                                    Ok(GuardedReceiptAdmission::PendingInFlight) => {
                                        reply.send(AdmitReply::PendingInFlight);
                                    }
                                    Ok(GuardedReceiptAdmission::Replay(evidence)) => {
                                        reply.send(AdmitReply::Replay(evidence));
                                    }
                                    Ok(GuardedReceiptAdmission::First(_)) | Err(_) => {
                                        reply.send(AdmitReply::RefusedPreDisk(
                                            AdmitRefusal::KeyMismatch,
                                        ));
                                    }
                                }
                                continue;
                            }
                            HealthyResolvedKey::Absent(_) => {}
                        }
                        // Rule 1: Arm write guard BEFORE the first disk call; quarantine is the
                        // ONLY error exit from here on.
                        let mut guard = WriterMutationGuard::begin_key(
                            &writer.root,
                            &mut writer.frame,
                            req_id.clone(),
                        );
                        if guard.verify_identity(&writer.store).is_err() {
                            guard.publish_quarantined("receipt_admit_identity_failed", None, false);
                            reply.send(AdmitReply::Uncertain(
                                "receipt store identity invalid".to_owned(),
                            ));
                            continue;
                        }
                        if writer
                            .store
                            .identity
                            .retired_in_current_epoch
                            .contains(&req_id)
                            || !matches!(
                                writer
                                    .store
                                    .fs
                                    .is_missing(&writer.store.staging_path(&req_id)),
                                Ok(true)
                            )
                            || !matches!(
                                writer
                                    .store
                                    .fs
                                    .is_missing(&writer.store.record_path(&req_id)),
                                Ok(true)
                            )
                        {
                            guard.publish_quarantined("receipt_admit_precheck_failed", None, true);
                            reply.send(AdmitReply::Uncertain(
                                "receipt admission disk precheck failed".to_owned(),
                            ));
                            continue;
                        }
                        if let Err(err) = writer.store.write_record(&expected_record) {
                            guard.publish_quarantined("receipt_admit_write_failed", None, true);
                            reply.send(AdmitReply::Uncertain(format!(
                                "receipt admission write failed: {err}"
                            )));
                            continue;
                        }
                        let Ok(post_id) = guard.verify_identity(&writer.store) else {
                            guard.publish_quarantined(
                                "receipt_admit_post_identity_failed",
                                None,
                                false,
                            );
                            reply.send(AdmitReply::Uncertain(
                                "receipt store identity invalid after admit".to_owned(),
                            ));
                            continue;
                        };
                        let proof = match writer.store.verify_exact_record(
                            &req_id,
                            &expected_record,
                            &post_id,
                        ) {
                            Ok(proof) => proof,
                            Err(reason) => {
                                guard.publish_quarantined(reason, None, true);
                                reply.send(AdmitReply::Uncertain(format!(
                                    "receipt admission verify failed: {reason}"
                                )));
                                continue;
                            }
                        };
                        #[cfg(test)]
                        if !test_seed {
                            super::test_points::hit_writer_after_disk_commit_blocking();
                        }
                        #[cfg(test)]
                        if !test_seed && super::test_points::consume_stop_writer_after_admit_once()
                        {
                            drop(guard);
                            return;
                        }
                        guard.publish_proved(proof);
                        let mut permit = SettlementPermit::new(key);
                        #[cfg(test)]
                        let attach_owner = !test_seed;
                        #[cfg(not(test))]
                        let attach_owner = true;
                        if attach_owner {
                            let owner_id = next_owner_id;
                            next_owner_id = next_owner_id.saturating_add(1);
                            live_owners.insert(req_id.clone(), owner_id);
                            permit.attach_owner(OwnerReleaseGuard::new(
                                req_id,
                                owner_id,
                                writer_tx_weak.clone(),
                            ));
                        }
                        reply.send(AdmitReply::First(permit));
                    }
                    ReceiptWriterCmd::WriteSettled {
                        permit,
                        settlement,
                        reply,
                    } => {
                        // Rule 5: Strict permit ownership verification with zero fall-through.
                        let (key, req_id) = match permit {
                            SettlePermit::Settlement(mut p) => {
                                let key = p.key().clone();
                                let req_id = receipt_key_request_id(&key).to_owned();
                                let Some(owner_id) = p.take_owner_id() else {
                                    reply.send(SettleReply::InvalidPermit);
                                    continue;
                                };
                                if live_owners.get(&req_id) != Some(&owner_id) {
                                    reply.send(SettleReply::InvalidPermit);
                                    continue;
                                }
                                live_owners.remove(&req_id);
                                (key, req_id)
                            }
                            SettlePermit::Recovery(mut p) => {
                                let key = p.key().clone();
                                let req_id = receipt_key_request_id(&key).to_owned();
                                let Some(owner_id) = p.take_owner_id() else {
                                    reply.send(SettleReply::InvalidPermit);
                                    continue;
                                };
                                if live_owners.get(&req_id) != Some(&owner_id) {
                                    reply.send(SettleReply::InvalidPermit);
                                    continue;
                                }
                                live_owners.remove(&req_id);
                                (key, req_id)
                            }
                            #[cfg(test)]
                            SettlePermit::TestSeed(key) => {
                                let req_id = receipt_key_request_id(&key).to_owned();
                                if live_owners.contains_key(&req_id) {
                                    reply.send(SettleReply::InvalidPermit);
                                    continue;
                                }
                                (key, req_id)
                            }
                        };
                        // Rule 1: Pure-memory pre-check (zero disk calls).
                        let current_epoch = writer.frame.current_physical_epoch().to_owned();
                        let (expected_pending, expected_settled) = match writer
                            .frame
                            .resolve_key_healthy(&req_id, &healthy_prologue)
                        {
                            HealthyResolvedKey::Quarantined(reason) => {
                                reply.send(SettleReply::Uncertain(format!(
                                    "receipt key quarantined: {reason}"
                                )));
                                continue;
                            }
                            HealthyResolvedKey::InProgress => {
                                reply.send(SettleReply::Uncertain(
                                    "receipt key write in progress".to_owned(),
                                ));
                                continue;
                            }
                            HealthyResolvedKey::InvalidKey => {
                                reply.send(SettleReply::Refused(
                                    "receipt settlement key invalid".to_owned(),
                                ));
                                continue;
                            }
                            HealthyResolvedKey::Retired => {
                                reply.send(SettleReply::Refused(
                                    "receipt key already retired".to_owned(),
                                ));
                                continue;
                            }
                            HealthyResolvedKey::Absent(_) => {
                                reply.send(SettleReply::Refused(
                                    "receipt absent before settlement".to_owned(),
                                ));
                                continue;
                            }
                            HealthyResolvedKey::Committed(mem) => {
                                match plan_settle_in_memory(mem, &key, settlement, &current_epoch) {
                                    SettlePlan::AlreadySettled => {
                                        reply.send(SettleReply::Settled);
                                        continue;
                                    }
                                    SettlePlan::Refused(msg) => {
                                        reply.send(SettleReply::Refused(msg));
                                        continue;
                                    }
                                    SettlePlan::Ready {
                                        expected_pending,
                                        expected_settled,
                                    } => (*expected_pending, *expected_settled),
                                }
                            }
                        };
                        // Rule 1 & 2: Guard before first disk call; exact-record verify before and after write.
                        let mut guard = WriterMutationGuard::begin_key(
                            &writer.root,
                            &mut writer.frame,
                            req_id.clone(),
                        );
                        let Ok(pre_id) = guard.verify_identity(&writer.store) else {
                            guard.publish_quarantined(
                                "receipt_settle_identity_failed",
                                None,
                                false,
                            );
                            reply.send(SettleReply::Uncertain(
                                "receipt store identity invalid".to_owned(),
                            ));
                            continue;
                        };
                        if let Err(reason) =
                            writer
                                .store
                                .verify_exact_record(&req_id, &expected_pending, &pre_id)
                        {
                            guard.publish_quarantined(reason, None, true);
                            reply.send(SettleReply::Uncertain(format!(
                                "receipt settlement precheck failed: {reason}"
                            )));
                            continue;
                        }
                        if let Err(err) = writer.store.write_record(&expected_settled) {
                            guard.publish_quarantined("receipt_settle_write_failed", None, true);
                            reply.send(SettleReply::Uncertain(format!(
                                "receipt settlement write failed: {err}"
                            )));
                            continue;
                        }
                        let Ok(post_id) = guard.verify_identity(&writer.store) else {
                            guard.publish_quarantined(
                                "receipt_settle_post_identity_failed",
                                None,
                                false,
                            );
                            reply.send(SettleReply::Uncertain(
                                "receipt store identity invalid after settle".to_owned(),
                            ));
                            continue;
                        };
                        let proof = match writer.store.verify_exact_record(
                            &req_id,
                            &expected_settled,
                            &post_id,
                        ) {
                            Ok(proof) => proof,
                            Err(reason) => {
                                guard.publish_quarantined(reason, None, true);
                                reply.send(SettleReply::Uncertain(format!(
                                    "receipt settlement verify failed: {reason}"
                                )));
                                continue;
                            }
                        };
                        guard.publish_proved(proof);
                        reply.send(SettleReply::Settled);
                    }
                    ReceiptWriterCmd::AcquireRecoveryPermit { key, reply, .. } => {
                        // Rule 1: Pure-memory pre-check (zero disk calls).
                        let req_id = receipt_key_request_id(&key).to_owned();
                        if !crate::contract::Contract::hex_id(&req_id) {
                            reply.send(RecoveryReply::Refused(RecoveryRefusal::InvalidKey));
                            continue;
                        }
                        if live_owners.contains_key(&req_id) {
                            reply.send(RecoveryReply::Refused(RecoveryRefusal::LiveOwnerActive));
                            continue;
                        }
                        // F1 (Rule 3): Shared identity prologue already unmasked the committed
                        // frame entry; Recovery permit is ONLY possible from
                        // `HealthyResolvedKey::Committed(mem)` with `outcome.is_none()`.
                        let current_epoch = writer.frame.current_physical_epoch().to_owned();
                        let expected_mem: ReceiptRecord =
                            match writer.frame.resolve_key_healthy(&req_id, &healthy_prologue) {
                                HealthyResolvedKey::InvalidKey => {
                                    reply.send(RecoveryReply::Refused(RecoveryRefusal::InvalidKey));
                                    continue;
                                }
                                HealthyResolvedKey::InProgress => {
                                    reply.send(RecoveryReply::Uncertain(
                                        "receipt key write in progress".to_owned(),
                                    ));
                                    continue;
                                }
                                HealthyResolvedKey::Quarantined(reason) => {
                                    reply.send(RecoveryReply::Uncertain(format!(
                                        "receipt key quarantined: {reason}"
                                    )));
                                    continue;
                                }
                                HealthyResolvedKey::Retired => {
                                    reply.send(RecoveryReply::Refused(RecoveryRefusal::Retired));
                                    continue;
                                }
                                HealthyResolvedKey::Absent(_) => {
                                    reply.send(RecoveryReply::Absent);
                                    continue;
                                }
                                HealthyResolvedKey::Committed(mem) => {
                                    if !record_matches_key(mem, &key, &current_epoch) {
                                        reply.send(RecoveryReply::Refused(
                                            RecoveryRefusal::KeyMismatch,
                                        ));
                                        continue;
                                    }
                                    if mem.outcome.is_some() {
                                        match decode_settled_record(mem) {
                                            Ok(ev) => reply.send(RecoveryReply::AlreadySettled(ev)),
                                            Err(err) => {
                                                reply.send(RecoveryReply::Uncertain(err.to_owned()))
                                            }
                                        }
                                        continue;
                                    }
                                    mem.clone()
                                }
                            };
                        // Rule 1, 2 & 3: Arm write guard BEFORE the first disk call; verify two
                        // identical disk reads equal to `expected_mem`; mint `RecoveryPermit`
                        // strictly from `SyncedPendingProof`.
                        let mut guard = WriterMutationGuard::begin_key(
                            &writer.root,
                            &mut writer.frame,
                            req_id.clone(),
                        );
                        if guard.verify_identity(&writer.store).is_err() {
                            guard.publish_quarantined("recovery_identity_failed", None, false);
                            reply.send(RecoveryReply::Uncertain(
                                "receipt store identity invalid".to_owned(),
                            ));
                            continue;
                        }
                        if writer
                            .store
                            .fs
                            .sync_dir(&writer.store.root, &writer.store.directory)
                            .is_err()
                        {
                            guard.publish_quarantined("recovery_dir_sync_failed", None, true);
                            reply.send(RecoveryReply::Uncertain(
                                "receipt directory sync failed".to_owned(),
                            ));
                            continue;
                        }
                        if !matches!(
                            writer
                                .store
                                .fs
                                .is_missing(&writer.store.staging_path(&req_id)),
                            Ok(true)
                        ) {
                            guard.publish_quarantined("uncommitted_staging", None, true);
                            reply.send(RecoveryReply::Uncertain(
                                "receipt has uncommitted staging file".to_owned(),
                            ));
                            continue;
                        }
                        if writer
                            .store
                            .identity
                            .retired_in_current_epoch
                            .contains(&req_id)
                        {
                            guard.publish_quarantined("recovery_retired_contradiction", None, true);
                            reply.send(RecoveryReply::Uncertain(
                                "committed pending receipt retired on disk".to_owned(),
                            ));
                            continue;
                        }
                        let r1 = match writer.store.read_record(&req_id) {
                            Ok(record) => record,
                            Err(err) => {
                                guard.publish_quarantined("recovery_read_failed", None, true);
                                reply.send(RecoveryReply::Uncertain(format!(
                                    "receipt recovery read failed: {err}"
                                )));
                                continue;
                            }
                        };
                        let Ok(post_id) = guard.verify_identity(&writer.store) else {
                            guard.publish_quarantined("recovery_post_identity_failed", None, false);
                            reply.send(RecoveryReply::Uncertain(
                                "receipt store identity invalid".to_owned(),
                            ));
                            continue;
                        };
                        let proof = match writer.store.verify_exact_record(&req_id, &r1, &post_id) {
                            Ok(proof) => proof,
                            Err(reason) => {
                                guard.publish_quarantined(reason, None, true);
                                reply.send(RecoveryReply::Uncertain(format!(
                                    "receipt recovery reread failed: {reason}"
                                )));
                                continue;
                            }
                        };
                        let pending_proof = match SyncedPendingProof::mint(
                            &r1,
                            &expected_mem,
                            &key,
                            &writer.store.identity.current_physical_epoch,
                            &proof,
                        ) {
                            Ok(p) => p,
                            Err(reason) => {
                                guard.publish_quarantined(reason, None, true);
                                reply.send(RecoveryReply::Uncertain(reason.to_owned()));
                                continue;
                            }
                        };
                        guard.publish_proved(proof);
                        let owner_id = next_owner_id;
                        next_owner_id = next_owner_id.saturating_add(1);
                        live_owners.insert(req_id.clone(), owner_id);
                        let permit = RecoveryPermit::mint_from_verified_pending(
                            key,
                            &expected_mem,
                            pending_proof,
                            OwnerReleaseGuard::new(req_id, owner_id, writer_tx_weak.clone()),
                        );
                        reply.send(RecoveryReply::Permit(permit));
                    }
                    ReceiptWriterCmd::RecordReadiness { generation, reply } => {
                        if generation <= writer.store.identity.last_readiness_generation {
                            // G1: shared prologue already verified identity on disk and restored
                            // `identity_healthy = true` via `publish_proved`.
                            reply.send(Ok(()));
                            continue;
                        }
                        let mut guard = WriterMutationGuard::begin_identity_recheck(
                            &writer.root,
                            &mut writer.frame,
                        );
                        let res = writer.store.record_readiness(generation).and_then(|()| {
                            let post_id = guard.verify_identity(&writer.store)?;
                            writer
                                .store
                                .verify_synced_identity(&post_id)
                                .map_err(io::Error::other)
                        });
                        match res {
                            Ok(proof) => {
                                guard.publish_proved(proof);
                                reply.send(Ok(()));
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
                        // Rule 1: Pure-memory pre-check (zero disk calls).
                        if !crate::contract::Contract::hex_id(&req_id) {
                            reply.send(Err(invalid()));
                            continue;
                        }
                        if live_owners.contains_key(&req_id) {
                            reply.send(Err(io::Error::other(
                                "receipt key still has an active live settlement owner",
                            )));
                            continue;
                        }
                        let expected_record = match writer
                            .frame
                            .resolve_key_healthy(&req_id, &healthy_prologue)
                        {
                            HealthyResolvedKey::Retired => {
                                reply.send(Ok(()));
                                continue;
                            }
                            HealthyResolvedKey::Quarantined(reason) => {
                                reply.send(Err(io::Error::other(format!(
                                    "receipt key quarantined: {reason}"
                                ))));
                                continue;
                            }
                            HealthyResolvedKey::InProgress => {
                                reply.send(Err(io::Error::other("receipt key write in progress")));
                                continue;
                            }
                            HealthyResolvedKey::InvalidKey | HealthyResolvedKey::Absent(_) => {
                                reply.send(Err(invalid()));
                                continue;
                            }
                            HealthyResolvedKey::Committed(mem) => {
                                let expected_record = expected.into_record();
                                if decode_settled_record(&expected_record).is_err()
                                    || !record_matches_key(
                                        &expected_record,
                                        &key,
                                        &expected_record.origin_physical_epoch,
                                    )
                                    || RecordIdentity::of(mem)
                                        != RecordIdentity::of(&expected_record)
                                {
                                    reply.send(Err(invalid()));
                                    continue;
                                }
                                expected_record
                            }
                        };
                        // Rule 1 & 2: Arm write guard BEFORE the first disk call; exact-record
                        // verification before unlink; quarantine is the sole error exit.
                        let mut guard = WriterMutationGuard::begin_key(
                            &writer.root,
                            &mut writer.frame,
                            req_id.clone(),
                        );
                        let Ok(pre_id) = guard.verify_identity(&writer.store) else {
                            guard.publish_quarantined(
                                "receipt_retire_identity_failed",
                                None,
                                false,
                            );
                            reply.send(Err(io::Error::other("receipt store identity invalid")));
                            continue;
                        };
                        if let Err(reason) =
                            writer
                                .store
                                .verify_exact_record(&req_id, &expected_record, &pre_id)
                        {
                            guard.publish_quarantined(reason, None, true);
                            reply.send(Err(invalid()));
                            continue;
                        }
                        if let Err((identity_write_failed, err)) =
                            writer.store.commit_retire_on_disk(&req_id)
                        {
                            let id_ok = !identity_write_failed
                                && guard.verify_identity(&writer.store).is_ok();
                            guard.publish_quarantined(
                                if identity_write_failed {
                                    "receipt_retire_identity_write_failed"
                                } else {
                                    "receipt_retire_sync_failed"
                                },
                                Some(writer.store.identity.clone()),
                                id_ok,
                            );
                            reply.send(Err(err));
                            continue;
                        }
                        let Ok(post_id) = guard.verify_identity(&writer.store) else {
                            guard.publish_quarantined(
                                "receipt_retire_post_identity_failed",
                                Some(writer.store.identity.clone()),
                                false,
                            );
                            reply.send(Err(io::Error::other(
                                "receipt store identity invalid after retire",
                            )));
                            continue;
                        };
                        match writer.store.verify_synced_retired(&req_id, &post_id) {
                            Ok(proof) => {
                                guard.publish_proved(proof);
                                reply.send(Ok(()));
                            }
                            Err(err) => {
                                guard.publish_quarantined(
                                    "receipt_retire_verify_failed",
                                    Some(writer.store.identity.clone()),
                                    true,
                                );
                                reply.send(Err(io::Error::other(err)));
                            }
                        }
                    }
                    ReceiptWriterCmd::CheckIdentity { reply } => {
                        // G1: shared prologue already verified identity on disk and restored
                        // `identity_healthy = true` via `publish_proved`.
                        reply.send(Ok(()));
                    }
                    ReceiptWriterCmd::ReleaseOwner { .. } => {
                        unreachable!("ReleaseOwner is handled before the shared identity prologue")
                    }
                }
            }
        })
        .map_err(|err| format!("failed to spawn receipt writer thread: {err}"))?;
        Ok(Self {
            index: ReceiptIndexSnapshot {
                root,
                #[cfg(test)]
                reconnect_gate,
            },
            writer_tx,
        })
    }

    /// Returns a read-only handle onto the shared `ArcSwap` receipt root.
    pub fn snapshot(&self) -> Arc<ReceiptIndexSnapshot> {
        Arc::new(self.index.clone())
    }

    /// Returns the store pin for authenticated readiness from the shared root.
    pub fn instance_id(&self) -> Result<String, String> {
        Ok(self.index.instance_id())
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
    ) -> Result<Option<StorageEvidence>, String> {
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
    pub(super) fn write_admitted_async<'a>(
        &'a self,
        ctx: &'a super::exec_ctx::ExecCtx,
        key: &'a ReceiptKey,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = AdmitReply> + Send + 'a>> {
        let writer_tx = self.writer_tx.clone();
        let ctx_owned = ctx.clone();
        let key_owned = key.clone();
        Box::pin(async move {
            if let Err(reason) = ctx.check() {
                return AdmitReply::Aborted(reason);
            }
            let state = Arc::new(AtomicU8::new(WRITER_CMD_QUEUED));
            let (tx, mut rx) = tokio::sync::oneshot::channel();
            if writer_tx
                .send(ReceiptWriterCmd::WriteAdmitted {
                    ctx: Some(ctx_owned),
                    key: key_owned,
                    state: Some(Arc::clone(&state)),
                    #[cfg(test)]
                    test_seed: false,
                    reply: WriterReply::Async(tx),
                })
                .is_err()
            {
                return AdmitReply::Uncertain("receipt writer thread unavailable".to_owned());
            }
            tokio::select! {
                biased;
                res = &mut rx => res.unwrap_or_else(|_| {
                    AdmitReply::Uncertain("receipt writer thread unavailable".to_owned())
                }),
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
                        AdmitReply::Aborted(reason)
                    } else {
                        rx.await.unwrap_or_else(|_| {
                            AdmitReply::Uncertain("receipt writer thread unavailable".to_owned())
                        })
                    }
                }
            }
        })
    }

    pub(super) fn write_settled_async<'a>(
        &'a self,
        permit: SettlePermit,
        settlement: GuardedReceiptSettlement,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = SettleReply> + Send + 'a>> {
        let writer_tx = self.writer_tx.clone();
        Box::pin(async move {
            let (tx, rx) = tokio::sync::oneshot::channel();
            if writer_tx
                .send(ReceiptWriterCmd::WriteSettled {
                    permit,
                    settlement,
                    reply: WriterReply::Async(tx),
                })
                .is_err()
            {
                return SettleReply::Uncertain("receipt writer thread unavailable".to_owned());
            }
            rx.await.unwrap_or_else(|_| {
                SettleReply::Uncertain("receipt writer thread unavailable".to_owned())
            })
        })
    }

    pub(super) fn acquire_recovery_permit_async<'a>(
        &'a self,
        ctx: &'a super::exec_ctx::ExecCtx,
        key: &'a ReceiptKey,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = RecoveryReply> + Send + 'a>> {
        let writer_tx = self.writer_tx.clone();
        let ctx_owned = ctx.clone();
        let key_owned = key.clone();
        Box::pin(async move {
            if let Err(reason) = ctx.check() {
                return RecoveryReply::Aborted(reason);
            }
            let (tx, rx) = tokio::sync::oneshot::channel();
            if writer_tx
                .send(ReceiptWriterCmd::AcquireRecoveryPermit {
                    ctx: ctx_owned,
                    key: key_owned,
                    reply: WriterReply::Async(tx),
                })
                .is_err()
            {
                return RecoveryReply::Uncertain("receipt writer thread unavailable".to_owned());
            }
            rx.await.unwrap_or_else(|_| {
                RecoveryReply::Uncertain("receipt writer thread unavailable".to_owned())
            })
        })
    }

    pub(super) fn readback(&self, key: &ReceiptKey) -> Result<ReadbackEvidence, String> {
        self.snapshot().readback(key)
    }

    pub(super) fn readback_typed(
        &self,
        key: &ReceiptKey,
    ) -> Result<ReadbackEvidence, ReadbackError> {
        self.snapshot().readback_typed(key)
    }
}

#[cfg(test)]
mod fixtures;
