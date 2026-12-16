//! Secret custody (`SecretBuf`, `RevocableView`, `SecretRegistry`) and non-secret
//! filesystem staging (`StagedTempDir`) for the Host execution re-cut (D8 / EP5).
//!
//! Secret bytes live exclusively in `SecretBuf`: they are zeroed synchronously in RAM
//! on withdrawal, settlement, or `Drop` without waiting for any worker pool, and sealed
//! only at the final delivery gate. Non-secret staged files live in `StagedTempDir` and
//! are removed on the isolated cleanup lane before `AttemptExited`.

// Owner of staged temp-dir/file I/O and per-slot secret buffer locks.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::fmt;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering, compiler_fence};
#[cfg(test)]
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex, MutexGuard};

use ring::rand::{SecureRandom, SystemRandom};
use sha2::{Digest, Sha256};

const FILE_STAGE_RESERVE_BYTES: u64 = 1_000_000_000;
static FILE_STAGE_RESERVED_BYTES: Mutex<u64> = Mutex::new(0);

static STAGED_DIR_SEQ: AtomicU64 = AtomicU64::new(1);

/// Errors returned when accessing a `SecretBuf` or `RevocableView` after zeroing or sealing.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SecretBufError {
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

/// Lock-free atomic revocation scope bound to a material unit before its first byte (U7).
///
/// Control-thread revocation (attempt cancel, object withdrawal, or Epoch close) flips only
/// an `AtomicBool` — zero mutexes shared with workers, zero syscalls on the control thread.
#[derive(Clone, Debug)]
pub struct MaterialRevocationScope {
    epoch_revoked: Arc<AtomicBool>,
    attempt_revoked: Arc<AtomicBool>,
    object_revoked: Arc<AtomicBool>,
}

#[allow(dead_code)]
impl MaterialRevocationScope {
    /// Creates a scope backed by explicit lock-free atomic flags from Epoch, attempt, and object.
    pub fn from_flags(
        epoch_revoked: Arc<AtomicBool>,
        attempt_revoked: Arc<AtomicBool>,
        object_revoked: Arc<AtomicBool>,
    ) -> Self {
        Self {
            epoch_revoked,
            attempt_revoked,
            object_revoked,
        }
    }

    /// Creates a standalone unarmed scope (for non-attempt local uses).
    pub fn standalone() -> Self {
        Self {
            epoch_revoked: Arc::new(AtomicBool::new(false)),
            attempt_revoked: Arc::new(AtomicBool::new(false)),
            object_revoked: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Returns true if any transient-governing flag (Epoch, object, or attempt) is revoked.
    pub(super) fn is_revoked_transient(&self) -> bool {
        self.epoch_revoked.load(Ordering::SeqCst)
            || self.object_revoked.load(Ordering::SeqCst)
            || self.attempt_revoked.load(Ordering::SeqCst)
    }

    /// Returns true if any standing-governing flag (Epoch or object) is revoked.
    pub(super) fn is_revoked_standing(&self) -> bool {
        self.epoch_revoked.load(Ordering::SeqCst) || self.object_revoked.load(Ordering::SeqCst)
    }

    /// Marks the attempt flag revoked lock-free.
    pub(super) fn revoke_attempt(&self) {
        self.attempt_revoked.store(true, Ordering::SeqCst);
    }

    /// Marks the object flag revoked lock-free.
    pub(super) fn revoke_object(&self) {
        self.object_revoked.store(true, Ordering::SeqCst);
    }
}

const SLOT_ACTIVE: u8 = 0;
const SLOT_PROMOTED_STANDING: u8 = 1;
const SLOT_ZEROED: u8 = 2;

struct SecretSlot {
    bytes: Mutex<Vec<u8>>,
    /// Atomic lifecycle state: `ACTIVE -> PROMOTED_STANDING -> ZEROED` or `ACTIVE -> ZEROED` (U7).
    state: Arc<AtomicU8>,
    /// Lock-free scope flags (Epoch, attempt, object) checked on every read with zero shared lock.
    scope: Option<MaterialRevocationScope>,
    /// True ONLY after physical bytes in the live allocation (`bytes` or `SealedSecret`) have been
    /// overwritten with zeros and cleared (U7 / H11).
    scrubbed: Arc<AtomicBool>,
    sealed: AtomicBool,
    handed_off: AtomicBool,
    /// Test-only read-only observation set at `VerifiedFile::from_secret` after digest check (15:00Z).
    #[cfg(test)]
    verified_complete: AtomicBool,
    #[cfg(test)]
    complete_length: AtomicU64,
    /// Test-only live worker owner refcount (`MaterialUnit` + `SecretBuf` + `RevocableView`) (15:00Z).
    #[cfg(test)]
    live_worker_refs: AtomicUsize,
}

/// RAII worker-side owner reference to a `SecretSlot` that maintains exact `live_worker_refs`.
struct WorkerSlotRef(Arc<SecretSlot>);

impl WorkerSlotRef {
    fn new(slot: Arc<SecretSlot>) -> Self {
        #[cfg(test)]
        slot.live_worker_refs.fetch_add(1, Ordering::SeqCst);
        Self(slot)
    }

    fn arc(&self) -> &Arc<SecretSlot> {
        &self.0
    }
}

impl std::ops::Deref for WorkerSlotRef {
    type Target = SecretSlot;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl Clone for WorkerSlotRef {
    fn clone(&self) -> Self {
        Self::new(Arc::clone(&self.0))
    }
}

impl Drop for WorkerSlotRef {
    fn drop(&mut self) {
        #[cfg(test)]
        self.0.live_worker_refs.fetch_sub(1, Ordering::SeqCst);
    }
}

/// RAII guard that scrubs the backing secret allocation on drop if revoked while borrowed (U7).
struct WipeOnRelease<'a> {
    slot: &'a SecretSlot,
    guard: Option<MutexGuard<'a, Vec<u8>>>,
}

impl Drop for WipeOnRelease<'_> {
    fn drop(&mut self) {
        if let Some(mut guard) = self.guard.take() {
            if self.slot.is_revoked() {
                scrub_vec(&mut guard);
                self.slot.mark_slot_scrubbed_if_unsealed();
            }
            drop(guard);
        }
        if self.slot.is_revoked()
            && let Ok(mut guard) = self.slot.bytes.try_lock()
        {
            scrub_vec(&mut guard);
            self.slot.mark_slot_scrubbed_if_unsealed();
        }
    }
}

#[cfg_attr(not(test), allow(dead_code))]
impl SecretSlot {
    fn new(bytes: Vec<u8>, scope: Option<MaterialRevocationScope>) -> Self {
        let already_revoked = scope
            .as_ref()
            .is_some_and(MaterialRevocationScope::is_revoked_transient);
        let mut bytes = bytes;
        let (initial_state, initially_scrubbed) = if already_revoked {
            scrub_vec(&mut bytes);
            (SLOT_ZEROED, true)
        } else {
            (SLOT_ACTIVE, bytes.is_empty())
        };
        Self {
            bytes: Mutex::new(bytes),
            state: Arc::new(AtomicU8::new(initial_state)),
            scope,
            scrubbed: Arc::new(AtomicBool::new(initially_scrubbed)),
            sealed: AtomicBool::new(false),
            handed_off: AtomicBool::new(false),
            #[cfg(test)]
            verified_complete: AtomicBool::new(false),
            #[cfg(test)]
            complete_length: AtomicU64::new(0),
            #[cfg(test)]
            live_worker_refs: AtomicUsize::new(0),
        }
    }

