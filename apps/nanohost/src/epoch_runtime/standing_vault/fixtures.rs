//! Test-only fixtures for holding the live session `StandingResourceVault` mutex off-loop (U8).
#![allow(clippy::disallowed_methods, clippy::disallowed_types, dead_code)]

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak, mpsc};
use std::time::{Duration, Instant};

use super::{StandingResourceVault, VaultInner};

static LIVE_VAULT: Mutex<Option<Weak<Mutex<VaultInner>>>> = Mutex::new(None);

pub(super) fn register_live_vault(vault: &StandingResourceVault) {
    *LIVE_VAULT.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::downgrade(&vault.inner));
}

impl StandingResourceVault {
    pub fn spawn_live_vault_hold(
        max_hold: Duration,
    ) -> (
        Arc<AtomicBool>,
        Arc<AtomicBool>,
        mpsc::SyncSender<()>,
        std::thread::JoinHandle<()>,
    ) {
        let held = Arc::new(AtomicBool::new(false));
        let released = Arc::new(AtomicBool::new(false));
        let (release_tx, release_rx) = mpsc::sync_channel::<()>(1);
        let held_bg = Arc::clone(&held);
        let released_bg = Arc::clone(&released);
        let thread = std::thread::Builder::new()
            .name("test-vault-holder".to_owned())
            .spawn(move || {
                let deadline = Instant::now() + max_hold;
                let inner = loop {
                    let maybe = LIVE_VAULT
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .as_ref()
                        .and_then(Weak::upgrade);
                    if let Some(arc) = maybe {
                        break arc;
                    }
                    if Instant::now() >= deadline {
                        released_bg.store(true, Ordering::SeqCst);
                        return;
                    }
                    match release_rx.recv_timeout(Duration::from_millis(5)) {
                        Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                            released_bg.store(true, Ordering::SeqCst);
                            return;
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {}
                    }
                };
                let _guard = inner.lock().unwrap_or_else(|e| e.into_inner());
                held_bg.store(true, Ordering::SeqCst);
                let remaining = deadline.saturating_duration_since(Instant::now());
                let _ = release_rx.recv_timeout(remaining);
                drop(_guard);
                released_bg.store(true, Ordering::SeqCst);
            })
            .expect("spawn test-vault-holder thread");
        (held, released, release_tx, thread)
    }

    /// Test-only snapshot of live standing counts `(carriers, credential_views, bootstraps)`.
    pub fn standing_counts(&self) -> (usize, usize, usize) {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        (
            guard.carriers.len(),
            guard.credential_views.len(),
            guard.bootstraps.len(),
        )
    }
}
