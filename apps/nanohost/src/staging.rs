//! Secret custody (`SecretBuf`, `RevocableView`, `SecretRegistry`) and non-secret
//! filesystem staging (`StagedTempDir`) for the Host execution re-cut (D8 / EP5).
//!
//! Secret bytes live exclusively in `SecretBuf`: they are zeroed synchronously in RAM
//! on withdrawal, settlement, or `Drop` without waiting for any worker pool, and sealed
//! only at the final delivery gate. Non-secret staged files live in `StagedTempDir` and
//! are removed on the isolated cleanup lane before `AttemptExited`.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering, compiler_fence};
use std::sync::{Arc, Mutex, MutexGuard};

use crate::host_control::AttemptKey;

static STAGED_DIR_SEQ: AtomicU64 = AtomicU64::new(1);

/// Errors returned when accessing a `SecretBuf` or `RevocableView` after zeroing or sealing.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum SecretBufError {
    /// The secret was already zeroed (for example by withdrawal, settlement, or drop).
    Zeroed,
    /// The secret was already sealed for final delivery and cannot be read again.
    AlreadySealed,
}

impl fmt::Display for SecretBufError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Zeroed => f.write_str("secret buffer has been zeroed"),
            Self::AlreadySealed => f.write_str("secret buffer has already been sealed"),
        }
    }
}

impl std::error::Error for SecretBufError {}

const SLOT_ACTIVE: u8 = 0;
const SLOT_PROMOTED_STANDING: u8 = 1;
const SLOT_ZEROED: u8 = 2;

struct SecretSlot {
    bytes: Mutex<Vec<u8>>,
    /// Atomic lifecycle state: `ACTIVE -> PROMOTED_STANDING -> ZEROED` or `ACTIVE -> ZEROED` (R9/B6/B8).
    state: AtomicU8,
    sealed: AtomicBool,
    handed_off: AtomicBool,
}

/// RAII guard that scrubs the backing secret allocation on drop if invalidated while borrowed (R9/B8).
struct WipeOnRelease<'a> {
    slot: &'a SecretSlot,
    guard: Option<MutexGuard<'a, Vec<u8>>>,
}

impl Drop for WipeOnRelease<'_> {
    fn drop(&mut self) {
        if let Some(mut guard) = self.guard.take() {
            if self.slot.is_zeroed() {
                scrub_vec(&mut guard);
            }
            drop(guard);
        }
        // Linearize against a concurrent `zero_now()` that set `SLOT_ZEROED` while we held
        // `bytes` and saw `try_lock()` fail before our unlock above.
        if self.slot.is_zeroed()
            && let Ok(mut guard) = self.slot.bytes.try_lock()
        {
            scrub_vec(&mut guard);
        }
    }
}

impl SecretSlot {
    fn new(bytes: Vec<u8>) -> Self {
        Self {
            bytes: Mutex::new(bytes),
            state: AtomicU8::new(SLOT_ACTIVE),
            sealed: AtomicBool::new(false),
            handed_off: AtomicBool::new(false),
        }
    }

    /// Synchronously invalidates this slot without waiting on any reader lock (R9 / B8).
    /// If uncontended, scrubs immediately; if a reader holds `bytes`, `WipeOnRelease` scrubs on drop.
    fn zero_now(&self) {
        self.state.store(SLOT_ZEROED, Ordering::SeqCst);
        if let Ok(mut guard) = self.bytes.try_lock() {
            scrub_vec(&mut guard);
        }
    }

    /// Synchronously zeroes an attempt-scoped secret unless it was already promoted into
    /// accepted standing custody by `HostControl::publish` (R9 / B6).
    fn zero_transient_now(&self) {
        if self
            .state
            .compare_exchange(
                SLOT_ACTIVE,
                SLOT_ZEROED,
                Ordering::SeqCst,
                Ordering::SeqCst,
            )
            .is_ok()
            && let Ok(mut guard) = self.bytes.try_lock()
        {
            scrub_vec(&mut guard);
        }
    }

    /// Atomically promotes this slot from attempt-scoped custody into standing custody.
    /// Returns `false` if withdrawal or invalidation already zeroed the slot (R9 / B6).
    fn promote_to_standing(&self) -> bool {
        self.state
            .compare_exchange(
                SLOT_ACTIVE,
                SLOT_PROMOTED_STANDING,
                Ordering::SeqCst,
                Ordering::SeqCst,
            )
            .is_ok()
    }