    fn new_standing(
        bytes: Vec<u8>,
        state: Arc<AtomicU8>,
        scope: Option<MaterialRevocationScope>,
        scrubbed: Arc<AtomicBool>,
        #[cfg(test)] verified_complete: bool,
        #[cfg(test)] complete_length: u64,
    ) -> Self {
        Self {
            bytes: Mutex::new(bytes),
            state,
            scope,
            scrubbed,
            sealed: AtomicBool::new(false),
            handed_off: AtomicBool::new(true),
            #[cfg(test)]
            verified_complete: AtomicBool::new(verified_complete),
            #[cfg(test)]
            complete_length: AtomicU64::new(complete_length),
            #[cfg(test)]
            live_worker_refs: AtomicUsize::new(0),
        }
    }

    /// Returns true if this slot is logically revoked (explicit zero, Epoch close, object withdraw,
    /// or attempt cancel before promotion). Lock-free atomic read.
    fn is_revoked(&self) -> bool {
        let st = self.state.load(Ordering::SeqCst);
        if st == SLOT_ZEROED {
            return true;
        }
        let Some(scope) = &self.scope else {
            return false;
        };
        if st == SLOT_PROMOTED_STANDING {
            scope.is_revoked_standing()
        } else {
            scope.is_revoked_transient()
        }
    }

    /// Returns true ONLY after physical RAM bytes have been zeroed (never true for flag-only revoke
    /// or while a `SealedSecret` still holds live un-dropped delivery bytes; U7 / H11).
    fn is_scrubbed(&self) -> bool {
        self.scrubbed.load(Ordering::SeqCst)
    }

    /// Marks physical scrub complete ONLY if ownership of the byte allocation has not been
    /// transferred to a live `SealedSecret` (which sets `scrubbed = true` on its own `Drop`).
    fn mark_slot_scrubbed_if_unsealed(&self) {
        if !self.sealed.load(Ordering::SeqCst) {
            self.scrubbed.store(true, Ordering::SeqCst);
        }
    }

    /// Marks revoked and physically scrubs RAM bytes if uncontended (or on reader release).
    fn zero_now(&self) {
        self.state.store(SLOT_ZEROED, Ordering::SeqCst);
        #[cfg(test)]
        super::test_points::record_secret_zero_now_try_lock();
        if let Ok(mut guard) = self.bytes.try_lock() {
            scrub_vec(&mut guard);
            self.mark_slot_scrubbed_if_unsealed();
        }
    }

    /// Physically scrubs RAM bytes blocking only on this slot's own buffer (run in worker/scrub task).
    fn scrub_blocking(&self) {
        self.state.store(SLOT_ZEROED, Ordering::SeqCst);
        let mut guard = self
            .bytes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        scrub_vec(&mut guard);
        self.mark_slot_scrubbed_if_unsealed();
    }

    /// Zeroes an attempt-scoped secret unless already promoted into standing custody.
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
            self.mark_slot_scrubbed_if_unsealed();
        }
    }

    fn is_zeroed(&self) -> bool {
        self.is_revoked()
    }

    fn is_sealed(&self) -> bool {
        self.sealed.load(Ordering::SeqCst)
    }

    fn len(&self) -> usize {
        if self.is_revoked() {
            return 0;
        }
        self.bytes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len()
    }

    fn has_any_nonzero_byte(&self) -> bool {
        match self.bytes.try_lock() {
            Ok(guard) => guard.iter().any(|&b| b != 0),
            Err(_) => true,
        }
    }

    fn with_unsealed_bytes<R>(
        &self,
        f: impl FnOnce(&[u8]) -> R,
    ) -> Result<R, SecretBufError> {
        if self.is_revoked() {
            if let Ok(mut guard) = self.bytes.try_lock() {
                scrub_vec(&mut guard);
                self.mark_slot_scrubbed_if_unsealed();
            }
            return Err(SecretBufError::Zeroed);
        }
        let mut guard = self
            .bytes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if self.is_revoked() {
            scrub_vec(&mut guard);
            self.mark_slot_scrubbed_if_unsealed();
            return Err(SecretBufError::Zeroed);
        }
        if self.sealed.load(Ordering::SeqCst) {
            return Err(SecretBufError::AlreadySealed);
        }
        let holder = WipeOnRelease {
            slot: self,
            guard: Some(guard),
        };
        #[cfg(test)]
        super::test_points::hit_material_controlled_read_blocking();
        if self.is_revoked() {
            return Err(SecretBufError::Zeroed);
        }
        let slice = holder
            .guard
            .as_ref()
            .expect("wipe guard holds mutex")
            .as_slice();
        Ok(f(slice))
    }

    fn seal_for_delivery(&self) -> Result<SealedSecret, SecretBufError> {
        if self.is_revoked() {
            if let Ok(mut guard) = self.bytes.try_lock() {
                scrub_vec(&mut guard);
                self.mark_slot_scrubbed_if_unsealed();
            }
            return Err(SecretBufError::Zeroed);
        }
        let mut guard = self
            .bytes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if self.is_revoked() {
            scrub_vec(&mut guard);
            self.mark_slot_scrubbed_if_unsealed();
            return Err(SecretBufError::Zeroed);
        }
        if self.sealed.swap(true, Ordering::SeqCst) {
            return Err(SecretBufError::AlreadySealed);
        }
        let delivered = std::mem::take(&mut *guard);
        self.state.store(SLOT_ZEROED, Ordering::SeqCst);
        // U7 / H11: keep `scrubbed = false` until `SealedSecret::drop` wipes `delivered`!
        self.scrubbed.store(false, Ordering::SeqCst);
        Ok(SealedSecret {
            bytes: delivered,
            scrubbed: Arc::clone(&self.scrubbed),
        })
    }

    /// Moves the secret byte buffer OUT of this worker `SecretSlot` into an exclusively-owned
    /// `DeferredSecret` (ZERO shared `Arc<SecretSlot>` / `Mutex` reachable from the control loop;
    /// U7 / R2-5 P1).
    fn take_for_standing_commit(slot: &Arc<Self>) -> Result<DeferredSecret, SecretBufError> {
        if slot.is_revoked() {
            if let Ok(mut guard) = slot.bytes.try_lock() {
                scrub_vec(&mut guard);
                slot.mark_slot_scrubbed_if_unsealed();
            }
            return Err(SecretBufError::Zeroed);
        }
        let mut guard = slot
            .bytes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if slot.is_revoked() {
            scrub_vec(&mut guard);
            slot.mark_slot_scrubbed_if_unsealed();
            return Err(SecretBufError::Zeroed);
        }
        if slot.sealed.load(Ordering::SeqCst) || slot.handed_off.swap(true, Ordering::SeqCst) {
            return Err(SecretBufError::AlreadySealed);
        }
        let bytes = std::mem::take(&mut *guard);
        slot.sealed.store(true, Ordering::SeqCst);
        slot.scrubbed.store(false, Ordering::SeqCst);
        drop(guard);
        Ok(DeferredSecret {
            bytes,
            state: Arc::new(AtomicU8::new(SLOT_ACTIVE)),
            scope: slot.scope.clone(),
            scrubbed: Arc::clone(&slot.scrubbed),
            transferred: false,
            #[cfg(test)]
            live_owners: Arc::new(AtomicUsize::new(1)),
            #[cfg(test)]
            verified_complete: Arc::new(AtomicBool::new(
                slot.verified_complete.load(Ordering::SeqCst),
            )),
            #[cfg(test)]
            complete_length: Arc::new(AtomicU64::new(
                slot.complete_length.load(Ordering::SeqCst),
            )),
        })
    }
}

