//! Base identity, linear custody handle, and absence-proof types inside `exec_core` (Rank 1).
//!
//! Zero upper-group imports, zero I/O, zero async. Every sibling inside `exec_core` flows
//! strictly downward to `capabilities` and `kernel`.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

/// Host-global strictly monotonic attempt identity (D4 / SC2).
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct AttemptId(u64);

impl AttemptId {
    /// Internal constructor used only by `HostControl::mint_attempt_id`.
    pub(super) const fn from_raw(id: u64) -> Self {
        Self(id)
    }

    /// Returns the positive monotonic `u64` value for wire reporting and diagnostics.
    pub const fn as_u64(self) -> u64 {
        self.0
    }
}

/// Exact attempt target key tying one `AttemptId` to its owning `object_id`.
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct AttemptKey {
    pub object_id: String,
    pub attempt_id: AttemptId,
}

impl AttemptKey {
    /// Creates an `AttemptKey` pairing `object_id` with `attempt_id`.
    pub fn new(object_id: impl Into<String>, attempt_id: AttemptId) -> Self {
        Self {
            object_id: object_id.into(),
            attempt_id,
        }
    }
}

/// Operation kind for an admitted attempt (`StartObject` vs `StopObject`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AttemptOp {
    StartObject,
    StopObject,
}

/// Standing service categories adopted under a Sandbox incarnation before `Running` (Delta 1 D3).
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum StandingServiceKind {
    Bridge,
    BootstrapMonitor,
}

/// Metadata record for a standing service adopted under an incarnation (not an attempt child).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StandingServiceRecord {
    pub kind: StandingServiceKind,
    pub incarnation_id: String,
    pub service_id: String,
}

/// Partial-work cleanup facts retained when Create is cancelled after attach or projection
/// and before Gateway Create (Delta 1 O2).
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct RetainedCleanupFacts {
    pub storage_attached: bool,
    pub projection_prepared: bool,
    pub ingress_admitted: bool,
    pub native_id: Option<String>,
}

/// Original writer absence or a retiring epoch's complete renewal proof.
pub struct WriterAbsenceProof<'a>(Option<&'a str>);

impl<'a> WriterAbsenceProof<'a> {
    #[allow(dead_code)]
    pub fn for_sandbox(sandbox_name: &'a str) -> Self {
        Self(Some(sandbox_name))
    }

    pub fn for_renewal() -> Self {
        Self(None)
    }

    pub fn covers(&self, sandbox_id: &str) -> bool {
        self.0.is_none_or(|original| original == sandbox_id)
    }

    pub fn is_renewal(&self) -> bool {
        self.0.is_none()
    }
}

#[cfg(test)]
mod fixtures;

static NEXT_STANDING_CUSTODY_ID: AtomicU64 = AtomicU64::new(1);

/// Opaque monotonic identifier for a heavy standing resource owned by `epoch_runtime` (U4 / U8 / U10 R4).
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct StandingCustodyId(u64);

impl StandingCustodyId {
    /// Allocates a fresh process-unique standing custody ID.
    pub fn allocate() -> Self {
        Self(NEXT_STANDING_CUSTODY_ID.fetch_add(1, Ordering::Relaxed))
    }

    /// Returns the underlying monotonic value for diagnostics/vault indexing.
    #[allow(dead_code)]
    pub const fn as_u64(self) -> u64 {
        self.0
    }
}

/// Lightweight lock-free standing custody handle kept inside `exec_core` (U4 / U8 / U10 R4).
///
/// Carries zero heavy I/O objects and performs zero I/O or blocking Drop on the control loop.
/// The actual heavy `CredentialCarrier`, `OpenSandboxBridge`, and `WorkerBootstrapMonitor`
/// stay in `epoch_runtime::StandingResourceVault` indexed by `id()`.
pub struct StandingCustodyHandle {
    id: StandingCustodyId,
    alive: Arc<AtomicBool>,
    probe: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
}

impl std::fmt::Debug for StandingCustodyHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StandingCustodyHandle")
            .field("id", &self.id)
            .field("alive", &self.is_alive())
            .finish()
    }
}

impl StandingCustodyHandle {
    pub fn bridge_record(incarnation_id: String) -> StandingServiceRecord {
        StandingServiceRecord {
            kind: StandingServiceKind::Bridge,
            service_id: format!("bridge:{incarnation_id}"),
            incarnation_id,
        }
    }

