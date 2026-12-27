//! Single pure control owner (`HostControl`) for the Host execution re-cut
//! (D1, D2, D4, D7, D11, D12, O1–O3 / EP1).
//!
//! `HostControl` owns `HostKernel`, standing `SandboxFacts` (and owned `CredentialCarrier` /
//! `OpenSandboxBridge` handles), in-memory provider material, and the monotonic `EpochHealth`
//! latch on the owner loop. Every method is strictly synchronous and pure: zero `async`,
//! zero `.await`, zero disk or network I/O, zero spawns, zero joins, and zero locks.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use serde_json::{Value, json};

#[cfg(test)]
use super::attempt_runtime::AttemptResidue;
use super::attempt_runtime::{
    AttemptExitNotice, AttemptGrant, AttemptLoans, AttemptProof, AttemptReturns,
};
use super::capabilities::{
    AttemptId, AttemptKey, AttemptOp, RetainedCleanupFacts, SandboxFacts, SandboxStorageTuple,
    StandingCustodyHandle, StandingCustodyId, StandingServiceKind, StandingServiceRecord,
};
#[cfg(test)]
use super::exec_ctx::ManualClock;
use super::exec_ctx::{AttemptCancelHandle, Clock, EpochCancelToken, ExecCtx, OwnerBudget};
use super::kernel::{
    ExactStopProof, ExecutorOutcome, HostKernel, HostResourcePressure, KernelAction, KernelEvent,
    T24_DEADLINE_BEFORE_START_CAUSE,
};
use super::receipt_store::ReceiptIndexSnapshot;
use super::staging::{DeferredSecret, MaterialRevocationScope, PendingSecretScrub, StandingSecret};
#[cfg(test)]
use super::staging::{RevocableView, SecretBuf};
use crate::contract::{
    FailureResidue, HostDesiredSet, HostObjectInventory, HostObjectKind, HostObjectStatus,
    HostObjectWant, HostTransferObjectSpec, StaticProviderBinding, StorageTargetBinding,
};

/// Monotonic Host physical Epoch health latch owned by `HostControl` (D1, I8).
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum EpochHealth {
    Healthy,
    Invalidated { reason: String },
}

/// Immutable snapshot of one tracked Sandbox for off-loop readiness census (O1, D1, H-P2).
#[derive(Clone)]
#[allow(dead_code)]
pub struct ReadinessSandboxSnapshot {
    pub object_id: String,
    pub incarnation_id: String,
    pub sandbox_id: String,
    pub sandbox_name: String,
    pub native_id: Option<String>,
    pub original_request: String,
    pub attempt_id: String,
    pub storage: SandboxStorageTuple,
    pub storage_targets: Vec<StorageTargetBinding>,
    pub credential_view_custody: Option<StandingCustodyId>,
    pub stop_in_progress: bool,
}

/// Private target-record table enforcing R1: `sandbox_state`, `provider_material`, and
/// `attempt_targets` are private to this submodule; every production lookup/mutation goes
/// through the single attempt-key resolver (`resolve_attempt_target` / `resolve_attempt_target_mut`).
mod target_table {
    use super::*;

    /// Private Sandbox custody target record created at T04 admission (D1, D2, H-P2, R1, SC5).
    pub(super) struct OwnedSandboxState {
        pub(super) object_id: String,
        pub(super) sandbox_name: String,
        pub(super) original_request: String,
        pub(super) lease_id: String,
        pub(super) storage_targets: Vec<StorageTargetBinding>,
        /// False at T04 admission (grants NO access); becomes true only after accepted publication.
        pub(super) published: bool,
        pub(super) facts: SandboxFacts,
        pub(super) carrier: Option<StandingCustodyHandle>,
        pub(super) bridge: Option<StandingCustodyHandle>,
        pub(super) bootstrap: Option<StandingCustodyHandle>,
        pub(super) stop_in_progress: bool,
    }

    /// Private provider material entry kept exclusively inside `target_table` (D1, D7, R1, SC5).
    pub(super) struct ProviderMaterialEntry {
        pub(super) binding: StaticProviderBinding,
        pub(super) secret: StandingSecret,
    }

    /// Immutable T04 binding from one active `AttemptId` to its admitted target identity (R1).
    #[derive(Clone, Debug)]
    pub(super) struct AttemptTargetBinding {
        pub(super) object_id: String,
        pub(super) op: AttemptOp,
        pub(super) target_sandbox_id: String,
        pub(super) expected_incarnation_id: String,
        pub(super) expected_origin_physical_epoch: Option<String>,
        pub(super) expected_lease_id: Option<String>,
        pub(super) expected_create_request_id: Option<String>,
        pub(super) expected_attachment_generation: Option<u64>,
        pub(super) expected_storage_ref: Option<String>,
        pub(super) expected_scope_digest: Option<String>,
        pub(super) is_transfer_import: bool,
        pub(super) is_sandbox_owner: bool,
        pub(super) needs_carrier: bool,
    }

    /// Result of the single consuming release-hold extractor `take_release_holds` (R2-5 P2).
    pub(super) enum ReleaseHolds {
        Empty,
        Pending {
            custody_ids: Vec<StandingCustodyId>,
            buffers: Vec<PendingSecretScrub>,
        },
    }

    pub(super) struct TargetTable {
        sandbox_state: BTreeMap<String, OwnedSandboxState>,
        provider_material: BTreeMap<String, Vec<ProviderMaterialEntry>>,
        attempt_targets: BTreeMap<AttemptId, AttemptTargetBinding>,
        pending_retired_custody: Vec<StandingCustodyId>,
        pending_scrub_buffers: Vec<PendingSecretScrub>,
    }

    impl TargetTable {
        pub(super) fn new() -> Self {
            Self {
                sandbox_state: BTreeMap::new(),
                provider_material: BTreeMap::new(),
                attempt_targets: BTreeMap::new(),
                pending_retired_custody: Vec::new(),
                pending_scrub_buffers: Vec::new(),
            }
        }

        pub(super) fn take_pending_retired_custody(&mut self) -> Vec<StandingCustodyId> {
            std::mem::take(&mut self.pending_retired_custody)
        }

        /// Marks `material` revoked lock-free and queues it for off-loop physical scrub (U7 / H12).
        pub(super) fn defer_scrub_material(&mut self, material: DeferredSecret) {
            material.mark_revoked();
            self.pending_scrub_buffers
                .push(PendingSecretScrub::from_deferred(material));
        }

        pub(super) fn defer_scrub_standing(&mut self, standing: StandingSecret) {
            standing.mark_revoked();
            self.pending_scrub_buffers
                .push(PendingSecretScrub::from_standing(standing));
        }

        pub(super) fn take_pending_scrub_buffers(&mut self) -> Vec<PendingSecretScrub> {
            std::mem::take(&mut self.pending_scrub_buffers)
        }

        /// THE ONE TARGET RESOLVER (R1): finds a Sandbox target record exclusively through the
        /// attempt's T04 binding — never by a bare sandbox ID or object ID.
        pub(super) fn resolve_attempt_target(
            &self,
            key: &AttemptKey,
        ) -> Option<(&AttemptTargetBinding, &OwnedSandboxState)> {
            let binding = self.attempt_targets.get(&key.attempt_id)?;
            if binding.object_id != key.object_id {
                return None;
            }
            let owned = self.sandbox_state.get(&binding.target_sandbox_id)?;
            if binding.is_sandbox_owner && owned.object_id != key.object_id {
                return None;
            }
            Some((binding, owned))
        }

        /// Mutable counterpart of the ONE TARGET RESOLVER (R1).
        pub(super) fn resolve_attempt_target_mut(
            &mut self,
            key: &AttemptKey,
        ) -> Option<(&AttemptTargetBinding, &mut OwnedSandboxState)> {
            let binding = self.attempt_targets.get(&key.attempt_id)?;
            if binding.object_id != key.object_id {
                return None;
            }
            let owned = self.sandbox_state.get_mut(&binding.target_sandbox_id)?;
            if binding.is_sandbox_owner && owned.object_id != key.object_id {
                return None;
            }
            Some((binding, owned))
        }

        /// Creates the T04 target record (for Sandbox) and binds `key` to its admitted target.
        pub(super) fn admit_attempt(
            &mut self,
            key: &AttemptKey,
            kind: HostObjectKind,
            op: AttemptOp,
            spec: &Value,
        ) {
            match kind {
                HostObjectKind::Sandbox => {
                    let Ok(parsed) = crate::contract::Contract::parse_sandbox_spec(spec) else {
                        return;
                    };
                    if !self.sandbox_state.contains_key(&parsed.sandbox_id) {
                        let sandbox_name =
                            crate::contract::Contract::sandbox_name(&parsed.incarnation_id)
                                .unwrap_or_else(|_| parsed.incarnation_id.clone());
                        let storage_targets: Vec<StorageTargetBinding> = parsed
                            .storage
                            .targets
                            .iter()
                            .map(|row| StorageTargetBinding {
                                target: row.target.clone(),
                                volume_ref: row.volume_ref.clone(),
                            })
                            .collect();
                        let facts = SandboxFacts {
                            incarnation_id: parsed.incarnation_id.clone(),
                            sandbox_id: parsed.sandbox_id.clone(),
                            sandbox_binding_ref: parsed.sandbox_binding_ref.clone(),
                            sandbox_integration_binding_ref: parsed
                                .sandbox_integration_binding_ref
                                .clone(),
                            origin_physical_epoch: parsed.origin_physical_epoch.clone(),
                            native_id: None,
                            storage: SandboxStorageTuple {
                                storage_ref: parsed.storage.storage_ref.clone(),
                                attachment_generation: parsed.storage.attachment_generation,
                                scope_digest: parsed.storage.scope_digest.clone(),
                                layout_digest: parsed.storage.layout_digest.clone(),
                            },
                            credential_view_custody: None,
                            bridge_open: false,
                            static_provider_names: Vec::new(),
                            standing_services: Vec::new(),
                            cleanup_facts: None,
                        };
                        self.sandbox_state.insert(
                            parsed.sandbox_id.clone(),
                            OwnedSandboxState {
                                object_id: key.object_id.clone(),
                                sandbox_name,
                                original_request: parsed.create_request_id.clone(),
                                lease_id: parsed.lease_id.clone(),
                                storage_targets,
                                published: false,
                                facts,
                                carrier: None,
                                bridge: None,
                                bootstrap: None,
                                stop_in_progress: false,
                            },
                        );
                    }
                    self.attempt_targets.insert(
                        key.attempt_id,
                        AttemptTargetBinding {
                            object_id: key.object_id.clone(),
                            op,
                            target_sandbox_id: parsed.sandbox_id,
                            expected_incarnation_id: parsed.incarnation_id,
                            expected_origin_physical_epoch: Some(parsed.origin_physical_epoch),
                            expected_lease_id: Some(parsed.lease_id),
                            expected_create_request_id: Some(parsed.create_request_id),
                            expected_attachment_generation: Some(
                                parsed.storage.attachment_generation,
                            ),
                            expected_storage_ref: Some(parsed.storage.storage_ref),
                            expected_scope_digest: Some(parsed.storage.scope_digest),
                            is_transfer_import: false,
                            is_sandbox_owner: true,
                            needs_carrier: false,
                        },
                    );
                }
                HostObjectKind::Transfer => {
                    let Ok(parsed) = crate::contract::Contract::parse_transfer_spec(spec) else {
                        return;
                    };
                    let binding = match parsed {
                        HostTransferObjectSpec::Import {
                            incarnation_id,
                            sandbox_id,
                            attachment_generation,
                            credential_slot,
                            ..
                        } => AttemptTargetBinding {
                            object_id: key.object_id.clone(),
                            op,
                            target_sandbox_id: sandbox_id,
                            expected_incarnation_id: incarnation_id,
                            expected_origin_physical_epoch: None,
                            expected_lease_id: None,
                            expected_create_request_id: None,
                            expected_attachment_generation: Some(attachment_generation),
                            expected_storage_ref: None,
                            expected_scope_digest: None,
                            is_transfer_import: true,
                            is_sandbox_owner: false,
                            needs_carrier: credential_slot.unwrap_or(false),
                        },
                        HostTransferObjectSpec::Export {
                            incarnation_id,
                            sandbox_id,
                            ..
                        } => AttemptTargetBinding {
                            object_id: key.object_id.clone(),
                            op,
                            target_sandbox_id: sandbox_id,
                            expected_incarnation_id: incarnation_id,
                            expected_origin_physical_epoch: None,
                            expected_lease_id: None,
                            expected_create_request_id: None,
                            expected_attachment_generation: None,
                            expected_storage_ref: None,
                            expected_scope_digest: None,
                            is_transfer_import: false,
                            is_sandbox_owner: false,
                            needs_carrier: false,
                        },
                        HostTransferObjectSpec::Collect {
                            incarnation_id,
                            sandbox_id,
                            storage_ref,
                            scope_digest,
                            attachment_generation,
                            ..
                        } => AttemptTargetBinding {
                            object_id: key.object_id.clone(),
                            op,
                            target_sandbox_id: sandbox_id,
                            expected_incarnation_id: incarnation_id,
                            expected_origin_physical_epoch: None,
                            expected_lease_id: None,
                            expected_create_request_id: None,
                            expected_attachment_generation: Some(attachment_generation),
                            expected_storage_ref: Some(storage_ref),
                            expected_scope_digest: Some(scope_digest),
                            is_transfer_import: false,
                            is_sandbox_owner: false,
                            needs_carrier: false,
                        },
                    };
                    self.attempt_targets.insert(key.attempt_id, binding);
                }
                HostObjectKind::Image | HostObjectKind::Storage => {}
            }
        }

        pub(super) fn release_attempt(&mut self, attempt_id: AttemptId) {
            self.attempt_targets.remove(&attempt_id);
        }

