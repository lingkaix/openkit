//! Single pure control owner (`HostControl`) for the Host execution re-cut
//! (D1, D2, D4, D7, D11, D12, O1–O3 / EP1).
//!
//! `HostControl` owns `HostKernel`, standing `SandboxFacts` (and owned `CredentialCarrier` /
//! `OpenSandboxBridge` handles), in-memory provider material, and the monotonic `EpochHealth`
//! latch on the owner loop. Every method is strictly synchronous and pure: zero `async`,
//! zero `.await`, zero disk or network I/O, zero spawns, zero joins, and zero locks.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use serde_json::{Value, json};

use crate::credential_carrier::{CredentialCarrier, CredentialMountView};
use super::attempt_runtime::AttemptExitNotice;
use super::exec_ctx::{AttemptCancelHandle, Clock, EpochCancelToken, ExecCtx, OwnerBudget};
use super::host_kernel::{ExecutorOutcome, HostKernel, KernelAction, KernelEvent};
use crate::object_contract::{
    FailureResidue, HostDesiredSet, HostObjectAbsenceProof, HostObjectInventory, HostObjectKind,
    HostObjectStatus, HostObjectWant, HostTransferObjectSpec, class_deadline_ms, parse_image_spec,
    parse_sandbox_spec, parse_transfer_spec,
};
use crate::openshell_client::WorkerBootstrapMonitor;
use crate::openshell_provider_delivery::StaticProviderBinding;
use crate::persistent_volume::StorageTargetBinding;
use super::receipt_store::{ReceiptIndexSnapshot, StorageEvidence};
use crate::sandbox_bridge::OpenSandboxBridge;
use super::staging::{MaterialRevocationScope, RevocableView, SecretBuf};

/// Canonical `phase == "failed"` cause emitted by `T24` (`queued -> failed` on deadline expiry).
///
/// The rev-5 wire contract requires `attempt` on `phase == "failed"` to be a positive integer
/// (`>= 1`). On `T24`, `HostControl` mints a Host-global monotonic `AttemptId` without acquiring
/// any resource pool claims or spawning a worker, recording `residue: FailureResidue::None` and
/// `detail: { "neverStarted": true }` so `T17` consumes the retained never-started proof with no
/// Create receipt (Delta 1 D12).
pub(crate) const T24_DEADLINE_BEFORE_START_CAUSE: &str = "deadline_exceeded_before_start";

/// Host-global strictly monotonic attempt identity (D4 / SC2).
///
/// The inner `u64` is private to `host_control`; only `HostControl` can mint production values.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub(crate) struct AttemptId(u64);

impl AttemptId {
    /// Returns the positive monotonic `u64` value for wire reporting and diagnostics.
    pub(crate) const fn as_u64(self) -> u64 {
        self.0
    }

    /// Test-only constructor for pure unit tests outside `host_control`.
    #[cfg(test)]
    pub(crate) const fn for_test(id: u64) -> Self {
        Self(id)
    }
}

/// Exact attempt target key tying one `AttemptId` to its owning `object_id`.
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub(crate) struct AttemptKey {
    pub object_id: String,
    pub attempt_id: AttemptId,
}

impl AttemptKey {
    /// Creates an `AttemptKey` pairing `object_id` with `attempt_id`.
    pub(crate) fn new(object_id: impl Into<String>, attempt_id: AttemptId) -> Self {
        Self {
            object_id: object_id.into(),
            attempt_id,
        }
    }
}

/// Monotonic Host physical Epoch health latch owned by `HostControl` (D1, I8).
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum EpochHealth {
    Healthy,
    Invalidated { reason: String },
}

/// Storage identity tuple bound to one standing Sandbox incarnation.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct SandboxStorageTuple {
    pub storage_ref: String,
    pub attachment_generation: u64,
    pub scope_digest: String,
    pub layout_digest: String,
}

/// Standing service categories adopted under a Sandbox incarnation before `Running` (Delta 1 D3).
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(crate) enum StandingServiceKind {
    Bridge,
    BootstrapMonitor,
}

/// Metadata record for a standing service adopted under an incarnation (not an attempt child).
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct StandingServiceRecord {
    pub kind: StandingServiceKind,
    pub incarnation_id: String,
    pub service_id: String,
}

/// Immutable snapshot of standing Sandbox facts cloned into an `AttemptGrant` (D1, D2).
#[derive(Clone)]
pub(crate) struct SandboxFacts {
    pub incarnation_id: String,
    pub sandbox_id: String,
    pub sandbox_binding_ref: String,
    pub sandbox_integration_binding_ref: String,
    pub origin_physical_epoch: String,
    pub native_id: Option<String>,
    pub storage: SandboxStorageTuple,
    pub credential_view: Option<CredentialMountView>,
    pub bridge_open: bool,
    pub static_provider_names: Vec<String>,
    pub standing_services: Vec<StandingServiceRecord>,
    pub cleanup_facts: Option<RetainedCleanupFacts>,
}

impl SandboxFacts {
    /// R2 / H-P2: compares every admitted identity field including `layout_digest` and both
    /// binding refs before allowing publication or update of a target record.
    pub(crate) fn matches_admitted_identity(&self, admitted: &Self) -> bool {
        self.incarnation_id == admitted.incarnation_id
            && self.sandbox_id == admitted.sandbox_id
            && self.sandbox_binding_ref == admitted.sandbox_binding_ref
            && self.sandbox_integration_binding_ref == admitted.sandbox_integration_binding_ref
            && self.origin_physical_epoch == admitted.origin_physical_epoch
            && self.storage.storage_ref == admitted.storage.storage_ref
            && self.storage.attachment_generation == admitted.storage.attachment_generation
            && self.storage.scope_digest == admitted.storage.scope_digest
            && self.storage.layout_digest == admitted.storage.layout_digest
    }
}

impl std::fmt::Debug for SandboxFacts {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SandboxFacts")
            .field("incarnation_id", &self.incarnation_id)
            .field("sandbox_id", &self.sandbox_id)
            .field("sandbox_binding_ref", &self.sandbox_binding_ref)
            .field("origin_physical_epoch", &self.origin_physical_epoch)
            .field("native_id", &self.native_id)
            .field("storage", &self.storage)
            .field("has_credential_view", &self.credential_view.is_some())
            .field("bridge_open", &self.bridge_open)
            .field("static_provider_names", &self.static_provider_names)
            .field("standing_services", &self.standing_services)
            .field("cleanup_facts", &self.cleanup_facts)
            .finish()
    }
}

