//! Test-only fixtures for `epoch_runtime::openshell_client`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::io::{Read, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use openshell_sdk::raw::proto::SandboxPolicy;
use openshell_sdk::{OpenShellClient, SandboxRef, SandboxSpec};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::contract::{AddressError, BoundAddress, IncarnationRow, ProviderScope};
use crate::exec_core::{EpochCancelToken, ExecDeadline, OwnerBudget, SystemClock};

use super::{
    Absent, BRIDGE_REESTABLISH_HARD_BOUND, EpochFault, ExecSandboxInteractiveResult,
    HarnessTaskHandles, IncarnationCreate, IncarnationCreateFailure, LifecycleEffectError,
    LifecycleEffectRequest, LifecycleEffectResult, NanoHostOpenShellClient, OpenSandboxBridge,
    OuterRouteProjection, ProviderInventory, StorageMount, WatchedTask, WorkerBootstrapCompletion,
    WorkerBootstrapMonitor, WorkerBootstrapRequest,
};

impl WorkerBootstrapMonitor {
    pub fn task_handles(&self) -> Option<HarnessTaskHandles> {
        Some((self.response.clone(), self.bridge_route.clone()?))
    }

    /// Creates a real response-task monitor for coordinator lifecycle regressions.
    pub(crate) fn from_test_task(
        response: JoinHandle<Result<WorkerBootstrapCompletion, EpochFault>>,
        bridge_route: WatchedTask<Result<(), h2::Error>>,
    ) -> Self {
        Self {
            response: WatchedTask::new(response),
            bridge_route: Some(bridge_route),
        }
    }
}

impl NanoHostOpenShellClient {
    pub async fn remove_static_providers(
        &self,
        bindings: &[crate::contract::StaticProviderBinding],
    ) -> Result<(), EpochFault> {
        self.remove_static_providers_inner(bindings).await
    }

    pub(crate) async fn create_sandbox(
        &self,
        spec: SandboxSpec,
        policy: SandboxPolicy,
        attempt_lineage: &str,
        storage_mounts: &[StorageMount],
    ) -> Result<SandboxRef, LifecycleEffectError> {
        self.create_sandbox_inner(spec, policy, attempt_lineage, storage_mounts)
            .await
    }

    pub(crate) async fn get_sandbox(&self, name: &str) -> Result<SandboxRef, EpochFault> {
        self.get_sandbox_inner(name).await
    }

    pub(crate) async fn delete_sandbox(
        &self,
        name: &str,
        expected_native_id: Option<&str>,
        timeout: Duration,
    ) -> Result<(), EpochFault> {
        self.delete_sandbox_inner(name, expected_native_id, timeout)
            .await
    }

    pub(crate) async fn wait_deleted(
        &self,
        name: &str,
        timeout: Duration,
    ) -> Result<(), EpochFault> {
        self.wait_deleted_inner(name, timeout).await
    }

    pub async fn open_sandbox_bridge(
        &self,
        sandbox_name: &str,
        sandbox_id: &str,
        sandbox_integration_binding_ref: String,
        sandbox_binding_ref: String,
        route_projection: OuterRouteProjection,
    ) -> Result<(OpenSandboxBridge, WatchedTask<Result<(), h2::Error>>), EpochFault> {
        let deadline = ExecDeadline::from_budget(
            OwnerBudget::new(BRIDGE_REESTABLISH_HARD_BOUND.as_millis() as u64, None, None),
            Arc::new(SystemClock::new()),
            EpochCancelToken::new(),
        );
        self.open_sandbox_bridge_inner(
            &deadline,
            sandbox_name,
            sandbox_id,
            sandbox_integration_binding_ref,
            sandbox_binding_ref,
            route_projection,
        )
        .await
    }