        pub(super) fn prepare_start_loans(
            &mut self,
            key: &AttemptKey,
        ) -> (Option<SandboxFacts>, AttemptLoans) {
            let Some(binding) = self.attempt_targets.get(&key.attempt_id).cloned() else {
                return (None, AttemptLoans::empty());
            };
            if binding.object_id != key.object_id {
                return (None, AttemptLoans::empty());
            }
            if binding.is_sandbox_owner {
                let sandbox_name = self
                    .sandbox_state
                    .get(&binding.target_sandbox_id)
                    .map(|owned| owned.sandbox_name.clone())
                    .unwrap_or_default();
                let has_live_sandbox_named = !sandbox_name.is_empty()
                    && self.sandbox_state.values().any(|owned| {
                        owned.published
                            && owned.sandbox_name == sandbox_name
                            && !owned.stop_in_progress
                    });
                return (
                    None,
                    AttemptLoans {
                        has_live_sandbox_named,
                        ..AttemptLoans::empty()
                    },
                );
            }
            let Some(owned) = self.sandbox_state.get_mut(&binding.target_sandbox_id) else {
                return (None, AttemptLoans::empty());
            };
            let identity_matches = owned.published
                && !owned.stop_in_progress
                && owned.facts.sandbox_id == binding.target_sandbox_id
                && owned.facts.incarnation_id == binding.expected_incarnation_id
                && binding
                    .expected_attachment_generation
                    .is_none_or(|g| owned.facts.storage.attachment_generation == g)
                && binding
                    .expected_storage_ref
                    .as_deref()
                    .is_none_or(|s| owned.facts.storage.storage_ref == s)
                && binding
                    .expected_scope_digest
                    .as_deref()
                    .is_none_or(|s| owned.facts.storage.scope_digest == s);
            if !identity_matches {
                return (None, AttemptLoans::empty());
            }
            let target_id = binding.target_sandbox_id.clone();
            let needs_carrier = binding.needs_carrier;
            let facts = Some(owned.facts.clone());
            let carrier = if needs_carrier {
                owned.carrier.take()
            } else {
                None
            };
            let static_provider_bindings = self
                .provider_material
                .get(&target_id)
                .map(|entries| entries.iter().map(|entry| entry.binding.clone()).collect())
                .unwrap_or_default();
            let provider_secret_views = self
                .provider_material
                .get(&target_id)
                .map(|entries| {
                    entries
                        .iter()
                        .map(|entry| entry.secret.revocable_view())
                        .collect()
                })
                .unwrap_or_default();
            let loans = AttemptLoans {
                sandbox_id: Some(target_id),
                carrier,
                bridge: None,
                static_provider_bindings,
                provider_secret_views,
                has_live_sandbox_named: false,
            };
            (facts, loans)
        }

        pub(super) fn prepare_stop_loans(
            &mut self,
            key: &AttemptKey,
        ) -> (Option<SandboxFacts>, AttemptLoans) {
            let Some(binding) = self.attempt_targets.get(&key.attempt_id).cloned() else {
                return (None, AttemptLoans::empty());
            };
            if binding.object_id != key.object_id
                || !binding.is_sandbox_owner
                || binding.op != AttemptOp::StopObject
            {
                return (None, AttemptLoans::empty());
            }
            let Some(owned) = self.sandbox_state.get_mut(&binding.target_sandbox_id) else {
                return (None, AttemptLoans::empty());
            };
            let identity_matches = owned.object_id == binding.object_id
                && owned.facts.sandbox_id == binding.target_sandbox_id
                && owned.facts.incarnation_id == binding.expected_incarnation_id
                && binding
                    .expected_origin_physical_epoch
                    .as_deref()
                    .is_none_or(|e| owned.facts.origin_physical_epoch == e)
                && binding
                    .expected_lease_id
                    .as_deref()
                    .is_none_or(|l| owned.lease_id == l)
                && binding
                    .expected_create_request_id
                    .as_deref()
                    .is_none_or(|r| owned.original_request == r)
                && binding
                    .expected_attachment_generation
                    .is_none_or(|g| owned.facts.storage.attachment_generation == g)
                && binding
                    .expected_storage_ref
                    .as_deref()
                    .is_none_or(|s| owned.facts.storage.storage_ref == s)
                && binding
                    .expected_scope_digest
                    .as_deref()
                    .is_none_or(|s| owned.facts.storage.scope_digest == s);
            if !identity_matches {
                return (None, AttemptLoans::empty());
            }
            owned.stop_in_progress = true;
            let target_id = binding.target_sandbox_id.clone();
            let facts = owned.facts.clone();
            let carrier = owned.carrier.take();
            let bridge = owned.bridge.take();
            let static_provider_bindings = self
                .provider_material
                .get(&target_id)
                .map(|entries| entries.iter().map(|entry| entry.binding.clone()).collect())
                .unwrap_or_default();
            let loans = AttemptLoans {
                sandbox_id: Some(target_id),
                carrier,
                bridge,
                static_provider_bindings,
                provider_secret_views: Vec::new(),
                has_live_sandbox_named: false,
            };
            (Some(facts), loans)
        }

        pub(super) fn publish_provider_material(
            &mut self,
            key: &AttemptKey,
            sandbox_id: &str,
            binding_val: StaticProviderBinding,
            material: DeferredSecret,
        ) -> PublicationDecision {
            let target_id = {
                let Some((binding, owned)) = self.resolve_attempt_target(key) else {
                    self.defer_scrub_material(material);
                    return PublicationDecision::Revoked(PublicationRefusal::AttemptMismatch);
                };
                let ok = binding.is_transfer_import
                    && binding.target_sandbox_id == sandbox_id
                    && owned.published
                    && !owned.stop_in_progress
                    && owned.facts.sandbox_id == binding.target_sandbox_id
                    && owned.facts.incarnation_id == binding.expected_incarnation_id
                    && binding.expected_attachment_generation
                        == Some(owned.facts.storage.attachment_generation);
                if !ok {
                    self.defer_scrub_material(material);
                    return PublicationDecision::Revoked(PublicationRefusal::AttemptMismatch);
                }
                binding.target_sandbox_id.clone()
            };
            let standing = match material.promote_to_standing_slot() {
                Ok(standing) => standing,
                Err(material) => {
                    self.defer_scrub_material(material);
                    return PublicationDecision::Revoked(PublicationRefusal::AttemptMismatch);
                }
            };
            let provider_name = binding_val.provider_name.clone();
            self.provider_material
                .entry(target_id.clone())
                .or_default()
                .push(ProviderMaterialEntry {
                    binding: binding_val,
                    secret: standing,
                });
            if let Some((_, owned)) = self.resolve_attempt_target_mut(key) {
                owned.facts.static_provider_names.push(provider_name);
            }
            PublicationDecision::Accepted
        }

        pub(super) fn publish_sandbox_facts(
            &mut self,
            key: &AttemptKey,
            sandbox_id: &str,
            facts: SandboxFacts,
            carrier: Option<StandingCustodyHandle>,
        ) -> PublicationDecision {
            let Some((binding, owned)) = self.resolve_attempt_target_mut(key) else {
                return PublicationDecision::Revoked(PublicationRefusal::ObjectNotFound);
            };
            if !binding.is_sandbox_owner || binding.target_sandbox_id != sandbox_id {
                return PublicationDecision::Revoked(PublicationRefusal::AttemptMismatch);
            }
            let native_consistent = match (&owned.facts.native_id, &facts.native_id) {
                (Some(existing), Some(proposed)) => existing == proposed,
                _ => true,
            };
            if !facts.matches_admitted_identity(&owned.facts) || !native_consistent {
                return PublicationDecision::Revoked(PublicationRefusal::AttemptMismatch);
            }
            let preserved_native = owned.facts.native_id.clone();
            let preserved_cleanup = owned.facts.cleanup_facts.clone();
            let mut merged = facts;
            if merged.native_id.is_none() {
                merged.native_id = preserved_native;
            }
            if merged.cleanup_facts.is_none() {
                merged.cleanup_facts = preserved_cleanup;
            }
            owned.facts = merged;
            if let Some(next_carrier) = carrier {
                owned.carrier = Some(next_carrier);
            }
            owned.published = true;
            PublicationDecision::Accepted
        }

        pub(super) fn adopt_standing_service(
            &mut self,
            key: &AttemptKey,
            sandbox_id: &str,
            service: StandingServiceRecord,
            bridge: Option<StandingCustodyHandle>,
        ) -> PublicationDecision {
            let Some((binding, owned)) = self.resolve_attempt_target_mut(key) else {
                return PublicationDecision::Revoked(PublicationRefusal::ObjectNotFound);
            };
            if !binding.is_sandbox_owner
                || binding.target_sandbox_id != sandbox_id
                || owned.facts.incarnation_id != service.incarnation_id
            {
                return PublicationDecision::Revoked(PublicationRefusal::AttemptMismatch);
            }
            if service.kind == StandingServiceKind::Bridge {
                owned.facts.bridge_open = true;
                if let Some(open_bridge) = bridge {
                    owned.bridge = Some(open_bridge);
                }
            }
            owned.facts.standing_services.push(service);
            PublicationDecision::Accepted
        }

        pub(super) fn attach_late_evidence(
            &mut self,
            key: &AttemptKey,
            sandbox_id: &str,
            native_id: Option<String>,
            cleanup_facts: Option<RetainedCleanupFacts>,
        ) -> Result<(), PublicationRefusal> {
            let Some((binding, owned)) = self.resolve_attempt_target_mut(key) else {
                return Err(PublicationRefusal::ObjectNotFound);
            };
            if !binding.is_sandbox_owner || binding.target_sandbox_id != sandbox_id {
                return Err(PublicationRefusal::AttemptMismatch);
            }
            if let Some(id) = native_id {
                let native_matches = binding.op == AttemptOp::StartObject
                    && (owned.facts.native_id.is_none()
                        || owned.facts.native_id.as_deref() == Some(id.as_str()));
                if !native_matches {
                    return Err(PublicationRefusal::AttemptMismatch);
                }
                owned.facts.native_id = Some(id);
            }
            if let Some(facts) = cleanup_facts {
                owned.facts.cleanup_facts = Some(facts);
            }
            Ok(())
        }

        pub(super) fn reclaim_loans(&mut self, key: &AttemptKey, loans: AttemptLoans) {
            let AttemptLoans {
                sandbox_id,
                carrier,
                bridge,
                provider_secret_views,
                static_provider_bindings: _,
                has_live_sandbox_named: _,
            } = loans;
            for view in provider_secret_views {
                if view.is_revoked() {
                    self.pending_scrub_buffers.push(view.into_pending_scrub());
                }
            }
            let Some((binding, owned)) = self.resolve_attempt_target_mut(key) else {
                return;
            };
            if let Some(sbx_id) = sandbox_id.as_deref()
                && sbx_id != binding.target_sandbox_id
            {
                return;
            }
            if let Some(carrier) = carrier {
                owned.carrier = Some(carrier);
            }
            if binding.is_sandbox_owner
                && let Some(bridge) = bridge
            {
                owned.bridge = Some(bridge);
            }
        }

        pub(super) fn reclaim_returns(&mut self, key: &AttemptKey, returns: AttemptReturns) {
            let target_id = {
                let Some((binding, owned)) = self.resolve_attempt_target_mut(key) else {
                    return;
                };
                if let Some(sbx_id) = returns.sandbox_id.as_deref()
                    && sbx_id != binding.target_sandbox_id
                {
                    return;
                }
                if let Some(carrier) = returns.carrier {
                    owned.carrier = Some(carrier);
                }
                if binding.is_sandbox_owner
                    && let Some(bridge) = returns.bridge
                {
                    owned.bridge = Some(bridge);
                }
                binding.target_sandbox_id.clone()
            };
            if returns.late_native_id.is_some() || returns.cleanup_facts.is_some() {
                let _ = self.attach_late_evidence(
                    key,
                    &target_id,
                    returns.late_native_id,
                    returns.cleanup_facts,
                );
            }
        }

        pub(super) fn attach_standing_bootstrap(
            &mut self,
            key: &AttemptKey,
            sandbox_id: &str,
            monitor: StandingCustodyHandle,
        ) -> PublicationDecision {
            let Some((binding, owned)) = self.resolve_attempt_target_mut(key) else {
                monitor.mark_retired();
                self.pending_retired_custody.push(monitor.id());
                return PublicationDecision::Revoked(PublicationRefusal::ObjectNotFound);
            };
            if !binding.is_sandbox_owner
                || binding.op != AttemptOp::StartObject
                || binding.target_sandbox_id != sandbox_id
            {
                monitor.mark_retired();
                self.pending_retired_custody.push(monitor.id());
                return PublicationDecision::Revoked(PublicationRefusal::AttemptMismatch);
            }
            if let Some(prev) = owned.bootstrap.replace(monitor) {
                prev.mark_retired();
                self.pending_retired_custody.push(prev.id());
            }
            PublicationDecision::Accepted
        }

        /// Verifies that `candidate` matches the full T04 admitted identity of `key` before
        /// allowing any late physical evidence attachment (U4 / D05).
        #[allow(dead_code)]
        pub(super) fn matches_admitted_for_attempt(
            &self,
            key: &AttemptKey,
            candidate: &SandboxFacts,
        ) -> bool {
            let Some((binding, owned)) = self.resolve_attempt_target(key) else {
                return false;
            };
            binding.is_sandbox_owner
                && binding.op == AttemptOp::StartObject
                && candidate.matches_admitted_identity(&owned.facts)
        }

        /// Exhaustively destructures one `OwnedSandboxState`, retiring every standing custody
        /// handle (bootstrap monitor, carrier, bridge, credential view custody). Adding any new
        /// field to `OwnedSandboxState` is a compile error here (R2-5 P2).
        fn collect_owned_custody(
            owned: OwnedSandboxState,
            retain_row: bool,
            custody_ids: &mut Vec<StandingCustodyId>,
        ) -> Option<OwnedSandboxState> {
            let OwnedSandboxState {
                object_id,
                sandbox_name,
                original_request,
                lease_id,
                storage_targets,
                published: _,
                mut facts,
                carrier,
                bridge,
                bootstrap,
                stop_in_progress,
            } = owned;
            if let Some(monitor) = bootstrap {
                monitor.mark_retired();
                custody_ids.push(monitor.id());
            }
            if let Some(carrier) = carrier {
                carrier.mark_retired();
                custody_ids.push(carrier.id());
            }
            if let Some(bridge) = bridge {
                bridge.mark_retired();
                custody_ids.push(bridge.id());
            }
            if let Some(view_id) = facts.credential_view_custody.take() {
                custody_ids.push(view_id);
            }
            facts.static_provider_names.clear();
            retain_row.then_some(OwnedSandboxState {
                object_id,
                sandbox_name,
                original_request,
                lease_id,
                storage_targets,
                published: false,
                facts,
                carrier: None,
                bridge: None,
                bootstrap: None,
                stop_in_progress,
            })
        }