/// Partial-work cleanup facts retained when Create is cancelled after attach or projection
/// and before Gateway Create (Delta 1 O2).
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct RetainedCleanupFacts {
    pub storage_attached: bool,
    pub projection_prepared: bool,
    pub ingress_admitted: bool,
    pub native_id: Option<String>,
}

/// Immutable snapshot of one tracked Sandbox for off-loop readiness census (O1, D1, H-P2).
#[derive(Clone)]
#[allow(dead_code)]
pub(crate) struct ReadinessSandboxSnapshot {
    pub object_id: String,
    pub incarnation_id: String,
    pub sandbox_id: String,
    pub sandbox_name: String,
    pub native_id: Option<String>,
    pub original_request: String,
    pub attempt_id: String,
    pub storage: SandboxStorageTuple,
    pub storage_targets: Vec<StorageTargetBinding>,
    pub credential_view: Option<CredentialMountView>,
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
        pub(super) carrier: Option<CredentialCarrier>,
        pub(super) bridge: Option<OpenSandboxBridge>,
        pub(super) bootstrap: Option<WorkerBootstrapMonitor>,
        pub(super) stop_in_progress: bool,
    }

    /// Private provider material entry kept exclusively inside `target_table` (D1, D7, R1, SC5).
    pub(super) struct ProviderMaterialEntry {
        pub(super) binding: StaticProviderBinding,
        pub(super) secret: SecretBuf,
    }

    /// Immutable T04 binding from one active `AttemptId` to its admitted target identity (R1).
    #[derive(Clone, Debug)]
    pub(super) struct AttemptTargetBinding {
        pub(super) object_id: String,
        pub(super) op: AttemptOp,
        pub(super) target_sandbox_id: String,
        pub(super) expected_incarnation_id: String,
        pub(super) expected_attachment_generation: Option<u64>,
        pub(super) expected_storage_ref: Option<String>,
        pub(super) expected_scope_digest: Option<String>,
        pub(super) is_transfer_import: bool,
        pub(super) is_sandbox_owner: bool,
        pub(super) needs_carrier: bool,
    }

    pub(super) struct TargetTable {
        sandbox_state: BTreeMap<String, OwnedSandboxState>,
        provider_material: BTreeMap<String, Vec<ProviderMaterialEntry>>,
        attempt_targets: BTreeMap<AttemptId, AttemptTargetBinding>,
    }

    impl TargetTable {
        pub(super) fn new() -> Self {
            Self {
                sandbox_state: BTreeMap::new(),
                provider_material: BTreeMap::new(),
                attempt_targets: BTreeMap::new(),
            }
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
                    let Ok(parsed) = parse_sandbox_spec(spec) else {
                        return;
                    };
                    if !self.sandbox_state.contains_key(&parsed.sandbox_id) {
                        let sandbox_name =
                            crate::openshell_address::sandbox_name(&parsed.incarnation_id)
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
                            credential_view: None,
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
                                original_request: parsed.create_request_id,
                                lease_id: parsed.lease_id,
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
                    let Ok(parsed) = parse_transfer_spec(spec) else {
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
                return (None, AttemptLoans::default());
            };
            if binding.object_id != key.object_id {
                return (None, AttemptLoans::default());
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
                        ..AttemptLoans::default()
                    },
                );
            }
            let Some(owned) = self.sandbox_state.get_mut(&binding.target_sandbox_id) else {
                return (None, AttemptLoans::default());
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
                return (None, AttemptLoans::default());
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
                return (None, AttemptLoans::default());
            };
            if binding.object_id != key.object_id
                || !binding.is_sandbox_owner
                || binding.op != AttemptOp::StopObject
            {
                return (None, AttemptLoans::default());
            }
            let Some(owned) = self.sandbox_state.get_mut(&binding.target_sandbox_id) else {
                return (None, AttemptLoans::default());
            };
            if owned.facts.sandbox_id != binding.target_sandbox_id
                || owned.facts.incarnation_id != binding.expected_incarnation_id
            {
                return (None, AttemptLoans::default());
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
            material: SecretBuf,
        ) -> PublicationDecision {
            let target_id = {
                let Some((binding, owned)) = self.resolve_attempt_target(key) else {
                    material.zero_now();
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
                if !ok || !material.promote_to_standing() {
                    material.zero_now();
                    return PublicationDecision::Revoked(PublicationRefusal::AttemptMismatch);
                }
                binding.target_sandbox_id.clone()
            };
            let provider_name = binding_val.provider_name.clone();
            self.provider_material
                .entry(target_id.clone())
                .or_default()
                .push(ProviderMaterialEntry {
                    binding: binding_val,
                    secret: material,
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
            carrier: Option<CredentialCarrier>,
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
            bridge: Option<OpenSandboxBridge>,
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
            let Some((binding, owned)) = self.resolve_attempt_target_mut(key) else {
                return;
            };
            if let Some(sbx_id) = loans.sandbox_id.as_deref()
                && sbx_id != binding.target_sandbox_id
            {
                return;
            }
            if let Some(carrier) = loans.carrier {
                owned.carrier = Some(carrier);
            }
            if binding.is_sandbox_owner
                && let Some(bridge) = loans.bridge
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
            monitor: WorkerBootstrapMonitor,
        ) -> PublicationDecision {
            let Some((binding, owned)) = self.resolve_attempt_target_mut(key) else {
                monitor.discard_after_sandbox_deletion();
                return PublicationDecision::Revoked(PublicationRefusal::ObjectNotFound);
            };
            if !binding.is_sandbox_owner
                || binding.op != AttemptOp::StartObject
                || binding.target_sandbox_id != sandbox_id
            {
                monitor.discard_after_sandbox_deletion();
                return PublicationDecision::Revoked(PublicationRefusal::AttemptMismatch);
            }
            if let Some(prev) = owned.bootstrap.replace(monitor) {
                prev.discard_after_sandbox_deletion();
            }
            PublicationDecision::Accepted
        }

        /// Verifies that `candidate` matches the full T04 admitted identity of `key` before
        /// allowing any late physical evidence attachment (U4 / D05).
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

        /// U2 / U4: retires standing state (bootstrap monitor, static provider material, target row)
        /// strictly for the target owned by `object_id` once Stop proves Absent or T18 forgets it.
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
            if let Some(owned) = self.sandbox_state.remove(&sandbox_key)
                && let Some(monitor) = owned.bootstrap
            {
                monitor.discard_after_sandbox_deletion();
            }
            if let Some(entries) = self.provider_material.remove(&sandbox_key) {
                for entry in entries {
                    entry.secret.zero_now();
                }
            }
        }

        /// Discards the standing bootstrap monitor and clears static provider material for `object_id`
        /// when Stop proves Absent (T20), while keeping the target record intact until T18 Forget (U4).
        pub(super) fn finish_proved_stop_for_object(&mut self, object_id: &str) {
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
            if let Some(owned) = self.sandbox_state.get_mut(&sandbox_key) {
                if let Some(monitor) = owned.bootstrap.take() {
                    monitor.discard_after_sandbox_deletion();
                }
                owned.facts.static_provider_names.clear();
                owned.published = false;
            }
            if let Some(entries) = self.provider_material.remove(&sandbox_key) {
                for entry in entries {
                    entry.secret.zero_now();
                }
            }
        }

        #[cfg(test)]
        pub(super) fn test_standing_bootstrap_count(&self) -> usize {
            self.sandbox_state
                .values()
                .filter(|owned| owned.bootstrap.is_some())
                .count()
        }

        #[cfg(test)]
        pub(super) fn test_has_standing_bootstrap(&self, sandbox_id: &str) -> bool {
            self.sandbox_state
                .get(sandbox_id)
                .is_some_and(|owned| owned.bootstrap.is_some())
        }

        #[cfg(test)]
        #[allow(clippy::too_many_arguments)]
        pub(super) fn test_seed_standing_resident(
            &mut self,
            object_id: &str,
            sandbox_id: &str,
            incarnation_id: &str,
            origin_physical_epoch: &str,
            storage: SandboxStorageTuple,
            monitor: Option<WorkerBootstrapMonitor>,
            binding: Option<(StaticProviderBinding, SecretBuf)>,
            empty_carrier_root: Option<&std::path::Path>,
        ) {
            let sandbox_name = crate::openshell_address::sandbox_name(incarnation_id)
                .unwrap_or_else(|_| incarnation_id.to_owned());
            let mut static_provider_names = Vec::new();
            if let Some((b, secret)) = binding {
                let _ = secret.promote_to_standing();
                static_provider_names.push(b.provider_name.clone());
                self.provider_material
                    .entry(sandbox_id.to_owned())
                    .or_default()
                    .push(ProviderMaterialEntry { binding: b, secret });
            }
            let carrier = empty_carrier_root
                .map(|root| CredentialCarrier::empty_for_test(root, sandbox_id));
            let facts = SandboxFacts {
                incarnation_id: incarnation_id.to_owned(),
                sandbox_id: sandbox_id.to_owned(),
                sandbox_binding_ref: format!("sbind:{sandbox_id}"),
                sandbox_integration_binding_ref: format!("sibind:{sandbox_id}"),
                origin_physical_epoch: origin_physical_epoch.to_owned(),
                native_id: None,
                storage,
                credential_view: carrier.as_ref().map(CredentialCarrier::mount_view),
                bridge_open: false,
                static_provider_names,
                standing_services: Vec::new(),
                cleanup_facts: None,
            };
            self.sandbox_state.insert(
                sandbox_id.to_owned(),
                OwnedSandboxState {
                    object_id: object_id.to_owned(),
                    sandbox_name,
                    original_request: String::new(),
                    lease_id: String::new(),
                    storage_targets: Vec::new(),
                    published: true,
                    facts,
                    carrier,
                    bridge: None,
                    bootstrap: monitor,
                    stop_in_progress: false,
                },
            );
        }

        pub(super) fn wipe_all_provider_material(&mut self) {
            for entries in self.provider_material.values() {
                for entry in entries {
                    entry.secret.zero_now();
                }
            }
            self.provider_material.clear();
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
                        .is_some_and(OpenSandboxBridge::harness_ready)
                        && owned
                            .bootstrap
                            .as_ref()
                            .is_some_and(WorkerBootstrapMonitor::is_live))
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

        pub(super) fn has_live_sandbox_named(&self, sandbox_name: &str) -> bool {
            self.sandbox_state.values().any(|owned| {
                owned.published && owned.sandbox_name == sandbox_name && !owned.stop_in_progress
            })
        }

        pub(super) fn readiness_known_sandboxes(&self) -> Vec<ReadinessSandboxSnapshot> {
            self.sandbox_state
                .values()
                .filter(|owned| {
                    owned.published
                        || owned.facts.native_id.is_some()
                        || owned.facts.cleanup_facts.is_some()
                })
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
                    credential_view: owned.facts.credential_view.clone(),
                    stop_in_progress: owned.stop_in_progress,
                })
                .collect()
        }

        #[cfg(test)]
        pub(super) fn test_sandbox_facts(&self, sandbox_id: &str) -> Option<&SandboxFacts> {
            self.sandbox_state
                .get(sandbox_id)
                .filter(|s| s.published)
                .map(|s| &s.facts)
        }

        #[cfg(test)]
        pub(super) fn test_provider_material_count(&self, sandbox_id: &str) -> usize {
            self.provider_material.get(sandbox_id).map_or(0, Vec::len)
        }

        #[cfg(test)]
        pub(super) fn test_seed_sandbox_create_request(
            &mut self,
            sandbox_id: &str,
            create_request_id: String,
        ) {
            if let Some(owned) = self.sandbox_state.get_mut(sandbox_id) {
                owned.original_request = create_request_id;
            }
        }

        #[cfg(test)]
        pub(super) fn test_static_provider_bindings(
            &self,
            sandbox_id: &str,
        ) -> Vec<StaticProviderBinding> {
            self.provider_material
                .get(sandbox_id)
                .map(|entries| entries.iter().map(|entry| entry.binding.clone()).collect())
                .unwrap_or_default()
        }

        #[cfg(test)]
        pub(super) fn test_provider_secret_views(&self, sandbox_id: &str) -> Vec<RevocableView> {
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
}

use target_table::TargetTable;

/// Which lifecycle operation an `AttemptGrant` executes.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum AttemptOp {
    StartObject,
    StopObject,
}