    fn is_zeroed(&self) -> bool {
        self.state.load(Ordering::SeqCst) == SLOT_ZEROED
    }

    fn is_sealed(&self) -> bool {
        self.sealed.load(Ordering::SeqCst)
    }

    fn len(&self) -> usize {
        if self.is_zeroed() {
            return 0;
        }
        self.bytes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len()
    }

    fn has_any_nonzero_byte(&self) -> bool {
        match self.bytes.try_lock() {
            Ok(mut guard) => {
                if self.is_zeroed() {
                    scrub_vec(&mut guard);
                    return false;
                }
                guard.iter().any(|&b| b != 0)
            }
            Err(_) => true,
        }
    }

    fn with_unsealed_bytes<R>(
        &self,
        f: impl FnOnce(&[u8]) -> R,
    ) -> Result<R, SecretBufError> {
        let mut guard = self
            .bytes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if self.is_zeroed() {
            scrub_vec(&mut guard);
            return Err(SecretBufError::Zeroed);
        }
        if self.sealed.load(Ordering::SeqCst) {
            return Err(SecretBufError::AlreadySealed);
        }
        let holder = WipeOnRelease {
            slot: self,
            guard: Some(guard),
        };
        let slice = holder
            .guard
            .as_ref()
            .expect("wipe guard holds mutex")
            .as_slice();
        Ok(f(slice))
    }

    fn seal_for_delivery(&self) -> Result<SealedSecret, SecretBufError> {
        let mut guard = self
            .bytes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if self.is_zeroed() {
            scrub_vec(&mut guard);
            return Err(SecretBufError::Zeroed);
        }
        if self.sealed.swap(true, Ordering::SeqCst) {
            return Err(SecretBufError::AlreadySealed);
        }
        let delivered = std::mem::take(&mut *guard);
        self.state.store(SLOT_ZEROED, Ordering::SeqCst);
        Ok(SealedSecret { bytes: delivered })
    }

    /// Hands off the SAME revocable `SecretSlot` into a standing-commit `SecretBuf` without
    /// detaching it from the attempt's `SharedSecretRegistry` until `HostControl::publish`
    /// promotes it (R9 / B6).
    fn take_for_standing_commit(slot: &Arc<Self>) -> Result<SecretBuf, SecretBufError> {
        let mut guard = slot
            .bytes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if slot.is_zeroed() {
            scrub_vec(&mut guard);
            return Err(SecretBufError::Zeroed);
        }
        if slot.sealed.load(Ordering::SeqCst) || slot.handed_off.swap(true, Ordering::SeqCst) {
            return Err(SecretBufError::AlreadySealed);
        }
        drop(guard);
        Ok(SecretBuf {
            slot: Arc::clone(slot),
            disarmed: AtomicBool::new(false),
        })
    }
}

impl Drop for SecretSlot {
    fn drop(&mut self) {
        self.state.store(SLOT_ZEROED, Ordering::SeqCst);
        if let Ok(bytes) = self.bytes.get_mut() {
            scrub_vec(bytes);
        } else {
            self.zero_now();
        }
    }
}

/// Overwrites every byte in `buf` using volatile writes followed by a compiler fence.
pub(crate) fn scrub_slice(buf: &mut [u8]) {
    for slot in buf.iter_mut() {
        // SAFETY: `slot` is a valid, aligned, exclusively borrowed mutable reference to a `u8`.
        unsafe {
            std::ptr::write_volatile(slot, 0u8);
        }
    }
    compiler_fence(Ordering::SeqCst);
}

fn scrub_vec(buf: &mut Vec<u8>) {
    scrub_slice(buf.as_mut_slice());
    buf.clear();
}

/// Owned secret byte buffer that zeroes synchronously on withdrawal, settlement, or drop (D8).
pub(crate) struct SecretBuf {
    slot: Arc<SecretSlot>,
    disarmed: AtomicBool,
}

impl SecretBuf {
    /// Creates a new unsealed `SecretBuf` taking ownership of secret bytes.
    pub(crate) fn new(bytes: Vec<u8>) -> Self {
        Self {
            slot: Arc::new(SecretSlot::new(bytes)),
            disarmed: AtomicBool::new(false),
        }
    }

    /// Creates a new unsealed `SecretBuf` taking ownership of a secret `String`.
    pub(crate) fn from_string(secret: String) -> Self {
        Self::new(secret.into_bytes())
    }