        /// Single consuming release decider (R2-5 P2): consumes ALL standing holds for `object_id`
        /// (bootstrap/monitor, carrier, bridge, credential view custody, and provider material).
        /// Returns `ReleaseHolds::Empty` ONLY when zero holds remain (enabling synchronous T20/T26
        /// at zero cost); otherwise returns `ReleaseHolds::Pending` for tracked off-loop cleanup.
        pub(super) fn take_release_holds(
            &mut self,
            object_id: &str,
            retire_target_row: bool,
        ) -> ReleaseHolds {
            let Some(sandbox_key) = self
                .sandbox_state
                .iter()
                .find(|(_, owned)| owned.object_id == object_id)
                .map(|(k, _)| k.clone())
            else {
                return ReleaseHolds::Empty;
            };
            #[cfg(test)]
            super::super::test_points::hit_standing_monitor_custody_blocking();
            let mut custody_ids = Vec::new();
            if let Some(owned) = self.sandbox_state.remove(&sandbox_key)
                && let Some(retained) =
                    Self::collect_owned_custody(owned, !retire_target_row, &mut custody_ids)
            {
                self.sandbox_state.insert(sandbox_key.clone(), retained);
            }
            let mut buffers = Vec::new();
            if let Some(entries) = self.provider_material.remove(&sandbox_key) {
                for entry in entries {
                    entry.secret.mark_revoked();
                    buffers.push(PendingSecretScrub::from_standing(entry.secret));
                }
            }
            if custody_ids.is_empty() && buffers.is_empty() {
                ReleaseHolds::Empty
            } else {
                ReleaseHolds::Pending {
                    custody_ids,
                    buffers,
                }
            }
        }

        /// U2 / U4: retires standing state (bootstrap monitor, static provider material, target row)
        /// strictly for the target owned by `object_id` on T18 Forget or post-cleanup omission.
        pub(super) fn retire_owned_by_object(&mut self, object_id: &str) {
            let Some(sandbox_key) = self
                .sandbox_state
                .iter()
                .find(|(_, owned)| owned.object_id == object_id)
                .map(|(k, _)| k.clone())
            else {
                return;
            };
            #[cfg(test)]
            super::super::test_points::hit_standing_monitor_custody_blocking();
            if let Some(owned) = self.sandbox_state.remove(&sandbox_key) {
                let _ =
                    Self::collect_owned_custody(owned, false, &mut self.pending_retired_custody);
            }
            if let Some(entries) = self.provider_material.remove(&sandbox_key) {
                for entry in entries {
                    self.defer_scrub_standing(entry.secret);
                }
            }
        }

        /// Drains EVERY standing custody handle and EVERY provider-material buffer across all
        /// Sandboxes on Epoch close (R2-5 P4).
        pub(super) fn retire_all_holds_for_epoch_close(&mut self) {
            let drained_sandboxes = std::mem::take(&mut self.sandbox_state);
            for (_, owned) in drained_sandboxes {
                let _ =
                    Self::collect_owned_custody(owned, false, &mut self.pending_retired_custody);
            }
            let drained_material = std::mem::take(&mut self.provider_material);
            for entries in drained_material.into_values() {
                for entry in entries {
                    self.defer_scrub_standing(entry.secret);
                }
            }
        }

        pub(super) fn poll_standing_health_losses(&self) -> Vec<(String, String)> {
            let mut losses = Vec::new();
            for owned in self.sandbox_state.values() {
                if owned.stop_in_progress {
                    continue;
                }
                if (owned.bridge.is_some() || owned.bootstrap.is_some())
                    && !(owned
                        .bridge
                        .as_ref()
                        .is_some_and(StandingCustodyHandle::is_alive)
                        && owned
                            .bootstrap
                            .as_ref()
                            .is_some_and(StandingCustodyHandle::is_alive))
                {
                    losses.push((owned.object_id.clone(), owned.facts.incarnation_id.clone()));
                }
            }
            losses
        }

        pub(super) fn incarnation_by_sandbox_name(&self) -> BTreeMap<String, String> {
            self.sandbox_state
                .values()
                .filter(|owned| owned.published && !owned.sandbox_name.is_empty())
                .map(|owned| {
                    (
                        owned.sandbox_name.clone(),
                        owned.facts.incarnation_id.clone(),
                    )
                })
                .collect()
        }

        #[cfg_attr(not(test), allow(dead_code))]
        pub(super) fn has_live_sandbox_named(&self, sandbox_name: &str) -> bool {
            self.sandbox_state.values().any(|owned| {
                owned.published && owned.sandbox_name == sandbox_name && !owned.stop_in_progress
            })
        }

        /// Every admitted Sandbox. One with an open Create is not published, but it has mounts.
        pub(super) fn readiness_known_sandboxes(&self) -> Vec<ReadinessSandboxSnapshot> {
            self.sandbox_state
                .values()
                .map(|owned| ReadinessSandboxSnapshot {
                    object_id: owned.object_id.clone(),
                    incarnation_id: owned.facts.incarnation_id.clone(),
                    sandbox_id: owned.facts.sandbox_id.clone(),
                    sandbox_name: owned.sandbox_name.clone(),
                    native_id: owned.facts.native_id.clone(),
                    original_request: owned.original_request.clone(),
                    attempt_id: owned.lease_id.clone(),
                    storage: owned.facts.storage.clone(),
                    storage_targets: owned.storage_targets.clone(),
                    credential_view_custody: owned.facts.credential_view_custody,
                    stop_in_progress: owned.stop_in_progress,
                })
                .collect()
        }
    }

    #[cfg(test)]
    mod fixtures;
}

use target_table::{ReleaseHolds, TargetTable};

struct ControlKernelLookup<'a>(&'a ReceiptIndexSnapshot);

impl super::kernel::SettledStopLookup for ControlKernelLookup<'_> {
    fn settled_stop_evidence(
        &self,
        delete_request_id: &str,
        sandbox_id: &str,
        incarnation_id: &str,
    ) -> Option<(String, String, u64)> {
        <ReceiptIndexSnapshot as super::kernel::SettledStopLookup>::settled_stop_evidence(
            self.0,
            delete_request_id,
            sandbox_id,
            incarnation_id,
        )
    }

    fn check_durable_request_owner(
        &self,
        request_id: &str,
        is_stop: bool,
        spec: &crate::contract::HostSandboxObjectSpec,
    ) -> super::kernel::DurableRequestStatus {
        self.0
            .check_durable_request_owner(request_id, is_stop, spec)
    }

    fn is_durable_key_retired_or_absent(&self, request_id: &str) -> bool {
        self.0.is_durable_key_retired_or_absent(request_id)
    }

    fn requires_release_handoff(&self) -> bool {
        true
    }
}

struct PendingReleaseCleanup {
    token: u64,
    kind: PendingReleaseCleanupKind,
}

enum PendingReleaseCleanupKind {
    StopProof(ExactStopProof),
    PriorEpochOmission,
}

/// Proposal submitted by an attempt to `HostControl::publish` (D7, Delta 1).
#[allow(clippy::large_enum_variant)]
pub enum PublicationProposal {
    /// New in-memory provider material; gated by full D7 publication check (R2-5 P1: queue-safe).
    NewProviderMaterial {
        sandbox_id: String,
        binding: StaticProviderBinding,
        material: DeferredSecret,
    },
    /// New standing Sandbox facts; gated by full D7 publication check.
    NewSandboxFacts {
        sandbox_id: String,
        facts: SandboxFacts,
        carrier: Option<StandingCustodyHandle>,
    },
    /// Standing service adoption before `Running` (Delta 1 D3); gated by D7.
    AdoptStandingService {
        sandbox_id: String,
        service: StandingServiceRecord,
        bridge: Option<StandingCustodyHandle>,
    },
    /// Matching late physical evidence (native id, cleanup facts, release proof) accepted
    /// for the exact attempt even after T13/cancel/deadline without reopening access (Delta 1 D7).
    LatePhysicalEvidence {
        sandbox_id: String,
        native_id: Option<String>,
        cleanup_facts: Option<RetainedCleanupFacts>,
        release_proof: Option<ExactStopProof>,
    },
    /// Records running facts for an active Create attempt behind D7 (U4: accepts ONLY `facts: Value`).
    TransitionRunning { facts: Value },
}

/// Result of `HostControl::publish(Key, Proposal)` (Delta 1).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PublicationDecision {
    Accepted,
    Revoked(PublicationRefusal),
}

/// Exact reason a D7 publication gate rejected a proposal.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PublicationRefusal {
    EpochInvalidated,
    ObjectNotFound,
    AttemptMismatch,
    ObjectCancelling,
    WantNotRun,
    DeadlineExceeded,
}

/// Pure input events delivered to `HostControl::step(event, now)` (D1, D11, O1).
#[allow(clippy::large_enum_variant, dead_code)]
pub enum ControlEvent {
    SessionConnected {
        physical_epoch: String,
        connection_generation: u64,
        receipt_store_id: String,
    },
    SessionDisconnected,
    /// Non-blocking readiness update handled as a control event (O1).
    ReadinessUpdated {
        ready: bool,
    },
    DesiredReceived {
        desired: HostDesiredSet,
        canonical_bytes: String,
        /// Optional per-object Core remaining budget with transit deducted (Delta 1 D5).
        core_remaining_ms: BTreeMap<String, u64>,
    },
    ExchangeFailed,
    Tick,
    AttemptProgress {
        key: AttemptKey,
        step: Option<String>,
        progress: Option<Value>,
        facts: Option<Value>,
    },
    AttemptExited(AttemptExitNotice),
    /// Standing service handoff (bridge or bootstrap monitor) before `Running` (Delta 1 D3).
    StandingServiceAdopted {
        key: AttemptKey,
        sandbox_id: String,
        service: StandingServiceRecord,
        bridge: Option<StandingCustodyHandle>,
    },
    /// T16 production health-loss event (D11).
    StandingHealthLost {
        key: AttemptKey,
        what: String,
        inspection: String,
        detail: Option<Value>,
    },
    /// T25 untracked labeled physical object observed during census (D11).
    CensusUntracked {
        object_id: String,
        kind: HostObjectKind,
        detail: Value,
    },
    /// Bounded off-loop exchange completion tagged with its `connection_generation` (U8).
    /// Stale completions from prior connection generations are ignored inside `HostControl::step`.
    ExchangeCompleted {
        generation: u64,
        event: Box<ControlEvent>,
    },
    /// R2-5: off-loop release cleanup owner finished (or failed) physical provider-material wipe
    /// and standing-custody retirement for `(object_id, token)`.
    ReleaseCleanupCompleted {
        object_id: String,
        token: u64,
        outcome: Result<(), String>,
    },
    /// R2-7: synchronous result of keyed settled-Stop proof minting from
    /// `epoch_runtime::StopContainers::mint_exact_stop_proof`.
    SettledStopVerified {
        object_id: String,
        proof: Result<ExactStopProof, String>,
    },
}

/// Pure commands returned by `HostControl::step(event, now)` for the imperative shell (D1, O3).
#[allow(clippy::large_enum_variant, dead_code)]
pub enum ControlAction {
    SendExchange,
    SpawnAttempt {
        grant: AttemptGrant,
        loans: AttemptLoans,
    },
    /// Sealed T18 receipt retirement permits minted from `SandboxLineage::Admitted` (R2-1 B4).
    RetireSandboxReceipts {
        object_id: String,
        permits: Vec<super::receipt_store::ReceiptRetirePermit>,
    },
    EpochInvalidated {
        reason: String,
    },
    /// Nothing may be started in this Sandbox any more, although its Stop has not run yet.
    CloseSandboxIngress {
        sandbox_name: String,
    },
    /// Retired heavy standing resources to discard off-loop in `epoch_runtime::StandingResourceVault` (U10 R4).
    RetireStandingCustody {
        custody_ids: Vec<StandingCustodyId>,
    },
    /// Revoked provider secret buffers to scrub physically off-loop without locking/wiping on the
    /// control thread (U7 / U8 / H12 / R2-5).
    ScrubProviderMaterial {
        buffers: Vec<PendingSecretScrub>,
    },
    /// R2-5: tracked off-loop release cleanup that must complete and notify
    /// `ControlEvent::ReleaseCleanupCompleted { object_id, token, outcome }` before `HostKernel`
    /// commits `Absent` or prior-Epoch T26 omission.
    CompleteReleaseCleanup {
        object_id: String,
        token: u64,
        custody_ids: Vec<StandingCustodyId>,
        buffers: Vec<PendingSecretScrub>,
        deadline_at: Instant,
    },
    /// R2-7: route settled-Stop replay evidence through the sole keyed owner
    /// (`epoch_runtime::StopContainers::mint_exact_stop_proof`) and feed
    /// `ControlEvent::SettledStopVerified` back in the same action pass.
    VerifySettledStop {
        object_id: String,
        spec: Value,
        observing_physical_epoch: String,
        storage_ref: String,
        scope_digest: String,
        attachment_generation: u64,
    },
}

#[derive(Debug, Default)]
struct ObjectControlMeta {
    active_attempt: Option<AttemptId>,
    active_op: Option<AttemptOp>,
    kernel_exec_id: Option<u64>,
    running_attempt: Option<(AttemptId, u64)>,
    running_facts: Option<Value>,
}

