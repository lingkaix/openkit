//! Single owner of heavy standing Sandbox resources inside `epoch_runtime` (U4 / U8 / U10 R4).
//!
//! `exec_core::HostControl` holds ONLY lightweight lock-free `StandingCustodyHandle` tokens.
//! Actual heavy objects (`CredentialCarrier`, `OpenSandboxBridge`, `WorkerBootstrapMonitor`,
//! `CredentialMountView`) live here and are discarded off the control loop when retired.

// Owner of standing resource vault lock-protected handle table.
#![allow(clippy::disallowed_types)]

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use crate::exec_core::{StandingCustodyHandle, StandingCustodyId};

use super::credential_carrier::{CredentialCarrier, CredentialMountView};
use super::openshell_client::WorkerBootstrapMonitor;
use super::sandbox_bridge::OpenSandboxBridge;

#[derive(Default)]
struct VaultInner {
    carriers: BTreeMap<StandingCustodyId, CredentialCarrier>,
    bridges: BTreeMap<StandingCustodyId, (OpenSandboxBridge, Arc<AtomicBool>)>,
    bootstraps: BTreeMap<StandingCustodyId, (WorkerBootstrapMonitor, Arc<AtomicBool>)>,
    credential_views: BTreeMap<StandingCustodyId, CredentialMountView>,
}

/// Process-local vault holding heavy standing Sandbox handles keyed by `StandingCustodyId`.
#[derive(Clone, Default)]
pub struct StandingResourceVault {
    inner: Arc<Mutex<VaultInner>>,
}

impl StandingResourceVault {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a `CredentialCarrier` and its immutable `CredentialMountView`, returning
    /// `(carrier_custody_handle, credential_view_custody_id)`.
    pub fn store_carrier(
        &self,
        carrier: CredentialCarrier,
    ) -> (StandingCustodyHandle, StandingCustodyId) {
        let view = carrier.mount_view();
        let carrier_id = StandingCustodyId::allocate();
        let view_id = StandingCustodyId::allocate();
        let handle = StandingCustodyHandle::new(carrier_id);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.carriers.insert(carrier_id, carrier);
        guard.credential_views.insert(view_id, view);
        (handle, view_id)
    }

    /// Borrows a lent `CredentialCarrier` by its custody handle for a worker attempt.
    pub fn take_carrier(&self, handle: &StandingCustodyHandle) -> Option<CredentialCarrier> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.carriers.remove(&handle.id())
    }

    /// Verifies live credential mounts on a standing carrier by its custody handle.
    pub fn verify_carrier_mounts(
        &self,
        handle: &StandingCustodyHandle,
        observations: &serde_json::Value,
    ) -> Result<(), &'static str> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let carrier = guard
            .carriers
            .get(&handle.id())
            .ok_or("credential carrier custody unavailable")?;
        carrier.verify_mounts(observations)
    }

    /// Restores a lent `CredentialCarrier` back under its existing custody handle.
    pub fn restore_carrier(
        &self,
        handle: &StandingCustodyHandle,
        carrier: CredentialCarrier,
    ) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.carriers.insert(handle.id(), carrier);
    }

    /// Registers an `OpenSandboxBridge`, returning its lightweight `StandingCustodyHandle`.
    pub fn store_bridge(&self, bridge: OpenSandboxBridge) -> StandingCustodyHandle {
        let id = StandingCustodyId::allocate();
        let handle = StandingCustodyHandle::with_probe(id, bridge.liveness_probe());
        let alive = handle.alive_flag();
        alive.store(bridge.harness_ready(), Ordering::Release);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.bridges.insert(id, (bridge, alive));
        handle
    }

    /// Borrows a lent `OpenSandboxBridge` by its custody handle for Stop/close.
    pub fn take_bridge(&self, handle: &StandingCustodyHandle) -> Option<OpenSandboxBridge> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.bridges.remove(&handle.id()).map(|(b, _)| b)
    }

    /// Restores an unclosed `OpenSandboxBridge` back under its custody handle.
    pub fn restore_bridge(&self, handle: &StandingCustodyHandle, bridge: OpenSandboxBridge) {
        let alive = handle.alive_flag();
        alive.store(bridge.harness_ready(), Ordering::Release);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.bridges.insert(handle.id(), (bridge, alive));
    }

    /// Registers a standing `WorkerBootstrapMonitor`, returning its lightweight custody handle.
    pub fn store_bootstrap(&self, monitor: WorkerBootstrapMonitor) -> StandingCustodyHandle {
        let id = StandingCustodyId::allocate();
        let handle = StandingCustodyHandle::with_probe(id, monitor.liveness_probe());
        let alive = handle.alive_flag();
        alive.store(monitor.is_live(), Ordering::Release);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.bootstraps.insert(id, (monitor, alive));
        handle
    }

    /// Looks up a cloned `CredentialMountView` for off-loop readiness census.
    pub(super) fn credential_view(&self, id: StandingCustodyId) -> Option<CredentialMountView> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.credential_views.get(&id).cloned()
    }

    /// Updates atomic liveness flags on all standing bridge/monitor handles before T16 poll.
    pub fn sync_health_flags(&self) {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        for (bridge, alive) in guard.bridges.values() {
            alive.store(bridge.harness_ready(), Ordering::Release);
        }
        for (monitor, alive) in guard.bootstraps.values() {
            alive.store(monitor.is_live(), Ordering::Release);
        }
    }

    /// Discards retired heavy standing objects (calling `discard_after_sandbox_deletion` on
    /// monitors). Should be invoked off the control loop or on a dedicated cleanup task.
    pub fn retire_custody_ids(&self, ids: &[StandingCustodyId]) {
        let (carriers, bridges, monitors, views) = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let mut carriers = Vec::new();
            let mut bridges = Vec::new();
            let mut monitors = Vec::new();
            let mut views = Vec::new();
            for id in ids {
                if let Some(c) = guard.carriers.remove(id) {
                    carriers.push(c);
                }
                if let Some((b, alive)) = guard.bridges.remove(id) {
                    alive.store(false, Ordering::Release);
                    bridges.push(b);
                }
                if let Some((m, alive)) = guard.bootstraps.remove(id) {
                    alive.store(false, Ordering::Release);
                    monitors.push(m);
                }
                if let Some(v) = guard.credential_views.remove(id) {
                    views.push(v);
                }
            }
            (carriers, bridges, monitors, views)
        };
        for monitor in monitors {
            monitor.discard_after_sandbox_deletion();
        }
        drop(bridges);
        drop(carriers);
        drop(views);
    }
}
