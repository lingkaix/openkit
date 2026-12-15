//! Test-only fixtures for `exec_core::staging`.

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use super::{
    DeferredSecret, SecretBuf, SecretBufError, SecretWipeObserver, VerifiedBacking, VerifiedFile,
};

impl DeferredSecret {
    pub(crate) fn from_secret_for_test(buf: SecretBuf) -> Self {
        buf.disarmed.store(true, Ordering::SeqCst);
        Self {
            slot: buf.slot.clone(),
        }
    }

    pub(crate) fn wipe_observer(&self) -> SecretWipeObserver {
        SecretWipeObserver {
            slot: Arc::clone(self.slot.arc()),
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
        if self.slot.verified_complete.load(Ordering::SeqCst) {
            Some(self.slot.complete_length.load(Ordering::SeqCst))
        } else {
            None
        }
    }

    pub(crate) fn live_worker_refs(&self) -> usize {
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