impl Drop for SecretSlot {
    fn drop(&mut self) {
        if !self.sealed.load(Ordering::SeqCst) {
            self.state.store(SLOT_ZEROED, Ordering::SeqCst);
        }
        let bytes = self
            .bytes
            .get_mut()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        scrub_vec(bytes);
        self.mark_slot_scrubbed_if_unsealed();
    }
}

/// Overwrites every byte in `buf` using volatile writes followed by a compiler fence.
impl ScrubbedBytes {
    pub fn scrub_slice(buf: &mut [u8]) {
        scrub_slice(buf)
    }
}

pub fn scrub_slice(buf: &mut [u8]) {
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
pub struct SecretBuf {
    slot: WorkerSlotRef,
    disarmed: AtomicBool,
}

#[allow(dead_code)]
impl SecretBuf {
    /// Creates a new unsealed `SecretBuf` taking ownership of secret bytes.
    pub fn new(bytes: Vec<u8>) -> Self {
        Self {
            slot: WorkerSlotRef::new(Arc::new(SecretSlot::new(bytes, None))),
            disarmed: AtomicBool::new(false),
        }
    }

    /// Creates a new unsealed `SecretBuf` bound to a lock-free `MaterialRevocationScope` (U7).
    pub fn new_scoped(bytes: Vec<u8>, scope: MaterialRevocationScope) -> Self {
        #[cfg(test)]
        super::test_points::hit_material_registration_blocking();
        let slot = Arc::new(SecretSlot::new(bytes, Some(scope)));
        #[cfg(test)]
        super::test_points::register_live_material_unit(
            "scoped-secret".to_owned(),
            super::test_points::MaterialUnitKind::ConversionOutput,
            SecretWipeObserver::from_slot(Arc::clone(&slot)),
        );
        Self {
            slot: WorkerSlotRef::new(slot),
            disarmed: AtomicBool::new(false),
        }
    }

    /// Creates a new unsealed `SecretBuf` taking ownership of a secret `String`.
    pub fn from_string(secret: String) -> Self {
        Self::new(secret.into_bytes())
    }

    /// Returns true if the buffer is revoked (flag set or zeroed); lock-free.
    pub fn is_revoked(&self) -> bool {
        self.slot.is_revoked()
    }

    /// Returns true ONLY after physical RAM bytes have been zeroed (never flag-only).
    pub fn is_scrubbed(&self) -> bool {
        self.slot.is_scrubbed()
    }

    /// Physically scrubs bytes on the calling worker task.
    pub fn scrub_now(&self) {
        self.slot.scrub_blocking();
    }

    /// Synchronously zeroes the underlying bytes without waiting for any worker pool.
    pub fn zero_now(&self) {
        self.slot.zero_now();
    }

    /// Returns whether the buffer has been zeroed.
    pub fn is_zeroed(&self) -> bool {
        self.slot.is_zeroed()
    }

    /// Returns whether the buffer has been sealed for final delivery.
    pub fn is_sealed(&self) -> bool {
        self.slot.is_sealed()
    }

    /// Returns the current unzeroed byte length (0 once zeroed or sealed).
    pub fn len(&self) -> usize {
        self.slot.len()
    }

    /// Returns true if the buffer currently holds zero bytes.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Internal `exec_core`-only unsealed read used solely by `credential_slots` validation.
    pub(super) fn with_unsealed_for_slot_check<R>(
        &self,
        f: impl FnOnce(&[u8]) -> R,
    ) -> Result<R, SecretBufError> {
        self.slot.with_unsealed_bytes(f)
    }

    /// Returns whether the unsealed buffer is valid UTF-8 without exposing or copying bytes (U7).
    pub fn is_valid_utf8(&self) -> Result<bool, SecretBufError> {
        self.slot
            .with_unsealed_bytes(|bytes| std::str::from_utf8(bytes).is_ok())
    }

    /// Seals and transfers the secret bytes once at the final delivery gate.
    ///
    /// The returned `SealedSecret` scrubs its bytes on drop; the source `SecretBuf`
    /// is simultaneously marked sealed and zeroed.
    pub fn seal_for_delivery(&self) -> Result<SealedSecret, SecretBufError> {
        self.slot.seal_for_delivery()
    }

    /// Returns a synchronous revocation handle for `HostControl` / `SecretRegistry`.
    pub(super) fn zero_handle(&self) -> SecretZeroHandle {
        SecretZeroHandle {
            slot: Arc::clone(self.slot.arc()),
        }
    }

    /// Returns a worker-facing `RevocableView` sharing the same zeroable slot.
    pub fn revocable_view(&self) -> RevocableView {
        RevocableView {
            slot: self.slot.clone(),
        }
    }

    /// Transfers custody of the underlying `SecretSlot` into a `(SecretZeroHandle, RevocableView)`
    /// pair without triggering `SecretBuf::drop`'s zeroing and without leaking an `Arc` refcount.
    pub fn into_handle_and_view(self) -> (SecretZeroHandle, RevocableView) {
        let handle = self.zero_handle();
        let view = self.revocable_view();
        self.disarmed.store(true, Ordering::SeqCst);
        (handle, view)
    }

    /// Duplicates an unsealed `SecretBuf` into a second revocable `SecretBuf` inside `staging`
    /// inheriting the SAME lock-free `MaterialRevocationScope` (U7 / SC6).
    pub fn try_duplicate_revocable(&self) -> Result<SecretBuf, SecretBufError> {
        let scope = self.slot.scope.clone();
        self.slot.with_unsealed_bytes(|b| match scope {
            Some(s) => SecretBuf::new_scoped(b.to_vec(), s),
            None => SecretBuf::new(b.to_vec()),
        })
    }

    /// Returns an independent observer for witnesses to check wipe status without exposing bytes.
    pub fn wipe_observer(&self) -> SecretWipeObserver {
        SecretWipeObserver::from_slot(Arc::clone(self.slot.arc()))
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

/// Exclusively-owned queued provider-material payload with lock-free bounded zeroing on `Drop`
/// (U7 / U8 / H12 / R2-5 P1).
///
/// Owns its `Vec<u8>` exclusively with ZERO `Arc<SecretSlot>` and ZERO `Mutex`: exactly one live
/// handle moves along the worker -> control-loop queue; dropping it (including on a refused send,
/// queue drain, or session shutdown) immediately zeroes its owned bytes without taking any lock.
pub struct DeferredSecret {
    bytes: Vec<u8>,
    state: Arc<AtomicU8>,
    scope: Option<MaterialRevocationScope>,
    scrubbed: Arc<AtomicBool>,
    transferred: bool,
    #[cfg(test)]
    live_owners: Arc<AtomicUsize>,
    #[cfg(test)]
    verified_complete: Arc<AtomicBool>,
    #[cfg(test)]
    complete_length: Arc<AtomicU64>,
}

fn is_state_revoked(state: &AtomicU8, scope: Option<&MaterialRevocationScope>) -> bool {
    let st = state.load(Ordering::SeqCst);
    if st == SLOT_ZEROED {
        return true;
    }
    let Some(scope) = scope else {
        return false;
    };
    if st == SLOT_PROMOTED_STANDING {
        scope.is_revoked_standing()
    } else {
        scope.is_revoked_transient()
    }
}

impl DeferredSecret {
    /// Returns true if the buffer is revoked (flag set or zeroed); lock-free.
    pub fn is_revoked(&self) -> bool {
        is_state_revoked(&self.state, self.scope.as_ref())
    }

    /// Marks this secret revoked lock-free without wiping inline (U7 / U8).
    pub(super) fn mark_revoked(&self) {
        self.state.store(SLOT_ZEROED, Ordering::SeqCst);
    }

    /// Promotes this exclusively-owned queued secret into standing custody on acceptance, moving
    /// its bytes into a fresh `StandingSecret` (never shared with worker-side staging handles).
    /// Returns `Err(self)` if already revoked so the caller can route it to off-loop scrub.
    pub(super) fn promote_to_standing_slot(mut self) -> Result<StandingSecret, Self> {
        if self.is_revoked() {
            self.state.store(SLOT_ZEROED, Ordering::SeqCst);
            return Err(self);
        }
        let promoted = self
            .state
            .compare_exchange(
                SLOT_ACTIVE,
                SLOT_PROMOTED_STANDING,
                Ordering::SeqCst,
                Ordering::SeqCst,
            )
            .is_ok();
        if !promoted
            || self
                .scope
                .as_ref()
                .is_some_and(MaterialRevocationScope::is_revoked_standing)
        {
            self.state.store(SLOT_ZEROED, Ordering::SeqCst);
            return Err(self);
        }
        let bytes = std::mem::take(&mut self.bytes);
        self.transferred = true;
        let slot = SecretSlot::new_standing(
            bytes,
            Arc::clone(&self.state),
            self.scope.clone(),
            Arc::clone(&self.scrubbed),
            #[cfg(test)]
            self.verified_complete.load(Ordering::SeqCst),
            #[cfg(test)]
            self.complete_length.load(Ordering::SeqCst),
        );
        Ok(StandingSecret {
            slot: WorkerSlotRef::new(Arc::new(slot)),
        })
    }

    /// Physically scrubs bytes (lock-free, consumes exclusive ownership).
    pub fn scrub_now(self) {
        drop(self);
    }
}

impl Drop for DeferredSecret {
    /// Lock-free exclusive zeroing on drop: zeroes owned bytes in bounded time without taking any
    /// lock and marks physical scrub complete (R2-5 P1).
    fn drop(&mut self) {
        #[cfg(test)]
        self.live_owners.fetch_sub(1, Ordering::SeqCst);
        if self.transferred {
            return;
        }
        self.state.store(SLOT_ZEROED, Ordering::SeqCst);
        scrub_vec(&mut self.bytes);
        self.scrubbed.store(true, Ordering::SeqCst);
    }
}

impl fmt::Debug for DeferredSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DeferredSecret")
            .field("zeroed", &self.is_revoked())
            .field("scrubbed", &self.scrubbed.load(Ordering::SeqCst))
            .finish()
    }
}

/// Standing provider secret accepted into `HostControl::TargetTable`, lending `RevocableView`s to
/// worker tasks while keeping a lock-free `Drop` on the control loop (U7 / U8 / R2-5).
pub(super) struct StandingSecret {
    slot: WorkerSlotRef,
}

impl StandingSecret {
    pub(super) fn mark_revoked(&self) {
        self.slot.state.store(SLOT_ZEROED, Ordering::SeqCst);
    }

    pub(super) fn revocable_view(&self) -> RevocableView {
        RevocableView {
            slot: self.slot.clone(),
        }
    }

    pub(super) fn scrub_now(self) {
        self.slot.scrub_blocking();
    }
}

impl Drop for StandingSecret {
    fn drop(&mut self) {
        self.slot.state.store(SLOT_ZEROED, Ordering::SeqCst);
    }
}

/// Off-loop physical scrub unit dispatched by `HostControl` cleanup actions (R2-5 P1/P2).
pub struct PendingSecretScrub(PendingSecretScrubInner);

enum PendingSecretScrubInner {
    Deferred(DeferredSecret),
    Standing(StandingSecret),
}

impl PendingSecretScrub {
    pub(super) fn from_deferred(secret: DeferredSecret) -> Self {
        Self(PendingSecretScrubInner::Deferred(secret))
    }

    pub(super) fn from_standing(standing: StandingSecret) -> Self {
        Self(PendingSecretScrubInner::Standing(standing))
    }

    /// Physically scrubs bytes on the owning off-loop cleanup worker.
    pub fn scrub_now(self) {
        match self.0 {
            PendingSecretScrubInner::Deferred(secret) => secret.scrub_now(),
            PendingSecretScrubInner::Standing(standing) => standing.scrub_now(),
        }
    }
}

impl fmt::Debug for PendingSecretScrub {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.0 {
            PendingSecretScrubInner::Deferred(secret) => f.debug_tuple("Deferred").field(secret).finish(),
            PendingSecretScrubInner::Standing(standing) => f
                .debug_struct("Standing")
                .field("zeroed", &standing.slot.is_zeroed())
                .finish(),
        }
    }
}

