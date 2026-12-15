//! Test-only fixtures for `exec_core::staging`.

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};

use super::{
    DeferredObserverState, DeferredSecret, SecretBuf, SecretBufError, SecretSlot,
    SecretWipeObserver, VerifiedBacking, VerifiedFile,
};

impl DeferredSecret {
    pub(crate) fn from_secret_for_test(buf: SecretBuf) -> Self {
        buf.disarmed.store(true, Ordering::SeqCst);
        let bytes = {
            let mut guard = buf
                .slot
                .bytes
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let taken = std::mem::take(&mut *guard);
            buf.slot.sealed.store(true, Ordering::SeqCst);
            buf.slot.scrubbed.store(false, Ordering::SeqCst);
            taken
        };
        Self {
            bytes,
            state: Arc::clone(&buf.slot.state),
            scope: buf.slot.scope.clone(),
            scrubbed: Arc::clone(&buf.slot.scrubbed),
            transferred: false,
            live_owners: Arc::new(AtomicUsize::new(1)),
            verified_complete: Arc::new(AtomicBool::new(
                buf.slot.verified_complete.load(Ordering::SeqCst),
            )),
            complete_length: Arc::new(AtomicU64::new(
                buf.slot.complete_length.load(Ordering::SeqCst),
            )),
        }
    }

    pub(crate) fn wipe_observer(&self) -> SecretWipeObserver {
        SecretWipeObserver {
            slot: Arc::new(SecretSlot::new(Vec::new(), None)),
            deferred: Some(Arc::new(DeferredObserverState {
                state: Arc::clone(&self.state),
                scope: self.scope.clone(),
                scrubbed: Arc::clone(&self.scrubbed),
                live_owners: Arc::clone(&self.live_owners),
                verified_complete: Arc::clone(&self.verified_complete),
                complete_length: Arc::clone(&self.complete_length),
            })),
        }
    }
}

impl SecretBuf {
    pub(crate) fn equals_utf8(&self, expected: &str) -> Result<bool, SecretBufError> {
        self.slot
            .with_unsealed_bytes(|bytes| std::str::from_utf8(bytes) == Ok(expected))
    }
}

impl SecretWipeObserver {
    pub(crate) fn complete_len(&self) -> Option<u64> {
        if let Some(obs) = &self.deferred {
            return if obs.verified_complete.load(Ordering::SeqCst) {
                Some(obs.complete_length.load(Ordering::SeqCst))
            } else {
                None
            };
        }
        if self.slot.verified_complete.load(Ordering::SeqCst) {
            Some(self.slot.complete_length.load(Ordering::SeqCst))
        } else {
            None
        }
    }

    pub(crate) fn live_worker_refs(&self) -> usize {
        if let Some(obs) = &self.deferred {
            return obs.live_owners.load(Ordering::SeqCst);
        }
        self.slot.live_worker_refs.load(Ordering::SeqCst)
    }
}

impl VerifiedFile {
    pub(crate) fn stage_directory_for_test(&self) -> Option<&Path> {
        match &self.backing {
            VerifiedBacking::File(stage) => stage.directory.as_deref(),
            VerifiedBacking::Secret { .. } => None,
        }
    }
}
