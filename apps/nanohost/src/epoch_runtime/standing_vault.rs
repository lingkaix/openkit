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

    /// Verifies live credential mounts on a standing carrier by borrowing it out of vault custody
    /// so source-file and mount-namespace checks never hold `self.inner`.
    pub fn verify_carrier_mounts(
        &self,
        handle: &StandingCustodyHandle,
        observations: &serde_json::Value,
    ) -> Result<(), &'static str> {
        struct CarrierLoanGuard<'a> {
            vault: &'a StandingResourceVault,
            handle: &'a StandingCustodyHandle,
            carrier: Option<CredentialCarrier>,
        }
        impl Drop for CarrierLoanGuard<'_> {
            fn drop(&mut self) {
                if let Some(carrier) = self.carrier.take() {
                    self.vault.restore_carrier(self.handle, carrier);
                }
            }
        }

        let carrier = self
            .take_carrier(handle)
            .ok_or("credential carrier custody unavailable")?;
        let guard = CarrierLoanGuard {
            vault: self,
            handle,
            carrier: Some(carrier),
        };
        let result = match guard.carrier.as_ref() {
            Some(carrier) => carrier.verify_mounts(observations),
            None => Err("credential carrier custody unavailable"),
        };
        drop(guard);
        result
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
                                crate::contract::Contract::cancel_join_grace_ms(),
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

#[cfg(test)]
#[allow(clippy::disallowed_methods, clippy::disallowed_types)]
mod tests {
    use std::path::PathBuf;
    use std::sync::{Arc, Condvar, Mutex};
    use std::time::{Duration, Instant};

    const RENDEZVOUS_TIMEOUT: Duration = Duration::from_secs(5);

    struct RendezvousState {
        arrived: usize,
        aborted: bool,
    }

    /// Bounded two-party rendezvous whose `RendezvousGuard` wakes the peer immediately on panic or
    /// early return so a failing assertion never deadlocks the test.
    struct BoundedRendezvous {
        state: Mutex<RendezvousState>,
        cvar: Condvar,
    }