    /// Synchronously zeroes the underlying bytes without waiting for any worker pool.
    pub(crate) fn zero_now(&self) {
        self.slot.zero_now();
    }

    /// Promotes this buffer from attempt-scoped custody to accepted standing custody (R9 / B6).
    /// Returns `false` if withdrawal or invalidation already zeroed the backing slot.
    pub(crate) fn promote_to_standing(&self) -> bool {
        self.slot.promote_to_standing()
    }

    /// Returns whether the buffer has been zeroed.
    pub(crate) fn is_zeroed(&self) -> bool {
        self.slot.is_zeroed()
    }

    /// Returns whether the buffer has been sealed for final delivery.
    pub(crate) fn is_sealed(&self) -> bool {
        self.slot.is_sealed()
    }

    /// Returns the current unzeroed byte length (0 once zeroed or sealed).
    pub(crate) fn len(&self) -> usize {
        self.slot.len()
    }

    /// Returns true if the buffer currently holds zero bytes.
    pub(crate) fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Borrows the unsealed bytes for validation before the final delivery gate.
    pub(crate) fn with_unsealed_bytes<R>(
        &self,
        f: impl FnOnce(&[u8]) -> R,
    ) -> Result<R, SecretBufError> {
        self.slot.with_unsealed_bytes(f)
    }

    /// Seals and transfers the secret bytes once at the final delivery gate.
    ///
    /// The returned `SealedSecret` scrubs its bytes on drop; the source `SecretBuf`
    /// is simultaneously marked sealed and zeroed.
    pub(crate) fn seal_for_delivery(&self) -> Result<SealedSecret, SecretBufError> {
        self.slot.seal_for_delivery()
    }

    /// Returns a synchronous revocation handle for `HostControl` / `SecretRegistry`.
    pub(crate) fn zero_handle(&self) -> SecretZeroHandle {
        SecretZeroHandle {
            slot: Arc::clone(&self.slot),
        }
    }

    /// Returns a worker-facing `RevocableView` sharing the same zeroable slot.
    pub(crate) fn revocable_view(&self) -> RevocableView {
        RevocableView {
            slot: Arc::clone(&self.slot),
        }
    }

    /// Transfers custody of the underlying `SecretSlot` into a `(SecretZeroHandle, RevocableView)`
    /// pair without triggering `SecretBuf::drop`'s zeroing and without leaking an `Arc` refcount.
    pub(crate) fn into_handle_and_view(self) -> (SecretZeroHandle, RevocableView) {
        let handle = self.zero_handle();
        let view = self.revocable_view();
        self.disarmed.store(true, Ordering::SeqCst);
        (handle, view)
    }

    /// Duplicates an unsealed `SecretBuf` into a second revocable `SecretBuf` inside `staging`
    /// so callers never copy raw bytes out of `with_unsealed_bytes` (SC6).
    pub(crate) fn try_duplicate_revocable(&self) -> Result<SecretBuf, SecretBufError> {
        self.slot.with_unsealed_bytes(|b| SecretBuf::new(b.to_vec()))
    }

    /// Returns an independent observer for witnesses to check wipe status without exposing bytes.
    pub(crate) fn wipe_observer(&self) -> SecretWipeObserver {
        SecretWipeObserver {
            slot: Arc::clone(&self.slot),
        }
    }
}

impl Drop for SecretBuf {
    fn drop(&mut self) {
        if !self.disarmed.load(Ordering::SeqCst) {
            self.slot.zero_now();
        }
    }
}

impl fmt::Debug for SecretBuf {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SecretBuf")
            .field("len", &self.len())
            .field("zeroed", &self.is_zeroed())
            .field("sealed", &self.is_sealed())
            .finish()
    }
}

/// Final-delivery secret payload sealed out of a `SecretBuf`; zeroes on drop.
pub(crate) struct SealedSecret {
    bytes: Vec<u8>,
}

impl SealedSecret {
    /// Returns the sealed bytes strictly for final delivery.
    pub(crate) fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// Returns the sealed bytes as UTF-8 strictly for final delivery.
    pub(crate) fn as_str(&self) -> Result<&str, std::str::Utf8Error> {
        std::str::from_utf8(&self.bytes)
    }

    /// Returns the sealed byte length.
    pub(crate) fn len(&self) -> usize {
        self.bytes.len()
    }

    /// Returns true if the sealed payload is empty.
    pub(crate) fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }
}

impl Drop for SealedSecret {
    fn drop(&mut self) {
        scrub_vec(&mut self.bytes);
    }
}

