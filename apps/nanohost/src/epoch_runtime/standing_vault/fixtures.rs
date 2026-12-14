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

/// Guard holding the live session `StandingResourceVault` mutex on an off-loop OS thread until
/// dropped or `max_hold` elapses (U8 long-held vault lock test fixture).
pub struct VaultHoldGuard {
    held: Arc<AtomicBool>,
    released: Arc<AtomicBool>,
    release_tx: Option<mpsc::SyncSender<()>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl VaultHoldGuard {
    /// Returns true once the off-loop thread has acquired the live session vault mutex.
    pub fn held(&self) -> bool {
        self.held.load(Ordering::SeqCst)
    }

    /// Returns true once the off-loop thread has released the live session vault mutex.
    pub fn released(&self) -> bool {
        self.released.load(Ordering::SeqCst)
    }
}

impl Drop for VaultHoldGuard {
    fn drop(&mut self) {
        if let Some(tx) = self.release_tx.take() {
            let _ = tx.try_send(());
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Acquires and holds the live session `StandingResourceVault` mutex on a dedicated off-loop
/// thread until the returned `VaultHoldGuard` is dropped or `max_hold` elapses.
pub fn hold_session_vault(max_hold: Duration) -> VaultHoldGuard {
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
    VaultHoldGuard {
        held,
        released,
        release_tx: Some(release_tx),
        thread: Some(thread),
    }
}
