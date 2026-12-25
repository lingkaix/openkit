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
use super::fault::{EpochFault, FenceCompletionLatch};
use super::openshell_client::{
    LifecycleEffectKind, LifecycleEffectRequest, LifecycleEffectResult, NanoHostOpenShellClient,
    WorkerBootstrapMonitor, WorkerBootstrapRequest,
};
use super::route_projection::OuterRouteProjection;
use super::sandbox_bridge::OpenSandboxBridge;

#[derive(Default)]
struct VaultInner {
    carriers: BTreeMap<StandingCustodyId, CredentialCarrier>,
    bridges: BTreeMap<StandingCustodyId, (OpenSandboxBridge, Arc<AtomicBool>)>,
    bootstraps: BTreeMap<StandingCustodyId, (WorkerBootstrapMonitor, Arc<AtomicBool>)>,
    credential_views: BTreeMap<StandingCustodyId, CredentialMountView>,
    epoch_fence: Option<(
        std::sync::mpsc::SyncSender<Option<EpochFault>>,
        FenceCompletionLatch,
    )>,
}

/// Process-local vault holding heavy standing Sandbox handles keyed by `StandingCustodyId`.
#[derive(Clone, Default)]
pub struct StandingResourceVault {
    inner: Arc<Mutex<VaultInner>>,
}

impl StandingResourceVault {
    pub fn new() -> Self {
        let vault = Self::default();
        #[cfg(test)]
        fixtures::register_live_vault(&vault);
        vault
    }

    /// Registers a `CredentialCarrier` and its immutable `CredentialMountView`, returning
    /// `(carrier_custody_handle, credential_view_custody_id)`.
    pub fn store_carrier(
        &self,
        carrier: CredentialCarrier,
    ) -> (StandingCustodyHandle, StandingCustodyId) {
        let view = carrier.mount_view();
        let view_id = StandingCustodyId::allocate();
        let handle = self.hold_carrier(carrier);
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.credential_views.insert(view_id, view);
        (handle, view_id)
    }

    /// Keeps the `CredentialCarrier` of a Sandbox without a proved Create, only for its Stop.
    pub fn hold_carrier(&self, carrier: CredentialCarrier) -> StandingCustodyHandle {
        let handle = StandingCustodyHandle::new(StandingCustodyId::allocate());
        self.restore_carrier(&handle, carrier);
        handle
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
    pub fn restore_carrier(&self, handle: &StandingCustodyHandle, carrier: CredentialCarrier) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.carriers.insert(handle.id(), carrier);
    }

    /// Registers an `OpenSandboxBridge`, returning its lightweight `StandingCustodyHandle`.
    pub fn store_bridge(&self, bridge: OpenSandboxBridge) -> StandingCustodyHandle {
        let id = StandingCustodyId::allocate();
        let handle = StandingCustodyHandle::with_probe(id, bridge.liveness_probe());
        let alive = handle.alive_flag();
        alive.store(bridge.shim_control_ready(), Ordering::Release);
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
        alive.store(bridge.shim_control_ready(), Ordering::Release);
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

    /// Attaches the Epoch monitor fence channel + completion latch to this vault.
    pub fn attach_epoch_fence(&self, coordinator: &super::epoch_coordinator::EpochCoordinator) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.epoch_fence = coordinator.epoch_fence_pair();
    }

    /// Triggers the Epoch monitor fence and waits until `fence-started` is recorded.
    pub async fn trigger_epoch_fence(&self, fault: EpochFault) {
        let fence = {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.epoch_fence.clone()
        };
        if let Some((fence_tx, fence_done)) = fence {
            match fence_tx.try_send(Some(fault)) {
                Ok(()) | Err(std::sync::mpsc::TrySendError::Full(_)) => {
                    fence_done.wait().await;
                }
                Err(std::sync::mpsc::TrySendError::Disconnected(_)) => {}
            }
        }
    }