/// Sole control-plane owner uniting `HostKernel`, standing Sandbox facts, provider material,
/// lock-free per-object revocation flags, and the driver-owned receipt index (U1..U8).
pub struct HostControl {
    kernel: HostKernel,
    next_attempt_id: u64,
    targets: TargetTable,
    epoch_health: EpochHealth,
    epoch_cancel: EpochCancelToken,
    clock: Arc<dyn Clock>,
    origin_instant: Instant,
    origin_ms: u64,
    readiness_ready: bool,
    active_cancels: BTreeMap<AttemptId, AttemptCancelHandle>,
    object_revoked: BTreeMap<String, Arc<AtomicBool>>,
    driver_index: Arc<ReceiptIndexSnapshot>,
    active_generation: Option<u64>,
    objects: BTreeMap<String, ObjectControlMeta>,
    attempt_to_object: BTreeMap<AttemptId, String>,
    untracked_census: BTreeMap<String, HostObjectStatus>,
    next_cleanup_token: u64,
    pending_release_cleanups: BTreeMap<String, PendingReleaseCleanup>,
    #[cfg(test)]
    last_admitted_binding_counts: BTreeMap<String, usize>,
}

#[allow(dead_code)]
impl HostControl {
    /// Creates a `HostControl` owner initialized with the shared `ReceiptIndexSnapshot` root (U8 / R2-1 B1).
    pub fn with_receipt_index(
        configured_slots: usize,
        clock: Arc<dyn Clock>,
        epoch_cancel: EpochCancelToken,
        driver_index: Arc<ReceiptIndexSnapshot>,
    ) -> Self {
        let origin_instant = clock.now();
        let origin_ms = clock.now_ms();
        Self {
            kernel: HostKernel::new(configured_slots, origin_ms),
            next_attempt_id: 1,
            targets: TargetTable::new(),
            epoch_health: EpochHealth::Healthy,
            epoch_cancel,
            clock,
            origin_instant,
            origin_ms,
            readiness_ready: false,
            active_cancels: BTreeMap::new(),
            object_revoked: BTreeMap::new(),
            driver_index,
            active_generation: None,
            objects: BTreeMap::new(),
            attempt_to_object: BTreeMap::new(),
            untracked_census: BTreeMap::new(),
            next_cleanup_token: 1,
            pending_release_cleanups: BTreeMap::new(),
            #[cfg(test)]
            last_admitted_binding_counts: BTreeMap::new(),
        }
    }

    /// Hands the single process-wide `StopVerifierMintKey` once from `exec_core` to root so
    /// root installs it exclusively into `epoch_runtime::stop_verifier` (U3 / U10 R5 / H9).
    pub fn take_stop_verifier_key(&mut self) -> Option<super::kernel::StopVerifierMintKey> {
        super::kernel::StopVerifierMintKey::take_once()
    }

    /// Closes the single Epoch owner atomically (U6): closes permits, revokes all Epoch material,
    /// records the first cause, and wakes the monitor before returning `EpochInvalidated`.
    pub fn close_epoch(&mut self, reason: impl Into<String>) -> Vec<ControlAction> {
        let reason = reason.into();
        self.epoch_cancel.invalidate(reason.clone());
        let first_reason = self.epoch_cancel.reason().unwrap_or(reason);
        if matches!(self.epoch_health, EpochHealth::Healthy) {
            self.epoch_health = EpochHealth::Invalidated {
                reason: first_reason.clone(),
            };
            self.targets.retire_all_holds_for_epoch_close();
            let mut actions = self.drain_off_loop_cleanup();
            actions.push(ControlAction::EpochInvalidated {
                reason: first_reason,
            });
            actions
        } else {
            Vec::new()
        }
    }

    /// Drains queued off-loop custody retirements and physical provider-material scrubs (U7 / U8 / H12).
    pub fn drain_off_loop_cleanup(&mut self) -> Vec<ControlAction> {
        let mut out = Vec::new();
        let retired_custody = self.targets.take_pending_retired_custody();
        if !retired_custody.is_empty() {
            out.push(ControlAction::RetireStandingCustody {
                custody_ids: retired_custody,
            });
        }
        let scrub_buffers = self.targets.take_pending_scrub_buffers();
        if !scrub_buffers.is_empty() {
            out.push(ControlAction::ScrubProviderMaterial {
                buffers: scrub_buffers,
            });
        }
        out
    }

    fn revoke_object_material_flag(&mut self, object_id: &str) {
        if let Some(flag) = self.object_revoked.get(object_id) {
            flag.store(true, Ordering::SeqCst);
        }
    }

    fn clock_ms_for(&self, now: Instant) -> u64 {
        self.origin_ms.saturating_add(
            now.saturating_duration_since(self.origin_instant)
                .as_millis() as u64,
        )
    }

    fn instant_for_ms(&self, ms: u64) -> Instant {
        self.origin_instant + std::time::Duration::from_millis(ms.saturating_sub(self.origin_ms))
    }

    /// Purely computes the admission `OwnerBudget = min(class_cap, spec_user_limit, core_owner_remaining)` (D5).
    pub(super) fn compute_admission_budget(
        kind: HostObjectKind,
        spec: &Value,
        core_owner_remaining_ms: Option<u64>,
    ) -> OwnerBudget {
        let class_cap_ms = crate::contract::Contract::class_deadline_ms(kind, spec);
        let spec_user_limit_ms = match kind {
            HostObjectKind::Image => crate::contract::Contract::parse_image_spec(spec)
                .ok()
                .and_then(|parsed| match parsed {
                    crate::contract::HostImageObjectSpec::Build {
                        time_limit_seconds, ..
                    } => Some(time_limit_seconds.saturating_mul(1_000)),
                    _ => None,
                }),
            _ => None,
        };
        OwnerBudget::new(class_cap_ms, spec_user_limit_ms, core_owner_remaining_ms)
    }

    fn mint_attempt_id(&mut self) -> AttemptId {
        let id = self.next_attempt_id;
        self.next_attempt_id = self
            .next_attempt_id
            .checked_add(1)
            .expect("AttemptId overflow");
        AttemptId::from_raw(id)
    }

    /// Checks the D7 publication gate for new in-memory authority (B3, H-P1):
    /// Epoch healthy, object exists in kernel, matching active attempt, not cancelling,
    /// `want == Run`, `now < deadline`.
    pub fn check_publication_gate(
        &self,
        key: &AttemptKey,
        now: Instant,
    ) -> Result<(), PublicationRefusal> {
        if !matches!(self.epoch_health, EpochHealth::Healthy) || self.epoch_cancel.is_invalidated()
        {
            return Err(PublicationRefusal::EpochInvalidated);
        }
        let Some((want, is_cancelling, deadline_ms)) =
            self.kernel.object_gate_state(&key.object_id)
        else {
            return Err(PublicationRefusal::ObjectNotFound);
        };
        let active_matches = self
            .objects
            .get(&key.object_id)
            .is_some_and(|meta| meta.active_attempt == Some(key.attempt_id));
        if !active_matches {
            return Err(PublicationRefusal::AttemptMismatch);
        }
        if is_cancelling {
            return Err(PublicationRefusal::ObjectCancelling);
        }
        if want != HostObjectWant::Run {
            return Err(PublicationRefusal::WantNotRun);
        }
        if let Some(dl_ms) = deadline_ms
            && self.clock_ms_for(now) >= dl_ms
        {
            return Err(PublicationRefusal::DeadlineExceeded);
        }
        Ok(())
    }

    /// Applies one publication proposal behind the D7 gate (`publish(Key, Proposal) -> Accepted | Revoked`).
    ///
    /// New authority (`NewProviderMaterial`, `NewSandboxFacts`, `AdoptStandingService`) requires
    /// `check_publication_gate`. Matching `LatePhysicalEvidence` is always accepted for the exact
    /// attempt without reopening new authority access (Delta 1 D7).
    pub fn publish(
        &mut self,
        key: AttemptKey,
        proposal: PublicationProposal,
        now: Instant,
    ) -> PublicationDecision {
        match proposal {
            PublicationProposal::NewProviderMaterial {
                sandbox_id,
                binding,
                material,
            } => {
                if let Err(refusal) = self.check_publication_gate(&key, now) {
                    self.targets.defer_scrub_material(material);
                    return PublicationDecision::Revoked(refusal);
                }
                self.targets
                    .publish_provider_material(&key, &sandbox_id, binding, material)
            }
            PublicationProposal::NewSandboxFacts {
                sandbox_id,
                facts,
                carrier,
            } => {
                if let Err(refusal) = self.check_publication_gate(&key, now) {
                    return PublicationDecision::Revoked(refusal);
                }
                self.targets
                    .publish_sandbox_facts(&key, &sandbox_id, facts, carrier)
            }
            PublicationProposal::AdoptStandingService {
                sandbox_id,
                service,
                bridge,
            } => {
                if let Err(refusal) = self.check_publication_gate(&key, now) {
                    return PublicationDecision::Revoked(refusal);
                }
                self.targets
                    .adopt_standing_service(&key, &sandbox_id, service, bridge)
            }
            PublicationProposal::LatePhysicalEvidence {
                sandbox_id,
                native_id,
                cleanup_facts,
                release_proof,
            } => {
                let Some(meta) = self.objects.get(&key.object_id) else {
                    return PublicationDecision::Revoked(PublicationRefusal::ObjectNotFound);
                };
                if meta.active_attempt != Some(key.attempt_id) {
                    return PublicationDecision::Revoked(PublicationRefusal::AttemptMismatch);
                }
                let active_op = meta.active_op;
                if let Some(ref proof) = release_proof
                    && (active_op != Some(AttemptOp::StopObject)
                        || !self
                            .kernel
                            .verify_stop_absence_proof_for_id(&key.object_id, proof))
                {
                    return PublicationDecision::Revoked(PublicationRefusal::AttemptMismatch);
                }
                match self
                    .targets
                    .attach_late_evidence(&key, &sandbox_id, native_id, cleanup_facts)
                {
                    Ok(()) => PublicationDecision::Accepted,
                    Err(refusal) => PublicationDecision::Revoked(refusal),
                }
            }
            PublicationProposal::TransitionRunning { facts } => {
                if let Err(refusal) = self.check_publication_gate(&key, now) {
                    return PublicationDecision::Revoked(refusal);
                }
                if let Some(meta) = self.objects.get_mut(&key.object_id)
                    && meta.active_attempt == Some(key.attempt_id)
                {
                    meta.running_facts = Some(facts);
                    PublicationDecision::Accepted
                } else {
                    PublicationDecision::Revoked(PublicationRefusal::AttemptMismatch)
                }
            }
        }
    }

    /// Handles spawn failure by consuming the original unstarted `(AttemptGrant, AttemptLoans)`
    /// returned by `AttemptRuntime::spawn` (U4 / D02: checks full `AttemptKey` before any mutation).
    pub fn handle_spawn_failure(
        &mut self,
        grant: AttemptGrant,
        loans: AttemptLoans,
        cause: String,
        now: Instant,
    ) -> Vec<ControlAction> {
        let key = grant.key;
        let now_ms = self.clock_ms_for(now);
        let mut actions = Vec::new();
        let Some(exec_id) = self.matching_kernel_exec_id(&key) else {
            return actions;
        };
        self.targets.reclaim_loans(&key, loans);
        self.targets.release_attempt(key.attempt_id);
        if let Some(handle) = self.active_cancels.remove(&key.attempt_id) {
            handle.close();
        }
        self.attempt_to_object.remove(&key.attempt_id);
        if let Some(meta) = self.objects.get_mut(&key.object_id) {
            meta.active_attempt = None;
            meta.active_op = None;
            meta.kernel_exec_id = None;
        }
        let lookup = ControlKernelLookup(&self.driver_index);
        let kernel_actions = self.kernel.decide_with_index(
            KernelEvent::ExecutorFinished {
                id: key.object_id,
                attempt: exec_id,
                outcome: ExecutorOutcome::Failed {
                    cause,
                    residue: FailureResidue::None,
                    detail: Some(json!({ "neverStarted": true })),
                },
            },
            now_ms,
            &lookup,
        );
        self.translate_kernel_actions(kernel_actions, now, &mut actions);
        actions.extend(self.drain_off_loop_cleanup());
        actions
    }

