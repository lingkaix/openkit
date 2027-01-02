//! Machine-readable NanoHost object-exchange wire contract and canonical JSON helpers.
//!
//! Reads the routes, bounds and deadlines from the embedded `docs/core/nanohost-object-contract.json`,
//! so the Host holds no second copy of a value that Core and the Host share.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::LazyLock;

pub const OBJECT_SCHEMA_VERSION: u32 = 1;

/// The one source of the values that Core and this Host must agree on, fixed when the Host is built.
static OBJECT_CONTRACT: LazyLock<ObjectContract> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../docs/core/nanohost-object-contract.json"
    ))
    .expect("the embedded NanoHost object contract has every value that the Host enforces")
});

/// Routes, bounds and deadlines of the shared contract that this Host enforces.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectContract {
    pub exchange_path: String,
    pub byte_transfer_paths: ByteTransferPaths,
    pub bounds: ExchangeBounds,
    pub deadlines_ms: ClassDeadlines,
}

/// Object-addressed routes for bytes that never travel inside a snapshot.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ByteTransferPaths {
    pub build_input: String,
    pub import_source: String,
    pub export_upload: String,
    pub collect_checks: String,
    pub collect_upload: String,
}

/// Limits of one snapshot, its cadence, and the time in which a cancelled task has to join.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeBounds {
    pub max_snapshot_bytes: usize,
    pub max_objects: usize,
    pub objects_per_sandbox_budget: usize,
    pub exchange_interval_ms: u64,
    pub cancel_join_grace_ms: u64,
}

impl ExchangeBounds {
    /// Sandboxes whose objects fit into one snapshot.
    pub fn max_sandbox_slots(&self) -> usize {
        self.max_objects / self.objects_per_sandbox_budget
    }
}

/// How long one attempt of each operation may take, in milliseconds.
#[derive(Deserialize)]
pub struct ClassDeadlines {
    #[serde(rename = "image.acquire")]
    pub image_acquire: u64,
    #[serde(rename = "image.build")]
    pub image_build: u64,
    #[serde(rename = "image.inspect")]
    pub image_inspect: u64,
    #[serde(rename = "image.presence")]
    pub image_presence: u64,
    #[serde(rename = "sandbox.run")]
    pub sandbox_run: u64,
    #[serde(rename = "sandbox.release")]
    pub sandbox_release: u64,
    #[serde(rename = "storage.inspect")]
    pub storage_inspect: u64,
    #[serde(rename = "storage.purge")]
    pub storage_purge: u64,
    #[serde(rename = "transfer.import")]
    pub transfer_import: u64,
    #[serde(rename = "transfer.export")]
    pub transfer_export: u64,
    #[serde(rename = "transfer.collect")]
    pub transfer_collect: u64,
}

/// Returns the contract that Core and this Host share.
pub fn object_contract() -> &'static ObjectContract {
    &OBJECT_CONTRACT
}

/// Closed set of Host-reconciled object kinds.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HostObjectKind {
    Image,
    Sandbox,
    Storage,
    Transfer,
}

/// Monotonic per-object desire (`run < absent < forget`).
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HostObjectWant {
    Run = 0,
    Absent = 1,
    Forget = 2,
}

impl HostObjectWant {
    /// Returns true if transitioning from `self` to `next` is monotonic (`next >= self`).
    pub const fn allows_transition_to(self, next: Self) -> bool {
        (next as u8) >= (self as u8)
    }
}

/// Residue classification carried on `phase == "failed"`.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FailureResidue {
    None,
    Present,
    Unknown,
}

/// Session identity carried in `HostDesiredSet`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostSessionRef {
    pub physical_epoch: String,
    pub connection_generation: u64,
}

/// Session identity carried in `HostObjectInventory`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostInventorySession {
    pub physical_epoch: String,
    pub connection_generation: u64,
    pub receipt_store_id: String,
}

/// One desired object entry in `HostDesiredSet`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostDesiredObject {
    pub id: String,
    pub kind: HostObjectKind,
    pub want: HostObjectWant,
    pub spec: Value,
}

/// Complete Core -> Host desired-state snapshot returned by `POST /objects/exchange`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostDesiredSet {
    pub schema_version: u32,
    pub session: HostSessionRef,
    pub revision: u64,
    pub objects: Vec<HostDesiredObject>,
}