impl fmt::Debug for SealedSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SealedSecret")
            .field("len", &self.bytes.len())
            .finish()
    }
}

/// Control-side handle that zeroes a registered `SecretBuf` synchronously on withdrawal or settlement.
#[derive(Clone)]
pub(crate) struct SecretZeroHandle {
    slot: Arc<SecretSlot>,
}

impl SecretZeroHandle {
    /// Immediately scrubs the secret bytes in RAM without waiting for any worker pool.
    pub(crate) fn zero_now(&self) {
        self.slot.zero_now();
    }

    /// Immediately scrubs the secret bytes unless already promoted to accepted standing custody.
    pub(crate) fn zero_transient_now(&self) {
        self.slot.zero_transient_now();
    }

    /// Returns true once the underlying secret buffer has been wiped.
    pub(crate) fn is_zeroed(&self) -> bool {
        self.slot.is_zeroed()
    }
}

impl fmt::Debug for SecretZeroHandle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SecretZeroHandle")
            .field("zeroed", &self.is_zeroed())
            .finish()
    }
}

/// Worker-side view of a registered `SecretBuf` returned by `register_secret(Key, Buf)`.
#[derive(Clone)]
pub(crate) struct RevocableView {
    slot: Arc<SecretSlot>,
}

impl RevocableView {
    /// Borrows unsealed bytes if the secret has not been zeroed or sealed.
    pub(crate) fn with_unsealed_bytes<R>(
        &self,
        f: impl FnOnce(&[u8]) -> R,
    ) -> Result<R, SecretBufError> {
        self.slot.with_unsealed_bytes(f)
    }

    /// Borrows unsealed UTF-8 text at the final delivery gate if not zeroed or sealed.
    pub(crate) fn with_unsealed_utf8<R>(
        &self,
        f: impl FnOnce(&str) -> R,
    ) -> Result<Result<R, std::str::Utf8Error>, SecretBufError> {
        self.slot
            .with_unsealed_bytes(|bytes| std::str::from_utf8(bytes).map(f))
    }

    /// Seals the secret once at the final delivery gate.
    pub(crate) fn seal_for_delivery(&self) -> Result<SealedSecret, SecretBufError> {
        self.slot.seal_for_delivery()
    }

    /// Hands off this attempt's revocable secret slot into a standing-commit `SecretBuf` for
    /// `HostControl` publication after activation proof (H-P5 / R9 / B6). The returned `SecretBuf`
    /// remains attached to the attempt's revocation unit until `HostControl::publish` accepts it.
    pub(crate) fn take_for_standing_commit(&self) -> Result<SecretBuf, SecretBufError> {
        SecretSlot::take_for_standing_commit(&self.slot)
    }

    /// Synchronously zeroes the underlying secret buffer if still in transient attempt custody.
    pub(crate) fn zero_now(&self) {
        self.slot.zero_transient_now();
    }

    /// Returns true if the secret has been zeroed.
    pub(crate) fn is_zeroed(&self) -> bool {
        self.slot.is_zeroed()
    }

    /// Returns true if the secret has been sealed.
    pub(crate) fn is_sealed(&self) -> bool {
        self.slot.is_sealed()
    }

    /// Duplicates an unsealed `SecretBuf` into a second revocable `SecretBuf` inside `staging`
    /// so callers never copy raw bytes out of `with_unsealed_bytes` (SC6).
    pub(crate) fn try_duplicate_revocable(&self) -> Result<SecretBuf, SecretBufError> {
        self.slot.with_unsealed_bytes(|b| SecretBuf::new(b.to_vec()))
    }

    /// Returns an independent wipe observer for witness verification.
    pub(crate) fn wipe_observer(&self) -> SecretWipeObserver {
        SecretWipeObserver {
            slot: Arc::clone(&self.slot),
        }
    }
}

/// Transient byte buffer owned by staging that scrubs all bytes on drop (SC6).
pub(crate) struct ScrubbedBytes(Vec<u8>);

impl ScrubbedBytes {
    pub(crate) fn with_capacity(capacity: usize) -> Self {
        Self(Vec::with_capacity(capacity))
    }

    pub(crate) fn extend_from_slice(&mut self, bytes: &[u8]) {
        self.0.extend_from_slice(bytes);
    }

    pub(crate) fn as_slice(&self) -> &[u8] {
        &self.0
    }