/// Immutable per-attempt grant passed by value into `AttemptRuntime::spawn` (U1 / U4).
///
/// Non-`Clone`, non-`Default`, non-`Deserialize`, private `_sealed` field; constructed ONLY
/// inside `HostControl` at T04 admission.
#[derive(Debug)]
pub(crate) struct AttemptGrant {
    pub key: AttemptKey,
    pub kind: HostObjectKind,
    pub op: AttemptOp,
    pub spec: Value,
    pub budget: OwnerBudget,
    pub admitted_at: Instant,
    pub deadline_at: Instant,
    pub ctx: ExecCtx,
    pub sandbox_facts: Option<SandboxFacts>,
    pub material_scope: MaterialRevocationScope,
    _sealed: (),
}

#[cfg(test)]
impl AttemptGrant {
    /// Unit-test fixture constructor for isolated worker tests (SUP-HOST-CFGTEST-BOUNDARY-1214).
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn for_unit_test(
        key: AttemptKey,
        kind: HostObjectKind,
        op: AttemptOp,
        spec: Value,
        budget: OwnerBudget,
        admitted_at: Instant,
        deadline_at: Instant,
        ctx: ExecCtx,
        sandbox_facts: Option<SandboxFacts>,
    ) -> Self {
        Self {
            key,
            kind,
            op,
            spec,
            budget,
            admitted_at,
            deadline_at,
            ctx,
            sandbox_facts,
            material_scope: MaterialRevocationScope::standalone(),
            _sealed: (),
        }
    }
}