    pub async fn execute_lifecycle_effect(
        &self,
        request: &LifecycleEffectRequest,
        create: Option<(SandboxSpec, SandboxPolicy, Vec<StorageMount>)>,
        bridge: Option<OpenSandboxBridge>,
        worker_bootstrap: Option<WorkerBootstrapRequest>,
        route_projection: Option<OuterRouteProjection>,
        deletion_target: Option<(&str, Duration)>,
    ) -> Result<LifecycleEffectResult, EpochFault> {
        self.execute_lifecycle_effect_inner(
            request,
            create,
            bridge,
            worker_bootstrap,
            route_projection,
            deletion_target,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn exec_sandbox_interactive(
        &self,
        sandbox_name: &str,
        command: &[String],
        stdin: &mut (dyn Read + Send),
        stdin_length: usize,
        stdout: &mut (dyn Write + Send),
        output_limit: usize,
    ) -> Result<ExecSandboxInteractiveResult, EpochFault> {
        self.exec_sandbox_interactive_inner(
            None,
            sandbox_name,
            command,
            stdin,
            stdin_length,
            stdout,
            output_limit,
        )
        .await
    }

    pub async fn exec_sandbox_worker_bootstrap(
        &self,
        request: WorkerBootstrapRequest,
        sandbox_name: &str,
    ) -> Result<WorkerBootstrapMonitor, EpochFault> {
        self.exec_sandbox_worker_bootstrap_inner(None, request, sandbox_name)
            .await
    }

    pub(crate) async fn inspect_incarnation(
        &self,
        bound: &BoundAddress<'_, '_>,
    ) -> Result<Option<SandboxRef>, AddressError> {
        self.inspect_incarnation_inner(bound).await
    }

    pub(crate) async fn create_incarnation(
        &self,
        bound: &BoundAddress<'_, '_>,
        original_intent: &str,
        spec: SandboxSpec,
        policy: SandboxPolicy,
        mounts: &[StorageMount],
        deadline: tokio::time::Instant,
    ) -> Result<SandboxRef, AddressError> {
        match self
            .create_projected_incarnation(
                bound,
                original_intent,
                spec,
                policy,
                (mounts, None),
                deadline,
            )
            .await
        {
            Ok(IncarnationCreate::Ready(sandbox)) => Ok(sandbox),
            Err(IncarnationCreateFailure::Unproved(error, _)) => Err(error),
            Ok(IncarnationCreate::Rejected(_))
            | Err(IncarnationCreateFailure::ObservationUnproved(_)) => Err(AddressError::Unknown),
        }
    }

    pub async fn create_projected_incarnation(
        &self,
        bound: &BoundAddress<'_, '_>,
        original_intent: &str,
        spec: SandboxSpec,
        policy: SandboxPolicy,
        storage: (&[StorageMount], Option<&Path>),
        deadline: tokio::time::Instant,
    ) -> Result<IncarnationCreate, IncarnationCreateFailure> {
        let deadline = ExecDeadline::from_std_deadline(deadline.into_std());
        self.create_projected_incarnation_inner(
            &deadline,
            bound,
            original_intent,
            spec,
            policy,
            storage,
        )
        .await
    }

    pub async fn observe_create_rejection_scope(
        &self,
        bound: &BoundAddress<'_, '_>,
    ) -> Result<Option<SandboxRef>, &'static str> {
        self.observe_create_rejection_scope_inner(bound).await
    }

    pub(crate) async fn inventory_incarnations(
        &self,
        scope: ProviderScope<'_>,
        rows: &[IncarnationRow<'_>],
        page_size: i32,
    ) -> Result<ProviderInventory<SandboxRef>, AddressError> {
        self.inventory_incarnations_inner(scope, rows, page_size)
            .await
    }

    pub(crate) async fn delete_incarnation(
        &self,
        bound: &BoundAddress<'_, '_>,
        original_native_id: &str,
        original_attachment_generation: u64,
        deadline: tokio::time::Instant,
    ) -> Result<Absent, AddressError> {
        let deadline = ExecDeadline::from_std_deadline(deadline.into_std());
        self.delete_incarnation_inner(
            &deadline,
            bound,
            original_native_id,
            original_attachment_generation,
        )
        .await
    }

    /// Reports the actual accepted identity before readiness polling in the stock fixture.
    pub(crate) fn fixture_track_accepted_create(
        &mut self,
    ) -> mpsc::UnboundedReceiver<(String, String)> {
        let (sender, receiver) = mpsc::unbounded_channel();
        self.fixture_accepted_create = Some(sender);
        receiver
    }

    /// Authenticates the stock provider's admitted identity before its delayed provisioning ends.
    pub async fn fixture_dispatch_pending_create(
        &self,
        bound: &BoundAddress<'_, '_>,
        original_intent: &str,
        mut spec: SandboxSpec,
        policy: SandboxPolicy,
        mounts: &[StorageMount],
        projection: &Path,
    ) -> Result<String, AddressError> {
        bound.create_labels(original_intent, &mut spec.labels)?;
        let request = Self::sandbox_create_request(
            spec,
            policy,
            (mounts, Some(projection)),
            bound.name().to_owned(),
            bound.scope().workspace,
        )
        .map_err(|_| AddressError::Conflict)?;
        let response = self
            .connected()
            .map_err(|_| AddressError::Unknown)?
            .raw_grpc()
            .create_sandbox(request)
            .await
            .map_err(|_| AddressError::Unknown)?;
        let meta = response
            .into_inner()
            .sandbox
            .and_then(|sandbox| sandbox.metadata)
            .ok_or(AddressError::Unknown)?;
        bound.observe(&meta.workspace, &meta.name, &meta.id, &meta.labels)?;
        Ok(meta.id)
    }

    /// Observes real Create dispatches, including refused provider calls.
    pub fn fixture_track_create_dispatch(&mut self) -> mpsc::UnboundedReceiver<String> {
        let (sender, receiver) = mpsc::unbounded_channel();
        self.fixture_create_dispatch = Some(sender);
        receiver
    }

    /// Shortens only the test caller's accepted-Create readiness deadline.
    pub fn fixture_create_ready_timeout(&mut self, timeout: Duration) {
        self.ready_timeout = timeout;
    }

    /// Installs a fixture-owned channel at the external Gateway boundary.
    pub(crate) fn fixture_client(&mut self, client: OpenShellClient) {
        self.client = Some(Arc::new(client));
    }
}