/// Final-delivery secret payload sealed out of a `SecretBuf`; zeroes on drop and ONLY THEN
/// flips the shared `scrubbed` completion flag (U7 / H11).
pub struct SealedSecret {
    bytes: Vec<u8>,
    scrubbed: Arc<AtomicBool>,
}

#[allow(dead_code)]
impl SealedSecret {
    /// Returns the sealed bytes strictly for final delivery.
    pub fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// Returns the sealed bytes as UTF-8 strictly for final delivery.
    pub fn as_str(&self) -> Result<&str, std::str::Utf8Error> {
        std::str::from_utf8(&self.bytes)
    }

    /// Returns the sealed byte length.
    pub fn len(&self) -> usize {
        self.bytes.len()
    }

    /// Returns true if the sealed payload is empty.
    pub fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }
}

impl Drop for SealedSecret {
    fn drop(&mut self) {
        scrub_vec(&mut self.bytes);
        self.scrubbed.store(true, Ordering::SeqCst);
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
pub struct SecretZeroHandle {
    slot: Arc<SecretSlot>,
}

#[allow(dead_code)]
impl SecretZeroHandle {
    /// Immediately scrubs the secret bytes in RAM without waiting for any worker pool.
    pub fn zero_now(&self) {
        self.slot.zero_now();
    }

    /// Immediately scrubs the secret bytes unless already promoted to accepted standing custody.
    pub fn zero_transient_now(&self) {
        self.slot.zero_transient_now();
    }

    /// Returns true once the underlying secret buffer has been wiped.
    pub fn is_zeroed(&self) -> bool {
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
pub struct RevocableView {
    slot: WorkerSlotRef,
}

#[allow(dead_code)]
impl RevocableView {
    /// Internal `exec_core`-only unsealed read used solely by `credential_slots` validation.
    pub(super) fn with_unsealed_for_slot_check<R>(
        &self,
        f: impl FnOnce(&[u8]) -> R,
    ) -> Result<R, SecretBufError> {
        self.slot.with_unsealed_bytes(f)
    }

    /// Returns whether the unsealed buffer is valid UTF-8 without exposing or copying bytes (U7 / B09).
    pub fn is_valid_utf8(&self) -> Result<bool, SecretBufError> {
        self.slot
            .with_unsealed_bytes(|bytes| std::str::from_utf8(bytes).is_ok())
    }

    /// Returns the unsealed byte length without exposing or copying bytes (U7 / B09).
    pub fn byte_len(&self) -> Result<usize, SecretBufError> {
        self.slot.with_unsealed_bytes(|bytes| bytes.len())
    }

    /// Verifies that the unsealed secret is non-empty and matches `expected_digest` (`sha256:...`) (U7 / B09).
    pub fn matches_non_empty_sha256(
        &self,
        expected_digest: &str,
    ) -> Result<bool, SecretBufError> {
        self.slot.with_unsealed_bytes(|bytes| {
            !bytes.is_empty() && format!("sha256:{:x}", Sha256::digest(bytes)) == expected_digest
        })
    }

    /// Compares unsealed UTF-8 bytes against `expected` without exposing or copying bytes (U7 / B09).
    pub fn equals_utf8(&self, expected: &str) -> Result<bool, SecretBufError> {
        self.slot
            .with_unsealed_bytes(|bytes| std::str::from_utf8(bytes) == Ok(expected))
    }

    /// Checks whether this unsealed secret occurs as a literal substring inside `haystack` (U7 / B09).
    pub fn contains_in_haystack(&self, haystack: &[u8]) -> Result<bool, SecretBufError> {
        self.slot.with_unsealed_bytes(|needle| {
            !needle.is_empty()
                && needle.len() <= haystack.len()
                && haystack
                    .windows(needle.len())
                    .any(|item| item == needle)
        })
    }

    /// Projects a static OpenShell provider instance directly from unsealed UTF-8 inside `staging`
    /// without exposing raw secret slices or generic closure accessors to callers (U7 / B09).
    #[allow(clippy::too_many_arguments)]
    pub fn project_provider_instance(
        &self,
        deployment: &str,
        workspace: &str,
        grant: &str,
        projection: &crate::contract::ProviderProjection,
        key: &str,
        expires_at_ms: Option<i64>,
    ) -> Result<
        Result<openshell_sdk::raw::proto::Provider, crate::contract::ProviderRefusal>,
        SecretBufError,
    > {
        self.slot.with_unsealed_bytes(|bytes| {
            let secret = std::str::from_utf8(bytes)
                .map_err(|_| crate::contract::ProviderRefusal::InvalidProjection)?;
            crate::contract::Contract::project_instance(
                deployment,
                workspace,
                grant,
                projection,
                key,
                secret,
                expires_at_ms,
            )
        })
    }

    /// Seals the secret once at the final delivery gate.
    pub fn seal_for_delivery(&self) -> Result<SealedSecret, SecretBufError> {
        self.slot.seal_for_delivery()
    }

    /// Hands off this attempt's revocable secret slot into a loop-safe standing-commit
    /// `DeferredSecret` for `HostControl` publication after activation proof (H-P5 / R9 / B6 / R2-5).
    /// The returned token remains attached to the attempt's revocation unit until `HostControl::publish`
    /// accepts it, and carries no locking `Drop`.
    pub fn take_for_standing_commit(&self) -> Result<DeferredSecret, SecretBufError> {
        SecretSlot::take_for_standing_commit(self.slot.arc())
    }

    /// Transfers custody of this view into a `PendingSecretScrub` for off-loop scrubbing (R2-5).
    pub(super) fn into_pending_scrub(self) -> PendingSecretScrub {
        PendingSecretScrub::from_standing(StandingSecret { slot: self.slot })
    }

    /// Synchronously zeroes the underlying secret buffer if still in transient attempt custody.
    pub fn zero_now(&self) {
        self.slot.zero_transient_now();
    }

    /// Physically scrubs RAM bytes on the calling worker task (U7 / H12).
    pub fn scrub_now(&self) {
        self.slot.scrub_blocking();
    }

    /// Returns true if the secret has been zeroed.
    pub fn is_zeroed(&self) -> bool {
        self.slot.is_zeroed()
    }

    /// Returns true if the secret has been sealed.
    pub fn is_sealed(&self) -> bool {
        self.slot.is_sealed()
    }

    /// Duplicates an unsealed `SecretBuf` into a second revocable `SecretBuf` inside `staging`
    /// inheriting the SAME lock-free `MaterialRevocationScope` (U7 / SC6).
    pub fn try_duplicate_revocable(&self) -> Result<SecretBuf, SecretBufError> {
        let scope = self.slot.scope.clone();
        self.slot.with_unsealed_bytes(|b| match scope {
            Some(s) => SecretBuf::new_scoped(b.to_vec(), s),
            None => SecretBuf::new(b.to_vec()),
        })
    }

    /// Returns true if revoked via flag or zeroing (lock-free).
    pub fn is_revoked(&self) -> bool {
        self.slot.is_revoked()
    }

    /// Returns true ONLY after physical RAM bytes have been zeroed.
    pub fn is_scrubbed(&self) -> bool {
        self.slot.is_scrubbed()
    }

    /// Returns an independent wipe observer for witness verification.
    pub fn wipe_observer(&self) -> SecretWipeObserver {
        SecretWipeObserver::from_slot(Arc::clone(self.slot.arc()))
    }
}

/// Transient byte buffer owned by staging that scrubs all bytes on drop (SC6).
pub struct ScrubbedBytes(Vec<u8>);

impl ScrubbedBytes {
    pub fn with_capacity(capacity: usize) -> Self {
        Self(Vec::with_capacity(capacity))
    }

    pub fn extend_from_slice(&mut self, bytes: &[u8]) {
        self.0.extend_from_slice(bytes);
    }

    pub fn as_slice(&self) -> &[u8] {
        &self.0
    }

    pub fn len(&self) -> usize {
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
        Arc::ptr_eq(self.slot.arc(), other.slot.arc())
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

#[cfg(test)]
struct DeferredObserverState {
    state: Arc<AtomicU8>,
    scope: Option<MaterialRevocationScope>,
    scrubbed: Arc<AtomicBool>,
    live_owners: Arc<AtomicUsize>,
    verified_complete: Arc<AtomicBool>,
    complete_length: Arc<AtomicU64>,
}

/// Independent observer for checking whether a `SecretBuf` is fully wiped (zeroed and no non-zero bytes).
#[derive(Clone)]
#[cfg_attr(not(test), allow(dead_code))]
pub struct SecretWipeObserver {
    slot: Arc<SecretSlot>,
    #[cfg(test)]
    deferred: Option<Arc<DeferredObserverState>>,
}

#[cfg_attr(not(test), allow(dead_code))]
impl SecretWipeObserver {
    fn from_slot(slot: Arc<SecretSlot>) -> Self {
        Self {
            slot,
            #[cfg(test)]
            deferred: None,
        }
    }

    /// Returns true iff the buffer has been physically scrubbed (never true for flag-only revoke, U7).
    pub fn is_wiped(&self) -> bool {
        #[cfg(test)]
        if let Some(obs) = &self.deferred {
            return obs.scrubbed.load(Ordering::SeqCst);
        }
        self.slot.is_scrubbed() && !self.slot.has_any_nonzero_byte()
    }

    /// Returns true if the buffer's lock-free revocation flag is set (reads already fail).
    pub fn is_revoked(&self) -> bool {
        #[cfg(test)]
        if let Some(obs) = &self.deferred {
            return is_state_revoked(&obs.state, obs.scope.as_ref());
        }
        self.slot.is_revoked()
    }

    /// Returns true if a real controlled read on this slot would currently be denied (12:39Z SUP-ANSWER).
    pub fn is_read_denied(&self) -> bool {
        #[cfg(test)]
        if self.deferred.is_some() {
            return self.is_revoked() || self.is_wiped();
        }
        self.slot.is_revoked() || self.slot.is_sealed()
    }
}

impl fmt::Debug for SecretWipeObserver {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SecretWipeObserver")
            .field("wiped", &self.is_wiped())
            .field("revoked", &self.is_revoked())
            .finish()
    }
}

/// Lock-free revocable streaming RAM material unit created BEFORE the first byte (U7).
///
/// Covers H2 streaming body chunks and conversion outputs uniformly:
/// - Revoke = atomic flag flip on `scope` (zero shared lock, zero syscall on control thread).
/// - Reads and writes fail at once once revoked.
/// - Physical scrub runs on drop or `scrub_now()` on the owning worker task; `is_scrubbed()`
///   becomes true ONLY after bytes are physically overwritten with zeros.
pub struct MaterialUnit {
    slot: WorkerSlotRef,
    max_bytes: usize,
    disarmed: AtomicBool,
}

#[allow(dead_code)]
impl MaterialUnit {
    /// Allocates an empty revocable material unit bound to `scope` BEFORE the first byte.
    pub fn new(
        scope: MaterialRevocationScope,
        max_bytes: usize,
        #[cfg_attr(not(test), allow(unused_variables))] label: impl Into<String>,
    ) -> Self {
        #[cfg(test)]
        super::test_points::hit_material_registration_blocking();
        let slot = Arc::new(SecretSlot::new(Vec::new(), Some(scope)));
        #[cfg(test)]
        {
            let label = label.into();
            let kind = if label.contains("chunk") || label.contains("h2") {
                super::test_points::MaterialUnitKind::ReceivedChunk
            } else {
                super::test_points::MaterialUnitKind::ConversionOutput
            };
            super::test_points::register_live_material_unit(
                label,
                kind,
                SecretWipeObserver::from_slot(Arc::clone(&slot)),
            );
        }
        Self {
            slot: WorkerSlotRef::new(slot),
            max_bytes,
            disarmed: AtomicBool::new(false),
        }
    }

    /// Appends one chunk while checking the lock-free revocation flag BEFORE and AFTER copy.
    pub fn write_chunk(&self, chunk: &[u8]) -> Result<(), SecretBufError> {
        if self.slot.is_revoked() {
            self.slot.scrub_blocking();
            return Err(SecretBufError::Zeroed);
        }
        let mut guard = self
            .slot
            .bytes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if self.slot.is_revoked() {
            scrub_vec(&mut guard);
            self.slot.scrubbed.store(true, Ordering::SeqCst);
            return Err(SecretBufError::Zeroed);
        }
        if guard.len().saturating_add(chunk.len()) > self.max_bytes {
            scrub_vec(&mut guard);
            self.slot.state.store(SLOT_ZEROED, Ordering::SeqCst);
            self.slot.scrubbed.store(true, Ordering::SeqCst);
            return Err(SecretBufError::Zeroed);
        }
        guard.extend_from_slice(chunk);
        if !guard.is_empty() {
            self.slot.scrubbed.store(false, Ordering::SeqCst);
        }
        if self.slot.is_revoked() {
            scrub_vec(&mut guard);
            self.slot.scrubbed.store(true, Ordering::SeqCst);
            return Err(SecretBufError::Zeroed);
        }
        Ok(())
    }

    /// Returns true if this unit is logically revoked (lock-free).
    pub fn is_revoked(&self) -> bool {
        self.slot.is_revoked()
    }

    /// Returns true ONLY after physical RAM bytes have been scrubbed.
    pub fn is_scrubbed(&self) -> bool {
        self.slot.is_scrubbed()
    }

    /// Returns an independent observer for wipe/revocation status.
    pub fn wipe_observer(&self) -> SecretWipeObserver {
        SecretWipeObserver::from_slot(Arc::clone(self.slot.arc()))
    }

    /// Physically scrubs this unit's RAM bytes on the owning worker task.
    pub fn scrub_now(&self) {
        self.slot.scrub_blocking();
    }

    /// Transfers this populated unit into a `SecretBuf` sharing the SAME `SecretSlot` (zero copy).
    pub fn into_secret_buf(self) -> Result<SecretBuf, SecretBufError> {
        if self.slot.is_revoked() {
            self.slot.scrub_blocking();
            return Err(SecretBufError::Zeroed);
        }
        self.disarmed.store(true, Ordering::SeqCst);
        Ok(SecretBuf {
            slot: self.slot.clone(),
            disarmed: AtomicBool::new(false),
        })
    }
}

impl Drop for MaterialUnit {
    fn drop(&mut self) {
        if !self.disarmed.load(Ordering::SeqCst) {
            self.slot.scrub_blocking();
        }
    }
}

/// Independent observer for checking whether a `StagedTempDir` has been cleaned off-loop.
#[derive(Clone, Debug)]
#[cfg_attr(not(test), allow(dead_code))]
pub struct StagedDirCleanupObserver {
    cleaned: Arc<AtomicBool>,
}

#[cfg_attr(not(test), allow(dead_code))]
impl StagedDirCleanupObserver {
    /// Returns true once `StagedTempDir::remove_now()` has succeeded.
    pub fn is_cleaned(&self) -> bool {
        self.cleaned.load(Ordering::SeqCst)
    }
}

/// Non-secret disk staging directory removed on the isolated cleanup lane before `AttemptExited` (D8).
#[derive(Debug)]
pub struct StagedTempDir {
    path: PathBuf,
    cleaned: Arc<AtomicBool>,
}

#[allow(dead_code)]
impl StagedTempDir {
    /// Creates a new owner-private (`0o700`) staging directory under `parent`.
    pub fn create(parent: &Path, prefix: &str) -> io::Result<Self> {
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
    pub(super) fn from_existing(path: PathBuf) -> Self {
        Self {
            path,
            cleaned: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Returns the root path of the staging directory.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Returns an independent observer for off-loop cleanup completion.
    pub fn cleanup_observer(&self) -> StagedDirCleanupObserver {
        StagedDirCleanupObserver {
            cleaned: Arc::clone(&self.cleaned),
        }
    }

    /// Writes a non-secret file inside the staging directory with `0o600` permissions.
    pub fn stage_file(&self, name: &str, bytes: &[u8]) -> io::Result<PathBuf> {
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
    pub(super) fn publish_file(&self, name: &str, destination: &Path) -> io::Result<()> {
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
    pub fn remove_now(&self) -> io::Result<()> {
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
    pub fn is_cleaned(&self) -> bool {
        self.cleaned.load(Ordering::SeqCst)
    }
}

impl Drop for StagedTempDir {
    fn drop(&mut self) {
        let _ = self.remove_now();
    }
}

/// A private partial file. Drop removes its complete request directory on every exit,
/// and scrubs/truncates any unsealed anonymous memory stage before closing its descriptor.
pub struct FileStage {
    file: File,
    directory: Option<PathBuf>,
    length: u64,
    maximum: u64,
    remaining: u64,
    sealed: bool,
    digest: Sha256,
}

impl FileStage {
    /// Reserves worst-case overlap before the first body write, on the supplied local disk.
    pub fn create(root: &Path, maximum: u64, overlap: u64) -> io::Result<Self> {
        let mut parent = PathBuf::new();
        for component in root.components() {
            parent.push(component);
            if !parent.exists() {
                match fs::DirBuilder::new().mode(0o700).create(&parent) {
                    Ok(()) => (),
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
                    Err(error) => return Err(error),
                }
            }
            if !fs::symlink_metadata(&parent)?.file_type().is_dir() {
                return Err(file_stage_invalid());
            }
        }
        let directory_fd = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(root)?;
        let wanted = maximum
            .checked_add(overlap)
            .and_then(|bytes| bytes.checked_add(65_536))
            .ok_or_else(file_stage_invalid)?;
        let mut reserved = FILE_STAGE_RESERVED_BYTES
            .lock()
            .map_err(|_| file_stage_invalid())?;
        let next_reserved = reserved.checked_add(wanted).ok_or_else(file_stage_invalid)?;
        require_file_stage_capacity(&directory_fd, next_reserved)?;
        let mut random = [0_u8; 24];
        SystemRandom::new()
            .fill(&mut random)
            .map_err(|_| file_stage_invalid())?;
        let directory = root.join(
            random
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>(),
        );
        fs::DirBuilder::new().mode(0o700).create(&directory)?;
        let file = match OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(directory.join("partial"))
        {
            Ok(file) => file,
            Err(error) => {
                let _ = fs::remove_dir(&directory);
                return Err(error);
            }
        };
        *reserved = next_reserved;
        Ok(Self {
            file,
            directory: Some(directory),
            length: 0,
            maximum,
            remaining: wanted,
            sealed: false,
            digest: Sha256::new(),
        })
    }

    /// Stages credential carriage only in a sealed anonymous memory inode.
    /// No disk reservation or pathname is created for this private branch.
    pub fn create_memory(maximum: u64) -> io::Result<Self> {
        if maximum > crate::contract::Contract::EVIDENCE_BYTES {
            return Err(file_stage_invalid());
        }
        let raw = unsafe {
            libc::memfd_create(
                c"openkit-private-import".as_ptr(),
                libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING,
            )
        };
        if raw < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            file: unsafe { File::from_raw_fd(raw) },
            directory: None,
            length: 0,
            maximum,
            remaining: 0,
            sealed: false,
            digest: Sha256::new(),
        })
    }

    /// Verifies a complete source before a helper or a retained result can use it.
    pub fn complete(mut self, expected: Option<(u64, &str)>) -> io::Result<VerifiedFile> {
        self.file.sync_all()?;
        if let Some(directory) = &self.directory {
            require_file_stage_capacity(
                &File::open(directory)?,
                *FILE_STAGE_RESERVED_BYTES
                    .lock()
                    .map_err(|_| file_stage_invalid())?,
            )?;
        }
        let digest = format!("sha256:{:x}", self.digest.clone().finalize());
        if expected.is_some_and(|(length, hash)| length != self.length || hash != digest) {
            return Err(file_stage_invalid());
        }
        self.file.seek(SeekFrom::Start(0))?;
        if let Some(directory) = &self.directory {
            fs::rename(directory.join("partial"), directory.join("payload"))?;
            File::open(directory)?.sync_all()?;
        } else {
            if unsafe {
                libc::fcntl(
                    self.file.as_raw_fd(),
                    libc::F_ADD_SEALS,
                    libc::F_SEAL_WRITE
                        | libc::F_SEAL_GROW
                        | libc::F_SEAL_SHRINK
                        | libc::F_SEAL_SEAL,
                )
            } != 0
            {
                return Err(file_stage_invalid());
            }
            self.sealed = true;
        }
        Ok(VerifiedFile {
            backing: VerifiedBacking::File(self),
            digest,
            revoked: Arc::new(AtomicBool::new(false)),
        })
    }

    /// Returns actual bytes, used to refuse nonempty optional absence or helper refusal.
    pub fn length(&self) -> u64 {
        self.length
    }

    /// Verifies a complete source while deferring anonymous memory seals until delivery gate entry.
    pub fn complete_unsealed(
        mut self,
        expected: Option<(u64, &str)>,
    ) -> io::Result<VerifiedFile> {
        self.file.sync_all()?;
        if let Some(directory) = &self.directory {
            require_file_stage_capacity(
                &File::open(directory)?,
                *FILE_STAGE_RESERVED_BYTES
                    .lock()
                    .map_err(|_| file_stage_invalid())?,
            )?;
        }
        let digest = format!("sha256:{:x}", self.digest.clone().finalize());
        if expected.is_some_and(|(length, hash)| length != self.length || hash != digest) {
            return Err(file_stage_invalid());
        }
        self.file.seek(SeekFrom::Start(0))?;
        if let Some(directory) = &self.directory {
            fs::rename(directory.join("partial"), directory.join("payload"))?;
            File::open(directory)?.sync_all()?;
        }
        Ok(VerifiedFile {
            backing: VerifiedBacking::File(self),
            digest,
            revoked: Arc::new(AtomicBool::new(false)),
        })
    }
}

fn scrub_and_truncate_memfd(file: &mut File, length: u64) {
    if length > 0 && file.seek(SeekFrom::Start(0)).is_ok() {
        let zeros = [0_u8; crate::contract::Contract::CHUNK_BYTES];
        let mut left = length;
        while left > 0 {
            let chunk = left.min(zeros.len() as u64) as usize;
            if file.write_all(&zeros[..chunk]).is_err() {
                break;
            }
            left -= chunk as u64;
        }
    }
    let _ = file.set_len(0);
}

impl Write for FileStage {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > crate::contract::Contract::CHUNK_BYTES || bytes.len() as u64 > self.maximum - self.length {
            return Err(file_stage_invalid());
        }
        let written = self.file.write(bytes)?;
        self.digest.update(&bytes[..written]);
        self.length += written as u64;
        if self.directory.is_some() {
            self.remaining -= written as u64;
            *FILE_STAGE_RESERVED_BYTES
                .lock()
                .map_err(|_| file_stage_invalid())? -= written as u64;
        }
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

impl Drop for FileStage {
    fn drop(&mut self) {
        if let Some(directory) = &self.directory {
            if fs::remove_dir_all(directory).is_ok()
                && let Ok(mut reserved) = FILE_STAGE_RESERVED_BYTES.lock()
            {
                *reserved -= self.remaining;
            }
        } else if !self.sealed && self.length > 0 {
            if self.file.metadata().is_ok_and(|meta| meta.len() > 0) {
                scrub_and_truncate_memfd(&mut self.file, self.length);
            } else {
                let _ = self.file.set_len(0);
            }
        }
    }
}

enum VerifiedBacking {
    File(FileStage),
    Secret { secret: SecretBuf, length: u64 },
}

/// Complete exact body retained on disk, sealed memfd, or lock-free revocable RAM `SecretBuf`.
pub struct VerifiedFile {
    backing: VerifiedBacking,
    digest: String,
    revoked: Arc<AtomicBool>,
}

impl VerifiedFile {
    /// Wraps a verified lock-free revocable `SecretBuf` streamed directly from H2 chunks (U7).
    pub fn from_secret(secret: SecretBuf, digest: String, length: u64) -> Self {
        #[cfg(test)]
        {
            secret.slot.complete_length.store(length, Ordering::SeqCst);
            secret.slot.verified_complete.store(true, Ordering::SeqCst);
        }
        Self {
            backing: VerifiedBacking::Secret { secret, length },
            digest,
            revoked: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Consumes this `VerifiedFile` and returns its live `SecretBuf` if backed by RAM material (U7).
    #[allow(clippy::result_large_err)]
    pub fn into_secret_buf(self) -> Result<SecretBuf, Self> {
        match self.backing {
            VerifiedBacking::Secret { secret, .. } => Ok(secret),
            VerifiedBacking::File(_) => Err(self),
        }
    }

    /// Reopens and rehashes the same single-link regular file before each delivery attempt.
    pub fn reader(&self) -> io::Result<File> {
        if self.revoked.load(Ordering::SeqCst) {
            return Err(file_stage_invalid());
        }
        let VerifiedBacking::File(stage) = &self.backing else {
            return Err(file_stage_invalid());
        };
        let mut file = if let Some(directory) = &stage.directory {
            OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW)
                .open(directory.join("payload"))?
        } else {
            stage.file.try_clone()?
        };
        file.seek(SeekFrom::Start(0))?;
        let before = file.metadata()?;
        if !before.is_file()
            || before.nlink() != if stage.directory.is_some() { 1 } else { 0 }
            || before.len() != self.length()
        {
            return Err(file_stage_invalid());
        }
        let mut hash = Sha256::new();
        let mut buffer = [0_u8; crate::contract::Contract::CHUNK_BYTES];
        let mut read = 0_u64;
        while read < self.length() {
            let wanted = (self.length() - read).min(crate::contract::Contract::CHUNK_BYTES as u64) as usize;
            let count = file.read(&mut buffer[..wanted])?;
            if count == 0 {
                return Err(file_stage_invalid());
            }
            hash.update(&buffer[..count]);
            read += count as u64;
        }
        let after = file.metadata()?;
        if before.dev() != after.dev()
            || before.ino() != after.ino()
            || after.len() != before.len()
            || after.nlink() != before.nlink()
            || before.mtime() != after.mtime()
            || before.mtime_nsec() != after.mtime_nsec()
            || before.ctime() != after.ctime()
            || before.ctime_nsec() != after.ctime_nsec()
            || format!("sha256:{:x}", hash.finalize()) != self.digest
        {
            return Err(file_stage_invalid());
        }
        file.seek(SeekFrom::Start(0))?;
        Ok(file)
    }

    /// Actual immutable body size.
    pub fn length(&self) -> u64 {
        match &self.backing {
            VerifiedBacking::File(stage) => stage.length,
            VerifiedBacking::Secret { length, .. } => *length,
        }
    }

    /// Digest of the exact body, independent of transfer framing.
    pub fn digest(&self) -> &str {
        &self.digest
    }

    /// Applies immutable seals to an unsealed anonymous memory inode immediately before delivery.
    pub fn seal_for_delivery(&mut self) -> io::Result<()> {
        if self.revoked.load(Ordering::SeqCst) {
            return Err(file_stage_invalid());
        }
        let VerifiedBacking::File(stage) = &mut self.backing else {
            return Ok(());
        };
        if stage.directory.is_some() || stage.sealed {
            return Ok(());
        }
        if unsafe {
            libc::fcntl(
                stage.file.as_raw_fd(),
                libc::F_ADD_SEALS,
                libc::F_SEAL_WRITE
                    | libc::F_SEAL_GROW
                    | libc::F_SEAL_SHRINK
                    | libc::F_SEAL_SEAL,
            )
        } != 0
        {
            return Err(file_stage_invalid());
        }
        stage.sealed = true;
        Ok(())
    }
}

/// One completely admitted source entry for the existing reference import.
#[allow(clippy::large_enum_variant)]
pub enum ImportEntry {
    /// Exact verified bytes and the normalized executable fact.
    File {
        /// Only worker-supply files may be executable.
        executable: bool,
        /// Staged bytes with verified digest and length.
        file: VerifiedFile,
    },
    /// A declared worker-supply directory with no file payload or metadata.
    Directory,
}

fn file_stage_invalid() -> io::Error {
    io::Error::other("File carriage integrity verification failed.")
}

fn require_file_stage_capacity(directory: &File, reserved: u64) -> io::Result<()> {
    let mut state = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    if unsafe { libc::fstatvfs(directory.as_raw_fd(), state.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let state = unsafe { state.assume_init() };
    let available = u128::from(state.f_bavail) * u128::from(state.f_frsize);
    if available < u128::from(FILE_STAGE_RESERVE_BYTES) + u128::from(reserved) {
        return Err(io::Error::other("File carriage capacity unavailable."));
    }
    Ok(())
}

#[cfg(test)]
mod fixtures;

#[cfg(test)]
#[path = "u3_material_port_tests.rs"]
mod u3_material_port_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_buf_zeroes_on_withdrawal_seal_and_drop() {
        // 1. Synchronous zeroing through withdrawal handle.
        let buf = SecretBuf::from_string("super-secret-token".to_owned());
        let handle = buf.zero_handle();
        let observer = buf.wipe_observer();
        assert!(!observer.is_wiped());
        assert_eq!(buf.len(), "super-secret-token".len());
        assert_eq!(buf.equals_utf8("super-secret-token"), Ok(true));

        handle.zero_now();
        assert!(observer.is_wiped());
        assert!(buf.is_zeroed());
        assert_eq!(buf.len(), 0);
        assert_eq!(buf.is_valid_utf8(), Err(SecretBufError::Zeroed));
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
        assert!(!observer2.is_wiped());
        assert!(matches!(
            buf2.seal_for_delivery(),
            Err(SecretBufError::Zeroed)
        ));
        drop(sealed);
        assert!(observer2.is_wiped());

        // 3. Automatic zeroing on drop.
        let buf3 = SecretBuf::from_string("drop-secret".to_owned());
        let observer3 = buf3.wipe_observer();
        assert!(!observer3.is_wiped());
        drop(buf3);
        assert!(observer3.is_wiped());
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

}
