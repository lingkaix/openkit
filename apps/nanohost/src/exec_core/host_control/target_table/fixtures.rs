//! Test-only fixtures for `exec_core::host_control::target_table`.

use crate::contract::{StaticProviderBinding, sandbox_name};

use super::{
    DeferredSecret, OwnedSandboxState, ProviderMaterialEntry, RevocableView, SandboxFacts,
    SandboxStorageTuple, SecretBuf, StandingCustodyHandle, StandingCustodyId, TargetTable,
};

impl TargetTable {
    pub fn test_sandbox_state_len(&self) -> usize {
        self.sandbox_state.len()
    }

    pub fn test_standing_bootstrap_count(&self) -> usize {
        self.sandbox_state
            .values()
            .filter(|owned| owned.bootstrap.is_some())
            .count()
    }

    pub fn test_has_standing_bootstrap(&self, sandbox_id: &str) -> bool {
        self.sandbox_state
            .get(sandbox_id)
            .is_some_and(|owned| owned.bootstrap.is_some())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn test_seed_standing_resident(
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
        let sbx_name = sandbox_name(incarnation_id).unwrap_or_else(|_| incarnation_id.to_owned());
        let mut static_provider_names = Vec::new();
        if let Some((b, secret)) = binding {
            let secret = DeferredSecret::from_secret_for_test(secret);
            if let Ok(standing) = secret.promote_to_standing_slot() {
                static_provider_names.push(b.provider_name.clone());
                self.provider_material
                    .entry(sandbox_id.to_owned())
                    .or_default()
                    .push(ProviderMaterialEntry {
                        binding: b,
                        secret: standing,
                    });
            }
        }
        let (carrier_handle, view_custody) = match carrier {
            Some((h, v)) => (Some(h), v),
            None => (None, None),
        };
        let facts = SandboxFacts {
            incarnation_id: incarnation_id.to_owned(),
            sandbox_id: sandbox_id.to_owned(),
            sandbox_binding_ref: format!("sbind:{sandbox_id}"),
            sandbox_integration_binding_ref: format!("sibind:{sandbox_id}"),
            origin_physical_epoch: origin_physical_epoch.to_owned(),
            native_id: None,
            storage,
            credential_view_custody: view_custody,
            bridge_open: false,
            static_provider_names,
            standing_services: Vec::new(),
            cleanup_facts: None,
        };
        self.sandbox_state.insert(
            sandbox_id.to_owned(),
            OwnedSandboxState {
                object_id: object_id.to_owned(),
                sandbox_name: sbx_name,
                original_request: String::new(),
                lease_id: String::new(),
                storage_targets: Vec::new(),
                published: true,
                facts,
                carrier: carrier_handle,
                bridge: None,
                bootstrap: monitor,
                stop_in_progress: false,
            },
        );
    }

    pub fn test_sandbox_facts(&self, sandbox_id: &str) -> Option<&SandboxFacts> {
        self.sandbox_state
            .get(sandbox_id)
            .filter(|s| s.published)
            .map(|s| &s.facts)
    }

    pub fn test_provider_material_count(&self, sandbox_id: &str) -> usize {
        self.provider_material.get(sandbox_id).map_or(0, Vec::len)
    }

    pub fn test_seed_sandbox_create_request(
        &mut self,
        sandbox_id: &str,
        create_request_id: String,
    ) {
        if let Some(owned) = self.sandbox_state.get_mut(sandbox_id) {
            owned.original_request = create_request_id;
        }
    }

    pub fn test_static_provider_bindings(
        &self,
        sandbox_id: &str,
    ) -> Vec<StaticProviderBinding> {
        self.provider_material
            .get(sandbox_id)
            .map(|entries| entries.iter().map(|entry| entry.binding.clone()).collect())
            .unwrap_or_default()
    }

    pub fn test_provider_secret_views(&self, sandbox_id: &str) -> Vec<RevocableView> {
        self.provider_material
            .get(sandbox_id)
            .map(|entries| {
                entries
                    .iter()
                    .map(|entry| entry.secret.revocable_view())
                    .collect()
            })
            .unwrap_or_default()
    }
}