/// Egress grant for `image.build`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostImageBuildEgress {
    pub host: String,
    pub port: u16,
}

/// Strictly typed immutable specification for `kind == "image"`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "operation", rename_all = "lowercase", deny_unknown_fields)]
pub enum HostImageObjectSpec {
    Acquire {
        #[serde(rename = "imageReference")]
        image_reference: String,
    },
    Build {
        #[serde(rename = "contextRef")]
        context_ref: String,
        #[serde(rename = "contextDigest")]
        context_digest: String,
        #[serde(rename = "dockerfileDigest")]
        dockerfile_digest: String,
        #[serde(rename = "dockerfileByteLength")]
        dockerfile_byte_length: u64,
        arguments: BTreeMap<String, String>,
        #[serde(rename = "argumentsDigest")]
        arguments_digest: String,
        egress: Vec<HostImageBuildEgress>,
        #[serde(rename = "layerLimit")]
        layer_limit: u32,
        #[serde(rename = "outputLimitBytes")]
        output_limit_bytes: u64,
        #[serde(rename = "timeLimitSeconds")]
        time_limit_seconds: u64,
    },
    Inspect {
        #[serde(rename = "imageDigest")]
        image_digest: String,
    },
    Presence {
        #[serde(rename = "imageDigest")]
        image_digest: String,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HostImagePresence {
    Present,
    Absent,
    Unreadable,
}

#[derive(Debug, Serialize)]
pub struct HostImagePresenceResult {
    pub digest: String,
    pub presence: HostImagePresence,
}

/// Target mount entry inside `HostSandboxStorageSpec`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostSandboxStorageTargetSpec {
    pub target: String,
    pub volume_ref: String,
}

/// Storage attachment specification inside `HostSandboxObjectSpec`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostSandboxStorageSpec {
    pub attachment_generation: u64,
    pub layout_digest: String,
    pub scope_digest: String,
    pub storage_ref: String,
    pub targets: Vec<HostSandboxStorageTargetSpec>,
}

/// Strictly typed immutable specification for `kind == "sandbox"` (compare.md Correction 1).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostSandboxObjectSpec {
    pub incarnation_id: String,
    pub sandbox_id: String,
    pub attempt_id: String,
    pub lease_id: String,
    pub package_snapshot_id: String,
    pub backend_session_id: String,
    pub origin_physical_epoch: String,
    pub create_request_id: String,
    pub delete_request_id: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub bridge_open_request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub bridge_close_request_id: Option<String>,
    pub image_digest: String,
    pub sandbox_binding_ref: String,
    pub sandbox_integration_binding_ref: String,
    pub policy_intent: Value,
    pub storage: HostSandboxStorageSpec,
    pub create_input: Value,
}

/// Closed operation set for `kind == "storage"`.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HostStorageOperation {
    Inspect,
    Purge,
}

/// Strictly typed immutable specification for `kind == "storage"`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostStorageObjectSpec {
    pub operation: HostStorageOperation,
    pub storage_ref: String,
    pub attachment_generation: u64,
}

/// Closed entry kind for `transfer.import`.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HostTransferEntryKind {
    File,
    Directory,
}

/// Closed presence requirement for `transfer.export`.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HostTransferExportPresence {
    Required,
    Optional,
}

/// Closed purpose for `transfer.export`.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum HostTransferExportPurpose {
    Terminal,
    ArtifactSubmission,
}

/// Closed mode for `transfer.collect`.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HostTransferCollectMode {
    Baseline,
    Capture,
}