    /// Pure single-step state machine transition (`step(Event, Now) -> Actions`) (D1 / EP1).
    pub fn step(&mut self, event: ControlEvent, now: Instant) -> Vec<ControlAction> {
        let now_ms = self.clock_ms_for(now);
        let mut actions = Vec::new();

        match event {
            ControlEvent::ExchangeCompleted { generation, event } => {
                if self.active_generation != Some(generation) {
                    return actions;
                }
                return self.step(*event, now);
            }
            ControlEvent::SessionConnected {
                physical_epoch,
                connection_generation,
                receipt_store_id,
            } => {
                self.active_generation = Some(connection_generation);
                #[cfg(test)]
                super::test_points::record_session_transition_connected(connection_generation);
                let lookup = ControlKernelLookup(&self.driver_index);
                let kernel_actions = self.kernel.decide_with_index(
                    KernelEvent::SessionConnected {
                        physical_epoch,
                        connection_generation,
                        receipt_store_id,
                    },
                    now_ms,
                    &lookup,
                );
                self.translate_kernel_actions(kernel_actions, now, &mut actions);
            }
            ControlEvent::SessionDisconnected => {
                let prev_generation = self.active_generation.take();
                #[cfg(test)]
                if let Some(prev) = prev_generation {
                    super::test_points::record_session_transition_disconnected(prev);
                }
                #[cfg(not(test))]
                let _ = prev_generation;
                self.readiness_ready = false;
                let lookup = ControlKernelLookup(&self.driver_index);
                let kernel_actions = self.kernel.decide_with_index(
                    KernelEvent::SessionDisconnected,
                    now_ms,
                    &lookup,
                );
                self.translate_kernel_actions(kernel_actions, now, &mut actions);
            }
            ControlEvent::ReadinessUpdated { ready } => {
                self.readiness_ready = ready;
            }
            ControlEvent::DesiredReceived {
                desired,
                canonical_bytes: _,
                core_remaining_ms,
            } => {
                // H-P1 / U2: HostKernel validates session, connection_generation, revision,
                // immutability, and wants FIRST. A refused snapshot has ZERO side effects.
                let lookup = ControlKernelLookup(&self.driver_index);
                let (kernel_actions, withdrawn_ids) = self.kernel.decide_desired_with_budgets(
                    desired,
                    &core_remaining_ms,
                    now_ms,
                    &lookup,
                );
                for id in withdrawn_ids {
                    // U7: lock-free atomic revocation flag on kernel-accepted withdrawal (zero mutex/I/O).
                    self.revoke_object_material_flag(&id);
                    #[cfg(test)]
                    let _ = super::test_points::ON_WITHDRAWAL
                        .try_with(|observe| observe(&id, &self.driver_index));
                }
                self.translate_kernel_actions(kernel_actions, now, &mut actions);
            }
            ControlEvent::ExchangeFailed => {
                let lookup = ControlKernelLookup(&self.driver_index);
                let kernel_actions =
                    self.kernel
                        .decide_with_index(KernelEvent::ExchangeFailed, now_ms, &lookup);
                self.translate_kernel_actions(kernel_actions, now, &mut actions);
            }
            ControlEvent::Tick => {
                let lookup = ControlKernelLookup(&self.driver_index);
                let kernel_actions =
                    self.kernel
                        .decide_with_index(KernelEvent::Tick, now_ms, &lookup);
                self.translate_kernel_actions(kernel_actions, now, &mut actions);
            }
            ControlEvent::AttemptProgress {
                key,
                step,
                progress,
                facts,
            } => {
                if let Some(exec_id) = self.matching_kernel_exec_id(&key) {
                    let lookup = ControlKernelLookup(&self.driver_index);
                    let kernel_actions = self.kernel.decide_with_index(
                        KernelEvent::ExecutorProgress {
                            id: key.object_id,
                            attempt: exec_id,
                            step,
                            progress,
                            facts,
                        },
                        now_ms,
                        &lookup,
                    );
                    self.translate_kernel_actions(kernel_actions, now, &mut actions);
                }
            }
            ControlEvent::AttemptExited(notice) => {
                let (key, outcome, returns, _residue, proof) = notice.into_parts();
                // D4 / W3: fence returns, late physical evidence, and transitions by the exact
                // active attempt key so a stale or duplicate exit cannot overwrite live state.
                let Some(exec_id) = self.matching_kernel_exec_id(&key) else {
                    return actions;
                };
                let (active_op, staged_running_facts) = self
                    .objects
                    .get_mut(&key.object_id)
                    .map(|meta| (meta.active_op, meta.running_facts.take()))
                    .unwrap_or((None, None));
                let is_sandbox =
                    self.kernel.object_kind(&key.object_id) == Some(HostObjectKind::Sandbox);
                self.targets.reclaim_returns(&key, returns);
                self.targets.release_attempt(key.attempt_id);
                if let Some(handle) = self.active_cancels.remove(&key.attempt_id) {
                    handle.close();
                }
                self.attempt_to_object.remove(&key.attempt_id);
                // O3 / F129 / W8: once Epoch is invalidated, suppress ALL unproved Stop results
                // (Unknown, Failed, etc.); only an established PhysicalAbsence proof may report.
                let has_established_absence =
                    matches!(proof, Some(AttemptProof::PhysicalAbsence(_)))
                        || matches!(&outcome, ExecutorOutcome::Absent { .. });
                let suppress_unproved_stop = !self.is_epoch_healthy()
                    && active_op == Some(AttemptOp::StopObject)
                    && !has_established_absence;

                if let Some(meta) = self.objects.get_mut(&key.object_id) {
                    meta.active_attempt = None;
                    meta.active_op = None;
                    meta.kernel_exec_id = None;
                }
                if !suppress_unproved_stop {
                    // H-P3 / Ruling (C) / R4 (A03): T08/T19 (`ExecutorRunning` / `release_transient_pools`)
                    // is reached EXCLUSIVELY here on the joined exit of Sandbox StartObject, and
                    // `running_attempt` is derived strictly from HostKernel's post-transition state.
                    // R2-5 P2: live Stop absence hands off through `PrepareStopReleaseCleanup` ->
                    // `TargetTable::take_release_holds` with zero shortcuts.
                    let lookup = ControlKernelLookup(&self.driver_index);
                    let kernel_actions = if is_sandbox
                        && active_op == Some(AttemptOp::StartObject)
                        && let ExecutorOutcome::Succeeded { result } = outcome
                    {
                        let facts = if result.is_null() {
                            staged_running_facts.unwrap_or(result)
                        } else {
                            result
                        };
                        let obj_id = key.object_id.clone();
                        let decided = self.kernel.decide_with_index(
                            KernelEvent::ExecutorRunning {
                                id: key.object_id,
                                attempt: exec_id,
                                facts,
                            },
                            now_ms,
                            &lookup,
                        );
                        let is_running = self.kernel.is_object_running(&obj_id);
                        if let Some(meta) = self.objects.get_mut(&obj_id) {
                            meta.running_attempt = if is_running {
                                Some((key.attempt_id, exec_id))
                            } else {
                                None
                            };
                        }
                        decided
                    } else {
                        self.kernel.decide_with_index(
                            KernelEvent::ExecutorFinished {
                                id: key.object_id,
                                attempt: exec_id,
                                outcome,
                            },
                            now_ms,
                            &lookup,
                        )
                    };
                    self.translate_kernel_actions(kernel_actions, now, &mut actions);
                }
            }
            ControlEvent::StandingServiceAdopted {
                key,
                sandbox_id,
                service,
                bridge,
            } => {
                let _ = self.publish(
                    key,
                    PublicationProposal::AdoptStandingService {
                        sandbox_id,
                        service,
                        bridge,
                    },
                    now,
                );
            }
            ControlEvent::StandingHealthLost {
                key,
                what,
                inspection,
                detail,
            } => {
                let running_exec = self.objects.get(&key.object_id).and_then(|meta| {
                    meta.running_attempt
                        .filter(|(aid, _)| *aid == key.attempt_id)
                        .map(|(_, exec_id)| exec_id)
                });
                if let Some(exec_id) = running_exec {
                    if let Some(meta) = self.objects.get_mut(&key.object_id) {
                        meta.running_attempt = None;
                    }
                    let lookup = ControlKernelLookup(&self.driver_index);
                    let kernel_actions = self.kernel.decide_with_index(
                        KernelEvent::StandingHealthLost {
                            id: key.object_id,
                            attempt: exec_id,
                            what,
                            inspection,
                            detail,
                        },
                        now_ms,
                        &lookup,
                    );
                    self.translate_kernel_actions(kernel_actions, now, &mut actions);
                }
            }
            ControlEvent::ReleaseCleanupCompleted {
                object_id,
                token,
                outcome,
            } => {
                if self
                    .pending_release_cleanups
                    .get(&object_id)
                    .is_some_and(|pending| pending.token == token)
                    && let Some(pending) = self.pending_release_cleanups.remove(&object_id)
                {
                    let event = match (pending.kind, outcome) {
                        (PendingReleaseCleanupKind::StopProof(proof), Ok(())) => {
                            KernelEvent::SettledStopConfirmed {
                                id: object_id,
                                proof,
                            }
                        }
                        (PendingReleaseCleanupKind::PriorEpochOmission, Ok(())) => {
                            KernelEvent::PriorEpochOmissionConfirmed { id: object_id }
                        }
                        (_, Err(what)) => KernelEvent::ReleaseCleanupFailed {
                            id: object_id,
                            what,
                        },
                    };
                    let lookup = ControlKernelLookup(&self.driver_index);
                    let kernel_actions = self.kernel.decide_with_index(event, now_ms, &lookup);
                    self.translate_kernel_actions(kernel_actions, now, &mut actions);
                }
            }
            ControlEvent::SettledStopVerified { object_id, proof } => match proof {
                Ok(proof) => {
                    if self
                        .kernel
                        .verify_stop_absence_proof_for_id(&object_id, &proof)
                    {
                        let release_deadline_ms = self
                            .kernel
                            .object_gate_state(&object_id)
                            .and_then(|(_, _, deadline)| deadline)
                            .unwrap_or_else(|| {
                                now_ms.saturating_add(
                                    crate::contract::Contract::DEADLINE_SANDBOX_RELEASE_MS,
                                )
                            });
                        self.finish_or_dispatch_stop_release_cleanup(
                            object_id,
                            proof,
                            release_deadline_ms,
                            now,
                            &mut actions,
                        );
                    } else {
                        let lookup = ControlKernelLookup(&self.driver_index);
                        let kernel_actions = self.kernel.decide_with_index(
                            KernelEvent::ReleaseCleanupFailed {
                                id: object_id,
                                what: "sandbox_release_target_mismatch".to_owned(),
                            },
                            now_ms,
                            &lookup,
                        );
                        self.translate_kernel_actions(kernel_actions, now, &mut actions);
                    }
                }
                Err(what) => {
                    let lookup = ControlKernelLookup(&self.driver_index);
                    let kernel_actions = self.kernel.decide_with_index(
                        KernelEvent::ReleaseCleanupFailed {
                            id: object_id,
                            what,
                        },
                        now_ms,
                        &lookup,
                    );
                    self.translate_kernel_actions(kernel_actions, now, &mut actions);
                }
            },
            ControlEvent::CensusUntracked {
                object_id,
                kind,
                detail,
            } => {
                // T25: physical labeled object not present in Host object table.
                if !self.objects.contains_key(&object_id) {
                    let attempt = self.mint_attempt_id().as_u64();
                    self.untracked_census.insert(
                        object_id.clone(),
                        HostObjectStatus::Unknown {
                            id: object_id,
                            kind,
                            attempt,
                            what: "untracked_labeled_object".to_owned(),
                            inspection: "census_untracked".to_owned(),
                            detail: Some(detail),
                        },
                    );
                    actions.push(ControlAction::SendExchange);
                }
            }
        }

        actions
    }

    /// Single stop-release hold handoff (R2-5 P2): consumes ALL standing holds for `object_id`
    /// through `TargetTable::take_release_holds`. When `Empty`, confirms `SettledStopConfirmed`
    /// synchronously (zero cost); when `Pending`, dispatches `CompleteReleaseCleanup` and waits
    /// for its matching `ControlEvent::ReleaseCleanupCompleted`.
    fn finish_or_dispatch_stop_release_cleanup(
        &mut self,
        object_id: String,
        proof: ExactStopProof,
        release_deadline_ms: u64,
        now: Instant,
        out: &mut Vec<ControlAction>,
    ) {
        let now_ms = self.clock_ms_for(now);
        match self.targets.take_release_holds(&object_id, false) {
            ReleaseHolds::Empty => {
                let lookup = ControlKernelLookup(&self.driver_index);
                let kernel_actions = self.kernel.decide_with_index(
                    KernelEvent::SettledStopConfirmed {
                        id: object_id,
                        proof,
                    },
                    now_ms,
                    &lookup,
                );
                self.translate_kernel_actions(kernel_actions, now, out);
            }
            ReleaseHolds::Pending {
                custody_ids,
                buffers,
            } => {
                let token = self.next_cleanup_token;
                self.next_cleanup_token = self.next_cleanup_token.saturating_add(1);
                self.pending_release_cleanups.insert(
                    object_id.clone(),
                    PendingReleaseCleanup {
                        token,
                        kind: PendingReleaseCleanupKind::StopProof(proof),
                    },
                );
                out.push(ControlAction::CompleteReleaseCleanup {
                    object_id,
                    token,
                    custody_ids,
                    buffers,
                    deadline_at: self.instant_for_ms(release_deadline_ms),
                });
            }
        }
    }