/// Complete set of admission-bound loans matched once at T04 against full identity (U4).
///
/// If `AttemptRuntime::spawn` fails before registration, `Failed { grant, loans, reason }` returns
/// the original unstarted grant and loans synchronously so custody is never lost.
#[derive(Default)]
pub(crate) struct AttemptLoans {
    pub sandbox_id: Option<String>,
    pub carrier: Option<CredentialCarrier>,
    pub bridge: Option<OpenSandboxBridge>,
    pub static_provider_bindings: Vec<StaticProviderBinding>,
    pub provider_secret_views: Vec<RevocableView>,
    pub has_live_sandbox_named: bool,
}

/// Handles and late physical evidence returned by an attempt on exit (Delta 1 D2, D7, O2).
#[derive(Default)]
pub(crate) struct AttemptReturns {
    pub sandbox_id: Option<String>,
    pub carrier: Option<CredentialCarrier>,
    pub bridge: Option<OpenSandboxBridge>,
    pub late_native_id: Option<String>,
    pub cleanup_facts: Option<RetainedCleanupFacts>,
}

/// Residue reported on `exited(...)` (Delta 1).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum AttemptResidue {
    None,
    Present,
    Unknown,
}

impl From<AttemptResidue> for FailureResidue {
    fn from(value: AttemptResidue) -> Self {
        match value {
            AttemptResidue::None => Self::None,
            AttemptResidue::Present => Self::Present,
            AttemptResidue::Unknown => Self::Unknown,
        }
    }
}

/// Optional proof attached to an attempt exit (Delta 1).
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum AttemptProof {
    CreateReceipt { outcome_digest: String },
    StorageEvidence(StorageEvidence),
    PhysicalAbsence(HostObjectAbsenceProof),
    NeverStarted,
}

/// Proposal submitted by an attempt to `HostControl::publish` (D7, Delta 1).
pub(crate) enum PublicationProposal {
    /// New in-memory provider material; gated by full D7 publication check.
    NewProviderMaterial {
        sandbox_id: String,
        binding: StaticProviderBinding,
        material: SecretBuf,
    },
    /// New standing Sandbox facts; gated by full D7 publication check.
    NewSandboxFacts {
        sandbox_id: String,
        facts: SandboxFacts,
        carrier: Option<CredentialCarrier>,
    },
    /// Standing service adoption before `Running` (Delta 1 D3); gated by D7.
    AdoptStandingService {
        sandbox_id: String,
        service: StandingServiceRecord,
        bridge: Option<OpenSandboxBridge>,
    },
    /// Matching late physical evidence (native id, cleanup facts, release proof) accepted
    /// for the exact attempt even after T13/cancel/deadline without reopening access (Delta 1 D7).
    LatePhysicalEvidence {
        sandbox_id: String,
        native_id: Option<String>,
        cleanup_facts: Option<RetainedCleanupFacts>,
        release_proof: Option<HostObjectAbsenceProof>,
    },
}

/// Result of `HostControl::publish(Key, Proposal)` (Delta 1).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum PublicationDecision {
    Accepted,
    Revoked(PublicationRefusal),
}

/// Exact reason a D7 publication gate rejected a proposal.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum PublicationRefusal {
    EpochInvalidated,
    ObjectNotFound,
    AttemptMismatch,
    ObjectCancelling,
    WantNotRun,
    DeadlineExceeded,
}

/// Pure input events delivered to `HostControl::step(event, now)` (D1, D11, O1).
pub(crate) enum ControlEvent {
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
    AttemptRunning {
        key: AttemptKey,
        facts: Value,
        sandbox_facts: Option<SandboxFacts>,
        carrier: Option<CredentialCarrier>,
    },
    AttemptExited(AttemptExitNotice),
    /// Standing service handoff (bridge or bootstrap monitor) before `Running` (Delta 1 D3).
    StandingServiceAdopted {
        key: AttemptKey,
        sandbox_id: String,
        service: StandingServiceRecord,
        bridge: Option<OpenSandboxBridge>,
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
}

/// Pure commands returned by `HostControl::step(event, now)` for the imperative shell (D1, O3).
pub(crate) enum ControlAction {
    SendExchange,
    SpawnAttempt {
        grant: AttemptGrant,
        loans: AttemptLoans,
    },
    /// O3 / U6: an expired queued Stop has no worker; Epoch is already closed before this action.
    EscalateExpiredQueuedStop {
        object_id: String,
        deadline_at: Instant,
    },
    RetireSandboxReceipts {
        object_id: String,
        sandbox_id: String,
        origin_physical_epoch: String,
        create_request_id: String,
        delete_request_id: String,
    },
    EpochInvalidated {
        reason: String,
    },
}

#[derive(Clone, Debug, Default)]
struct ObjectControlMeta {
    active_attempt: Option<AttemptId>,
    active_op: Option<AttemptOp>,
    kernel_exec_id: Option<u64>,
    running_attempt: Option<(AttemptId, u64)>,
    running_facts: Option<Value>,
    late_release_proof: Option<HostObjectAbsenceProof>,
}

/// Sole control-plane owner uniting `HostKernel`, standing Sandbox facts, provider material,
/// lock-free per-object revocation flags, and the driver-owned receipt index (U1..U8).
pub(crate) struct HostControl {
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
    objects: BTreeMap<String, ObjectControlMeta>,
    attempt_to_object: BTreeMap<AttemptId, String>,
    untracked_census: BTreeMap<String, HostObjectStatus>,
    #[cfg(test)]
    last_admitted_binding_counts: BTreeMap<String, usize>,
}

impl HostControl {
    /// Creates a new `HostControl` owner with `configured_slots` Sandbox capacity.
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

    /// Creates a `HostControl` owner initialized with the driver-owned `ReceiptIndexSnapshot` (U8).
    pub(crate) fn with_receipt_index(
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
            objects: BTreeMap::new(),
            attempt_to_object: BTreeMap::new(),
            untracked_census: BTreeMap::new(),
            #[cfg(test)]
            last_admitted_binding_counts: BTreeMap::new(),
        }
    }