    pub(crate) fn len(&self) -> usize {
        self.0.len()
    }
}

impl Drop for ScrubbedBytes {
    fn drop(&mut self) {
        scrub_vec(&mut self.0);
    }
}

impl PartialEq for RevocableView {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.slot, &other.slot)
    }
}

impl Eq for RevocableView {}

impl fmt::Debug for RevocableView {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RevocableView")
            .field("zeroed", &self.is_zeroed())
            .field("sealed", &self.is_sealed())
            .finish()
    }
}

/// Independent observer for checking whether a `SecretBuf` is fully wiped (zeroed and no non-zero bytes).
#[derive(Clone)]
pub(crate) struct SecretWipeObserver {
    slot: Arc<SecretSlot>,
}

impl SecretWipeObserver {
    /// Returns true iff the buffer is marked zeroed and contains zero non-zero bytes.
    pub(crate) fn is_wiped(&self) -> bool {
        self.slot.is_zeroed() && !self.slot.has_any_nonzero_byte()
    }
}

impl fmt::Debug for SecretWipeObserver {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SecretWipeObserver")
            .field("wiped", &self.is_wiped())
            .finish()
    }
}

/// Owner-side registry of live secrets indexed by `AttemptKey` for synchronous revocation on withdrawal.
#[derive(Default)]
pub(crate) struct SecretRegistry {
    by_key: BTreeMap<AttemptKey, Vec<SecretZeroHandle>>,
}

impl SecretRegistry {
    /// Creates an empty `SecretRegistry`.
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Registers a `SecretBuf` under `key`, retaining the synchronous revocation handle
    /// and returning the worker-facing `RevocableView` (Delta 1: `register_secret(Key, Buf) -> RevocableView`).
    pub(crate) fn register_secret(&mut self, key: AttemptKey, buf: SecretBuf) -> RevocableView {
        let (handle, view) = buf.into_handle_and_view();
        self.by_key.entry(key).or_default().push(handle);
        view
    }

    /// Synchronously zeroes and removes all secrets registered under an exact `AttemptKey`.
    pub(crate) fn revoke_key(&mut self, key: &AttemptKey) -> usize {
        let Some(handles) = self.by_key.remove(key) else {
            return 0;
        };
        let count = handles.len();
        for handle in handles {
            handle.zero_transient_now();
        }
        count
    }

    /// Synchronously zeroes and removes all secrets registered for any attempt of `object_id`.
    pub(crate) fn revoke_object(&mut self, object_id: &str) -> usize {
        let keys: Vec<AttemptKey> = self
            .by_key
            .keys()
            .filter(|k| k.object_id == object_id)
            .cloned()
            .collect();
        let mut total = 0;
        for key in keys {
            total += self.revoke_key(&key);
        }
        total
    }

    /// Synchronously zeroes and removes every registered secret (for example on Epoch invalidation).
    pub(crate) fn revoke_all(&mut self) -> usize {
        let drained = std::mem::take(&mut self.by_key);
        let mut total = 0;
        for (_, handles) in drained {
            total += handles.len();
            for handle in handles {
                handle.zero_now();
            }
        }
        total
    }

    /// Returns the count of currently registered secret handles across all attempts.
    pub(crate) fn active_count(&self) -> usize {
        self.by_key.values().map(Vec::len).sum()
    }
}

impl Drop for SecretRegistry {
    fn drop(&mut self) {
        self.revoke_all();
    }
}

#[derive(Default)]
struct SharedSecretRegistryInner {
    by_key: BTreeMap<AttemptKey, Vec<SecretZeroHandle>>,
    revoked_keys: BTreeSet<AttemptKey>,
    revoked_objects: BTreeSet<String>,
    all_revoked: bool,
}

/// Thread-safe synchronous secret revocation registry shared between `HostControl` and
/// attempt workers (H-P5 / B11 / SC6).
///
/// Revocation units are armed at T04 before material exists; `register_secret` (put) and
/// `revoke_*` serialize on the same short RAM mutex:
/// - revoke first => put refuses and zeroes immediately;
/// - put first => revoke zeroes synchronously in RAM without waiting for any queue or pool.
#[derive(Clone, Default)]
pub(crate) struct SharedSecretRegistry {
    inner: Arc<Mutex<SharedSecretRegistryInner>>,
}