    /// Expires any `queued` (`want == Run`, never started) object whose admission deadline has
    /// elapsed (`T24`, Delta 1 D12). Single authority lives in `HostKernel`.
    fn translate_kernel_actions(
        &mut self,
        kernel_actions: Vec<KernelAction>,
        now: Instant,
        out: &mut Vec<ControlAction>,
    ) {
        let now_ms = self.clock_ms_for(now);
        #[cfg(test)]
        let mut dispatched_this_pass: Vec<(String, HostObjectKind, AttemptOp)> = Vec::new();
        for action in kernel_actions {
            match action {
                KernelAction::SendExchange => out.push(ControlAction::SendExchange),
                KernelAction::PrepareStopReleaseCleanup {
                    id,
                    proof,
                    release_deadline_ms,
                } => {
                    self.finish_or_dispatch_stop_release_cleanup(
                        id,
                        proof,
                        release_deadline_ms,
                        now,
                        out,
                    );
                }
                KernelAction::CloseSandboxIngress { incarnation_id } => {
                    if let Ok(sandbox_name) =
                        crate::contract::Contract::sandbox_name(&incarnation_id)
                    {
                        out.push(ControlAction::CloseSandboxIngress { sandbox_name });
                    }
                }
                KernelAction::VerifySettledStop {
                    id,
                    spec,
                    observing_physical_epoch,
                    storage_ref,
                    scope_digest,
                    attachment_generation,
                } => {
                    out.push(ControlAction::VerifySettledStop {
                        object_id: id,
                        spec,
                        observing_physical_epoch,
                        storage_ref,
                        scope_digest,
                        attachment_generation,
                    });
                }
                KernelAction::PreparePriorEpochOmissionCleanup {
                    id,
                    release_deadline_ms,
                } => match self.targets.take_release_holds(&id, true) {
                    ReleaseHolds::Empty => {
                        let lookup = ControlKernelLookup(&self.driver_index);
                        let kernel_actions = self.kernel.decide_with_index(
                            KernelEvent::PriorEpochOmissionConfirmed { id },
                            now_ms,
                            &lookup,
                        );
                        self.translate_kernel_actions(kernel_actions, now, out);
                    }
                    ReleaseHolds::Pending {
                        custody_ids,
                        buffers,
                    } => {
                        let token = self.next_cleanup_token;
                        self.next_cleanup_token = self.next_cleanup_token.saturating_add(1);
                        self.pending_release_cleanups.insert(
                            id.clone(),
                            PendingReleaseCleanup {
                                token,
                                kind: PendingReleaseCleanupKind::PriorEpochOmission,
                            },
                        );
                        out.push(ControlAction::CompleteReleaseCleanup {
                            object_id: id,
                            token,
                            custody_ids,
                            buffers,
                            deadline_at: self.instant_for_ms(release_deadline_ms),
                        });
                    }
                },
                KernelAction::PriorEpochReconciledOmitted { id } => {
                    // U4 / T26 / H5: retire the target record independently of receipt retention
                    // so prior-Epoch facts can never reach a subsequent grant for the same IDs.
                    self.targets.retire_owned_by_object(&id);
                    self.objects.remove(&id);
                    self.object_revoked.remove(&id);
                }
                KernelAction::StartObject {
                    id,
                    kind,
                    spec,
                    attempt: kernel_exec_id,
                    deadline_ms,
                } => {
                    // D1/I8 + D12: refuse new starts if Epoch is invalidated or deadline already elapsed.
                    if !self.is_epoch_healthy() {
                        let lookup = ControlKernelLookup(&self.driver_index);
                        let _ = self.kernel.decide_with_index(
                            KernelEvent::ExecutorFinished {
                                id,
                                attempt: kernel_exec_id,
                                outcome: ExecutorOutcome::Failed {
                                    cause: "host_epoch_invalidated".to_owned(),
                                    residue: FailureResidue::None,
                                    detail: Some(json!({ "neverStarted": true })),
                                },
                            },
                            now_ms,
                            &lookup,
                        );
                        continue;
                    }
                    if now_ms >= deadline_ms {
                        let lookup = ControlKernelLookup(&self.driver_index);
                        let _ = self.kernel.decide_with_index(
                            KernelEvent::ExecutorFinished {
                                id,
                                attempt: kernel_exec_id,
                                outcome: ExecutorOutcome::Failed {
                                    cause: T24_DEADLINE_BEFORE_START_CAUSE.to_owned(),
                                    residue: FailureResidue::None,
                                    detail: Some(json!({ "neverStarted": true })),
                                },
                            },
                            now_ms,
                            &lookup,
                        );
                        out.push(ControlAction::SendExchange);
                        continue;
                    }
                    let attempt_id = self.mint_attempt_id();
                    let key = AttemptKey::new(id.clone(), attempt_id);
                    let obj_revoked = Arc::new(AtomicBool::new(false));
                    self.object_revoked
                        .insert(id.clone(), Arc::clone(&obj_revoked));
                    let admitted_at_ms = self.kernel.object_admitted_at_ms(&id).unwrap_or(now_ms);
                    let admitted_at = self.instant_for_ms(admitted_at_ms);
                    let deadline_at = self.instant_for_ms(deadline_ms);
                    let remaining_budget_ms = deadline_ms.saturating_sub(admitted_at_ms);
                    let budget =
                        Self::compute_admission_budget(kind, &spec, Some(remaining_budget_ms));
                    let meta = self.objects.entry(id.clone()).or_default();
                    meta.active_attempt = Some(attempt_id);
                    meta.active_op = Some(AttemptOp::StartObject);
                    meta.kernel_exec_id = Some(kernel_exec_id);
                    self.attempt_to_object.insert(attempt_id, id.clone());
                    let cancel = AttemptCancelHandle::new();
                    let material_scope = MaterialRevocationScope::from_flags(
                        self.epoch_cancel.material_revoked_flag(),
                        cancel.material_revoked_flag(),
                        obj_revoked,
                    );
                    self.active_cancels.insert(attempt_id, cancel.clone());
                    let ctx = ExecCtx::bind_deadline(
                        attempt_id,
                        deadline_at,
                        Arc::clone(&self.clock),
                        cancel,
                        self.epoch_cancel.clone(),
                    );
                    // U4: T04 creates the immutable target record and ONE complete set of loans.
                    self.targets
                        .admit_attempt(&key, kind, AttemptOp::StartObject, &spec);
                    let (sandbox_facts, loans) = self.targets.prepare_start_loans(&key);
                    #[cfg(test)]
                    {
                        self.last_admitted_binding_counts
                            .insert(id.clone(), loans.static_provider_bindings.len());
                        dispatched_this_pass.push((id.clone(), kind, AttemptOp::StartObject));
                    }
                    out.push(ControlAction::SpawnAttempt {
                        grant: AttemptGrant::new_admitted(
                            key,
                            kind,
                            AttemptOp::StartObject,
                            spec,
                            budget,
                            admitted_at,
                            deadline_at,
                            ctx,
                            sandbox_facts,
                            material_scope,
                        ),
                        loans,
                    });
                }
                KernelAction::StopObject {
                    id,
                    kind,
                    spec,
                    attempt: kernel_exec_id,
                    deadline_ms,
                } => {
                    let attempt_id = self.mint_attempt_id();
                    let key = AttemptKey::new(id.clone(), attempt_id);
                    let obj_revoked = Arc::new(AtomicBool::new(false));
                    self.object_revoked
                        .insert(id.clone(), Arc::clone(&obj_revoked));
                    let remaining_ms = deadline_ms.saturating_sub(now_ms);
                    let deadline_at = now + std::time::Duration::from_millis(remaining_ms);
                    let budget = OwnerBudget::new(remaining_ms, None, None);
                    let meta = self.objects.entry(id.clone()).or_default();
                    meta.active_attempt = Some(attempt_id);
                    meta.active_op = Some(AttemptOp::StopObject);
                    meta.kernel_exec_id = Some(kernel_exec_id);
                    meta.running_attempt = None;
                    self.attempt_to_object.insert(attempt_id, id.clone());
                    let cancel = AttemptCancelHandle::new();
                    let material_scope = MaterialRevocationScope::from_flags(
                        self.epoch_cancel.material_revoked_flag(),
                        cancel.material_revoked_flag(),
                        obj_revoked,
                    );
                    self.active_cancels.insert(attempt_id, cancel.clone());
                    let ctx = ExecCtx::bind_deadline(
                        attempt_id,
                        deadline_at,
                        Arc::clone(&self.clock),
                        cancel,
                        self.epoch_cancel.clone(),
                    );
                    self.targets
                        .admit_attempt(&key, kind, AttemptOp::StopObject, &spec);
                    let (sandbox_facts, loans) = self.targets.prepare_stop_loans(&key);
                    #[cfg(test)]
                    {
                        self.last_admitted_binding_counts
                            .insert(id.clone(), loans.static_provider_bindings.len());
                        dispatched_this_pass.push((id.clone(), kind, AttemptOp::StopObject));
                    }
                    out.push(ControlAction::SpawnAttempt {
                        grant: AttemptGrant::new_admitted(
                            key,
                            kind,
                            AttemptOp::StopObject,
                            spec,
                            budget,
                            now,
                            deadline_at,
                            ctx,
                            sandbox_facts,
                            material_scope,
                        ),
                        loans,
                    });
                }
                KernelAction::CancelAttempt { id, kind: _ } => {
                    self.revoke_object_material_flag(&id);
                    if let Some(meta) = self.objects.get(&id)
                        && let Some(attempt_id) = meta.active_attempt
                        && let Some(cancel) = self.active_cancels.get(&attempt_id)
                    {
                        cancel.cancel();
                    }
                }
                KernelAction::RetireSandboxReceipts {
                    id,
                    sandbox_id,
                    origin_physical_epoch,
                    incarnation_id,
                    lease_id,
                    storage_ref,
                    attachment_generation,
                    create_request_id,
                    delete_request_id,
                    retire_create,
                    retire_stop,
                } => {
                    self.targets.retire_owned_by_object(&id);
                    self.object_revoked.remove(&id);
                    let mut permits = Vec::new();
                    if retire_create {
                        let create_key = super::receipt_store::ReceiptStore::create_key(
                            create_request_id,
                            lease_id,
                            sandbox_id.clone(),
                            incarnation_id.clone(),
                            storage_ref,
                            attachment_generation,
                        );
                        if let Some(expected) = self
                            .driver_index
                            .settled_record_identity_for_key(&create_key, &origin_physical_epoch)
                        {
                            permits.push(super::receipt_store::ReceiptRetirePermit::mint_from_t18(
                                create_key, expected,
                            ));
                        }
                    }
                    if retire_stop {
                        let stop_key = super::receipt_store::ReceiptStore::stop_key(
                            delete_request_id,
                            sandbox_id,
                            incarnation_id,
                        );
                        if let Some(expected) = self
                            .driver_index
                            .settled_record_identity_for_key(&stop_key, &origin_physical_epoch)
                        {
                            permits.push(super::receipt_store::ReceiptRetirePermit::mint_from_t18(
                                stop_key, expected,
                            ));
                        }
                    }
                    if !permits.is_empty() {
                        out.push(ControlAction::RetireSandboxReceipts {
                            object_id: id,
                            permits,
                        });
                    }
                }
                KernelAction::EndGeneration { reason } => {
                    let invalidations = self.close_epoch(reason);
                    out.extend(invalidations);
                }
            }
        }
        #[cfg(test)]
        if !dispatched_this_pass.is_empty() {
            super::test_points::record_first_pass_dispatches(&dispatched_this_pass);
        }
        out.extend(self.drain_off_loop_cleanup());
    }

    fn matching_kernel_exec_id(&self, key: &AttemptKey) -> Option<u64> {
        let meta = self.objects.get(&key.object_id)?;
        if meta.active_attempt == Some(key.attempt_id) {
            meta.kernel_exec_id
        } else {
            None
        }
    }

    /// Returns the latched Epoch health.
    pub fn epoch_health(&self) -> &EpochHealth {
        &self.epoch_health
    }

    /// Updates Gateway health suspicion in `HostKernel`, immediately queuing or releasing new
    /// Sandbox starts while leaving running Sandboxes, stops, and image writes untouched.
    pub fn set_gateway_health_suspected(
        &mut self,
        suspected: bool,
        now: Instant,
    ) -> Vec<ControlAction> {
        let now_ms = self.clock_ms_for(now);
        let lookup = ControlKernelLookup(&self.driver_index);
        let kernel_actions = self
            .kernel
            .set_gateway_health_suspected(suspected, now_ms, &lookup);
        let mut actions = Vec::new();
        self.translate_kernel_actions(kernel_actions, now, &mut actions);
        actions
    }

    /// Updates effective Sandbox slot capacity in `HostKernel` and reschedules queued work.
    pub fn set_max_sandbox_slots(&mut self, slots: usize, now: Instant) -> Vec<ControlAction> {
        let now_ms = self.clock_ms_for(now);
        let lookup = ControlKernelLookup(&self.driver_index);
        let kernel_actions = self.kernel.set_max_sandbox_slots(slots, now_ms, &lookup);
        let mut actions = Vec::new();
        self.translate_kernel_actions(kernel_actions, now, &mut actions);
        actions
    }

    /// Updates Host memory/disk pressure in `HostKernel`, holding only new Sandbox starts while
    /// running Sandboxes, stops, and transfers continue.
    pub fn set_host_resource_pressure(
        &mut self,
        pressure: HostResourcePressure,
        now: Instant,
    ) -> Vec<ControlAction> {
        let now_ms = self.clock_ms_for(now);
        let lookup = ControlKernelLookup(&self.driver_index);
        let kernel_actions = self
            .kernel
            .set_host_resource_pressure(pressure, now_ms, &lookup);
        let mut actions = Vec::new();
        self.translate_kernel_actions(kernel_actions, now, &mut actions);
        actions
    }

    /// Returns whether any Sandbox is running or any image write is currently active.
    pub fn has_active_gateway_work(&self) -> bool {
        self.kernel.has_active_gateway_work()
    }

    /// Returns true iff the Epoch has not been invalidated.
    pub fn is_epoch_healthy(&self) -> bool {
        matches!(self.epoch_health, EpochHealth::Healthy) && !self.epoch_cancel.is_invalidated()
    }

    /// Returns the currently active connection generation owned by the session loop, if connected.
    pub fn active_generation(&self) -> Option<u64> {
        self.active_generation
    }

    /// Returns whether the control owner currently considers Host readiness established.
    pub fn is_ready(&self) -> bool {
        self.readiness_ready
    }

    /// Returns whether an exchange is pending because local control state changed.
    pub fn is_dirty(&self) -> bool {
        self.kernel.is_dirty() || !self.untracked_census.is_empty()
    }

    /// Marks that an exchange request has been sent on the wire at `now_ms`.
    pub fn note_exchange_sent(&mut self, now_ms: u64) {
        self.kernel.note_exchange_sent(now_ms);
    }

    /// Returns the `HostKernel` execution id bound to an active `AttemptKey`, if matching.
    pub fn kernel_exec_id_for(&self, key: &AttemptKey) -> Option<u64> {
        self.matching_kernel_exec_id(key)
    }

    /// Resolves a legacy `(object_id, kernel_exec_id)` pair to its current `AttemptKey`.
    pub(super) fn attempt_key_for_kernel_exec(
        &self,
        object_id: &str,
        kernel_exec_id: u64,
    ) -> Option<AttemptKey> {
        let meta = self.objects.get(object_id)?;
        if meta.kernel_exec_id == Some(kernel_exec_id)
            && let Some(attempt_id) = meta.active_attempt
        {
            return Some(AttemptKey::new(object_id, attempt_id));
        }
        if let Some((attempt_id, running_exec)) = meta.running_attempt
            && running_exec == kernel_exec_id
        {
            return Some(AttemptKey::new(object_id, attempt_id));
        }
        None
    }

    /// Returns the standing `AttemptKey` for a currently `Running` Sandbox, if any (D11 T16).
    pub fn running_attempt_key(&self, object_id: &str) -> Option<AttemptKey> {
        let (attempt_id, _) = self.objects.get(object_id)?.running_attempt?;
        Some(AttemptKey::new(object_id, attempt_id))
    }

    /// Attaches a standing bootstrap monitor custody handle under the D7 publication gate via R1 (A08).
    pub fn attach_standing_bootstrap(
        &mut self,
        key: &AttemptKey,
        sandbox_id: &str,
        monitor: StandingCustodyHandle,
        now: Instant,
    ) -> PublicationDecision {
        if let Err(refusal) = self.check_publication_gate(key, now) {
            monitor.mark_retired();
            return PublicationDecision::Revoked(refusal);
        }
        self.targets
            .attach_standing_bootstrap(key, sandbox_id, monitor)
    }