/// Strictly typed immutable specification for `kind == "transfer"` (R6: zero secrets or bulk bytes).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "operation", rename_all = "lowercase", deny_unknown_fields)]
pub enum HostTransferObjectSpec {
    Import {
        #[serde(rename = "incarnationId")]
        incarnation_id: String,
        #[serde(rename = "sandboxId")]
        sandbox_id: String,
        #[serde(rename = "attachmentGeneration")]
        attachment_generation: u64,
        slot: String,
        #[serde(rename = "relativePath")]
        relative_path: String,
        #[serde(rename = "entryKind")]
        entry_kind: HostTransferEntryKind,
        #[serde(skip_serializing_if = "Option::is_none", default)]
        executable: Option<bool>,
        #[serde(
            rename = "byteLength",
            skip_serializing_if = "Option::is_none",
            default
        )]
        byte_length: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none", default)]
        sha256: Option<String>,
        #[serde(
            rename = "credentialSlot",
            skip_serializing_if = "Option::is_none",
            default
        )]
        credential_slot: Option<bool>,
        #[serde(
            rename = "hasProviderBinding",
            skip_serializing_if = "Option::is_none",
            default
        )]
        has_provider_binding: Option<bool>,
    },
    Export {
        #[serde(rename = "incarnationId")]
        incarnation_id: String,
        #[serde(rename = "sandboxId")]
        sandbox_id: String,
        slot: String,
        #[serde(rename = "relativePath")]
        relative_path: String,
        presence: HostTransferExportPresence,
        purpose: HostTransferExportPurpose,
        #[serde(rename = "maxByteLength")]
        max_byte_length: u64,
        #[serde(
            rename = "terminalBarrierProved",
            skip_serializing_if = "Option::is_none",
            default
        )]
        terminal_barrier_proved: Option<bool>,
        #[serde(
            rename = "finalStatusAccepted",
            skip_serializing_if = "Option::is_none",
            default
        )]
        final_status_accepted: Option<bool>,
        #[serde(
            rename = "submissionRequestId",
            skip_serializing_if = "Option::is_none",
            default
        )]
        submission_request_id: Option<String>,
        #[serde(rename = "turnId", skip_serializing_if = "Option::is_none", default)]
        turn_id: Option<String>,
        #[serde(rename = "launchId", skip_serializing_if = "Option::is_none", default)]
        launch_id: Option<String>,
        #[serde(
            rename = "packageSnapshotId",
            skip_serializing_if = "Option::is_none",
            default
        )]
        package_snapshot_id: Option<String>,
        #[serde(rename = "leaseId", skip_serializing_if = "Option::is_none", default)]
        lease_id: Option<String>,
        #[serde(
            rename = "backendSessionId",
            skip_serializing_if = "Option::is_none",
            default
        )]
        backend_session_id: Option<String>,
    },
    Collect {
        #[serde(rename = "incarnationId")]
        incarnation_id: String,
        #[serde(rename = "sandboxId")]
        sandbox_id: String,
        mode: HostTransferCollectMode,
        #[serde(rename = "storageRef")]
        storage_ref: String,
        #[serde(rename = "scopeDigest")]
        scope_digest: String,
        #[serde(rename = "attachmentGeneration")]
        attachment_generation: u64,
        #[serde(rename = "workSlot")]
        work_slot: String,
        #[serde(rename = "collectionId")]
        collection_id: String,
        #[serde(rename = "acceptedBase")]
        accepted_base: Option<Value>,
        #[serde(rename = "lastCaptured")]
        last_captured: Option<Value>,
        #[serde(rename = "hasCredentialChecks")]
        has_credential_checks: bool,
        #[serde(rename = "attemptNonce")]
        attempt_nonce: String,
    },
}

/// Kernel-attested health reported on every `Sync` (only `healthy` renews the time that Core waits for this Host).
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HostHealthStatus {
    Healthy,
    Ending,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostHealth {
    pub status: HostHealthStatus,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub cause: Option<String>,
    pub owner_review_lag_ms: u64,
}

/// Typed absence proof attached to `phase == "absent"`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum HostObjectAbsenceProof {
    NeverStarted,
    ExactStop {
        #[serde(rename = "incarnationId")]
        incarnation_id: String,
        #[serde(rename = "sandboxId")]
        sandbox_id: String,
        #[serde(rename = "originPhysicalEpoch")]
        origin_physical_epoch: String,
        #[serde(rename = "observingPhysicalEpoch")]
        observing_physical_epoch: String,
        #[serde(rename = "writerObservation")]
        writer_observation: Value,
        #[serde(
            rename = "resourceSummary",
            skip_serializing_if = "Option::is_none",
            default
        )]
        resource_summary: Option<Value>,
    },
    EpochReplacement {
        #[serde(rename = "originPhysicalEpoch")]
        origin_physical_epoch: String,
        #[serde(rename = "observingPhysicalEpoch")]
        observing_physical_epoch: String,
        #[serde(rename = "fenceRef")]
        fence_ref: String,
    },
    OperatorFence {
        #[serde(rename = "attestationRef")]
        attestation_ref: String,
    },
}

