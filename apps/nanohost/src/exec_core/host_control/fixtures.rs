//! Test-only fixtures for `exec_core::host_control`.

use std::sync::Arc;

use crate::contract::StaticProviderBinding;

use super::{
    Clock, EpochCancelToken, HostControl, ReceiptIndexSnapshot, RevocableView, SandboxFacts,
    SandboxStorageTuple, SecretBuf, StandingCustodyHandle, StandingCustodyId,
};

impl HostControl {
    /// Test-only constructor with an empty receipt snapshot (moved out of production per R2-1 B1).
    pub(crate) fn new(
        configured_slots: usize,
        clock: Arc<dyn Clock>,
        epoch_cancel: EpochCancelToken,
    ) -> Self {
        Self::with_receipt_index(
            configured_slots,
            clock,
            epoch_cancel,
            ReceiptIndexSnapshot::empty(),
        )
    }

    pub(crate) fn target_count_for_test(&self) -> usize {
        self.targets.test_sandbox_state_len()
    }

    pub(crate) fn sandbox_facts(&self, sandbox_id: &str) -> Option<&SandboxFacts> {
        self.targets.test_sandbox_facts(sandbox_id)
    }

    pub(crate) fn provider_material_count(&self, sandbox_id: &str) -> usize {
        self.targets.test_provider_material_count(sandbox_id)
    }

    pub(crate) fn set_sandbox_create_request(
        &mut self,
        sandbox_id: &str,
        create_request_id: String,
    ) {
        self.targets
            .test_seed_sandbox_create_request(sandbox_id, create_request_id);
    }

    pub(crate) fn static_provider_bindings(&self, sandbox_id: &str) -> Vec<StaticProviderBinding> {
        self.targets.test_static_provider_bindings(sandbox_id)
    }

    pub(crate) fn provider_secret_views(&self, sandbox_id: &str) -> Vec<RevocableView> {
        self.targets.test_provider_secret_views(sandbox_id)
    }

    pub(crate) fn has_live_sandbox_named(&self, sandbox_name: &str) -> bool {
        self.targets.has_live_sandbox_named(sandbox_name)
    }

    pub(crate) fn standing_bootstrap_count_for_test(&self) -> usize {
        self.targets.test_standing_bootstrap_count()
    }

    pub(crate) fn has_standing_bootstrap_for_test(&self, sandbox_id: &str) -> bool {
        self.targets.test_has_standing_bootstrap(sandbox_id)
    }

    pub(crate) fn driver_index_version_for_test(&self) -> u64 {
        self.driver_index.version()
    }

    pub(crate) fn last_admitted_binding_count_for_test(&self, object_id: &str) -> Option<usize> {
        self.last_admitted_binding_counts.get(object_id).copied()
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn seed_standing_resident_for_test(
        &mut self,
        object_id: &str,
        sandbox_id: &str,
        incarnation_id: &str,
        origin_physical_epoch: &str,
        storage: SandboxStorageTuple,
        monitor: Option<StandingCustodyHandle>,
        binding: Option<(StaticProviderBinding, SecretBuf)>,
        carrier: Option<(StandingCustodyHandle, Option<StandingCustodyId>)>,
    ) {
        self.targets.test_seed_standing_resident(
            object_id,
            sandbox_id,
            incarnation_id,
            origin_physical_epoch,
            storage,
            monitor,
            binding,
            carrier,
        );
    }
}