    /// Drains any standing custody IDs retired outside `step` (e.g. `attach_standing_bootstrap` replacement).
    pub(super) fn drain_retired_standing_custody(&mut self) -> Vec<StandingCustodyId> {
        self.targets.take_pending_retired_custody()
    }

    /// Pure non-blocking inspection returning `(object_id, incarnation_id)` for any live Sandbox
    /// whose standing bridge or bootstrap monitor has exited unexpectedly (D11 T16).
    pub fn poll_standing_health_losses(&self) -> Vec<(String, String)> {
        self.targets.poll_standing_health_losses()
    }

    /// Pure immutable snapshot mapping `sandbox_name -> incarnation_id` for `storage.inspect` (D2).
    pub fn incarnation_by_sandbox_name(&self) -> BTreeMap<String, String> {
        self.targets.incarnation_by_sandbox_name()
    }

    /// Pure snapshot of tracked Sandboxes from T04 target records for off-loop readiness census (O1, H-P2).
    pub fn readiness_known_sandboxes(&self) -> Vec<ReadinessSandboxSnapshot> {
        self.targets.readiness_known_sandboxes()
    }

    /// Snapshots the wire `HostObjectInventory` including any `T24` and `T25` statuses,
    /// sorted by UTF-16 code units as required by the wire contract.
    pub fn snapshot_inventory(&mut self, now_ms: u64) -> Option<HostObjectInventory> {
        let mut inventory = self.kernel.snapshot_inventory(now_ms)?;
        for (id, status) in &self.untracked_census {
            let already_tracked = inventory.objects.iter().any(|obj| status_id_ref(obj) == id);
            if !already_tracked {
                inventory.objects.push(status.clone());
            }
        }
        inventory.objects.sort_by(|left, right| {
            status_id_ref(left)
                .encode_utf16()
                .cmp(status_id_ref(right).encode_utf16())
        });
        Some(inventory)
    }

    /// Returns the earliest pending admission or release deadline across tracked objects.
    pub(super) fn next_deadline_at(&self) -> Option<Instant> {
        self.kernel
            .next_deadline_ms()
            .map(|ms| self.instant_for_ms(ms))
    }
}

fn status_id_ref(status: &HostObjectStatus) -> &str {
    match status {
        HostObjectStatus::Queued { id, .. }
        | HostObjectStatus::Attempting { id, .. }
        | HostObjectStatus::Running { id, .. }
        | HostObjectStatus::Releasing { id, .. }
        | HostObjectStatus::Succeeded { id, .. }
        | HostObjectStatus::Failed { id, .. }
        | HostObjectStatus::Absent { id, .. }
        | HostObjectStatus::Unknown { id, .. } => id.as_str(),
    }
}