/// Closed 8-phase object status reported by Host in `HostObjectInventory`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "phase", rename_all = "lowercase")]
pub enum HostObjectStatus {
    Queued {
        id: String,
        kind: HostObjectKind,
        #[serde(rename = "waitsFor")]
        waits_for: Vec<String>,
    },
    Attempting {
        id: String,
        kind: HostObjectKind,
        attempt: u64,
        step: String,
        #[serde(rename = "startedAtMs")]
        started_at_ms: u64,
        #[serde(rename = "deadlineMs")]
        deadline_ms: u64,
        #[serde(skip_serializing_if = "Option::is_none", default)]
        progress: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none", default)]
        facts: Option<Value>,
    },
    Running {
        id: String,
        kind: HostObjectKind,
        attempt: u64,
        facts: Value,
    },
    Succeeded {
        id: String,
        kind: HostObjectKind,
        attempt: u64,
        result: Value,
    },
    Failed {
        id: String,
        kind: HostObjectKind,
        attempt: u64,
        cause: String,
        residue: FailureResidue,
        #[serde(skip_serializing_if = "Option::is_none", default)]
        detail: Option<Value>,
    },
    Unknown {
        id: String,
        kind: HostObjectKind,
        attempt: u64,
        what: String,
        inspection: String,
        #[serde(skip_serializing_if = "Option::is_none", default)]
        detail: Option<Value>,
    },
    Releasing {
        id: String,
        kind: HostObjectKind,
        attempt: u64,
        step: String,
        #[serde(rename = "startedAtMs")]
        started_at_ms: u64,
        #[serde(rename = "deadlineMs")]
        deadline_ms: u64,
    },
    Absent {
        id: String,
        kind: HostObjectKind,
        proof: HostObjectAbsenceProof,
    },
}

/// Complete Host -> Core inventory snapshot sent on `POST /objects/exchange`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostObjectInventory {
    pub schema_version: u32,
    pub session: HostInventorySession,
    pub seq: u64,
    pub applied_revision: u64,
    pub health: HostHealth,
    pub objects: Vec<HostObjectStatus>,
}

/// Serializes any JSON value with recursive UTF-16 code-unit sorted object keys (matching
/// `@openkit/protocol`'s `canonicalJsonText`) so same-revision equality checks are exact.
pub fn canonical_json_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => {
            if *b {
                "true".to_string()
            } else {
                "false".to_string()
            }
        }
        Value::Number(n) => n.to_string(),
        Value::String(s) => serde_json::to_string(s).expect("string JSON serialization"),
        Value::Array(items) => {
            let mut out = String::from("[");
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&canonical_json_string(item));
            }
            out.push(']');
            out
        }
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|(left, _), (right, _)| left.encode_utf16().cmp(right.encode_utf16()));
            let mut out = String::from("{");
            for (index, (key, item)) in entries.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).expect("key JSON serialization"));
                out.push(':');
                out.push_str(&canonical_json_string(item));
            }
            out.push('}');
            out
        }
    }
}

/// Validates and decodes an image object spec strictly against the closed image contract.
pub fn parse_image_spec(value: &Value) -> Result<HostImageObjectSpec, &'static str> {
    let spec: HostImageObjectSpec =
        serde_json::from_value(value.clone()).map_err(|_| "image object spec invalid")?;
    match &spec {
        HostImageObjectSpec::Acquire { image_reference } => {
            if image_reference.is_empty()
                || image_reference.len() > 4096
                || image_reference.contains(['\r', '\n', '\0'])
            {
                return Err("image.acquire reference invalid");
            }
        }
        HostImageObjectSpec::Build {
            context_ref,
            context_digest,
            dockerfile_digest,
            dockerfile_byte_length,
            arguments_digest,
            layer_limit,
            output_limit_bytes,
            time_limit_seconds,
            ..
        } => {
            if context_ref.is_empty()
                || !is_sha256_digest(context_digest)
                || !is_sha256_digest(dockerfile_digest)
                || !is_sha256_digest(arguments_digest)
                || *dockerfile_byte_length == 0
                || *dockerfile_byte_length > 262_144
                || *layer_limit == 0
                || *output_limit_bytes == 0
                || *time_limit_seconds == 0
            {
                return Err("image.build spec invalid");
            }
        }
        HostImageObjectSpec::Presence { image_digest } => {
            if !is_sha256_digest(image_digest) {
                return Err("image.presence digest invalid");
            }
        }
        HostImageObjectSpec::Inspect { image_digest } => {
            if !is_sha256_digest(image_digest) {
                return Err("image.inspect digest invalid");
            }
        }
    }
    Ok(spec)
}