impl SharedSecretRegistry {
    /// Creates an empty `SharedSecretRegistry`.
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Arms a fresh revocation unit for `key` at T04 admission before material exists (H-P5).
    pub(crate) fn arm_attempt(&self, key: &AttemptKey) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.all_revoked {
            return;
        }
        guard.revoked_objects.remove(&key.object_id);
        guard.by_key.entry(key.clone()).or_default();
    }

    /// Synchronously registers `buf` under `key`, or immediately wipes and refuses it if the
    /// key, object, or Epoch was already revoked (H-P5).
    pub(crate) fn register_secret(&self, key: AttemptKey, buf: SecretBuf) -> RevocableView {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.all_revoked
            || guard.revoked_keys.contains(&key)
            || guard.revoked_objects.contains(&key.object_id)
        {
            buf.zero_now();
            return buf.revocable_view();
        }
        let (handle, view) = buf.into_handle_and_view();
        guard.by_key.entry(key).or_default().push(handle);
        view
    }

    /// Synchronously zeroes and revokes all secrets registered under an exact `AttemptKey`.
    pub(crate) fn revoke_key(&self, key: &AttemptKey) -> usize {
        let handles = {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.revoked_keys.insert(key.clone());
            guard.by_key.remove(key).unwrap_or_default()
        };
        let count = handles.len();
        for handle in handles {
            handle.zero_transient_now();
        }
        count
    }

    /// Synchronously zeroes and revokes all secrets registered for any attempt of `object_id`,
    /// and blocks any racing future `register_secret` for this `object_id`.
    pub(crate) fn revoke_object(&self, object_id: &str) -> usize {
        let handles: Vec<SecretZeroHandle> = {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.revoked_objects.insert(object_id.to_owned());
            let keys: Vec<AttemptKey> = guard
                .by_key
                .keys()
                .filter(|k| k.object_id == object_id)
                .cloned()
                .collect();
            let mut collected = Vec::new();
            for key in keys {
                guard.revoked_keys.insert(key.clone());
                if let Some(list) = guard.by_key.remove(&key) {
                    collected.extend(list);
                }
            }
            collected
        };
        let count = handles.len();
        for handle in handles {
            handle.zero_transient_now();
        }
        count
    }

    /// Synchronously zeroes every registered secret and closes the registry (Epoch invalidation).
    pub(crate) fn revoke_all(&self) -> usize {
        let drained = {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.all_revoked = true;
            std::mem::take(&mut guard.by_key)
        };
        let mut total = 0;
        for (_, handles) in drained {
            total += handles.len();
            for handle in handles {
                handle.zero_now();
            }
        }
        total
    }
}

/// Independent observer for checking whether a `StagedTempDir` has been cleaned off-loop.
#[derive(Clone, Debug)]
pub(crate) struct StagedDirCleanupObserver {
    cleaned: Arc<AtomicBool>,
}

impl StagedDirCleanupObserver {
    /// Returns true once `StagedTempDir::remove_now()` has succeeded.
    pub(crate) fn is_cleaned(&self) -> bool {
        self.cleaned.load(Ordering::SeqCst)
    }
}

/// Non-secret disk staging directory removed on the isolated cleanup lane before `AttemptExited` (D8).
#[derive(Debug)]
pub(crate) struct StagedTempDir {
    path: PathBuf,
    cleaned: Arc<AtomicBool>,
}

impl StagedTempDir {
    /// Creates a new owner-private (`0o700`) staging directory under `parent`.
    pub(crate) fn create(parent: &Path, prefix: &str) -> io::Result<Self> {
        fs::create_dir_all(parent)?;
        let seq = STAGED_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let sanitized: String = prefix
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .collect();
        let dir_name = format!("{sanitized}-{pid}-{seq}");
        let path = parent.join(dir_name);
        DirBuilder::new().mode(0o700).create(&path)?;
        Ok(Self {
            path,
            cleaned: Arc::new(AtomicBool::new(false)),
        })
    }

    /// Wraps an already-created staging directory path for tracked cleanup.
    pub(crate) fn from_existing(path: PathBuf) -> Self {
        Self {
            path,
            cleaned: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Returns the root path of the staging directory.
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    /// Returns an independent observer for off-loop cleanup completion.
    pub(crate) fn cleanup_observer(&self) -> StagedDirCleanupObserver {
        StagedDirCleanupObserver {
            cleaned: Arc::clone(&self.cleaned),
        }
    }

    /// Writes a non-secret file inside the staging directory with `0o600` permissions.
    pub(crate) fn stage_file(&self, name: &str, bytes: &[u8]) -> io::Result<PathBuf> {
        if self.is_cleaned() {
            return Err(io::Error::other("staged temp dir has already been cleaned"));
        }
        if name.is_empty() || name.contains('/') || name == "." || name == ".." {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "staged file name must be a single path segment",
            ));
        }
        let file_path = self.path.join(name);
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&file_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(file_path)
    }