    impl BoundedRendezvous {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                state: Mutex::new(RendezvousState {
                    arrived: 0,
                    aborted: false,
                }),
                cvar: Condvar::new(),
            })
        }

        fn abort(&self) {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.aborted = true;
            self.cvar.notify_all();
        }

        fn wait_pair(&self, timeout: Duration) -> Result<(), &'static str> {
            let mut guard = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.aborted {
                return Err("peer aborted rendezvous");
            }
            guard.arrived += 1;
            if guard.arrived >= 2 {
                self.cvar.notify_all();
                return Ok(());
            }
            let deadline = Instant::now() + timeout;
            while guard.arrived < 2 && !guard.aborted {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    guard.aborted = true;
                    self.cvar.notify_all();
                    return Err("rendezvous timed out");
                }
                let (next, _) = self
                    .cvar
                    .wait_timeout(guard, remaining)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                guard = next;
            }
            if guard.aborted {
                return Err("peer aborted rendezvous");
            }
            Ok(())
        }
    }

    struct RendezvousGuard {
        enter: Arc<BoundedRendezvous>,
        leave: Arc<BoundedRendezvous>,
        completed: bool,
    }

    impl RendezvousGuard {
        fn new(enter: &Arc<BoundedRendezvous>, leave: &Arc<BoundedRendezvous>) -> Self {
            Self {
                enter: Arc::clone(enter),
                leave: Arc::clone(leave),
                completed: false,
            }
        }

        fn disarm(&mut self) {
            self.completed = true;
        }
    }

    impl Drop for RendezvousGuard {
        fn drop(&mut self) {
            if !self.completed {
                self.enter.abort();
                self.leave.abort();
            }
        }
    }

    fn join_probe_rethrow(handle: std::thread::JoinHandle<()>) {
        if let Err(payload) = handle.join() {
            std::panic::resume_unwind(payload);
        }
    }

    use serde_json::json;
    use sha2::{Digest, Sha256};

    use super::*;
    use crate::contract::{CredentialBinding, HostObjectKind};
    use crate::exec_core::{
        AttemptCancelHandle, AttemptGrant, AttemptId, AttemptKey, AttemptLoans, AttemptOp,
        AttemptResidue, AttemptRuntime, AttemptWorkResult, Clock, EpochCancelToken, ExecCtx,
        ExecutorOutcome, LaneConfig, ManualClock, OwnerBudget, SecretBuf, SpawnOutcome,
        StagedTempDir,
    };

    fn test_binding(id: &str) -> CredentialBinding {
        CredentialBinding {
            declaration_id: format!("decl-{id}"),
            plan_id: format!("plan-{id}"),
            receipt_id: format!("rcpt-{id}"),
            target_path: format!("/sandbox/.secret-{id}"),
        }
    }

    fn binding_address(binding: &CredentialBinding) -> PathBuf {
        let bytes = serde_json::to_vec(&[
            &binding.declaration_id,
            &binding.plan_id,
            &binding.receipt_id,
        ])
        .expect("serialize binding address");
        PathBuf::from(format!("{:x}", Sha256::digest(bytes)))
    }

    fn test_grant(id: u64, object_id: &str) -> AttemptGrant {
        let clock = Arc::new(ManualClock::new(0));
        let budget = OwnerBudget::new(10_000, None, None);
        let admitted_at = clock.now();
        let deadline_at = budget.deadline_from(admitted_at);
        let attempt_id = AttemptId::for_test(id);
        let ctx = ExecCtx::bind_deadline(
            attempt_id,
            deadline_at,
            clock,
            AttemptCancelHandle::new(),
            EpochCancelToken::new(),
        );
        AttemptGrant::for_unit_test(
            AttemptKey::new(object_id, attempt_id),
            HostObjectKind::Transfer,
            AttemptOp::StartObject,
            json!({}),
            ctx,
            None,
        )
    }

    fn assert_vault_unheld_for_sibling(
        vault: &StandingResourceVault,
        lent_handle: &StandingCustodyHandle,
        sibling_handle: &StandingCustodyHandle,
        phase: &str,
    ) {
        assert!(
            vault.inner.try_lock().is_ok(),
            "vault mutex must stay unheld during carrier {phase}"
        );
        assert!(
            vault.take_carrier(lent_handle).is_none(),
            "lent carrier must remain absent from vault during {phase}"
        );
        let sibling = vault
            .take_carrier(sibling_handle)
            .expect("sibling carrier must stay accessible while another carrier runs I/O");
        vault.restore_carrier(sibling_handle, sibling);
        let (carriers, _, _) = vault.standing_counts();
        assert_eq!(
            carriers, 1,
            "only the unlent sibling carrier remains in vault during {phase}"
        );
    }

    /// Proves every `CredentialCarrier` file I/O operation (`import_secret`, `replace_secret`,
    /// `withdraw_sources`, `remove_after_absence`) runs off the `StandingResourceVault` mutex via
    /// `take_carrier` and `run_blocking_with_loan` while sibling Sandboxes continue accessing the
    /// vault without blocking.
    #[tokio::test]
    async fn carrier_file_operations_run_without_holding_vault_mutex() {
        let pid = std::process::id();
        let parent = std::env::temp_dir().join(format!("nanohost-vault-loan-{pid}"));
        let stage_a = StagedTempDir::create(&parent, "carrier-a").expect("stage carrier a");
        let stage_b = StagedTempDir::create(&parent, "carrier-b").expect("stage carrier b");
        let stage_a_path = stage_a.path().to_path_buf();

        let binding_a = test_binding("loan-a");
        let binding_b = test_binding("loan-b");
        let address_a = binding_address(&binding_a);
        let initial_receipt_hash = format!("{:x}", Sha256::digest(binding_a.receipt_id.as_bytes()));

        let vault = StandingResourceVault::new();
        let (handle_a, _) = vault.store_carrier(CredentialCarrier::for_unit_test(
            &stage_a,
            "sbx-loan-a",
            vec![binding_a],
        ));
        let (handle_b, _) = vault.store_carrier(CredentialCarrier::for_unit_test(
            &stage_b,
            "sbx-loan-b",
            vec![binding_b],
        ));
        let handle_a = Arc::new(handle_a);
        let handle_b = Arc::new(handle_b);
        assert_eq!(vault.standing_counts().0, 2);

        let (runtime, mut done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
        let vault_worker = vault.clone();
        let handle_a_worker = Arc::clone(&handle_a);
        let handle_b_worker = Arc::clone(&handle_b);
        let address_for_worker = address_a.clone();
        let receipt_for_worker = initial_receipt_hash.clone();

        let outcome = runtime.spawn(
            test_grant(1, "sbx-loan-a"),
            AttemptLoans {
                sandbox_id: None,
                carrier: None,
                bridge: None,
                static_provider_bindings: Vec::new(),
                provider_secret_views: Vec::new(),
                has_live_sandbox_named: false,
            },
            move |_grant, _loans, attempt_handle| async move {
                // Phase 1: import_secret off-loop while vault mutex stays unheld.
                let carrier = vault_worker
                    .take_carrier(&handle_a_worker)
                    .expect("take carrier for import_secret");
                let v1 = carrier.stage_secret(SecretBuf::new(b"vault-loan-secret-v1".to_vec()));
                let v1_observer = v1.wipe_observer();
                let d1 = format!("sha256:{:x}", Sha256::digest(b"vault-loan-secret-v1"));
                let enter = BoundedRendezvous::new();
                let leave = BoundedRendezvous::new();
                let enter_probe = Arc::clone(&enter);
                let leave_probe = Arc::clone(&leave);
                let vault_probe = vault_worker.clone();
                let lent_probe = Arc::clone(&handle_a_worker);
                let sibling_probe = Arc::clone(&handle_b_worker);
                let probe = std::thread::spawn(move || {
                    let mut guard = RendezvousGuard::new(&enter_probe, &leave_probe);
                    enter_probe
                        .wait_pair(RENDEZVOUS_TIMEOUT)
                        .expect("import probe enter rendezvous");
                    assert_vault_unheld_for_sibling(
                        &vault_probe,
                        &lent_probe,
                        &sibling_probe,
                        "import_secret",
                    );
                    leave_probe
                        .wait_pair(RENDEZVOUS_TIMEOUT)
                        .expect("import probe leave rendezvous");
                    guard.disarm();
                });
                let addr_p1 = address_for_worker.clone();
                let v1_for_io = v1.clone();
                let (carrier, import_res) = attempt_handle
                    .run_blocking_with_loan("test.carrier.import", carrier, move |c| {
                        let mut guard = RendezvousGuard::new(&enter, &leave);
                        let entered = enter.wait_pair(RENDEZVOUS_TIMEOUT);
                        let res = c.import_secret("sbx-loan-a", &addr_p1, &v1_for_io, &d1);
                        let left = if entered.is_ok() {
                            leave.wait_pair(RENDEZVOUS_TIMEOUT)
                        } else {
                            Ok(())
                        };
                        guard.disarm();
                        (entered, left, res)
                    })
                    .await;
                join_probe_rethrow(probe);
                let (entered, left, import_res) = import_res.expect("blocking loan import ok");
                entered.expect("import worker enter rendezvous");
                left.expect("import worker leave rendezvous");
                let mount = import_res.expect("import_secret succeeded");
                let source_path = mount.source().expect("source verified").to_path_buf();
                assert_eq!(
                    std::fs::read(&source_path).expect("read imported secret"),
                    b"vault-loan-secret-v1"
                );
                assert!(v1.is_sealed());
                assert!(v1_observer.is_wiped());
                vault_worker.restore_carrier(&handle_a_worker, carrier);

                // Phase 2: replace_secret off-loop while vault mutex stays unheld.
                let carrier = vault_worker
                    .take_carrier(&handle_a_worker)
                    .expect("take carrier for replace_secret");
                let v2 = carrier.stage_secret(SecretBuf::new(b"vault-loan-secret-v2".to_vec()));
                let v2_observer = v2.wipe_observer();
                let d2 = format!("sha256:{:x}", Sha256::digest(b"vault-loan-secret-v2"));
                let enter = BoundedRendezvous::new();
                let leave = BoundedRendezvous::new();
                let enter_probe = Arc::clone(&enter);
                let leave_probe = Arc::clone(&leave);
                let vault_probe = vault_worker.clone();
                let lent_probe = Arc::clone(&handle_a_worker);
                let sibling_probe = Arc::clone(&handle_b_worker);
                let probe = std::thread::spawn(move || {
                    let mut guard = RendezvousGuard::new(&enter_probe, &leave_probe);
                    enter_probe
                        .wait_pair(RENDEZVOUS_TIMEOUT)
                        .expect("replace probe enter rendezvous");
                    assert_vault_unheld_for_sibling(
                        &vault_probe,
                        &lent_probe,
                        &sibling_probe,
                        "replace_secret",
                    );
                    leave_probe
                        .wait_pair(RENDEZVOUS_TIMEOUT)
                        .expect("replace probe leave rendezvous");
                    guard.disarm();
                });
                let addr_p2 = address_for_worker.clone();
                let rcpt_p2 = receipt_for_worker.clone();
                let v2_for_io = v2.clone();
                let (carrier, replace_res) = attempt_handle
                    .run_blocking_with_loan("test.carrier.replace", carrier, move |c| {
                        let mut guard = RendezvousGuard::new(&enter, &leave);
                        let entered = enter.wait_pair(RENDEZVOUS_TIMEOUT);
                        let res = c.replace_secret(
                            "sbx-loan-a",
                            &addr_p2,
                            &rcpt_p2,
                            "rcpt-loan-a-v2",
                            &v2_for_io,
                            &d2,
                        );
                        let left = if entered.is_ok() {
                            leave.wait_pair(RENDEZVOUS_TIMEOUT)
                        } else {
                            Ok(())
                        };
                        guard.disarm();
                        (entered, left, res)
                    })
                    .await;
                join_probe_rethrow(probe);
                let (entered, left, replace_res) = replace_res.expect("blocking loan replace ok");
                entered.expect("replace worker enter rendezvous");
                left.expect("replace worker leave rendezvous");
                let replaced_mount = replace_res.expect("replace_secret succeeded");
                assert_eq!(
                    std::fs::read(replaced_mount.source().expect("replaced source"))
                        .expect("read replaced secret"),
                    b"vault-loan-secret-v2"
                );
                assert!(v2.is_sealed());
                assert!(v2_observer.is_wiped());
                vault_worker.restore_carrier(&handle_a_worker, carrier);

                // Phase 3: withdraw_sources off-loop while vault mutex stays unheld.
                let carrier = vault_worker
                    .take_carrier(&handle_a_worker)
                    .expect("take carrier for withdraw_sources");
                let staged_v3 =
                    carrier.stage_secret(SecretBuf::new(b"vault-loan-secret-v3".to_vec()));
                let staged_v3_observer = staged_v3.wipe_observer();
                let enter = BoundedRendezvous::new();
                let leave = BoundedRendezvous::new();
                let enter_probe = Arc::clone(&enter);
                let leave_probe = Arc::clone(&leave);
                let vault_probe = vault_worker.clone();
                let lent_probe = Arc::clone(&handle_a_worker);
                let sibling_probe = Arc::clone(&handle_b_worker);
                let probe = std::thread::spawn(move || {
                    let mut guard = RendezvousGuard::new(&enter_probe, &leave_probe);
                    enter_probe
                        .wait_pair(RENDEZVOUS_TIMEOUT)
                        .expect("withdraw probe enter rendezvous");
                    assert_vault_unheld_for_sibling(
                        &vault_probe,
                        &lent_probe,
                        &sibling_probe,
                        "withdraw_sources",
                    );
                    leave_probe
                        .wait_pair(RENDEZVOUS_TIMEOUT)
                        .expect("withdraw probe leave rendezvous");
                    guard.disarm();
                });
                let (carrier, withdraw_res) = attempt_handle
                    .run_blocking_with_loan("test.carrier.withdraw", carrier, move |c| {
                        let mut guard = RendezvousGuard::new(&enter, &leave);
                        let entered = enter.wait_pair(RENDEZVOUS_TIMEOUT);
                        let res = c.withdraw_sources();
                        let left = if entered.is_ok() {
                            leave.wait_pair(RENDEZVOUS_TIMEOUT)
                        } else {
                            Ok(())
                        };
                        guard.disarm();
                        (entered, left, res)
                    })
                    .await;
                join_probe_rethrow(probe);
                let (entered, left, withdraw_res) =
                    withdraw_res.expect("blocking loan withdraw ok");
                entered.expect("withdraw worker enter rendezvous");
                left.expect("withdraw worker leave rendezvous");
                withdraw_res.expect("withdraw_sources succeeded");
                assert!(staged_v3_observer.is_wiped());
                assert!(!source_path.exists());
                vault_worker.restore_carrier(&handle_a_worker, carrier);

                // Phase 4: remove_after_absence off-loop while vault mutex stays unheld.
                let carrier = vault_worker
                    .take_carrier(&handle_a_worker)
                    .expect("take carrier for remove_after_absence");
                let enter = BoundedRendezvous::new();
                let leave = BoundedRendezvous::new();
                let enter_probe = Arc::clone(&enter);
                let leave_probe = Arc::clone(&leave);
                let vault_probe = vault_worker.clone();
                let lent_probe = Arc::clone(&handle_a_worker);
                let sibling_probe = Arc::clone(&handle_b_worker);
                let probe = std::thread::spawn(move || {
                    let mut guard = RendezvousGuard::new(&enter_probe, &leave_probe);
                    enter_probe
                        .wait_pair(RENDEZVOUS_TIMEOUT)
                        .expect("remove probe enter rendezvous");
                    assert_vault_unheld_for_sibling(
                        &vault_probe,
                        &lent_probe,
                        &sibling_probe,
                        "remove_after_absence",
                    );
                    leave_probe
                        .wait_pair(RENDEZVOUS_TIMEOUT)
                        .expect("remove probe leave rendezvous");
                    guard.disarm();
                });
                let (carrier, remove_res) = attempt_handle
                    .run_blocking_with_loan("test.carrier.remove", carrier, move |c| {
                        let mut guard = RendezvousGuard::new(&enter, &leave);
                        let entered = enter.wait_pair(RENDEZVOUS_TIMEOUT);
                        let res = c.remove_after_absence();
                        let left = if entered.is_ok() {
                            leave.wait_pair(RENDEZVOUS_TIMEOUT)
                        } else {
                            Ok(())
                        };
                        guard.disarm();
                        (entered, left, res)
                    })
                    .await;
                join_probe_rethrow(probe);
                let (entered, left, remove_res) = remove_res.expect("blocking loan remove ok");
                entered.expect("remove worker enter rendezvous");
                left.expect("remove worker leave rendezvous");
                remove_res.expect("remove_after_absence succeeded");
                drop(carrier);

                AttemptWorkResult::simple(
                    ExecutorOutcome::Succeeded { result: json!({}) },
                    AttemptResidue::None,
                )
            },
        );
        assert!(matches!(outcome, SpawnOutcome::Registered { .. }));

        let notice = done_rx.recv().await.expect("attempt finished");
        assert!(matches!(
            notice.outcome(),
            ExecutorOutcome::Succeeded { .. }
        ));
        assert!(
            !stage_a_path.exists(),
            "remove_after_absence must remove the carrier root directory"
        );
        assert_eq!(vault.standing_counts().0, 1);

        drop(vault.take_carrier(&handle_b));
        let _ = stage_a.remove_now();
        let _ = stage_b.remove_now();
        let _ = std::fs::remove_dir_all(&parent);
    }

    /// A check of one Sandbox's mounts reads files. It ends with the same verdict and the same custody,
    /// and never makes another Sandbox wait for the vault.
    #[test]
    fn a_sibling_reaches_its_carrier_while_credential_mounts_are_verified() {
        let parent =
            std::env::temp_dir().join(format!("nanohost-vault-mounts-{}", std::process::id()));
        for (case, read_write, replaced, accepted) in [
            ("admitted mount", false, false, true),
            ("writable mount", true, false, false),
            ("replaced source file", false, true, false),
        ] {
            let stage_a = StagedTempDir::create(&parent, "mounts-a").expect("stage carrier a");
            let stage_b = StagedTempDir::create(&parent, "mounts-b").expect("stage carrier b");
            let binding = test_binding("mounts-a");
            let source = stage_a.path().join("0");
            let observed = json!([{
                "Type": "bind",
                "Source": source,
                "Destination": binding.target_path,
                "RW": read_write,
            }]);
            let vault = StandingResourceVault::new();
            let (checked, _) = vault.store_carrier(CredentialCarrier::for_unit_test(
                &stage_a,
                "sbx-mounts-a",
                vec![binding],
            ));
            let (sibling, _) = vault.store_carrier(CredentialCarrier::for_unit_test(
                &stage_b,
                "sbx-mounts-b",
                vec![test_binding("mounts-b")],
            ));
            if replaced {
                // The carrier keeps the admitted file open, so the new file has another inode.
                std::fs::remove_file(&source).expect("remove admitted source");
                std::fs::write(&source, b"").expect("write another source");
                std::fs::set_permissions(
                    &source,
                    std::os::unix::fs::PermissionsExt::from_mode(0o400),
                )
                .expect("set the admitted mode");
            }

            let (_pause, check) = crate::exec_core::test_points::arm_mount_source_check(&source);
            let (served_during_check, verdict) = std::thread::scope(|scope| {
                let verification = scope.spawn(|| vault.verify_carrier_mounts(&checked, &observed));
                assert!(check.wait_arrived_blocking(RENDEZVOUS_TIMEOUT), "{case}");
                let (served, answer) = std::sync::mpsc::channel();
                let (vault, sibling) = (&vault, &sibling);
                scope.spawn(move || {
                    let carrier = vault.take_carrier(sibling).expect("sibling custody");
                    vault.restore_carrier(sibling, carrier);
                    let _ = served.send(());
                });
                let served_during_check = answer.recv_timeout(RENDEZVOUS_TIMEOUT).is_ok();
                check.release();
                let verdict = verification.join().expect("verification thread");
                (served_during_check, verdict)
            });

            assert_eq!(verdict.is_ok(), accepted, "{case}");
            assert_eq!(
                vault.standing_counts().0,
                2,
                "{case}: custody after the check"
            );
            assert!(
                served_during_check,
                "{case}: the sibling waited for the vault until the check ended"
            );
            assert!(vault.take_carrier(&checked).is_some(), "{case}");
            assert!(vault.take_carrier(&sibling).is_some(), "{case}");
            let _ = stage_a.remove_now();
            let _ = stage_b.remove_now();
        }
        let _ = std::fs::remove_dir_all(&parent);
    }

    #[test]
    fn a_lent_carrier_has_no_verified_mounts() {
        let parent =
            std::env::temp_dir().join(format!("nanohost-vault-lent-{}", std::process::id()));
        let stage = StagedTempDir::create(&parent, "lent").expect("stage carrier");
        let binding = test_binding("lent");
        let observed = json!([{
            "Type": "bind",
            "Source": stage.path().join("0"),
            "Destination": binding.target_path,
            "RW": false,
        }]);
        let vault = StandingResourceVault::new();
        let (handle, _) = vault.store_carrier(CredentialCarrier::for_unit_test(
            &stage,
            "sbx-lent",
            vec![binding],
        ));
        let lent = vault.take_carrier(&handle).expect("lend the carrier");
        assert!(vault.verify_carrier_mounts(&handle, &observed).is_err());
        vault.restore_carrier(&handle, lent);
        assert!(vault.verify_carrier_mounts(&handle, &observed).is_ok());
        drop(vault.take_carrier(&handle));
        let _ = stage.remove_now();
        let _ = std::fs::remove_dir_all(&parent);
    }
}