/// Validates and decodes a sandbox incarnation spec strictly against the closed sandbox contract.
pub fn parse_sandbox_spec(value: &Value) -> Result<HostSandboxObjectSpec, &'static str> {
    let spec: HostSandboxObjectSpec =
        serde_json::from_value(value.clone()).map_err(|_| "sandbox object spec invalid")?;
    let bounded = |s: &str| !s.is_empty() && s.len() <= 4096 && !s.contains(['\r', '\n', '\0']);
    if !bounded(&spec.incarnation_id)
        || !bounded(&spec.sandbox_id)
        || !bounded(&spec.attempt_id)
        || !bounded(&spec.lease_id)
        || !bounded(&spec.package_snapshot_id)
        || !bounded(&spec.backend_session_id)
        || !bounded(&spec.origin_physical_epoch)
        || !bounded(&spec.create_request_id)
        || !bounded(&spec.delete_request_id)
        || !is_sha256_digest(&spec.image_digest)
        || !bounded(&spec.sandbox_binding_ref)
        || !bounded(&spec.sandbox_integration_binding_ref)
        || !spec.policy_intent.is_object()
        || !spec.create_input.is_object()
        || spec.storage.attachment_generation == 0
        || !is_sha256_digest(&spec.storage.layout_digest)
        || !is_sha256_digest(&spec.storage.scope_digest)
        || !bounded(&spec.storage.storage_ref)
        || spec.storage.targets.is_empty()
    {
        return Err("sandbox object spec fields invalid");
    }
    Ok(spec)
}

/// Validates and decodes a storage operation spec strictly against the closed storage contract.
pub fn parse_storage_spec(value: &Value) -> Result<HostStorageObjectSpec, &'static str> {
    let spec: HostStorageObjectSpec =
        serde_json::from_value(value.clone()).map_err(|_| "storage object spec invalid")?;
    let bounded = !spec.storage_ref.is_empty()
        && spec.storage_ref.len() <= 4096
        && !spec.storage_ref.contains(['\r', '\n', '\0']);
    if !bounded
        || spec.attachment_generation == 0
        || spec.attachment_generation > 9_007_199_254_740_991
    {
        return Err("storage object spec fields invalid");
    }
    Ok(spec)
}

/// Validates and decodes a transfer operation spec strictly against the closed transfer contract.
pub fn parse_transfer_spec(value: &Value) -> Result<HostTransferObjectSpec, &'static str> {
    let spec: HostTransferObjectSpec =
        serde_json::from_value(value.clone()).map_err(|_| "transfer object spec invalid")?;
    let bounded = |s: &str| !s.is_empty() && s.len() <= 4096 && !s.contains(['\r', '\n', '\0']);
    match &spec {
        HostTransferObjectSpec::Import {
            incarnation_id,
            sandbox_id,
            attachment_generation,
            slot,
            relative_path,
            sha256,
            ..
        } => {
            if !bounded(incarnation_id)
                || !bounded(sandbox_id)
                || *attachment_generation == 0
                || *attachment_generation > 9_007_199_254_740_991
                || !bounded(slot)
                || !bounded(relative_path)
                || sha256.as_deref().is_some_and(|d| !is_sha256_digest(d))
            {
                return Err("transfer.import spec fields invalid");
            }
        }
        HostTransferObjectSpec::Export {
            incarnation_id,
            sandbox_id,
            slot,
            relative_path,
            max_byte_length,
            ..
        } => {
            if !bounded(incarnation_id)
                || !bounded(sandbox_id)
                || !bounded(slot)
                || !bounded(relative_path)
                || *max_byte_length == 0
            {
                return Err("transfer.export spec fields invalid");
            }
        }
        HostTransferObjectSpec::Collect {
            incarnation_id,
            sandbox_id,
            storage_ref,
            scope_digest,
            attachment_generation,
            work_slot,
            collection_id,
            attempt_nonce,
            ..
        } => {
            if !bounded(incarnation_id)
                || !bounded(sandbox_id)
                || !bounded(storage_ref)
                || !is_sha256_digest(scope_digest)
                || *attachment_generation == 0
                || *attachment_generation > 9_007_199_254_740_991
                || !bounded(work_slot)
                || !bounded(collection_id)
                || !bounded(attempt_nonce)
            {
                return Err("transfer.collect spec fields invalid");
            }
        }
    }
    Ok(spec)
}