#[cfg(test)]
mod fixtures;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::{HostDesiredObject, HostSessionRef, canonical_json_string};

    fn make_control() -> (HostControl, Arc<ManualClock>) {
        let clock = Arc::new(ManualClock::new(1_000));
        let epoch = EpochCancelToken::new();
        let mut ctrl = HostControl::new(1, clock.clone(), epoch);
        ctrl.step(
            ControlEvent::SessionConnected {
                physical_epoch: "epoch-1".to_owned(),
                connection_generation: 1,
                receipt_store_id: "store-1".to_owned(),
            },
            clock.now(),
        );
        (ctrl, clock)
    }

    fn desired_sandbox(id: &str, rev: u64, want: HostObjectWant) -> HostDesiredSet {
        HostDesiredSet {
            schema_version: 1,
            session: HostSessionRef {
                physical_epoch: "epoch-1".to_owned(),
                connection_generation: 1,
            },
            revision: rev,
            objects: vec![HostDesiredObject {
                id: id.to_owned(),
                kind: HostObjectKind::Sandbox,
                want,
                spec: json!({
                    "incarnationId": id,
                    "sandboxId": id,
                    "attemptId": "att-1",
                    "leaseId": "att-1",
                    "packageSnapshotId": "pkg-1",
                    "backendSessionId": id,
                    "originPhysicalEpoch": "epoch-1",
                    "createRequestId": "1111111111111111111111111111111111111111111111111111111111111111",
                    "deleteRequestId": "2222222222222222222222222222222222222222222222222222222222222222",
                    "imageDigest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    "sandboxBindingRef": "sbx-bind-1",
                    "sandboxIntegrationBindingRef": "integration-bind-1",
                    "policyIntent": {},
                    "storage": {
                        "attachmentGeneration": 1,
                        "layoutDigest": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                        "scopeDigest": "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
                        "storageRef": "storage-1",
                        "targets": [{ "target": "/workspace", "volumeRef": "vol-1" }]
                    },
                    "createInput": {}
                }),
            }],
        }
    }

    fn desired_image_build(
        id: &str,
        rev: u64,
        time_limit_secs: u64,
        want: HostObjectWant,
    ) -> HostDesiredSet {
        HostDesiredSet {
            schema_version: 1,
            session: HostSessionRef {
                physical_epoch: "epoch-1".to_owned(),
                connection_generation: 1,
            },
            revision: rev,
            objects: vec![HostDesiredObject {
                id: id.to_owned(),
                kind: HostObjectKind::Image,
                want,
                spec: json!({
                    "operation": "build",
                    "contextRef": "empty",
                    "contextDigest": "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                    "dockerfileDigest": "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                    "dockerfileByteLength": 16,
                    "arguments": {},
                    "argumentsDigest": "sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
                    "egress": [],
                    "layerLimit": 16,
                    "outputLimitBytes": 1024,
                    "timeLimitSeconds": time_limit_secs,
                }),
            }],
        }
    }

    #[test]
    fn attempt_id_is_host_global_and_strictly_monotonic() {
        let (mut ctrl, _) = make_control();
        let a1 = ctrl.mint_attempt_id();
        let a2 = ctrl.mint_attempt_id();
        let a3 = ctrl.mint_attempt_id();
        assert_eq!(a1.as_u64(), 1);
        assert_eq!(a2.as_u64(), 2);
        assert_eq!(a3.as_u64(), 3);
        assert!(a1 < a2 && a2 < a3);
    }

    #[test]
    fn admission_budget_uses_min_of_class_cap_spec_user_limit_and_core_remaining() {
        let spec = json!({
            "operation": "build",
            "contextRef": "empty",
            "contextDigest": "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            "dockerfileDigest": "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            "dockerfileByteLength": 16,
            "arguments": {},
            "argumentsDigest": "sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
            "egress": [],
            "layerLimit": 16,
            "outputLimitBytes": 1024,
            "timeLimitSeconds": 2,
        });
        // Class cap is 1_800_000ms; user limit is 2_000ms.
        let b1 = HostControl::compute_admission_budget(HostObjectKind::Image, &spec, None);
        assert_eq!(b1.effective_budget_ms(), 2_000);

        // Tighter Core remaining budget wins over user limit.
        let b2 = HostControl::compute_admission_budget(HostObjectKind::Image, &spec, Some(750));
        assert_eq!(b2.effective_budget_ms(), 750);
    }

    #[test]
    fn publication_gate_truth_table_and_late_physical_evidence() {
        let (mut ctrl, clock) = make_control();
        let desired = desired_image_build("obj-1", 1, 5, HostObjectWant::Run);
        let canonical = canonical_json_string(&serde_json::to_value(&desired).unwrap());
        let actions = ctrl.step(
            ControlEvent::DesiredReceived {
                desired,
                canonical_bytes: canonical,
                core_remaining_ms: BTreeMap::new(),
            },
            clock.now(),
        );
        let grant = actions
            .into_iter()
            .find_map(|a| match a {
                ControlAction::SpawnAttempt { grant, .. } => Some(grant),
                _ => None,
            })
            .expect("spawned attempt grant");
        let good_key = grant.key.clone();

        // 1. Healthy + matching attempt + not cancelling + want == Run + before deadline -> Ok.
        assert_eq!(ctrl.check_publication_gate(&good_key, clock.now()), Ok(()));

        // 2. Unknown object -> ObjectNotFound.
        assert_eq!(
            ctrl.check_publication_gate(
                &AttemptKey::new("missing", good_key.attempt_id),
                clock.now()
            ),
            Err(PublicationRefusal::ObjectNotFound)
        );

        // 3. Mismatched attempt -> AttemptMismatch.
        assert_eq!(
            ctrl.check_publication_gate(
                &AttemptKey::new("obj-1", AttemptId::for_test(999)),
                clock.now()
            ),
            Err(PublicationRefusal::AttemptMismatch)
        );

        // 4. Deadline elapsed -> DeadlineExceeded, and SecretBuf is zeroed on revoked publish.
        clock.advance_ms(5_000);
        assert_eq!(
            ctrl.check_publication_gate(&good_key, clock.now()),
            Err(PublicationRefusal::DeadlineExceeded)
        );
        let secret = SecretBuf::from_string("provider-secret".to_owned());
        let observer = secret.wipe_observer();
        let decision = ctrl.publish(
            good_key.clone(),
            PublicationProposal::NewProviderMaterial {
                sandbox_id: "sbx-1".to_owned(),
                binding: StaticProviderBinding {
                    metadata: json!({}),
                    profile: openshell_sdk::raw::proto::ProviderProfile::default(),
                    provider_name: "p1".to_owned(),
                    deployment: "dep-1".to_owned(),
                    workspace: "ws-1".to_owned(),
                    grant: "grant-1".to_owned(),
                    base_policy: openshell_sdk::raw::proto::SandboxPolicy::default(),
                    expires_at_ms: None,
                    comparison_values: Vec::new(),
                },
                material: DeferredSecret::from_secret_for_test(secret),
            },
            clock.now(),
        );
        assert_eq!(
            decision,
            PublicationDecision::Revoked(PublicationRefusal::DeadlineExceeded)
        );
        assert!(observer.is_revoked());
        assert!(!observer.is_wiped());
        for action in ctrl.drain_off_loop_cleanup() {
            if let ControlAction::ScrubProviderMaterial { buffers } = action {
                for buf in buffers {
                    buf.scrub_now();
                }
            }
        }
        assert!(observer.is_wiped());
        assert_eq!(ctrl.provider_material_count("sbx-1"), 0);

        // 5. R1 / Delta 1 D7: an Image attempt cannot attach LatePhysicalEvidence to a Sandbox
        // target; a real Sandbox attempt's matching LatePhysicalEvidence IS accepted after deadline.
        let cross_kind = ctrl.publish(
            good_key.clone(),
            PublicationProposal::LatePhysicalEvidence {
                sandbox_id: "sbx-1".to_owned(),
                native_id: Some("native-123".to_owned()),
                cleanup_facts: Some(RetainedCleanupFacts {
                    storage_attached: true,
                    projection_prepared: false,
                    ingress_admitted: false,
                    native_id: Some("native-123".to_owned()),
                }),
                release_proof: None,
            },
            clock.now(),
        );
        assert_eq!(
            cross_kind,
            PublicationDecision::Revoked(PublicationRefusal::ObjectNotFound)
        );
        let mut sbx_desired = desired_sandbox("sbx-1", 2, HostObjectWant::Run);
        sbx_desired.objects.push(
            desired_image_build("obj-1", 2, 5, HostObjectWant::Run)
                .objects
                .remove(0),
        );
        let sbx_actions = ctrl.step(
            ControlEvent::DesiredReceived {
                desired: sbx_desired.clone(),
                canonical_bytes: canonical_json_string(
                    &serde_json::to_value(&sbx_desired).unwrap(),
                ),
                core_remaining_ms: BTreeMap::new(),
            },
            clock.now(),
        );
        let sbx_key = sbx_actions
            .into_iter()
            .find_map(|action| match action {
                ControlAction::SpawnAttempt { grant, .. } if grant.key.object_id == "sbx-1" => {
                    Some(grant.key)
                }
                _ => None,
            })
            .expect("Sandbox must spawn");
        let late_decision = ctrl.publish(
            sbx_key,
            PublicationProposal::LatePhysicalEvidence {
                sandbox_id: "sbx-1".to_owned(),
                native_id: Some("native-123".to_owned()),
                cleanup_facts: Some(RetainedCleanupFacts {
                    storage_attached: true,
                    projection_prepared: false,
                    ingress_admitted: false,
                    native_id: Some("native-123".to_owned()),
                }),
                release_proof: None,
            },
            clock.now(),
        );
        assert_eq!(late_decision, PublicationDecision::Accepted);

        // 6. Want == Absent / cancelling -> ObjectCancelling or WantNotRun.
        let withdraw = desired_image_build("obj-1", 3, 5, HostObjectWant::Absent);
        let withdraw_canonical = canonical_json_string(&serde_json::to_value(&withdraw).unwrap());
        ctrl.step(
            ControlEvent::DesiredReceived {
                desired: withdraw,
                canonical_bytes: withdraw_canonical,
                core_remaining_ms: BTreeMap::new(),
            },
            clock.origin() + std::time::Duration::from_millis(1_100),
        );
        assert!(matches!(
            ctrl.check_publication_gate(
                &good_key,
                clock.origin() + std::time::Duration::from_millis(1_100)
            ),
            Err(PublicationRefusal::ObjectCancelling | PublicationRefusal::WantNotRun)
        ));

        // 7. Epoch invalidated -> EpochInvalidated takes precedence over everything.
        let _ = ctrl.close_epoch("fault");
        assert_eq!(
            ctrl.check_publication_gate(&good_key, clock.now()),
            Err(PublicationRefusal::EpochInvalidated)
        );
    }

    #[test]
    fn queued_object_expires_under_t24_and_never_starts_when_slot_frees() {
        let (mut ctrl, clock) = make_control();
        // Occupy exec:image with obj-a (10s budget) and queue obj-b (1s budget).
        let desired = HostDesiredSet {
            schema_version: 1,
            session: HostSessionRef {
                physical_epoch: "epoch-1".to_owned(),
                connection_generation: 1,
            },
            revision: 1,
            objects: vec![
                desired_image_build("obj-a", 1, 10, HostObjectWant::Run)
                    .objects
                    .pop()
                    .unwrap(),
                desired_image_build("obj-b", 1, 1, HostObjectWant::Run)
                    .objects
                    .pop()
                    .unwrap(),
            ],
        };
        let canonical = canonical_json_string(&serde_json::to_value(&desired).unwrap());
        let actions = ctrl.step(
            ControlEvent::DesiredReceived {
                desired,
                canonical_bytes: canonical,
                core_remaining_ms: BTreeMap::new(),
            },
            clock.now(),
        );
        let spawned_a = actions
            .into_iter()
            .find_map(|a| match a {
                ControlAction::SpawnAttempt { grant, .. } => Some(grant),
                _ => None,
            })
            .expect("obj-a spawned");
        assert_eq!(spawned_a.key.object_id, "obj-a");

        // Advance past obj-b's 1s deadline while obj-a still holds exec:image.
        clock.advance_ms(1_500);
        // Finish obj-a; Delta 1 D12 checks expiry on every scheduling pass so obj-b MUST NOT spawn!
        let exit_actions = ctrl.step(
            ControlEvent::AttemptExited(super::AttemptExitNotice::for_unit_test(
                spawned_a.key,
                ExecutorOutcome::Succeeded {
                    result: json!({ "digest": "sha256:aaaa" }),
                },
                AttemptReturns::default(),
                AttemptResidue::None,
                None,
            )),
            clock.now(),
        );
        let spawned_b = exit_actions.iter().any(|a| {
            matches!(a, ControlAction::SpawnAttempt { grant, .. } if grant.key.object_id == "obj-b")
        });
        assert!(
            !spawned_b,
            "expired queued obj-b must never start when slot frees"
        );
        let inv_before = ctrl.snapshot_inventory(clock.now_ms()).expect("inventory");
        let status_b_before = inv_before
            .objects
            .iter()
            .find(|s| test_status_id(s) == "obj-b")
            .expect("obj-b status");
        assert!(
            matches!(status_b_before, HostObjectStatus::Queued { .. }),
            "T24 must not transition obj-b before Tick; got {status_b_before:?}"
        );
        ctrl.step(ControlEvent::Tick, clock.now());
        let inv = ctrl.snapshot_inventory(clock.now_ms()).expect("inventory");
        let status_b = inv
            .objects
            .iter()
            .find(|s| test_status_id(s) == "obj-b")
            .expect("obj-b status");
        assert!(matches!(
            status_b,
            HostObjectStatus::Failed { cause, attempt, residue: FailureResidue::None, .. }
                if cause == T24_DEADLINE_BEFORE_START_CAUSE && *attempt >= 1
        ));
    }

    fn test_status_id(s: &HostObjectStatus) -> &str {
        match s {
            HostObjectStatus::Queued { id, .. }
            | HostObjectStatus::Attempting { id, .. }
            | HostObjectStatus::Running { id, .. }
            | HostObjectStatus::Releasing { id, .. }
            | HostObjectStatus::Succeeded { id, .. }
            | HostObjectStatus::Failed { id, .. }
            | HostObjectStatus::Absent { id, .. }
            | HostObjectStatus::Unknown { id, .. } => id.as_str(),
        }
    }

    #[test]
    fn l1_t24_snapshot_inventory_reports_failed_not_queued() {
        let (mut ctrl, clock) = make_control();
        let desired = HostDesiredSet {
            schema_version: 1,
            session: HostSessionRef {
                physical_epoch: "epoch-1".to_owned(),
                connection_generation: 1,
            },
            revision: 1,
            objects: vec![
                desired_image_build("obj-a", 1, 10, HostObjectWant::Run)
                    .objects
                    .pop()
                    .unwrap(),
                desired_image_build("obj-b", 1, 1, HostObjectWant::Run)
                    .objects
                    .pop()
                    .unwrap(),
            ],
        };
        let canonical = canonical_json_string(&serde_json::to_value(&desired).unwrap());
        ctrl.step(
            ControlEvent::DesiredReceived {
                desired,
                canonical_bytes: canonical,
                core_remaining_ms: BTreeMap::new(),
            },
            clock.now(),
        );
        clock.advance_ms(1_500);
        ctrl.step(ControlEvent::Tick, clock.now());
        let inv = ctrl
            .snapshot_inventory(clock.now_ms())
            .expect("inventory available");
        let status_b = inv
            .objects
            .iter()
            .find(|s| test_status_id(s) == "obj-b")
            .expect("obj-b present in inventory");
        assert!(
            matches!(
                status_b,
                HostObjectStatus::Failed {
                    cause,
                    attempt,
                    residue: FailureResidue::None,
                    detail: Some(detail),
                    ..
                } if cause == T24_DEADLINE_BEFORE_START_CAUSE
                    && *attempt >= 1
                    && detail.get("neverStarted").and_then(Value::as_bool) == Some(true)
            ),
            "wire inventory must report T24 Failed, got {status_b:?}"
        );
    }

    #[test]
    fn l1_t25_untracked_census_sorted_and_reported_in_inventory() {
        let (mut ctrl, clock) = make_control();
        let desired = desired_image_build("obj-z", 1, 10, HostObjectWant::Run);
        let canonical = canonical_json_string(&serde_json::to_value(&desired).unwrap());
        ctrl.step(
            ControlEvent::DesiredReceived {
                desired,
                canonical_bytes: canonical,
                core_remaining_ms: BTreeMap::new(),
            },
            clock.now(),
        );
        let actions = ctrl.step(
            ControlEvent::CensusUntracked {
                object_id: "obj-a-untracked".to_owned(),
                kind: HostObjectKind::Sandbox,
                detail: json!({ "container": "orphan-1" }),
            },
            clock.now(),
        );
        assert!(
            actions
                .iter()
                .any(|a| matches!(a, ControlAction::SendExchange))
        );
        let inv = ctrl.snapshot_inventory(clock.now_ms()).expect("inventory");
        let ids: Vec<&str> = inv.objects.iter().map(test_status_id).collect();
        assert_eq!(ids, vec!["obj-a-untracked", "obj-z"]);
        assert!(matches!(
            &inv.objects[0],
            HostObjectStatus::Unknown { what, inspection, .. }
                if what == "untracked_labeled_object" && inspection == "census_untracked"
        ));
    }

    #[test]
    fn l1_t16_standing_health_loss_fenced_by_running_attempt_id() {
        let (mut ctrl, clock) = make_control();
        let sbx_spec = json!({
            "incarnationId": "sbxi_1",
            "sandboxId": "sbx-1",
            "attemptId": "att-1",
            "leaseId": "att-1",
            "packageSnapshotId": "pkg-1",
            "backendSessionId": "sbx-1",
            "originPhysicalEpoch": "epoch-1",
            "createRequestId": "1111111111111111111111111111111111111111111111111111111111111111",
            "deleteRequestId": "2222222222222222222222222222222222222222222222222222222222222222",
            "imageDigest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "sandboxBindingRef": "sbxbind_1",
            "sandboxIntegrationBindingRef": "sbxint_1",
            "policyIntent": {},
            "storage": {
                "attachmentGeneration": 1,
                "layoutDigest": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                "scopeDigest": "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
                "storageRef": "vol-1",
                "targets": [{ "target": "/openkit/threads", "volumeRef": "vol-1" }]
            },
            "createInput": {}
        });
        let desired = HostDesiredSet {
            schema_version: 1,
            session: HostSessionRef {
                physical_epoch: "epoch-1".to_owned(),
                connection_generation: 1,
            },
            revision: 1,
            objects: vec![HostDesiredObject {
                id: "sbxi_1".to_owned(),
                kind: HostObjectKind::Sandbox,
                want: HostObjectWant::Run,
                spec: sbx_spec,
            }],
        };
        let canonical = canonical_json_string(&serde_json::to_value(&desired).unwrap());
        let actions = ctrl.step(
            ControlEvent::DesiredReceived {
                desired,
                canonical_bytes: canonical,
                core_remaining_ms: BTreeMap::new(),
            },
            clock.now(),
        );
        let key = actions
            .into_iter()
            .find_map(|a| match a {
                ControlAction::SpawnAttempt { grant, .. } => Some(grant.key),
                _ => None,
            })
            .expect("sandbox spawned");
        assert_eq!(
            ctrl.publish(
                key.clone(),
                PublicationProposal::TransitionRunning {
                    facts: json!({ "sandboxId": "sbx-1" }),
                },
                clock.now(),
            ),
            PublicationDecision::Accepted
        );
        // Simulate the Create attempt worker exiting cleanly after transitioning Sandbox to Running.
        let _ = ctrl.step(
            ControlEvent::AttemptExited(super::AttemptExitNotice::for_unit_test(
                key.clone(),
                ExecutorOutcome::Succeeded { result: json!({}) },
                AttemptReturns::default(),
                AttemptResidue::None,
                None,
            )),
            clock.now(),
        );
        // Now StandingHealthLost with the exact Running attempt key MUST transition Running -> Unknown (T16)!
        let health_actions = ctrl.step(
            ControlEvent::StandingHealthLost {
                key: key.clone(),
                what: "bridge_closed".to_owned(),
                inspection: "inspect_sandbox".to_owned(),
                detail: None,
            },
            clock.now(),
        );
        assert!(
            health_actions
                .iter()
                .any(|a| matches!(a, ControlAction::SendExchange)),
            "T16 standing health loss must trigger SendExchange even after Create worker exited"
        );
        let inv = ctrl.snapshot_inventory(clock.now_ms()).expect("inventory");
        assert!(matches!(
            inv.objects.iter().find(|s| test_status_id(s) == "sbxi_1"),
            Some(HostObjectStatus::Unknown { what, .. }) if what == "bridge_closed"
        ));
    }

    #[test]
    fn l1_o3_epoch_failure_suppresses_unproved_stop() {
        let (mut ctrl, clock) = make_control();
        let sbx_spec = json!({
            "incarnationId": "sbxi_o3",
            "sandboxId": "sbx-o3",
            "attemptId": "att-o3",
            "leaseId": "att-o3",
            "packageSnapshotId": "pkg-1",
            "backendSessionId": "sbx-o3",
            "originPhysicalEpoch": "epoch-1",
            "createRequestId": "1111111111111111111111111111111111111111111111111111111111111111",
            "deleteRequestId": "2222222222222222222222222222222222222222222222222222222222222222",
            "imageDigest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "sandboxBindingRef": "sbxbind_1",
            "sandboxIntegrationBindingRef": "sbxint_1",
            "policyIntent": {},
            "storage": {
                "attachmentGeneration": 1,
                "layoutDigest": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                "scopeDigest": "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
                "storageRef": "vol-o3",
                "targets": [{ "target": "/openkit/threads", "volumeRef": "vol-o3" }]
            },
            "createInput": {}
        });
        let desired = HostDesiredSet {
            schema_version: 1,
            session: HostSessionRef {
                physical_epoch: "epoch-1".to_owned(),
                connection_generation: 1,
            },
            revision: 1,
            objects: vec![HostDesiredObject {
                id: "sbxi_o3".to_owned(),
                kind: HostObjectKind::Sandbox,
                want: HostObjectWant::Run,
                spec: sbx_spec.clone(),
            }],
        };
        let canonical = canonical_json_string(&serde_json::to_value(&desired).unwrap());
        let actions = ctrl.step(
            ControlEvent::DesiredReceived {
                desired,
                canonical_bytes: canonical,
                core_remaining_ms: BTreeMap::new(),
            },
            clock.now(),
        );
        let create_key = actions
            .into_iter()
            .find_map(|a| match a {
                ControlAction::SpawnAttempt { grant, .. } => Some(grant.key),
                _ => None,
            })
            .expect("sandbox spawned");
        assert_eq!(
            ctrl.publish(
                create_key.clone(),
                PublicationProposal::TransitionRunning {
                    facts: json!({ "sandboxId": "sbx-o3" }),
                },
                clock.now(),
            ),
            PublicationDecision::Accepted
        );
        let _ = ctrl.step(
            ControlEvent::AttemptExited(super::AttemptExitNotice::for_unit_test(
                create_key,
                ExecutorOutcome::Succeeded {
                    result: json!({ "sandboxId": "sbx-o3" }),
                },
                AttemptReturns::default(),
                AttemptResidue::None,
                None,
            )),
            clock.now(),
        );
        // Withdraw -> Stop spawns.
        let withdraw = HostDesiredSet {
            schema_version: 1,
            session: HostSessionRef {
                physical_epoch: "epoch-1".to_owned(),
                connection_generation: 1,
            },
            revision: 2,
            objects: vec![HostDesiredObject {
                id: "sbxi_o3".to_owned(),
                kind: HostObjectKind::Sandbox,
                want: HostObjectWant::Absent,
                spec: sbx_spec,
            }],
        };
        let withdraw_canonical = canonical_json_string(&serde_json::to_value(&withdraw).unwrap());
        let stop_actions = ctrl.step(
            ControlEvent::DesiredReceived {
                desired: withdraw,
                canonical_bytes: withdraw_canonical,
                core_remaining_ms: BTreeMap::new(),
            },
            clock.now(),
        );
        let stop_key = stop_actions
            .into_iter()
            .find_map(|a| match a {
                ControlAction::SpawnAttempt { grant, .. } if grant.op == AttemptOp::StopObject => {
                    Some(grant.key)
                }
                _ => None,
            })
            .expect("stop spawned");
        // Invalidate Epoch (O3 / F129): unproved Unknown Stop result must be suppressed (phase stays Releasing).
        let _ = ctrl.close_epoch("member_failed");
        let suppressed_actions = ctrl.step(
            ControlEvent::AttemptExited(super::AttemptExitNotice::for_unit_test(
                stop_key,
                ExecutorOutcome::Unknown {
                    what: "stop_uncertain".to_owned(),
                    inspection: "required".to_owned(),
                    detail: None,
                },
                AttemptReturns::default(),
                AttemptResidue::Unknown,
                None,
            )),
            clock.now(),
        );
        assert!(suppressed_actions.is_empty());
        let inv = ctrl.snapshot_inventory(clock.now_ms()).expect("inventory");
        assert!(matches!(
            inv.objects.iter().find(|s| test_status_id(s) == "sbxi_o3"),
            Some(HostObjectStatus::Releasing { .. })
        ));
    }
}
