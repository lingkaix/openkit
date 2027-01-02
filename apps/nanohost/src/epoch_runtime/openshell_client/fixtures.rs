//! Test-only fixtures for `epoch_runtime::openshell_client`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::path::Path;
use std::sync::Arc;

use openshell_sdk::raw::proto::SandboxPolicy;
use openshell_sdk::{OpenShellClient, SandboxRef, SandboxSpec};

use crate::contract::{AddressError, BoundAddress, IncarnationRow, ProviderScope};
use crate::exec_core::ExecDeadline;

use super::{
    Absent, EpochFault, IncarnationCreate, IncarnationCreateFailure, NanoHostOpenShellClient,
    ProviderInventory, StorageMount,
};

impl NanoHostOpenShellClient {
    pub(crate) async fn get_sandbox(&self, name: &str) -> Result<SandboxRef, EpochFault> {
        self.get_sandbox_inner(name).await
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
            Err(IncarnationCreateFailure::Unproved(error)) => Err(error),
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

    /// Installs a fixture-owned channel at the external Gateway boundary.
    pub(crate) fn fixture_client(&mut self, client: OpenShellClient) {
        self.client = Some(Arc::new(client));
    }
}