/// Returns whether a string is a canonical lowercase `sha256:<64-hex>` digest.
pub fn is_sha256_digest(value: &str) -> bool {
    value.strip_prefix("sha256:").is_some_and(|hex| {
        hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

/// Returns the operation sub-kind string (`image.acquire`, `image.build`, etc.).
pub fn spec_operation_tag(kind: HostObjectKind, spec: &Value) -> &'static str {
    match kind {
        HostObjectKind::Image => match spec.get("operation").and_then(Value::as_str) {
            Some("acquire") => "image.acquire",
            Some("build") => "image.build",
            Some("inspect") => "image.inspect",
            Some("presence") => "image.presence",
            _ => "image.unknown",
        },
        HostObjectKind::Sandbox => "sandbox.run",
        HostObjectKind::Storage => match spec.get("operation").and_then(Value::as_str) {
            Some("inspect") => "storage.inspect",
            Some("purge") => "storage.purge",
            _ => "storage.unknown",
        },
        HostObjectKind::Transfer => match spec.get("operation").and_then(Value::as_str) {
            Some("import") => "transfer.import",
            Some("export") => "transfer.export",
            Some("collect") => "transfer.collect",
            _ => "transfer.unknown",
        },
    }
}

/// Returns how long one attempt of this object may take, in milliseconds.
pub fn class_deadline_ms(kind: HostObjectKind, spec: &Value) -> u64 {
    let deadlines = &object_contract().deadlines_ms;
    match spec_operation_tag(kind, spec) {
        "image.acquire" => deadlines.image_acquire,
        "image.build" => deadlines.image_build,
        "image.presence" => deadlines.image_presence,
        "sandbox.run" => deadlines.sandbox_run,
        "storage.inspect" => deadlines.storage_inspect,
        "storage.purge" => deadlines.storage_purge,
        "transfer.import" => deadlines.transfer_import,
        "transfer.export" => deadlines.transfer_export,
        "transfer.collect" => deadlines.transfer_collect,
        _ => deadlines.image_inspect,
    }
}

/// Computes the exact set of named resource pools required to start an object (all-or-nothing).
pub fn required_pools_for_object(id: &str, kind: HostObjectKind, spec: &Value) -> Vec<String> {
    let mut pools = vec![format!("obj:{id}")];
    match kind {
        HostObjectKind::Image => match spec.get("operation").and_then(Value::as_str) {
            Some("acquire") | Some("build") => pools.push("exec:image".to_string()),
            Some("inspect") | Some("presence") => {
                // Read-only image inspection uses only obj:<id> and never blocks behind slow pulls/builds.
            }
            _ => pools.push("exec:image".to_string()),
        },
        HostObjectKind::Sandbox => {
            pools.push("slot:sandbox".to_string());
            if let Some(incarnation_id) = spec
                .get("incarnationId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                pools.push(format!("sandbox-io:{incarnation_id}"));
            }
            if let Some(storage_ref) = spec
                .get("storage")
                .and_then(|s| s.get("storageRef"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                pools.push(format!("vol:{storage_ref}"));
            }
        }
        HostObjectKind::Storage => match spec.get("operation").and_then(Value::as_str) {
            Some("purge") => {
                pools.push("exec:storage".to_string());
                if let Some(storage_ref) = spec.get("storageRef").and_then(Value::as_str) {
                    pools.push(format!("vol:{storage_ref}"));
                    pools.push(format!("vol-purge:{storage_ref}"));
                }
            }
            Some("inspect") => {
                if let Some(storage_ref) = spec.get("storageRef").and_then(Value::as_str) {
                    pools.push(format!("vol-read:{storage_ref}"));
                }
            }
            _ => {}
        },
        HostObjectKind::Transfer => {
            pools.push("exec:transfer".to_string());
            if let Some(incarnation_id) = spec.get("incarnationId").and_then(Value::as_str) {
                pools.push(format!("sandbox-io:{incarnation_id}"));
            }
        }
    }
    pools
}