    /// Atomically publishes a staged single-segment file to `destination`.
    ///
    /// The `StagedTempDir` itself remains live until removed via `remove_now()` or
    /// handed to `AttemptRuntime::cleanup` off-loop.
    pub(crate) fn publish_file(&self, name: &str, destination: &Path) -> io::Result<()> {
        if self.is_cleaned() {
            return Err(io::Error::other("staged temp dir has already been cleaned"));
        }
        if name.is_empty() || name.contains('/') || name == "." || name == ".." {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "staged file name must be a single path segment",
            ));
        }
        fs::rename(self.path.join(name), destination)
    }

    /// Removes the staging directory recursively; idempotent if already removed.
    pub(crate) fn remove_now(&self) -> io::Result<()> {
        if self.cleaned.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        match fs::remove_dir_all(&self.path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(err) => {
                self.cleaned.store(false, Ordering::SeqCst);
                Err(err)
            }
        }
    }

    /// Returns true once `remove_now()` has succeeded.
    pub(crate) fn is_cleaned(&self) -> bool {
        self.cleaned.load(Ordering::SeqCst)
    }
}

impl Drop for StagedTempDir {
    fn drop(&mut self) {
        let _ = self.remove_now();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_control::AttemptId;

    #[test]
    fn secret_buf_zeroes_on_withdrawal_seal_and_drop() {
        // 1. Synchronous zeroing through withdrawal handle.
        let buf = SecretBuf::from_string("super-secret-token".to_owned());
        let handle = buf.zero_handle();
        let observer = buf.wipe_observer();
        assert!(!observer.is_wiped());
        assert_eq!(buf.len(), "super-secret-token".len());
        buf.with_unsealed_bytes(|bytes| assert_eq!(bytes, b"super-secret-token"))
            .expect("unsealed bytes readable before zero");

        handle.zero_now();
        assert!(observer.is_wiped());
        assert!(buf.is_zeroed());
        assert_eq!(buf.len(), 0);
        assert_eq!(
            buf.with_unsealed_bytes(|_| ()),
            Err(SecretBufError::Zeroed)
        );
        assert!(matches!(
            buf.seal_for_delivery(),
            Err(SecretBufError::Zeroed)
        ));

        // 2. Seal only at final delivery gate; source zeroed and cannot be re-sealed.
        let buf2 = SecretBuf::new(b"api-key-123".to_vec());
        let observer2 = buf2.wipe_observer();
        let sealed = buf2.seal_for_delivery().expect("first seal succeeds");
        assert_eq!(sealed.as_bytes(), b"api-key-123");
        assert!(buf2.is_sealed());
        assert!(observer2.is_wiped());
        assert!(matches!(
            buf2.seal_for_delivery(),
            Err(SecretBufError::Zeroed)
        ));
        drop(sealed);

        // 3. Automatic zeroing on drop.
        let buf3 = SecretBuf::from_string("drop-secret".to_owned());
        let observer3 = buf3.wipe_observer();
        assert!(!observer3.is_wiped());
        drop(buf3);
        assert!(observer3.is_wiped());
    }

    #[test]
    fn secret_registry_revokes_registered_view_synchronously() {
        let mut registry = SecretRegistry::new();
        let key = AttemptKey {
            object_id: "transfer-1".to_owned(),
            attempt_id: AttemptId::for_test(1),
        };
        let view = registry.register_secret(key.clone(), SecretBuf::from_string("cred".to_owned()));
        let observer = view.wipe_observer();
        assert!(!observer.is_wiped());
        assert_eq!(registry.active_count(), 1);
        view.with_unsealed_bytes(|b| assert_eq!(b, b"cred"))
            .expect("registered view readable before revoke");

        assert_eq!(registry.revoke_object("transfer-1"), 1);
        assert_eq!(registry.active_count(), 0);
        assert!(observer.is_wiped());
        assert_eq!(view.with_unsealed_bytes(|_| ()), Err(SecretBufError::Zeroed));
    }

    #[test]
    fn staged_temp_dir_stages_and_removes_idempotently() {
        let root = std::env::temp_dir().join(format!("nanohost-staging-test-{}", std::process::id()));
        let stage = StagedTempDir::create(&root, "export").expect("create staged dir");
        let file = stage
            .stage_file("payload.bin", b"hello-world")
            .expect("stage file");
        assert!(file.exists());
        stage.remove_now().expect("remove staged dir");
        assert!(stage.is_cleaned());
        assert!(!stage.path().exists());
        stage.remove_now().expect("second remove is idempotent");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn secret_registry_drop_zeroes_secrets_and_releases_arc_without_leak() {
        let observer;
        let view;
        {
            let mut registry = SecretRegistry::new();
            let key = AttemptKey {
                object_id: "transfer-drop".to_owned(),
                attempt_id: AttemptId::for_test(9),
            };
            view = registry.register_secret(key, SecretBuf::from_string("drop-on-registry".to_owned()));
            observer = view.wipe_observer();
            assert!(!observer.is_wiped());
            // Registry holds 1 handle, view holds 1, observer holds 1 -> strong_count == 3 (no leaked forget).
            assert_eq!(Arc::strong_count(&observer.slot), 3);
        }
        assert!(
            observer.is_wiped(),
            "dropping SecretRegistry must synchronously zero registered secrets"
        );
        assert_eq!(view.with_unsealed_bytes(|_| ()), Err(SecretBufError::Zeroed));
        drop(view);
        assert_eq!(Arc::strong_count(&observer.slot), 1);
    }

    #[tokio::test]
    async fn staged_temp_dir_cleaned_off_loop_via_attempt_runtime_before_attempt_exited() {
        use crate::attempt_runtime::{AttemptRuntime, AttemptWorkResult, LaneConfig, SpawnOutcome};
        use crate::exec_ctx::{
            AttemptCancelHandle, Clock, EpochCancelToken, ExecCtx, ManualClock, OwnerBudget,
        };
        use crate::host_control::{AttemptGrant, AttemptOp, AttemptResidue};
        use crate::host_kernel::ExecutorOutcome;
        use crate::object_contract::HostObjectKind;

        let root = std::env::temp_dir().join(format!(
            "nanohost-staging-offloop-{}",
            std::process::id()
        ));
        let (runtime, mut done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
        let clock = Arc::new(ManualClock::new(0));
        let budget = OwnerBudget::new(5_000, None, None);
        let admitted_at = clock.now();
        let deadline_at = budget.deadline_from(admitted_at);
        let attempt_id = AttemptId::for_test(41);
        let grant = AttemptGrant {
            key: AttemptKey::new("stage-cleanup-obj", attempt_id),
            kind: HostObjectKind::Transfer,
            op: AttemptOp::StartObject,
            spec: serde_json::json!({}),
            budget,
            admitted_at,
            deadline_at,
            ctx: ExecCtx::bind_deadline(
                attempt_id,
                deadline_at,
                clock,
                AttemptCancelHandle::new(),
                EpochCancelToken::new(),
            ),
            sandbox_facts: None,
        };

        let root_clone = root.clone();
        let (obs_tx, obs_rx) = tokio::sync::oneshot::channel();
        let outcome = runtime.spawn(grant, Default::default(), move |_grant, _loans, handle| async move {
            let stage = StagedTempDir::create(&root_clone, "offloop").expect("create staged dir");
            let stage_path = stage.path().to_path_buf();
            stage
                .stage_file("artifact.bin", b"non-secret-data")
                .expect("stage file");
            let observer = stage.cleanup_observer();
            let ticket = handle.cleanup(stage).expect("schedule off-loop cleanup");
            let _ = obs_tx.send((observer, stage_path));
            let _ = ticket.mark_joined(true, None);
            AttemptWorkResult::simple(
                ExecutorOutcome::Succeeded {
                    result: serde_json::json!({}),
                },
                AttemptResidue::None,
            )
        });
        assert!(matches!(outcome, SpawnOutcome::Registered { .. }));

        let (observer, stage_path) = obs_rx.await.expect("receive stage observer");
        let notice = done_rx.recv().await.expect("AttemptExited emitted after cleanup");
        assert_eq!(notice.key.attempt_id.as_u64(), 41);
        assert!(
            observer.is_cleaned(),
            "off-loop StagedTempDir cleanup must finish before AttemptExited"
        );
        assert!(
            !stage_path.exists(),
            "staged temp dir must be removed before AttemptExited"
        );
        let _ = fs::remove_dir_all(&root);
    }
}