    pub fn bootstrap_record(incarnation_id: String) -> StandingServiceRecord {
        StandingServiceRecord {
            kind: StandingServiceKind::BootstrapMonitor,
            service_id: format!("bootstrap:{incarnation_id}"),
            incarnation_id,
        }
    }

    /// Creates a new live custody handle paired with its vault ID.
    pub fn new(id: StandingCustodyId) -> Self {
        Self {
            id,
            alive: Arc::new(AtomicBool::new(true)),
            probe: None,
        }
    }

    /// Creates a new live custody handle paired with a lock-free liveness probe.
    pub fn with_probe(id: StandingCustodyId, probe: Arc<dyn Fn() -> bool + Send + Sync>) -> Self {
        Self {
            id,
            alive: Arc::new(AtomicBool::new(true)),
            probe: Some(probe),
        }
    }

    /// Returns the vault ID for this standing resource.
    pub const fn id(&self) -> StandingCustodyId {
        self.id
    }

    /// Returns true while this standing custody handle has not been retired and its
    /// underlying standing resource remains live.
    pub(super) fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Acquire) && self.probe.as_ref().is_none_or(|p| p())
    }

    /// Marks this custody handle retired atomically (lock-free, zero I/O).
    pub(super) fn mark_retired(&self) {
        self.alive.store(false, Ordering::Release);
    }

    /// Returns a read-only clone of the atomic alive flag for vault/test observation.
    #[allow(dead_code)]
    pub fn alive_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.alive)
    }
}

/// Configured NanoHost identity and deployment used to filter companion metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CredentialSelectionContext {
    /// Configured NanoHost identity id.
    pub identity_id: String,
    /// Declared deployment id.
    pub deployment_id: String,
}

/// Storage identity tuple bound to one standing Sandbox incarnation.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SandboxStorageTuple {
    pub storage_ref: String,
    pub attachment_generation: u64,
    pub scope_digest: String,
    pub layout_digest: String,
}

/// Immutable snapshot of standing Sandbox facts cloned into an `AttemptGrant` (D1, D2, U4, U10 R4).
///
/// Carries only lightweight custody references (zero heavy I/O handles or fds).
#[derive(Clone)]
pub struct SandboxFacts {
    pub incarnation_id: String,
    pub sandbox_id: String,
    pub sandbox_binding_ref: String,
    pub sandbox_integration_binding_ref: String,
    pub origin_physical_epoch: String,
    pub native_id: Option<String>,
    pub storage: SandboxStorageTuple,
    /// Vault custody ID of the `CredentialMountView` owned by `epoch_runtime::StandingResourceVault`.
    pub credential_view_custody: Option<StandingCustodyId>,
    pub bridge_open: bool,
    pub static_provider_names: Vec<String>,
    pub standing_services: Vec<StandingServiceRecord>,
    pub cleanup_facts: Option<RetainedCleanupFacts>,
}

impl SandboxFacts {
    #[allow(clippy::too_many_arguments)]
    pub fn new_created(
        incarnation_id: String,
        sandbox_id: String,
        sandbox_binding_ref: String,
        sandbox_integration_binding_ref: String,
        origin_physical_epoch: String,
        native_id: Option<String>,
        storage_ref: String,
        attachment_generation: u64,
        scope_digest: String,
        layout_digest: String,
        credential_view_custody: Option<StandingCustodyId>,
    ) -> Self {
        Self {
            incarnation_id,
            sandbox_id,
            sandbox_binding_ref,
            sandbox_integration_binding_ref,
            origin_physical_epoch,
            native_id,
            storage: SandboxStorageTuple {
                storage_ref,
                attachment_generation,
                scope_digest,
                layout_digest,
            },
            credential_view_custody,
            bridge_open: false,
            static_provider_names: Vec::new(),
            standing_services: Vec::new(),
            cleanup_facts: None,
        }
    }
}

impl SandboxFacts {
    /// R2 / H-P2: compares every admitted identity field including `layout_digest` and both
    /// binding refs before allowing publication or update of a target record.
    pub(super) fn matches_admitted_identity(&self, admitted: &Self) -> bool {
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
            .field(
                "has_credential_view",
                &self.credential_view_custody.is_some(),
            )
            .field("bridge_open", &self.bridge_open)
            .field("static_provider_names", &self.static_provider_names)
            .field("standing_services", &self.standing_services)
            .field("cleanup_facts", &self.cleanup_facts)
            .finish()
    }
}