    /// Opens the sandbox bridge + bootstrap monitor via `NanoHostOpenShellClient`, proves both
    /// live, and stores them under custody handles in this vault.
    #[allow(clippy::too_many_arguments)]
    pub async fn open_and_store_bridge_with_ctx(
        &self,
        client: &NanoHostOpenShellClient,
        ctx: &crate::exec_core::ExecCtx,
        open_req_id: &str,
        observed_id: &str,
        observed_name: &str,
        sandbox_integration_binding_ref: &str,
        sandbox_binding_ref: &str,
        route_projection: OuterRouteProjection,
    ) -> Result<(StandingCustodyHandle, StandingCustodyHandle), &'static str> {
        let request = LifecycleEffectRequest::new(
            open_req_id,
            sandbox_integration_binding_ref,
            observed_name,
            LifecycleEffectKind::OpenBridge,
        );
        let bootstrap = WorkerBootstrapRequest {
            sandbox_id: observed_id.to_owned(),
            request_id: open_req_id.to_owned(),
            sandbox_integration_binding_ref: sandbox_integration_binding_ref.to_owned(),
            sandbox_binding_ref: sandbox_binding_ref.to_owned(),
        };
        let outcome = client
            .execute_lifecycle_effect_with_ctx(
                ctx,
                &request,
                None,
                Some(bootstrap),
                Some(route_projection),
            )
            .await
            .map_err(|_| "bridge result unavailable")?;
        match outcome {
            LifecycleEffectResult::BridgeOpened {
                bridge,
                exec_monitor,
            } => {
                if !bridge.shim_control_ready() || !exec_monitor.is_live() {
                    let deadline =
                        crate::exec_core::Clock::now(&crate::exec_core::SystemClock::new())
                            + std::time::Duration::from_millis(
                                crate::contract::Contract::CANCEL_JOIN_GRACE_MS,
                            );
                    let _ = exec_monitor.stop_and_join(deadline).await;
                    let _ = bridge.abort_and_join(deadline).await;
                    return Err("bridge result unavailable");
                }
                let bridge_handle = self.store_bridge(bridge);
                let boot_handle = self.store_bootstrap(exec_monitor);
                Ok((bridge_handle, boot_handle))
            }
            _ => Err("bridge result conflicts with its original"),
        }
    }

    /// Closes a borrowed `OpenSandboxBridge` via `NanoHostOpenShellClient`.
    pub async fn close_bridge_with_ctx(
        &self,
        client: &NanoHostOpenShellClient,
        ctx: &crate::exec_core::ExecCtx,
        close_req_id: &str,
        lease_id: &str,
        locator: &str,
        bridge: OpenSandboxBridge,
    ) {
        let request = LifecycleEffectRequest::new(
            close_req_id,
            lease_id,
            locator,
            LifecycleEffectKind::CloseBridge,
        );
        let _ = client
            .execute_lifecycle_effect_with_ctx(ctx, &request, Some(bridge), None, None)
            .await;
    }

    /// Retires heavy standing objects off-loop and awaits monitor/bridge termination bounded by
    /// `deadline` (R2-5). Never returns `Ok(())` before every retired monitor and bridge has joined.
    pub async fn retire_and_join_custody_ids(
        &self,
        ids: &[StandingCustodyId],
        deadline: std::time::Instant,
    ) -> Result<(), String> {
        if ids.is_empty() {
            return Ok(());
        }
        let vault_inner = Arc::clone(&self.inner);
        let ids_owned = ids.to_vec();
        let (bridges, monitors) = crate::exec_core::ExecDeadline::from_std_deadline(deadline)
            .run_cancellable(crate::exec_core::AttemptRuntime::spawn_epoch_blocking(
                "retire.standing.custody.extract",
                move || {
                    let (carriers, bridges, monitors, views) = {
                        let mut guard = vault_inner.lock().unwrap_or_else(|e| e.into_inner());
                        let mut carriers = Vec::new();
                        let mut bridges = Vec::new();
                        let mut monitors = Vec::new();
                        let mut views = Vec::new();
                        for id in &ids_owned {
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
                    drop(carriers);
                    drop(views);
                    (bridges, monitors)
                },
            ))
            .await
            .map_err(|_| "standing_custody_retire_timed_out".to_owned())?
            .map_err(|err| format!("standing_custody_extract_failed: {err}"))?;
        let mut first_err: Option<String> = None;
        for monitor in monitors {
            if let Err(err) = monitor.stop_and_join(deadline).await
                && first_err.is_none()
            {
                first_err = Some(err);
            }
        }
        for bridge in bridges {
            if let Err(err) = bridge.abort_and_join(deadline).await
                && first_err.is_none()
            {
                first_err = Some(err);
            }
        }
        match first_err {
            Some(err) => Err(err),
            None => Ok(()),
        }
    }
}

#[cfg(test)]
mod fixtures;