    /// Replaces the driver-owned immutable receipt index snapshot from the writer channel (U8).
    /// Zero locks shared with workers or the receipt writer.
    pub(crate) fn update_receipt_index(&mut self, snapshot: Arc<ReceiptIndexSnapshot>) {
        if snapshot.version() >= self.driver_index.version() {
            self.driver_index = snapshot;
        }
    }

    /// Closes the single Epoch owner atomically (U6): closes permits, revokes all Epoch material,
    /// records the first cause, and wakes the monitor before returning `EpochInvalidated`.
    pub(crate) fn close_epoch(&mut self, reason: impl Into<String>) -> Vec<ControlAction> {
        let reason = reason.into();
        self.epoch_cancel.invalidate(reason.clone());
        let first_reason = self.epoch_cancel.reason().unwrap_or(reason);
        if matches!(self.epoch_health, EpochHealth::Healthy) {
            self.epoch_health = EpochHealth::Invalidated {
                reason: first_reason.clone(),
            };
            self.targets.wipe_all_provider_material();
            vec![ControlAction::EpochInvalidated {
                reason: first_reason,
            }]
        } else {
            Vec::new()
        }
    }

    fn revoke_object_material_flag(&mut self, object_id: &str) {
        if let Some(flag) = self.object_revoked.get(object_id) {
            flag.store(true, Ordering::SeqCst);
        }
    }

    fn clock_ms_for(&self, now: Instant) -> u64 {
        self.origin_ms
            .saturating_add(now.saturating_duration_since(self.origin_instant).as_millis() as u64)
    }

    fn instant_for_ms(&self, ms: u64) -> Instant {
        self.origin_instant
            + std::time::Duration::from_millis(ms.saturating_sub(self.origin_ms))
    }

    /// Purely computes the admission `OwnerBudget = min(class_cap, spec_user_limit, core_owner_remaining)` (D5).
    pub(crate) fn compute_admission_budget(
        kind: HostObjectKind,
        spec: &Value,
        core_owner_remaining_ms: Option<u64>,
    ) -> OwnerBudget {
        let class_cap_ms = class_deadline_ms(kind, spec);
        let spec_user_limit_ms = match kind {
            HostObjectKind::Image => parse_image_spec(spec).ok().and_then(|parsed| match parsed {
                crate::object_contract::HostImageObjectSpec::Build {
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
        self.next_attempt_id = self.next_attempt_id.checked_add(1).expect("AttemptId overflow");
        AttemptId(id)
    }

    /// Checks the D7 publication gate for new in-memory authority (B3, H-P1):
    /// Epoch healthy, object exists in kernel, matching active attempt, not cancelling,
    /// `want == Run`, `now < deadline`.
    pub(crate) fn check_publication_gate(
        &self,
        key: &AttemptKey,
        now: Instant,
    ) -> Result<(), PublicationRefusal> {
        if !matches!(self.epoch_health, EpochHealth::Healthy) || self.epoch_cancel.is_invalidated() {
            return Err(PublicationRefusal::EpochInvalidated);
        }
        let Some((want, is_cancelling, deadline_ms)) = self.kernel.object_gate_state(&key.object_id)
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
    pub(crate) fn publish(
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
                    material.zero_now();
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
                if let Some(ref proof) = release_proof {
                    if active_op != Some(AttemptOp::StopObject)
                        || !self
                            .kernel
                            .verify_stop_absence_proof_for_id(&key.object_id, proof)
                    {
                        return PublicationDecision::Revoked(PublicationRefusal::AttemptMismatch);
                    }
                }
                match self
                    .targets
                    .attach_late_evidence(&key, &sandbox_id, native_id, cleanup_facts)
                {
                    Ok(()) => {
                        if let Some(proof) = release_proof
                            && let Some(meta) = self.objects.get_mut(&key.object_id)
                        {
                            meta.late_release_proof = Some(proof);
                        }
                        PublicationDecision::Accepted
                    }
                    Err(refusal) => PublicationDecision::Revoked(refusal),
                }
            }
        }
    }

    /// Attaches worker-reported running facts/carrier to the H-P2 target record behind D7.
    ///
    /// Per H-P3 / Ruling (C) & R1 (A11): Running is a fact, not a transition. This method NEVER
    /// mutates kernel state, NEVER clears active attempt tracking, and NEVER releases claims.
    /// If T13 withdrawal already arrived before this queued message is processed, no new standing
    /// access is published (`Revoked`), while matching cleanup-only `native_id`/`cleanup_facts`
    /// are preserved on the T04 target record through the same attach path.
    pub(crate) fn attach_running_facts(
        &mut self,
        key: AttemptKey,
        facts: Value,
        sandbox_facts: Option<SandboxFacts>,
        carrier: Option<CredentialCarrier>,
        now: Instant,
    ) -> PublicationDecision {
        if let Some(sbx_facts) = sandbox_facts {
            // U4 / D05: verify full admitted identity (including incarnation_id) BEFORE any
            // publication or late cleanup attachment; never strip identity on withdrawal.
            let full_identity_matches = self.targets.matches_admitted_for_attempt(&key, &sbx_facts);
            let sbx_id = sbx_facts.sandbox_id.clone();
            let late_native = sbx_facts.native_id.clone();
            let late_cleanup = sbx_facts.cleanup_facts.clone();
            let decision = self.publish(
                key.clone(),
                PublicationProposal::NewSandboxFacts {
                    sandbox_id: sbx_id.clone(),
                    facts: sbx_facts,
                    carrier,
                },
                now,
            );
            if decision != PublicationDecision::Accepted {
                if full_identity_matches
                    && matches!(
                        decision,
                        PublicationDecision::Revoked(
                            PublicationRefusal::ObjectCancelling
                                | PublicationRefusal::WantNotRun
                                | PublicationRefusal::DeadlineExceeded
                        )
                    )
                    && (late_native.is_some() || late_cleanup.is_some())
                {
                    let _ = self.targets.attach_late_evidence(
                        &key,
                        &sbx_id,
                        late_native,
                        late_cleanup,
                    );
                }
                return decision;
            }
        } else if let Err(refusal) = self.check_publication_gate(&key, now) {
            return PublicationDecision::Revoked(refusal);
        }
        if let Some(meta) = self.objects.get_mut(&key.object_id)
            && meta.active_attempt == Some(key.attempt_id)
        {
            meta.running_facts = Some(facts);
        }
        PublicationDecision::Accepted
    }

    /// Handles spawn failure by consuming the original unstarted `(AttemptGrant, AttemptLoans)`
    /// returned by `AttemptRuntime::spawn` (U4 / D02: checks full `AttemptKey` before any mutation).
    pub(crate) fn handle_spawn_failure(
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
            meta.late_release_proof = None;
        }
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
            &self.driver_index,
        );
        self.translate_kernel_actions(kernel_actions, now, &mut actions);
        actions
    }

    /// Pure single-step state machine transition (`step(Event, Now) -> Actions`) (D1 / EP1).
    pub(crate) fn step(&mut self, event: ControlEvent, now: Instant) -> Vec<ControlAction> {
        let now_ms = self.clock_ms_for(now);
        let mut actions = Vec::new();

        match event {
            ControlEvent::SessionConnected {
                physical_epoch,
                connection_generation,
                receipt_store_id,
            } => {
                let kernel_actions = self.kernel.decide_with_index(
                    KernelEvent::SessionConnected {
                        physical_epoch,
                        connection_generation,
                        receipt_store_id,
                    },
                    now_ms,
                    &self.driver_index,
                );
                self.translate_kernel_actions(kernel_actions, now, &mut actions);
            }
            ControlEvent::SessionDisconnected => {
                self.readiness_ready = false;
                let kernel_actions = self.kernel.decide_with_index(
                    KernelEvent::SessionDisconnected,
                    now_ms,
                    &self.driver_index,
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
                let (kernel_actions, withdrawn_ids) = self.kernel.decide_desired_with_budgets(
                    desired,
                    &core_remaining_ms,
                    now_ms,
                    &self.driver_index,
                );
                for id in withdrawn_ids {
                    // U7: lock-free atomic revocation flag on kernel-accepted withdrawal (zero mutex/I/O).
                    self.revoke_object_material_flag(&id);
                }
                self.translate_kernel_actions(kernel_actions, now, &mut actions);
            }
            ControlEvent::ExchangeFailed => {
                let kernel_actions = self.kernel.decide_with_index(
                    KernelEvent::ExchangeFailed,
                    now_ms,
                    &self.driver_index,
                );
                self.translate_kernel_actions(kernel_actions, now, &mut actions);
            }
            ControlEvent::Tick => {
                let kernel_actions = self.kernel.decide_with_index(
                    KernelEvent::Tick,
                    now_ms,
                    &self.driver_index,
                );
                self.translate_kernel_actions(kernel_actions, now, &mut actions);
            }
            ControlEvent::AttemptProgress {
                key,
                step,
                progress,
                facts,
            } => {
                if let Some(exec_id) = self.matching_kernel_exec_id(&key) {
                    let kernel_actions = self.kernel.decide_with_index(
                        KernelEvent::ExecutorProgress {
                            id: key.object_id,
                            attempt: exec_id,
                            step,
                            progress,
                            facts,
                        },
                        now_ms,
                        &self.driver_index,
                    );
                    self.translate_kernel_actions(kernel_actions, now, &mut actions);
                }
            }
            ControlEvent::AttemptRunning {
                key,
                facts,
                sandbox_facts,
                carrier,
            } => {
                // H-P3 / Ruling (C): Running is a fact attach, NEVER a kernel transition or claim release.
                let _ = self.attach_running_facts(key, facts, sandbox_facts, carrier, now);
            }
            ControlEvent::AttemptExited(notice) => {
                let (key, mut outcome, returns, _residue, mut proof) = notice.into_parts();
                // D4 / W3: fence returns, late physical evidence, and transitions by the exact
                // active attempt key so a stale or duplicate exit cannot overwrite live state.
                let Some(exec_id) = self.matching_kernel_exec_id(&key) else {
                    return actions;
                };
                let (active_op, staged_running_facts, staged_late_proof) = self
                    .objects
                    .get_mut(&key.object_id)
                    .map(|meta| {
                        (
                            meta.active_op,
                            meta.running_facts.take(),
                            meta.late_release_proof.take(),
                        )
                    })
                    .unwrap_or((None, None, None));
                let is_sandbox = self.kernel.object_kind(&key.object_id)
                    == Some(HostObjectKind::Sandbox);
                self.targets.reclaim_returns(&key, returns);
                self.targets.release_attempt(key.attempt_id);
                if let Some(handle) = self.active_cancels.remove(&key.attempt_id) {
                    handle.close();
                }
                self.attempt_to_object.remove(&key.attempt_id);
                // R1 / A12: merge accepted late release proof into joined Stop exit when the exit
                // itself carried no established absence proof.
                if active_op == Some(AttemptOp::StopObject)
                    && !matches!(&outcome, ExecutorOutcome::Absent { .. })
                    && let Some(late_proof) = staged_late_proof
                {
                    proof = Some(AttemptProof::PhysicalAbsence(late_proof.clone()));
                    outcome = ExecutorOutcome::Absent { proof: late_proof };
                }
                // O3 / F129 / W8: once Epoch is invalidated, suppress ALL unproved Stop results
                // (Unknown, Failed, etc.); only an established PhysicalAbsence proof may report.
                let has_established_absence =
                    matches!(proof, Some(AttemptProof::PhysicalAbsence(_)))
                        || matches!(
                            &outcome,
                            ExecutorOutcome::Absent { proof }
                                if !matches!(proof, HostObjectAbsenceProof::NeverStarted)
                        );
                let suppress_unproved_stop = !self.is_epoch_healthy()
                    && active_op == Some(AttemptOp::StopObject)
                    && !has_established_absence;

                if let Some(meta) = self.objects.get_mut(&key.object_id) {
                    meta.active_attempt = None;
                    meta.active_op = None;
                    meta.kernel_exec_id = None;
                }
                if !suppress_unproved_stop {
                    // U4: when a Sandbox Stop proves Absent (verified by kernel), discard the
                    // standing bootstrap monitor and clear static providers on the owner.
                    let stop_proved_absent = is_sandbox
                        && active_op == Some(AttemptOp::StopObject)
                        && matches!(&outcome, ExecutorOutcome::Absent { proof } if self.kernel.verify_stop_absence_proof_for_id(&key.object_id, proof));
                    if stop_proved_absent {
                        self.targets.finish_proved_stop_for_object(&key.object_id);
                    }
                    // Delta 1 D12: check queued expiry before freed slot can promote a queued object.
                    if self.expire_queued_deadlines(now) > 0 {
                        actions.push(ControlAction::SendExchange);
                    }
                    // H-P3 / Ruling (C) / R4 (A03): T08/T19 (`ExecutorRunning` / `release_transient_pools`)
                    // is reached EXCLUSIVELY here on the joined exit of Sandbox StartObject, and
                    // `running_attempt` is derived strictly from HostKernel's post-transition state.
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
                            &self.driver_index,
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
                            &self.driver_index,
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
                    let kernel_actions = self.kernel.decide_with_index(
                        KernelEvent::StandingHealthLost {
                            id: key.object_id,
                            attempt: exec_id,
                            what,
                            inspection,
                            detail,
                        },
                        now_ms,
                        &self.driver_index,
                    );
                    self.translate_kernel_actions(kernel_actions, now, &mut actions);
                }
            }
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

    /// Expires any `queued` (`want == Run`, never started) object whose admission deadline has
    /// elapsed (`T24`, Delta 1 D12). Single authority lives in `HostKernel`.
    pub(crate) fn expire_queued_deadlines(&mut self, now: Instant) -> usize {
        self.kernel.expire_queued_deadlines(self.clock_ms_for(now))
    }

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
                KernelAction::SettledStopRetired { id } => {
                    self.targets.finish_proved_stop_for_object(&id);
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
                            &self.driver_index,
                        );
                        continue;
                    }
                    if now_ms >= deadline_ms {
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
                            &self.driver_index,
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
                    meta.late_release_proof = None;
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
                        grant: AttemptGrant {
                            key,
                            kind,
                            op: AttemptOp::StartObject,
                            spec,
                            budget,
                            admitted_at,
                            deadline_at,
                            ctx,
                            sandbox_facts,
                            material_scope,
                            _sealed: (),
                        },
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
                    meta.late_release_proof = None;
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
                        grant: AttemptGrant {
                            key,
                            kind,
                            op: AttemptOp::StopObject,
                            spec,
                            budget,
                            admitted_at: now,
                            deadline_at,
                            ctx,
                            sandbox_facts,
                            material_scope,
                            _sealed: (),
                        },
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
                    create_request_id,
                    delete_request_id,
                } => {
                    self.targets.retire_owned_by_object(&id);
                    self.object_revoked.remove(&id);
                    out.push(ControlAction::RetireSandboxReceipts {
                        object_id: id,
                        sandbox_id,
                        origin_physical_epoch,
                        create_request_id,
                        delete_request_id,
                    });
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
        for (id, deadline_ms) in self.kernel.take_expired_queued_stop_escalations() {
            // U6: close the single Epoch owner BEFORE emitting escalation / waking monitor,
            // so same-batch work not yet started is refused immediately.
            let reason = format!(
                "queued sandbox stop for {id} exceeded release deadline without starting"
            );
            let invalidations = self.close_epoch(reason);
            out.extend(invalidations);
            out.push(ControlAction::EscalateExpiredQueuedStop {
                object_id: id,
                deadline_at: self.instant_for_ms(deadline_ms),
            });
        }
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
    pub(crate) fn epoch_health(&self) -> &EpochHealth {
        &self.epoch_health
    }

    /// Returns true iff the Epoch has not been invalidated.
    pub(crate) fn is_epoch_healthy(&self) -> bool {
        matches!(self.epoch_health, EpochHealth::Healthy) && !self.epoch_cancel.is_invalidated()
    }

    /// Test-only read-only observer of standing Sandbox facts (only after publication).
    #[cfg(test)]
    pub(crate) fn sandbox_facts(&self, sandbox_id: &str) -> Option<&SandboxFacts> {
        self.targets.test_sandbox_facts(sandbox_id)
    }

    /// Test-only read-only observer of active provider material count (without exposing bytes).
    #[cfg(test)]
    pub(crate) fn provider_material_count(&self, sandbox_id: &str) -> usize {
        self.targets.test_provider_material_count(sandbox_id)
    }

    /// Returns whether the control owner currently considers Host readiness established.
    pub(crate) fn is_ready(&self) -> bool {
        self.readiness_ready
    }

    /// Returns whether an exchange is pending because local control state changed.
    pub(crate) fn is_dirty(&self) -> bool {
        self.kernel.is_dirty() || !self.untracked_census.is_empty()
    }

    /// Marks that an exchange request has been sent on the wire at `now_ms`.
    pub(crate) fn note_exchange_sent(&mut self, now_ms: u64) {
        self.kernel.note_exchange_sent(now_ms);
    }

    /// Returns the `HostKernel` execution id bound to an active `AttemptKey`, if matching.
    pub(crate) fn kernel_exec_id_for(&self, key: &AttemptKey) -> Option<u64> {
        self.matching_kernel_exec_id(key)
    }

    /// Resolves a legacy `(object_id, kernel_exec_id)` pair to its current `AttemptKey`.
    pub(crate) fn attempt_key_for_kernel_exec(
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
    pub(crate) fn running_attempt_key(&self, object_id: &str) -> Option<AttemptKey> {
        let (attempt_id, _) = self.objects.get(object_id)?.running_attempt?;
        Some(AttemptKey::new(object_id, attempt_id))
    }

    /// Test-only seeding helper for frozen acceptance fixture setup (09:56Z SUP-ANSWER).
    #[cfg(test)]
    pub(crate) fn set_sandbox_create_request(&mut self, sandbox_id: &str, create_request_id: String) {
        self.targets
            .test_seed_sandbox_create_request(sandbox_id, create_request_id);
    }

    /// Attaches a standing `WorkerBootstrapMonitor` under the D7 publication gate via R1 (A08).
    pub(crate) fn attach_standing_bootstrap(
        &mut self,
        key: &AttemptKey,
        sandbox_id: &str,
        monitor: WorkerBootstrapMonitor,
        now: Instant,
    ) -> PublicationDecision {
        if let Err(refusal) = self.check_publication_gate(key, now) {
            monitor.discard_after_sandbox_deletion();
            return PublicationDecision::Revoked(refusal);
        }
        self.targets
            .attach_standing_bootstrap(key, sandbox_id, monitor)
    }

    /// Pure non-blocking inspection returning `(object_id, incarnation_id)` for any live Sandbox
    /// whose standing bridge or bootstrap monitor has exited unexpectedly (D11 T16).
    pub(crate) fn poll_standing_health_losses(&self) -> Vec<(String, String)> {
        self.targets.poll_standing_health_losses()
    }

    /// Pure immutable snapshot mapping `sandbox_name -> incarnation_id` for `storage.inspect` (D2).
    pub(crate) fn incarnation_by_sandbox_name(&self) -> BTreeMap<String, String> {
        self.targets.incarnation_by_sandbox_name()
    }

    /// Test-only read-only observer of active static provider bindings (09:56Z SUP-ANSWER).
    #[cfg(test)]
    pub(crate) fn static_provider_bindings(&self, sandbox_id: &str) -> Vec<StaticProviderBinding> {
        self.targets.test_static_provider_bindings(sandbox_id)
    }

    /// Test-only read-only observer of active static provider secret views (09:56Z SUP-ANSWER).
    #[cfg(test)]
    pub(crate) fn provider_secret_views(&self, sandbox_id: &str) -> Vec<RevocableView> {
        self.targets.test_provider_secret_views(sandbox_id)
    }

    /// Test-only read-only observer of live Sandbox name presence (09:56Z SUP-ANSWER).
    #[cfg(test)]
    pub(crate) fn has_live_sandbox_named(&self, sandbox_name: &str) -> bool {
        self.targets.has_live_sandbox_named(sandbox_name)
    }

    /// Read-only observer for `test_points`: count of owned standing bootstrap monitors.
    #[cfg(test)]
    pub(super) fn standing_bootstrap_count_for_test(&self) -> usize {
        self.targets.test_standing_bootstrap_count()
    }

    /// Read-only observer for `test_points`: whether `sandbox_id` holds a standing bootstrap monitor.
    #[cfg(test)]
    pub(super) fn has_standing_bootstrap_for_test(&self, sandbox_id: &str) -> bool {
        self.targets.test_has_standing_bootstrap(sandbox_id)
    }

    /// Read-only observer for `test_points`: current driver-owned receipt index version.
    #[cfg(test)]
    pub(super) fn driver_index_version_for_test(&self) -> u64 {
        self.driver_index.version()
    }

    /// Read-only observer for `test_points`: number of standing bindings admitted for `object_id`.
    #[cfg(test)]
    pub(super) fn last_admitted_binding_count_for_test(&self, object_id: &str) -> Option<usize> {
        self.last_admitted_binding_counts.get(object_id).copied()
    }

    /// Before-scenario seed helper for `test_points` (12:07Z + 12:08Z SUP-ANSWER).
    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub(super) fn seed_standing_resident_for_test(
        &mut self,
        object_id: &str,
        sandbox_id: &str,
        incarnation_id: &str,
        origin_physical_epoch: &str,
        storage: SandboxStorageTuple,
        monitor: Option<WorkerBootstrapMonitor>,
        binding: Option<(StaticProviderBinding, SecretBuf)>,
        empty_carrier_root: Option<&std::path::Path>,
    ) {
        self.targets.test_seed_standing_resident(
            object_id,
            sandbox_id,
            incarnation_id,
            origin_physical_epoch,
            storage,
            monitor,
            binding,
            empty_carrier_root,
        );
    }

    /// Pure snapshot of tracked Sandboxes from T04 target records for off-loop readiness census (O1, H-P2).
    pub(crate) fn readiness_known_sandboxes(&self) -> Vec<ReadinessSandboxSnapshot> {
        self.targets.readiness_known_sandboxes()
    }

    /// Snapshots the wire `HostObjectInventory` including any `T24` and `T25` statuses,
    /// sorted by UTF-16 code units as required by the wire contract.
    pub(crate) fn snapshot_inventory(&mut self, now_ms: u64) -> Option<HostObjectInventory> {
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
    pub(crate) fn next_deadline_at(&self) -> Option<Instant> {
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
mod tests {
    use super::*;
    use super::super::exec_ctx::ManualClock;
    use crate::object_contract::{HostDesiredObject, HostSessionRef, canonical_json_string};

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
                    }
                }),
            }],
        }
    }

    fn desired_image_build(id: &str, rev: u64, time_limit_secs: u64, want: HostObjectWant) -> HostDesiredSet {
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
            ctrl.check_publication_gate(&AttemptKey::new("missing", good_key.attempt_id), clock.now()),
            Err(PublicationRefusal::ObjectNotFound)
        );

        // 3. Mismatched attempt -> AttemptMismatch.
        assert_eq!(
            ctrl.check_publication_gate(&AttemptKey::new("obj-1", AttemptId::for_test(999)), clock.now()),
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
                material: secret,
            },
            clock.now(),
        );
        assert_eq!(
            decision,
            PublicationDecision::Revoked(PublicationRefusal::DeadlineExceeded)
        );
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
        sbx_desired
            .objects
            .push(desired_image_build("obj-1", 2, 5, HostObjectWant::Run).objects.remove(0));
        let sbx_actions = ctrl.step(
            ControlEvent::DesiredReceived {
                desired: sbx_desired.clone(),
                canonical_bytes: canonical_json_string(&serde_json::to_value(&sbx_desired).unwrap()),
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
            ControlEvent::AttemptExited(super::super::attempt_runtime::AttemptExitNotice::for_unit_test(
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
        assert!(!spawned_b, "expired queued obj-b must never start when slot frees");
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
        assert!(actions.iter().any(|a| matches!(a, ControlAction::SendExchange)));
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
            }
        });
        let desired = HostDesiredSet {
            schema_version: 1,
            session: HostSessionRef {
                physical_epoch: "epoch-1".to_owned(),
                connection_generation: 1,
            },
            revision: 1,
            objects: vec![HostDesiredObject {
                id: "sbx-1".to_owned(),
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
        ctrl.step(
            ControlEvent::AttemptRunning {
                key: key.clone(),
                facts: json!({ "sandboxId": "sbx-1" }),
                sandbox_facts: None,
                carrier: None,
            },
            clock.now(),
        );
        // Simulate the Create attempt worker exiting cleanly after transitioning Sandbox to Running.
        let _ = ctrl.step(
            ControlEvent::AttemptExited(super::super::attempt_runtime::AttemptExitNotice::for_unit_test(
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
            inv.objects.iter().find(|s| test_status_id(s) == "sbx-1"),
            Some(HostObjectStatus::Unknown { what, .. }) if what == "bridge_closed"
        ));
    }

    #[test]
    fn l1_o3_expired_queued_stop_escalates_and_epoch_failure_suppresses_unproved_stop() {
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
            }
        });
        let desired = HostDesiredSet {
            schema_version: 1,
            session: HostSessionRef {
                physical_epoch: "epoch-1".to_owned(),
                connection_generation: 1,
            },
            revision: 1,
            objects: vec![HostDesiredObject {
                id: "sbx-o3".to_owned(),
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
        ctrl.step(
            ControlEvent::AttemptRunning {
                key: create_key.clone(),
                facts: json!({ "sandboxId": "sbx-o3" }),
                sandbox_facts: None,
                carrier: None,
            },
            clock.now(),
        );
        let _ = ctrl.step(
            ControlEvent::AttemptExited(super::super::attempt_runtime::AttemptExitNotice::for_unit_test(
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
                id: "sbx-o3".to_owned(),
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
            ControlEvent::AttemptExited(super::super::attempt_runtime::AttemptExitNotice::for_unit_test(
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
            inv.objects.iter().find(|s| test_status_id(s) == "sbx-o3"),
            Some(HostObjectStatus::Releasing { .. })
        ));
    }
}
