//! NanoHost service binary entrypoint.
//!
//! This crate is the sole NanoHost Rust application. Internal role modules
//! mark responsibility boundaries inside one binary; they are not separate
//! crates or public interfaces.

mod credential_carrier;
mod credential_slots;
mod environment_provider;
mod epoch_coordinator;
#[cfg(not(test))]
mod epoch_evidence;
mod file_transfer;
mod filesystem_capacity;
mod image_acquisition;
mod image_store;
mod image_store_cli;
mod live_inspection;
mod nanocore_session;
#[allow(dead_code)] // Staged until the desired-set owner supplies admitted incarnation rows.
mod openshell_address;
mod openshell_client;
mod openshell_policy;
// Static #604 Slice 4 is activated; delegated refresh remains dormant.
#[allow(dead_code)]
mod openshell_provider;
mod openshell_provider_delivery;
#[allow(dead_code)]
mod openshell_provider_evidence;
#[allow(dead_code)]
mod openshell_provider_policy;
#[allow(dead_code)]
mod openshell_provider_refresh;

use openshell_policy::render_sandbox_policy;
mod openshell_release;
mod persistent_volume;
mod resource_summary;
mod sandbox_bridge;
mod start_barrier;
mod telemetry;
mod workspace_collect;

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::read_to_string;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use credential_slots::{CredentialSelectionContext, SlotPairPaths};
use epoch_coordinator::{
    DockerImageBackend, EpochCoordinator, EpochFault, EpochPlan, RuntimeBackend, RuntimeEffectKind,
    STARTUP_READINESS_HARD_LIMIT, configured_backend, resolve_epoch_nameservers,
};
use epoch_evidence::{
    AbsentEpochTrigger, EVIDENCE_ROOT, EpochEvidenceWriter, EpochInvalidationTrigger,
    REBUILD_HARD_LIMIT, RebuildMarker, measure_fence_to_ready,
};
use image_acquisition::BuildDefinition;
use image_store::ImageStore;
use nanocore_session::{
    OuterSessionDisposition, OuterSessionFailure, OuterSessionOperation, OuterSessionStage,
    PolledEffectCommand, TlsTrustMaterial, VerifiedSessionTransport,
};
use openshell_client::{
    LifecycleEffectKind, LifecycleEffectRequest, NanoHostOpenShellClient, WorkerBootstrapRequest,
};
use openshell_sdk::SandboxSpec;
use openshell_sdk::raw::proto::SandboxPolicy;
use persistent_volume::{PersistentVolumeStore, StorageAttachmentRequest, StorageTargetBinding};
use sandbox_bridge::{
    FILE_EFFECT_MAX_BYTES, FileEffectKind, FileEffectPresence, FileEffectRequest,
    RetainedExportResult,
};

/// Identifies an import failure whose local owner permits typed settlement.
fn is_definite_import_failure(command: &PolledEffectCommand, error: &str) -> bool {
    command.kind == RuntimeEffectKind::ImportReference
        && (command.admission_failure.is_some()
            || error == epoch_coordinator::REFERENCE_IMPORT_CLEANUP_PROVED_FAILURE)
}

/// Only the storage owner's failures after proved cleanup can settle without ending the Epoch.
fn is_definite_seed_failure(command: &PolledEffectCommand, error: &str) -> bool {
    command.kind == RuntimeEffectKind::CreateSandbox
        && matches!(
            error,
            persistent_volume::IMAGE_SEED_REJECTED
                | persistent_volume::IMAGE_SEED_COPY_FAILED
                | persistent_volume::IMAGE_SEED_EXTRACTION_FAILED
        )
}

/// Only complete create cleanup permits request-scoped failure without ending the Epoch.
fn is_definite_create_failure(command: &PolledEffectCommand, error: &str) -> bool {
    command.kind == RuntimeEffectKind::CreateSandbox
        && matches!(
            error,
            epoch_coordinator::SANDBOX_CREATE_CLEANUP_PROVED_FAILURE
                | epoch_coordinator::SANDBOX_CREATE_PRE_MUTATION_STORAGE_REFUSAL
                | "sandbox original storage binding refused"
        )
}

/// Parsed and verified NanoHost outer-session deployment inputs.
struct NanoHostSessionInputs {
    rendezvous_url: String,
    selection_context: CredentialSelectionContext,
    slot_paths: SlotPairPaths,
    transport: VerifiedSessionTransport,
    /// Fixed marker owner; test fixtures bind it to their private root.
    rebuild_marker: PathBuf,
}

/// Delay between failed successor connection attempts.
const OUTER_SESSION_RECONNECT_DELAY: Duration = Duration::from_millis(250);

/// Delay after one complete fair cycle returns no pending effect.
const EFFECT_POLL_IDLE_DELAY: Duration = Duration::from_millis(100);

/// Parses and validates the sole `/etc/openkit/nanohost.env` projection.
///
/// # Errors
///
/// Returns a bounded non-secret error for a missing, empty, unknown, relative,
/// duplicate, downgrade, or invalid trust input. Raw Token environment keys are
/// rejected; only the declared slot files may contain credential material.
fn parse_nanohost_session_inputs(
    environment: &BTreeMap<String, String>,
) -> Result<NanoHostSessionInputs, &'static str> {
    const REQUIRED_KEYS: [&str; 7] = [
        "OPENKIT_NANOHOST_IDENTITY_ID",
        "OPENKIT_NANOHOST_DEPLOYMENT_ID",
        "OPENKIT_NANOHOST_NANOCORE_RENDEZVOUS_URL",
        "OPENKIT_NANOHOST_TOKEN_SLOT_A_SECRET_FILE",
        "OPENKIT_NANOHOST_TOKEN_SLOT_A_COMPANION_FILE",
        "OPENKIT_NANOHOST_TOKEN_SLOT_B_SECRET_FILE",
        "OPENKIT_NANOHOST_TOKEN_SLOT_B_COMPANION_FILE",
    ];
    const OPTIONAL_CA_KEY: &str = "OPENKIT_NANOHOST_NANOCORE_CA_FILE";
    for key in environment
        .keys()
        .filter(|key| key.starts_with("OPENKIT_NANOHOST_"))
    {
        if !REQUIRED_KEYS.contains(&key.as_str()) && key != OPTIONAL_CA_KEY {
            return Err("nanohost session environment key rejected");
        }
    }
    let required = |key: &str| -> Result<String, &'static str> {
        environment
            .get(key)
            .filter(|value| !value.is_empty() && value.trim() == value.as_str())
            .cloned()
            .ok_or("nanohost session input missing or empty")
    };
    let identity_id = required("OPENKIT_NANOHOST_IDENTITY_ID")?;
    let deployment_id = required("OPENKIT_NANOHOST_DEPLOYMENT_ID")?;
    let rendezvous_url = required("OPENKIT_NANOHOST_NANOCORE_RENDEZVOUS_URL")?;
    let slot_paths = SlotPairPaths {
        slot_a_secret: PathBuf::from(required("OPENKIT_NANOHOST_TOKEN_SLOT_A_SECRET_FILE")?),
        slot_a_companion: PathBuf::from(required("OPENKIT_NANOHOST_TOKEN_SLOT_A_COMPANION_FILE")?),
        slot_b_secret: PathBuf::from(required("OPENKIT_NANOHOST_TOKEN_SLOT_B_SECRET_FILE")?),
        slot_b_companion: PathBuf::from(required("OPENKIT_NANOHOST_TOKEN_SLOT_B_COMPANION_FILE")?),
    };
    let slot_references = [
        &slot_paths.slot_a_secret,
        &slot_paths.slot_a_companion,
        &slot_paths.slot_b_secret,
        &slot_paths.slot_b_companion,
    ];
    if slot_references.iter().any(|path| !path.is_absolute())
        || slot_references
            .iter()
            .enumerate()
            .any(|(index, path)| slot_references[..index].contains(path))
    {
        return Err("nanohost credential slot references invalid");
    }
    let trust = match environment.get(OPTIONAL_CA_KEY) {
        None => TlsTrustMaterial::Platform,
        Some(reference) if Path::new(reference).is_absolute() && !reference.is_empty() => {
            TlsTrustMaterial::ConfiguredRef {
                reference: reference.clone(),
            }
        }
        Some(_) => return Err("nanohost configured CA reference invalid"),
    };
    let transport = nanocore_session::prepare_verified_session_transport(&rendezvous_url, &trust)
        .map_err(|_| "nanohost rendezvous or trust input invalid")?;
    Ok(NanoHostSessionInputs {
        rebuild_marker: PathBuf::from(epoch_evidence::REBUILD_FENCE_STARTED_PATH),
        rendezvous_url,
        selection_context: CredentialSelectionContext {
            identity_id,
            deployment_id,
        },
        slot_paths,
        transport,
    })
}

/// Selects the registered Host from declared deployment slots, never from the configured name.
fn registered_session_credentials(
    inputs: &NanoHostSessionInputs,
) -> Option<(
    CredentialSelectionContext,
    nanocore_session::CredentialPresentationOutcome,
)> {
    let context = credential_slots::registered_host_context(
        &inputs.slot_paths,
        &inputs.selection_context.deployment_id,
    )?;
    let presentation =
        nanocore_session::select_and_present_credential(&inputs.slot_paths, &context);
    Some((context, presentation))
}

/// One completed effect retained until its matching result is acknowledged.
enum ExecutedEffectResult {
    /// Existing bounded JSON result, including the exact optional-export absence fact.
    Json(serde_json::Value),
    /// Complete verified raw export tuple eligible for exact successor resend.
    FileExport(RetainedExportResult),
    /// `workspace.collect` file-data result, either exact JSON or the candidate body.
    WorkspaceCollect(workspace_collect::WorkspaceCollectDelivery),
}

/// Exit status for a terminal credential hold.
///
/// `RestartPreventExitStatus=` in the service unit uses this same value so
/// systemd leaves the service stopped. The hold is credential unavailability
/// or an admission HTTP 401 that rejected the presented credential. The safe
/// cause keeps the existing fixed reason, so authentication causes stay
/// indistinguishable. Every other admission rejection, including HTTP 409,
/// and every pre-admission connection failure stays restartable.
const CREDENTIAL_HELD_EXIT_STATUS: i32 = 78;

/// Bounded process-exit diagnostics from startup or the outer session.
enum NanoHostRunFailure {
    /// Existing fixed startup or Runtime Epoch message.
    Bounded(&'static str),
    /// Exact closed outer-session classification.
    OuterSession(OuterSessionFailure),
}

impl From<&'static str> for NanoHostRunFailure {
    /// Preserves one existing fixed bounded failure message.
    fn from(message: &'static str) -> Self {
        Self::Bounded(message)
    }
}

impl From<OuterSessionFailure> for NanoHostRunFailure {
    /// Preserves one exact terminal outer-session classification.
    fn from(failure: OuterSessionFailure) -> Self {
        Self::OuterSession(failure)
    }
}

impl NanoHostRunFailure {
    /// Maps the two credential holds to status 78 and every other failure to 1.
    fn process_exit_status(&self) -> i32 {
        match self {
            Self::OuterSession(failure)
                if failure.disposition() == OuterSessionDisposition::Terminal
                    && (failure.reason() == "outer-session credential unavailable"
                        || (failure.reason() == "outer-session admission rejected"
                            && failure.status() == Some(401))) =>
            {
                CREDENTIAL_HELD_EXIT_STATUS
            }
            Self::Bounded(_) | Self::OuterSession(_) => 1,
        }
    }
}

impl std::fmt::Display for NanoHostRunFailure {
    /// Preserves the closed classification and adds its already-redacted static cause.
    ///
    /// Raw upstream errors may contain credentials or request values, so the cause
    /// uses only the session owner's fixed reason, never an upstream Display.
    /// An observed member failure appends that monitor's closed subject and
    /// observation tokens, and no status that was not observed.
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Bounded(message) => formatter.write_str(message),
            Self::OuterSession(failure) => {
                std::fmt::Display::fmt(failure, formatter)?;
                write!(
                    formatter,
                    "\nnanohost outer session cause: kind={} message={:?}",
                    failure.reason().replace(' ', "_"),
                    failure.reason(),
                )?;
                if let Some(member_failure) = failure.member_failure() {
                    write!(formatter, " {}", member_failure.journal_tokens())?;
                }
                Ok(())
            }
        }
    }
}

/// Parses the bounded secret-bearing environment used only by one Sandbox creation effect.
fn parse_sandbox_environment(
    value: Option<&serde_json::Value>,
) -> Result<HashMap<String, String>, &'static str> {
    let Some(value) = value else {
        return Ok(HashMap::new());
    };
    let object = value
        .as_object()
        .filter(|entries| entries.len() <= 128)
        .ok_or("sandbox environment invalid")?;
    let mut environment = HashMap::with_capacity(object.len());
    for (name, value) in object {
        let mut bytes = name.bytes();
        let first = bytes.next().ok_or("sandbox environment invalid")?;
        if !(first.is_ascii_alphabetic() || first == b'_')
            || !bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        {
            return Err("sandbox environment invalid");
        }
        let value = value
            .as_str()
            .filter(|value| value.len() <= 65_536 && !value.contains('\0'))
            .ok_or("sandbox environment invalid")?;
        environment.insert(name.clone(), value.to_string());
    }
    Ok(environment)
}

/// Parses one Core-owned storage association without admitting host paths.
fn parse_storage_attachment(
    value: Option<&serde_json::Value>,
) -> Result<StorageAttachmentRequest, &'static str> {
    let object = value
        .and_then(serde_json::Value::as_object)
        .filter(|object| {
            object.len() == 5
                && [
                    "storageRef",
                    "scopeDigest",
                    "attachmentGeneration",
                    "layoutDigest",
                    "targets",
                ]
                .iter()
                .all(|key| object.contains_key(*key))
        })
        .ok_or("sandbox storage attachment invalid")?;
    let string = |name| {
        object
            .get(name)
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.is_empty() && !value.chars().any(char::is_control))
            .map(str::to_string)
            .ok_or("sandbox storage attachment invalid")
    };
    let targets = object
        .get("targets")
        .and_then(serde_json::Value::as_array)
        .filter(|targets| !targets.is_empty() && targets.len() <= 32)
        .ok_or("sandbox storage targets invalid")?
        .iter()
        .map(|target| {
            let target = target
                .as_object()
                .filter(|target| {
                    target.len() == 2
                        && target.contains_key("target")
                        && target.contains_key("volumeRef")
                })
                .ok_or("sandbox storage target invalid")?;
            Ok(StorageTargetBinding {
                target: target
                    .get("target")
                    .and_then(serde_json::Value::as_str)
                    .ok_or("sandbox storage target invalid")?
                    .to_string(),
                volume_ref: target
                    .get("volumeRef")
                    .and_then(serde_json::Value::as_str)
                    .ok_or("sandbox storage target invalid")?
                    .to_string(),
            })
        })
        .collect::<Result<Vec<_>, &'static str>>()?;
    Ok(StorageAttachmentRequest {
        storage_ref: string("storageRef")?,
        scope_digest: string("scopeDigest")?,
        attachment_generation: object
            .get("attachmentGeneration")
            .and_then(serde_json::Value::as_u64)
            .filter(|generation| *generation > 0 && *generation <= 9_007_199_254_740_991)
            .ok_or("sandbox storage attachment generation invalid")?,
        layout_digest: string("layoutDigest")?,
        targets,
    })
}

/// Requires every retained mount target to be writable under the admitted policy.
fn storage_targets_allowed(policy: &SandboxPolicy, storage: &StorageAttachmentRequest) -> bool {
    policy.filesystem.as_ref().is_some_and(|filesystem| {
        storage.targets.iter().all(|binding| {
            filesystem
                .read_write
                .iter()
                .any(|grant| Path::new(&binding.target).starts_with(grant))
        })
    })
}

/// Projects lifecycle state and admits resource observations only on Sandbox deletion.
fn sandbox_lifecycle_result(
    kind: RuntimeEffectKind,
    sandbox_id: &str,
    output: epoch_coordinator::LifecycleEffectOutput,
) -> serde_json::Value {
    let mut result = serde_json::json!({"sandboxId": sandbox_id, "state": output.state});
    if kind == RuntimeEffectKind::CreateSandbox
        && let Some(native_id) = output.provider_native_id
    {
        result["providerNativeId"] = native_id.into();
    }
    if kind == RuntimeEffectKind::DeleteSandbox
        && let Some(summary) = output.resource_summary
    {
        result["resourceSummary"] = summary;
    }
    result
}

/// Matches Core's recursive UTF-16 key ordering; closed Create numbers are safe integers.
/// Arrays keep order. Re-rendering a policy or hashing the final SDK request would bind a different intent.
fn canonical_create_payload(value: &serde_json::Value) -> Result<String, &'static str> {
    use serde_json::Value;
    let refused = "sandbox original storage binding refused";
    match value {
        Value::Object(object) => {
            let mut entries = object.iter().collect::<Vec<_>>();
            entries.sort_by(|(left, _), (right, _)| left.encode_utf16().cmp(right.encode_utf16()));
            let fields = entries
                .into_iter()
                .map(|(key, value)| {
                    Ok(format!(
                        "{}:{}",
                        serde_json::to_string(key).map_err(|_| refused)?,
                        canonical_create_payload(value)?
                    ))
                })
                .collect::<Result<Vec<_>, &'static str>>()?;
            Ok(format!("{{{}}}", fields.join(",")))
        }
        Value::Array(values) => Ok(format!(
            "[{}]",
            values
                .iter()
                .map(canonical_create_payload)
                .collect::<Result<Vec<_>, _>>()?
                .join(",")
        )),
        Value::Number(number)
            if !number.as_u64().is_some_and(|v| v <= 9_007_199_254_740_991)
                && !number.as_i64().is_some_and(|v| {
                    (-9_007_199_254_740_991..=9_007_199_254_740_991).contains(&v)
                }) =>
        {
            Err(refused)
        }
        _ => serde_json::to_string(value).map_err(|_| refused),
    }
}

/// Frozen Core-helper vector includes UTF-16 ordering that differs from Rust scalar ordering.
#[test]
fn c1_create_digest_matches_core_key_order_and_preserves_array_order() {
    use sha2::{Digest, Sha256};
    let value =
        serde_json::json!({ "array": [{ "z": 2, "a": 1 }, 4], "\u{e000}": 1, "\u{10000}": 2 });
    let encoded = canonical_create_payload(&value).unwrap();
    // Generated by the unchanged public TS helper, not this Rust renderer.
    assert_eq!(
        format!("{:x}", Sha256::digest(encoded.as_bytes())),
        "cc16d7922e1e0459e192a109e01bfd0bc376b40ba23ddeb67b2dd136ac3b16bd"
    );
    let mut changed = value;
    changed["array"].as_array_mut().unwrap().reverse();
    assert_ne!(canonical_create_payload(&changed).unwrap(), encoded);
}

/// Verifies frozen Create intent and the live provider before image reads, retained writes or lifecycle calls.
/// This is not a Host first-delivery grant: the authenticated Core sender separately owns that proof.
fn check_original_create(
    coordinator: &EpochCoordinator,
    command: &PolledEffectCommand,
    original: &openshell_address::OriginalPlacement<'_>,
) -> Result<tokio::time::Instant, &'static str> {
    use sha2::{Digest, Sha256};
    let refused = "sandbox original storage binding refused";
    let mut payload = command.input.as_object().ok_or(refused)?.clone();
    payload.remove("placement");
    let request_id = payload.remove("requestId");
    let digest = format!(
        "sha256:{:x}",
        Sha256::digest(canonical_create_payload(&serde_json::Value::Object(payload))?.as_bytes())
    );
    let storage = command.input.get("storage").ok_or(refused)?;
    if original.scope.host_epoch != coordinator.physical_epoch() {
        return Err(crate::epoch_coordinator::STORAGE_WRITE_EPOCH_FENCED);
    }
    if original.release_proof_ref.is_some()
        || original.native_id.is_some()
        || original.create_operation != command.request_id
        || request_id.as_ref().and_then(serde_json::Value::as_str)
            != Some(command.request_id.as_str())
        || command
            .input
            .get("leaseId")
            .and_then(serde_json::Value::as_str)
            != Some(original.create_attempt)
        || digest != original.payload_digest
        || storage
            .get("storageRef")
            .and_then(serde_json::Value::as_str)
            != Some(original.storage_ref)
        || storage
            .get("attachmentGeneration")
            .and_then(serde_json::Value::as_u64)
            != Some(original.writer_generation)
    {
        return Err(refused);
    }
    let stamp = original
        .deadline
        .parse::<prost_types::Timestamp>()
        .map_err(|_| refused)?;
    let absolute = SystemTime::UNIX_EPOCH
        .checked_add(Duration::new(
            u64::try_from(stamp.seconds).map_err(|_| refused)?,
            stamp.nanos as u32,
        ))
        .ok_or(refused)?;
    let monotonic = tokio::time::Instant::now();
    let remaining = absolute
        .duration_since(SystemTime::now())
        .map_err(|_| refused)?;
    if remaining.is_zero() {
        return Err(refused);
    }
    let deadline = monotonic.checked_add(remaining).ok_or(refused)?;
    let live = coordinator
        .provider_readiness(deadline)
        .map_err(|_| refused)?;
    if live.provider_gateway_ref() != original.scope.gateway
        || live.provider_workspace() != original.scope.workspace
        || live.provider_mapping_version() != original.mapping_version
        || live.create_principal_ref() != original.principal_ref
    {
        return Err(refused);
    }
    if tokio::time::Instant::now() >= deadline {
        return Err(refused);
    }
    Ok(deadline)
}

/// Calls the one existing local owner selected by a fixed effect path.
///
/// # Errors
///
/// Rejects missing or malformed operation-specific input and preserves the
/// underlying owner's bounded failure instead of fabricating success.
fn execute_effect_command(
    coordinator: &mut EpochCoordinator,
    command: &mut PolledEffectCommand,
) -> Result<ExecutedEffectResult, &'static str> {
    let mut observation = telemetry::Observation::start(
        if matches!(
            command.kind,
            RuntimeEffectKind::OpenBridge | RuntimeEffectKind::CloseBridge
        ) {
            "nanohost.bridge"
        } else {
            "nanohost.effect"
        },
        &command.trace_context,
        vec![opentelemetry::KeyValue::new(
            "openkit.operation",
            OuterSessionOperation::from(command.kind).as_str(),
        )],
        Some(coordinator.startup_context()),
    );
    command.trace_context = observation.context();
    // This owner is synchronous. Never retain an attached context across an await.
    let _active = command.trace_context.clone().attach();
    if let Some(reason) = command.admission_failure {
        return Err(reason);
    }
    let string = |name: &str| {
        command
            .input
            .get(name)
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.is_empty() && !value.contains(['\r', '\n', '\0']))
            .ok_or("effect command field invalid")
    };
    let result = match command.kind {
        RuntimeEffectKind::CreateSandbox
        | RuntimeEffectKind::DeleteSandbox
        | RuntimeEffectKind::CloseBridge => {
            if command.kind == RuntimeEffectKind::CreateSandbox
                && command.input.as_object().is_none_or(|object| {
                    object.keys().any(|key| {
                        ![
                            "backendSessionId",
                            "credentialBindings",
                            "environment",
                            "imageDigest",
                            "leaseId",
                            "packageSnapshotId",
                            "policyIntent",
                            "placement",
                            "requestId",
                            "storage",
                        ]
                        .contains(&key.as_str())
                    })
                })
            {
                return Err("sandbox.create contains unowned field");
            }
            let original_record = command
                .input
                .get("placement")
                .ok_or("sandbox original storage binding refused")?;
            let original =
                crate::openshell_address::OriginalPlacement::from_record(original_record)
                    .map_err(|_| "sandbox original storage binding refused")?;
            let create_deadline = if command.kind == RuntimeEffectKind::CreateSandbox {
                Some(check_original_create(coordinator, command, &original)?)
            } else {
                None
            };
            let sandbox_id = if command.kind == RuntimeEffectKind::CreateSandbox {
                original.address
            } else {
                string("sandboxId")?
            };
            let kind = match command.kind {
                RuntimeEffectKind::CreateSandbox => LifecycleEffectKind::CreateSandbox,
                RuntimeEffectKind::DeleteSandbox => LifecycleEffectKind::DeleteSandbox,
                RuntimeEffectKind::CloseBridge => LifecycleEffectKind::CloseBridge,
                _ => unreachable!("closed lifecycle branch"),
            };
            let request = LifecycleEffectRequest::new(
                &command.request_id,
                string("leaseId")?,
                sandbox_id,
                kind,
            );
            let credential_bindings = if command.kind == RuntimeEffectKind::CreateSandbox {
                credential_carrier::parse_bindings(command.input.get("credentialBindings"))?
            } else {
                Vec::new()
            };
            let create_spec = if command.kind == RuntimeEffectKind::CreateSandbox {
                Some(SandboxSpec {
                    name: Some(sandbox_id.to_string()),
                    image: Some(string("imageDigest")?.to_string()),
                    // The original-bound adapter is the sole producer of reserved reverse labels.
                    labels: HashMap::new(),
                    environment: parse_sandbox_environment(command.input.get("environment"))?,
                    providers: Vec::new(),
                    gpu: false,
                    ..Default::default()
                })
            } else {
                None
            };
            let create_policy = if command.kind == RuntimeEffectKind::CreateSandbox {
                Some(render_sandbox_policy(
                    command
                        .input
                        .get("policyIntent")
                        .ok_or("sandbox policy missing")?,
                )?)
            } else {
                None
            };
            let storage_attachment = if command.kind == RuntimeEffectKind::CreateSandbox {
                Some(parse_storage_attachment(command.input.get("storage"))?)
            } else {
                None
            };
            let mut storage_mounts = if let Some(storage) = &storage_attachment {
                if !create_policy
                    .as_ref()
                    .is_some_and(|policy| storage_targets_allowed(policy, storage))
                {
                    return Err("sandbox storage targets not writable by policy");
                }
                // The authenticated Core sender owns first-delivery proof. This receiver has already
                // checked the exact original, its current Epoch, payload, storage, deadline and live principal.
                let admission = if original.writer_generation == 1 {
                    crate::persistent_volume::StorageAttachAdmission::AuthorizedFirstCreate
                } else {
                    crate::persistent_volume::StorageAttachAdmission::ExistingOnly
                };
                coordinator.prepare_storage(
                    sandbox_id,
                    string("imageDigest")?,
                    storage,
                    &original,
                    admission,
                )?
            } else {
                Vec::new()
            };
            if command.kind == RuntimeEffectKind::CreateSandbox {
                coordinator.prepare_credentials(
                    sandbox_id,
                    string("imageDigest")?,
                    credential_bindings,
                    &mut storage_mounts,
                )?;
            }
            let state = coordinator
                .execute_lifecycle_effect(
                    &request,
                    create_spec,
                    create_policy,
                    storage_mounts,
                    None,
                    (&original, create_deadline),
                )
                .map_err(|error| match error {
                    environment_provider::LifecycleEffectError::CreateCleanupProved => {
                        epoch_coordinator::SANDBOX_CREATE_CLEANUP_PROVED_FAILURE
                    }
                    environment_provider::LifecycleEffectError::Epoch(_) => {
                        "lifecycle effect failed"
                    }
                })?;
            if command.kind == RuntimeEffectKind::CreateSandbox
                && state
                    .provider_native_id
                    .as_deref()
                    .is_none_or(|id| id.is_empty() || id.contains(['\r', '\n', '\0']))
            {
                return Err("sandbox native Create observation unavailable");
            }
            let mut result = sandbox_lifecycle_result(command.kind, sandbox_id, state);
            if let Some(storage) = storage_attachment {
                let inspection = coordinator
                    .inspect_storage(&storage.storage_ref, storage.attachment_generation);
                if inspection.get("state").and_then(serde_json::Value::as_str) != Some("attached")
                    || inspection
                        .get("attachment")
                        .and_then(|attachment| attachment.get("sandboxId"))
                        .and_then(serde_json::Value::as_str)
                        != Some(sandbox_id)
                {
                    return Err("sandbox storage attachment proof unavailable");
                }
                result
                    .as_object_mut()
                    .expect("lifecycle result object")
                    .insert(
                        "storage".to_string(),
                        serde_json::json!({
                            "storageRef": storage.storage_ref,
                            "attachmentGeneration": storage.attachment_generation,
                            "scopeDigest": inspection.get("scopeDigest"),
                            "layoutDigest": inspection.get("layoutDigest"),
                            "targets": inspection.get("targets"),
                        }),
                    );
            }
            Ok(ExecutedEffectResult::Json(result))
        }
        RuntimeEffectKind::OpenBridge => {
            let sandbox_integration_binding_ref =
                string("sandboxIntegrationBindingRef")?.to_string();
            let original = openshell_address::OriginalPlacement::from_record(
                command
                    .input
                    .get("placement")
                    .ok_or("sandbox original storage binding refused")?,
            )
            .map_err(|_| "sandbox original storage binding refused")?;
            let sandbox_id = original.address.to_string();
            let request = LifecycleEffectRequest::new(
                &command.request_id,
                &sandbox_integration_binding_ref,
                &sandbox_id,
                LifecycleEffectKind::OpenBridge,
            );
            let bootstrap = WorkerBootstrapRequest {
                sandbox_id: sandbox_id.clone(),
                request_id: command.request_id.clone(),
                sandbox_integration_binding_ref,
                sandbox_binding_ref: string("sandboxBindingRef")?.to_string(),
            };
            let state = coordinator
                .execute_lifecycle_effect(
                    &request,
                    None,
                    None,
                    Vec::new(),
                    Some(bootstrap),
                    (&original, None),
                )
                .map_err(|_| "bridge.open failed or unknown")?;
            Ok(ExecutedEffectResult::Json(serde_json::json!({
                "accepted": true,
                "integrationReady": true,
                "state": state.state,
            })))
        }
        RuntimeEffectKind::AcquireImage => {
            let evidence =
                coordinator.acquire_image(&command.request_id, string("imageReference")?)?;
            Ok(ExecutedEffectResult::Json(serde_json::json!({
                "digest": evidence.resulting_digest(),
            })))
        }
        RuntimeEffectKind::BuildImage => {
            let context_ref = string("contextRef")?.to_string();
            let arguments = command
                .input
                .get("arguments")
                .and_then(serde_json::Value::as_object)
                .ok_or("image.build arguments invalid")?
                .iter()
                .map(|(key, value)| {
                    value
                        .as_str()
                        .map(|value| (key.clone(), value.to_string()))
                        .ok_or("image.build argument invalid")
                })
                .collect::<Result<Vec<_>, _>>()?;
            let egress_grants = command
                .input
                .get("egress")
                .and_then(serde_json::Value::as_array)
                .ok_or("image.build egress invalid")?
                .iter()
                .map(|grant| {
                    let host = grant
                        .get("host")
                        .and_then(serde_json::Value::as_str)
                        .ok_or("image.build egress host invalid")?;
                    let port = grant
                        .get("port")
                        .and_then(serde_json::Value::as_u64)
                        .filter(|port| *port > 0 && *port <= u16::MAX as u64)
                        .ok_or("image.build egress port invalid")?;
                    Ok(format!("{host}:{port}"))
                })
                .collect::<Result<BTreeSet<_>, &'static str>>()?;
            let definition = BuildDefinition {
                context_ref,
                context_digest: string("contextDigest")?.to_string(),
                dockerfile: command
                    .input
                    .get("dockerfile")
                    .and_then(serde_json::Value::as_str)
                    .ok_or("image.build Dockerfile input invalid")?
                    .to_string(),
                arguments,
                egress_grants,
                time_limit: Duration::from_secs(
                    command
                        .input
                        .get("timeLimitSeconds")
                        .and_then(serde_json::Value::as_u64)
                        .ok_or("image.build time bound invalid")?,
                ),
                output_limit_bytes: command
                    .input
                    .get("outputLimitBytes")
                    .and_then(serde_json::Value::as_u64)
                    .ok_or("image.build output bound invalid")?,
                layer_limit: command
                    .input
                    .get("layerLimit")
                    .and_then(serde_json::Value::as_u64)
                    .and_then(|value| u32::try_from(value).ok())
                    .ok_or("image.build layer bound invalid")?,
            };
            let evidence = coordinator.execute_image_build(
                &command.request_id,
                string("dockerfileDigest")?,
                string("argumentsDigest")?,
                definition,
            )?;
            Ok(ExecutedEffectResult::Json(serde_json::json!({
                "digest": evidence.resulting_digest(),
            })))
        }
        RuntimeEffectKind::ExportFile => {
            let max_byte_length = command
                .input
                .get("maxByteLength")
                .and_then(serde_json::Value::as_u64)
                .filter(|value| *value >= 1 && *value <= file_transfer::FILE_BYTES + 1)
                .ok_or("file.export maximum invalid")?;
            let presence = match string("presence")? {
                "required" => FileEffectPresence::Required,
                "optional" => FileEffectPresence::Optional,
                _ => return Err("file.export presence invalid"),
            };
            let live = match command
                .input
                .get("purpose")
                .and_then(serde_json::Value::as_str)
            {
                Some("artifact-submission") => true,
                None | Some("terminal") => false,
                _ => return Err("file.export purpose invalid"),
            };
            if live
                && (presence != FileEffectPresence::Optional
                    || max_byte_length > file_transfer::FILE_BYTES + 1
                    || [
                        "submissionRequestId",
                        "turnId",
                        "agentSessionId",
                        "packageSnapshotId",
                        "leaseId",
                        "backendSessionId",
                    ]
                    .iter()
                    .any(|key| {
                        command
                            .input
                            .get(*key)
                            .and_then(serde_json::Value::as_str)
                            .is_none_or(str::is_empty)
                    })
                    || command.input.get("terminalBarrierProved").is_some()
                    || command.input.get("finalStatusAccepted").is_some())
            {
                return Err("file.export live admission invalid");
            }
            if !live && max_byte_length != FILE_EFFECT_MAX_BYTES {
                return Err("file.export terminal maximum invalid");
            }
            let request = FileEffectRequest {
                artifact_submission: live,
                request_id: command.request_id.clone(),
                sandbox_id: string("sandboxId")?.to_string(),
                slot: string("slot")?.to_string(),
                relative_path: PathBuf::from(string("relativePath")?),
                sha256: String::new(),
                byte_length: max_byte_length,
                kind: FileEffectKind::ExportFile,
                presence,
            };
            let terminal_barrier_proved = command
                .input
                .get("terminalBarrierProved")
                .and_then(serde_json::Value::as_bool)
                == Some(true);
            let final_status = command
                .input
                .get("finalStatusAccepted")
                .and_then(serde_json::Value::as_bool)
                == Some(true);
            Ok(
                match coordinator.export_file(&request, terminal_barrier_proved, final_status) {
                    Ok(Some(result)) => ExecutedEffectResult::FileExport(result),
                    Ok(None) => ExecutedEffectResult::Json(serde_json::json!({"state": "absent"})),
                    Err("artifact_file_not_regular") if live => ExecutedEffectResult::Json(
                        serde_json::json!({"state":"refused","reasonCode":"artifact_file_not_regular"}),
                    ),
                    Err(error) => return Err(error),
                },
            )
        }
        RuntimeEffectKind::ImportReference => {
            // The session owner verifies `content-length`, `x-openkit-request-id`, `x-openkit-relative-path`, `x-openkit-entry-kind`, file-only metadata, and the complete body before exposing this entry to the Sandbox helper.
            let file_data = command
                .file_data
                .as_ref()
                .ok_or("reference.import raw body missing")?;
            if let Some(metadata) = command.input.get("providerBinding") {
                Ok(ExecutedEffectResult::Json(
                    coordinator.import_static_provider(
                        &command.request_id,
                        &file_data.relative_path,
                        &file_data.entry,
                        metadata,
                    )?,
                ))
            } else {
                let carriage = coordinator.import_reference(
                    &command.request_id,
                    &file_data.slot,
                    &file_data.relative_path,
                    &file_data.entry,
                )?;
                let result: Result<serde_json::Value, &'static str> = Ok(serde_json::json!({
                    "byteLength": carriage.byte_length(),
                    "reference": carriage.complete()?,
                }));
                result.map(|mut result| {
                    if matches!(
                        file_data.slot.as_str(),
                        "runtime-credential" | "runtime-credential-replace"
                    ) {
                        result["credentialProtection"] = serde_json::json!({
                        "ephemeral":true,"outsideRetainedStorage":true,
                        "excludedFromCapture":true,"excludedFromExport":true});
                    }
                    ExecutedEffectResult::Json(result)
                })
            }
        }
        RuntimeEffectKind::InspectImage => Ok(ExecutedEffectResult::Json(
            coordinator.inspect_image(string("imageDigest")?)?,
        )),
        RuntimeEffectKind::InspectStorage => {
            let generation = command
                .input
                .get("attachmentGeneration")
                .and_then(serde_json::Value::as_u64)
                .filter(|generation| *generation > 0 && *generation <= 9_007_199_254_740_991)
                .ok_or("storage.inspect attachment generation invalid")?;
            Ok(ExecutedEffectResult::Json(
                coordinator.inspect_storage(string("storageRef")?, generation),
            ))
        }
        RuntimeEffectKind::PurgeStorage => {
            let generation = command
                .input
                .get("attachmentGeneration")
                .and_then(serde_json::Value::as_u64)
                .filter(|generation| *generation > 0 && *generation <= 9_007_199_254_740_991)
                .ok_or("storage.purge attachment generation invalid")?;
            Ok(ExecutedEffectResult::Json(
                coordinator.purge_storage(string("storageRef")?, generation)?,
            ))
        }
        RuntimeEffectKind::CollectWorkspace => {
            // Drop runtime-env values before any failure return. The collector keeps them in memory only for the scan.
            let input = std::mem::replace(&mut command.input, serde_json::json!({}));
            Ok(ExecutedEffectResult::WorkspaceCollect(
                workspace_collect::execute_collect(coordinator, &command.request_id, &input),
            ))
        }
    };
    observation.finish(result.is_ok());
    result
}

/// Applies the existing reconnect retention rule to the actual pending-result slot.
fn clear_pending_after_failure(
    pending: &mut Option<(PolledEffectCommand, ExecutedEffectResult)>,
    failure: &OuterSessionFailure,
) {
    let retain = failure.disposition() == OuterSessionDisposition::Reconnect
        && pending
            .as_ref()
            .is_some_and(|(command, _)| !nanocore_session::clear_lost_effect_result(command.kind));
    if !retain {
        *pending = None;
    }
}

/// Prepares one fresh process attempt after the supervisor proves its predecessor absent.
///
/// # Errors
///
/// Returns a bounded error if recovery observation, evidence, timing, or root cleanup fails.
fn prepare_epoch_rebuild(
    state_root: &Path,
    run_root: &Path,
    marker: &RebuildMarker,
    evidence: &mut EpochEvidenceWriter,
    now: SystemTime,
) -> Result<(Option<SystemTime>, tokio::time::Instant), &'static str> {
    let recovery = epoch_evidence::observe_recovery_at(state_root, marker)
        .map_err(|_| "nanohost recovery observation failed")?;
    let elapsed = recovery
        .fence_started
        .map(|started| now.duration_since(started))
        .transpose()
        .map_err(|_| "epoch rebuild hard bound exceeded")?;
    let expired = elapsed.is_some_and(|elapsed| elapsed > REBUILD_HARD_LIMIT);
    let mut fence_started = recovery.fence_started;
    let prior_epochs = if expired {
        Some(recovery.prior_epoch_names.join(","))
    } else {
        recovery.absent_prior_epochs.clone()
    };
    if let Some(prior_epochs) = prior_epochs {
        if fence_started.is_none() {
            marker
                .record_observed_start_at(now)
                .map_err(|_| "nanohost recovery measurement unavailable")?;
            fence_started = Some(now);
        }
        let residual_inventory = format!(
            "processes=0 roots={} networks=0 sockets=0 sandboxes=0",
            recovery.residual_roots
        );
        let fence = if expired {
            let elapsed_ms = elapsed
                .expect("expired marker has elapsed time")
                .as_millis();
            eprintln!("nanohost epoch rebuild hard bound exceeded elapsed_ms={elapsed_ms}");
            format!(
                "supervisor-start-boundary-proved rebuild_hard_bound_exceeded=true elapsed_ms={elapsed_ms}"
            )
        } else {
            "supervisor-start-boundary-proved".to_owned()
        };
        evidence
            .export_absent_disposition(
                AbsentEpochTrigger::NanoHostCrash,
                &[
                    ("classification", "nanohost-absent"),
                    ("prior_epoch", prior_epochs.as_str()),
                    ("residual_inventory", residual_inventory.as_str()),
                    ("fence", fence.as_str()),
                ],
                Instant::now(),
            )
            .map_err(|_| "nanohost prior-epoch disposition unavailable")?;
    }
    // A missed interval remains a measured violation. Only a proved process-start
    // boundary can preserve its roots and start another bounded fresh attempt.
    let mut startup_deadline = tokio::time::Instant::now() + STARTUP_READINESS_HARD_LIMIT;
    if expired {
        recovery
            .custody_prior_epoch_roots(marker, state_root, run_root)
            .map_err(|_| "nanohost prior-epoch custody failed")?;
        let expired_at = recovery
            .fence_started
            .expect("expired interval has a marker");
        marker
            .renew_expired_interval(expired_at, now, || {
                note_rebuild_marker_boundary(RebuildMarkerBoundary::BeforeRenewalPublish);
                Ok(())
            })
            .map_err(|_| "nanohost recovery measurement unavailable")?;
        fence_started = Some(now);
    } else {
        if let Some(elapsed) = elapsed {
            let remaining = REBUILD_HARD_LIMIT
                .checked_sub(elapsed)
                .ok_or("epoch rebuild hard bound exceeded")?;
            startup_deadline = startup_deadline.min(tokio::time::Instant::now() + remaining);
        }
        recovery
            .remove_prior_epoch_roots(state_root, run_root)
            .map_err(|_| "nanohost prior-epoch cleanup failed")?;
    }
    Ok((fence_started, startup_deadline))
}

/// Runs one fixed V1 Docker Runtime Epoch until a member exits.
///
/// # Errors
///
/// Returns a bounded non-secret message when planning, startup, or a member fails.
async fn run() -> Result<(), NanoHostRunFailure> {
    let environment = std::env::vars().collect::<BTreeMap<_, _>>();
    let session_inputs = parse_nanohost_session_inputs(&environment)?;
    start_barrier::require_previous_failure_group_gone(
        Path::new("/sys/fs/cgroup"),
        Path::new("/proc/self/cgroup"),
        std::process::id(),
    )?;
    if configured_backend("docker") != Ok(RuntimeBackend::Docker) {
        return Err("nanohost runtime backend rejected".into());
    }
    let resolver_source = read_to_string("/run/systemd/resolve/resolv.conf")
        .map_err(|_| "nanohost resolver source unavailable")?;
    let nameservers = resolve_epoch_nameservers(&resolver_source)
        .map_err(|_| "nanohost resolver source invalid")?;
    let mut evidence = EpochEvidenceWriter::new(PathBuf::from(EVIDENCE_ROOT))
        .map_err(|_| "nanohost evidence root unavailable")?;
    let rebuild_marker = Arc::new(RebuildMarker::new(session_inputs.rebuild_marker.clone()));
    let (fence_started, startup_deadline) = prepare_epoch_rebuild(
        Path::new("/var/lib/openkit/nanohost"),
        Path::new("/run/openkit/nanohost"),
        &rebuild_marker,
        &mut evidence,
        SystemTime::now(),
    )?;
    let mut image_store = Some(match ImageStore::open_fixed() {
        Ok(image_store) => image_store,
        Err(_) => {
            let _ = evidence.export_invalidation(
                EpochInvalidationTrigger::EpochCreationFailure,
                &[("fence", "not-started")],
                Instant::now(),
            );
            return Err("nanohost image store unavailable".into());
        }
    });
    let plan = match EpochPlan::fresh(
        Path::new("/var/lib/openkit/nanohost"),
        Path::new("/run/openkit/nanohost"),
        Path::new("/usr/lib/openkit/openshell-gateway"),
        &nameservers,
    ) {
        Ok(plan) => plan,
        Err(_) => {
            let _ = evidence.export_invalidation(
                EpochInvalidationTrigger::EpochCreationFailure,
                &[("fence", "not-started")],
                Instant::now(),
            );
            return Err("nanohost epoch planning failed".into());
        }
    };
    let mut image_backend = Some(DockerImageBackend::new(plan.docker_socket().to_path_buf()));
    let persistent_volume_store =
        match PersistentVolumeStore::open_fixed(plan.docker_socket().to_path_buf()) {
            Ok(persistent_volume_store) => persistent_volume_store,
            Err(_) => {
                let _ = evidence.export_invalidation(
                    EpochInvalidationTrigger::EpochCreationFailure,
                    &[("fence", "not-started")],
                    Instant::now(),
                );
                return Err("nanohost persistent volume store unavailable".into());
            }
        };
    let mut persistent_volumes = Some(persistent_volume_store);
    let client = NanoHostOpenShellClient::new(
        plan.gateway_endpoint(),
        plan.gateway_auth_path().to_path_buf(),
    );
    let coordinator = EpochCoordinator::start(
        &plan,
        client,
        evidence,
        rebuild_marker,
        &mut image_store,
        &mut image_backend,
        &mut persistent_volumes,
        startup_deadline,
    )
    .map_err(|_| "nanohost epoch startup failed")?;
    run_sessions(session_inputs, coordinator, fence_started, startup_deadline).await
}

/// Copies one observed member failure onto the fixed member-failure cause.
///
/// An unspecified member fault keeps the existing cause line.
fn attach_member_failure(failure: OuterSessionFailure, fault: EpochFault) -> OuterSessionFailure {
    match fault {
        EpochFault::MemberExited(Some(member_failure)) => {
            failure.with_member_failure(member_failure)
        }
        _ => failure,
    }
}

fn readiness_member_failure() -> OuterSessionFailure {
    OuterSessionFailure::terminal(
        OuterSessionStage::Readiness,
        OuterSessionOperation::None,
        None,
        "nanohost epoch member failed",
    )
}

/// Commits readiness before removing the exact consumed marker.
///
/// The liveness checkpoint can join the monitor, so it runs before either lock.
/// The marker lock orders the consumption decision against the worker's record.
/// Compare-and-remove runs after the in-memory commit and outside the failure gate.
fn commit_acknowledged_readiness(
    coordinator: &mut EpochCoordinator,
    fence_started: &mut Option<SystemTime>,
    initial_startup_deadline: &mut Option<tokio::time::Instant>,
) -> Result<(), OuterSessionFailure> {
    let member_failure = if coordinator.member_failure_signal().is_failed() {
        Some(readiness_member_failure())
    } else if let Err(fault) = coordinator.check_member_liveness() {
        Some(attach_member_failure(readiness_member_failure(), fault))
    } else {
        None
    };
    if let Some(failure) = member_failure {
        return Err(failure);
    }
    let marker = coordinator.rebuild_marker();
    let started = *fence_started;
    let signal = coordinator.member_failure_signal();
    note_rebuild_marker_boundary(RebuildMarkerBoundary::BeforeCommit);
    marker
        .commit_consumption(started, || {
            let decision = signal.commit_readiness(|| {
                coordinator.record_readiness_acknowledgement();
                *fence_started = None;
                *initial_startup_deadline = None;
            });
            note_rebuild_marker_boundary(RebuildMarkerBoundary::DecisionMade);
            decision
        })
        .map_err(|()| readiness_member_failure())?;
    if let Some(started) = started {
        note_rebuild_marker_boundary(RebuildMarkerBoundary::BeforeRemoval);
        marker.remove_consumed(started).map_err(|_| {
            if signal.observed_failed() {
                readiness_member_failure()
            } else {
                OuterSessionFailure::terminal(
                    OuterSessionStage::Readiness,
                    OuterSessionOperation::None,
                    None,
                    "epoch rebuild marker could not be consumed",
                )
            }
        })?;
    }
    note_writer_release_boundary();
    match coordinator.release_renewed_writers() {
        Ok(()) => Ok(()),
        // A failed Epoch can refuse release after committing readiness. Join the fence to return its fault.
        Err(reason) => Err(match coordinator.check_member_liveness() {
            Err(fault) => attach_member_failure(readiness_member_failure(), fault),
            Ok(()) => OuterSessionFailure::terminal(
                OuterSessionStage::Readiness,
                OuterSessionOperation::None,
                None,
                reason,
            ),
        }),
    }
}

/// Maintains the admitted epoch's authoritative session without recreating local resources.
///
/// # Errors
///
/// Returns the existing terminal session or supervised member failure.
async fn run_sessions(
    session_inputs: NanoHostSessionInputs,
    mut coordinator: EpochCoordinator,
    mut fence_started: Option<SystemTime>,
    initial_startup_deadline: tokio::time::Instant,
) -> Result<(), NanoHostRunFailure> {
    let route_projection = coordinator.outer_route_projection();
    let mut reconnect_after = None;
    let mut initial_startup_deadline = Some(initial_startup_deadline);
    let mut pending_result: Option<(PolledEffectCommand, ExecutedEffectResult)> = None;
    loop {
        let terminal_connect = |reason| {
            OuterSessionFailure::terminal(
                OuterSessionStage::Connect,
                OuterSessionOperation::None,
                None,
                reason,
            )
            .with_reconnect_after(reconnect_after)
        };
        let Some((selection_context, presentation)) =
            registered_session_credentials(&session_inputs)
        else {
            return Err(terminal_connect("outer-session credential unavailable").into());
        };
        let (io, startup_deadline) = loop {
            // Outage retries preserve a healthy Epoch; each successor attempt gets one budget.
            let startup_deadline = initial_startup_deadline
                .unwrap_or_else(|| tokio::time::Instant::now() + STARTUP_READINESS_HARD_LIMIT);
            if initial_startup_deadline.is_some() && tokio::time::Instant::now() >= startup_deadline
            {
                coordinator.invalidate_startup();
                return Err(terminal_connect("outer-session startup hard bound exceeded").into());
            }
            let member_failure = coordinator.member_failure_signal();
            let connect_fut = nanocore_session::connect_verified_session_transport(
                &session_inputs.rendezvous_url,
                &session_inputs.transport,
                startup_deadline,
            );
            tokio::pin!(connect_fut);
            let connected = tokio::select! {
                biased;
                () = member_failure.cancelled() => {
                    let fault = coordinator.wait().await;
                    return Err(attach_member_failure(
                        terminal_connect("nanohost epoch member failed"),
                        fault,
                    )
                    .into());
                }
                connected = &mut connect_fut => connected,
            };
            match connected {
                Ok(io) => break (io, startup_deadline),
                Err("nanohost NanoCore rendezvous timed out")
                    if initial_startup_deadline.is_some() =>
                {
                    coordinator.invalidate_startup();
                    return Err(
                        terminal_connect("outer-session startup hard bound exceeded").into(),
                    );
                }
                Err(reason)
                    if reconnect_after.is_some()
                        || (initial_startup_deadline.is_some()
                            && matches!(
                                reason,
                                "nanohost NanoCore rendezvous failed"
                                    | "nanohost NanoCore TLS transport failed"
                            )) =>
                {
                    // Initial transport failures cannot outlive startup; a healthy successor
                    // retains its existing delay even after a timed-out connect.
                    let retry_deadline =
                        tokio::time::Instant::now() + OUTER_SESSION_RECONNECT_DELAY;
                    let retry_deadline = if initial_startup_deadline.is_some() {
                        retry_deadline.min(startup_deadline)
                    } else {
                        retry_deadline
                    };
                    tokio::select! {
                        () = tokio::time::sleep_until(retry_deadline) => {}
                        fault = coordinator.wait() => {
                            return Err(attach_member_failure(
                                terminal_connect("nanohost epoch member failed"),
                                fault,
                            )
                            .into());
                        }
                    }
                }
                Err(reason) => {
                    coordinator.invalidate_startup();
                    return Err(terminal_connect(reason).into());
                }
            }
        };
        let readiness_fence = fence_started;
        let physical_epoch = coordinator.physical_epoch().to_string();
        let provider_readiness = match coordinator.provider_readiness(startup_deadline) {
            Ok(provider) => provider,
            Err(fault) => {
                coordinator.invalidate_startup();
                return Err(attach_member_failure(
                    terminal_connect("managed provider readiness unavailable"),
                    fault,
                )
                .into());
            }
        };
        let member_failure = coordinator.member_failure_signal();
        let session_result = nanocore_session::scope_member_failure(
            member_failure.clone(),
            nanocore_session::run_outer_session(
            io,
            &session_inputs.rendezvous_url,
            &selection_context,
            &presentation,
            reconnect_after,
            (provider_readiness,

                &physical_epoch,
                startup_deadline,
                coordinator.inspection_state(),
                move || {
                    let Some(started) = readiness_fence else {
                        return Ok(None);
                    };
                    SystemTime::now()
                        .duration_since(started)
                        .ok()
                        .filter(|elapsed| measure_fence_to_ready(*elapsed, true).ready)
                        .and_then(|elapsed| REBUILD_HARD_LIMIT.checked_sub(elapsed))
                        .and_then(|remaining| tokio::time::Instant::now().checked_add(remaining))
                        .map(Some)
                        .ok_or_else(|| {
                            OuterSessionFailure::terminal(
                                OuterSessionStage::Readiness,
                                OuterSessionOperation::None,
                                None,
                                "epoch rebuild hard bound exceeded",
                            )
                        })
                },
            ),
            |generation, mut sender| {
                let readiness_commit = commit_acknowledged_readiness(
                    &mut coordinator,
                    &mut fence_started,
                    &mut initial_startup_deadline,
                );
                let coordinator = &mut coordinator;
                let pending_result = &mut pending_result;
                let authority = session_inputs.rendezvous_url.as_str();
                let route_projection = route_projection.clone();
                async move {
                    readiness_commit?;
                    route_projection.bind(authority, sender.clone()).await;
                    let mut cursor =
                        nanocore_session::effect_cursor_start(pending_result.is_some());
                    let mut empty_effect_polls = 0;
                    loop {
                        if let Some((command, result)) = pending_result.as_ref() {
                            let operation = OuterSessionOperation::from(command.kind);
                            let submission = tokio::select! {
                                submitted = async {
                                    match result {
                                        ExecutedEffectResult::Json(result) => {
                                            nanocore_session::submit_effect_result(
                                                authority,
                                                &mut sender,
                                                command,
                                                result.clone(),
                                            ).await
                                        }
                                        ExecutedEffectResult::FileExport(result) => {
                                            nanocore_session::submit_file_export_result(
                                                authority,
                                                &mut sender,
                                                command,
                                                result,
                                            ).await
                                        }
                                        ExecutedEffectResult::WorkspaceCollect(result) => {
                                            nanocore_session::submit_workspace_collect_result(
                                                authority,
                                                &mut sender,
                                                command,
                                                result,
                                            ).await
                                        }
                                    }
                                } => submitted,
                                fault = coordinator.wait() => {
                                    return Err(attach_member_failure(
                                        OuterSessionFailure::terminal(
                                            OuterSessionStage::Result,
                                            operation,
                                            None,
                                            "nanohost epoch member failed",
                                        ),
                                        fault,
                                    ));
                                }
                            };
                            if let Err(failure) = submission {
                                clear_pending_after_failure(pending_result, &failure);
                                return Err(failure.with_reconnect_after(Some(generation)));
                            }
                            *pending_result = None;
                            continue;
                        }
                        let poll_kind = nanocore_session::effect_kind_for_cursor(cursor);
                        let poll_operation = OuterSessionOperation::from(poll_kind);
                        let file_staging_root = coordinator.file_staging_root().to_path_buf();
                        let polled_command = tokio::select! {
                            command = nanocore_session::poll_effect_command(
                                authority,
                                &mut sender,
                                &mut cursor,
                                coordinator.has_live_bridge(),
                                &file_staging_root,
                            ) => command,
                            fault = coordinator.wait() => {
                                return Err(attach_member_failure(
                                    OuterSessionFailure::terminal(
                                        OuterSessionStage::Poll,
                                        poll_operation,
                                        None,
                                        "nanohost epoch member failed",
                                    ),
                                    fault,
                                ));
                            }
                        };
                        let command = match polled_command {
                            Ok(command) => command,
                            Err(failure)
                                if matches!(
                                    failure.reason(),
                                    "bridge.open command delivery unknown"
                                        | "static Harness bridge command invalid"
                                ) =>
                            {
                                if coordinator.discard_unknown_bridge_command().is_err() {
                                    return Err(OuterSessionFailure::terminal(
                                        OuterSessionStage::Poll,
                                        OuterSessionOperation::OpenBridge,
                                        None,
                                        "bridge.open command cleanup uncertain",
                                    ));
                                }
                                return Err(OuterSessionFailure::terminal(
                                    OuterSessionStage::Poll,
                                    OuterSessionOperation::OpenBridge,
                                    None,
                                    failure.reason(),
                                )
                                .with_reconnect_after(Some(generation)));
                            }
                            Err(failure) => {
                                return Err(failure.with_reconnect_after(Some(generation)));
                            }
                        };
                        if command.is_none() {
                            empty_effect_polls += 1;
                            if empty_effect_polls == nanocore_session::EFFECT_OPERATION_COUNT {
                                tokio::time::sleep(EFFECT_POLL_IDLE_DELAY).await;
                                empty_effect_polls = 0;
                            }
                        } else {
                            empty_effect_polls = 0;
                        }
                        if let Some(mut command) = command {
                            let _ = writeln!(
                                std::io::stderr().lock(),
                                "nanohost effect accepted: operation={:?}",
                                OuterSessionOperation::from(command.kind)
                            );
                            // The coordinator retains the static Harness monitor and
                            // bridge plus terminal proof across successor reconnects.
                            let executed = execute_effect_command(coordinator, &mut command);
                            // A synchronous effect must not publish success while Harness
                            // completion is still crossing the export-before-fence barrier.
                            if let Err(fault) = coordinator.check_member_liveness() {
                                return Err(attach_member_failure(
                                    OuterSessionFailure::terminal(
                                        OuterSessionStage::Execute,
                                        OuterSessionOperation::from(command.kind),
                                        None,
                                        "nanohost epoch member failed",
                                    ),
                                    fault,
                                ));
                            }
                            let result = match executed {
                                Ok(result) => result,
                                Err("static Harness bridge command invalid") => {
                                    if coordinator.discard_unknown_bridge_command().is_err() {
                                        return Err(OuterSessionFailure::terminal(
                                            OuterSessionStage::Execute,
                                            OuterSessionOperation::OpenBridge,
                                            None,
                                            "bridge.open command cleanup uncertain",
                                        ));
                                    }
                                    return Err(OuterSessionFailure::terminal(
                                        OuterSessionStage::Execute,
                                        OuterSessionOperation::OpenBridge,
                                        None,
                                        "bridge.open command delivery unknown",
                                    ));
                                }
                                Err(_error)
                                    if is_definite_import_failure(&command, _error)
                                        || is_definite_seed_failure(&command, _error)
                                        || is_definite_create_failure(&command, _error)
                                        || matches!(
                                        command.kind,
                                        RuntimeEffectKind::AcquireImage
                                            | RuntimeEffectKind::BuildImage
                                            | RuntimeEffectKind::InspectImage
                                            | RuntimeEffectKind::InspectStorage
                                    ) =>
                                {
                                    let operation = OuterSessionOperation::from(command.kind);
                                    let _ = writeln!(
                                        std::io::stderr().lock(),
                                        "nanohost effect failure: stage=execute operation={operation:?} reason={_error}"
                                    );
                                    if command.request_id.is_empty() {
                                        return Err(OuterSessionFailure::terminal(
                                            OuterSessionStage::Execute,
                                            operation,
                                            None,
                                            "effect command requestId invalid",
                                        ));
                                    }
                                    let failure_result = serde_json::json!({
                                        "failureCode": "effect_failed"
                                    });
                                    if command.kind == RuntimeEffectKind::BuildImage {
                                        command.input = serde_json::json!({});
                                    }
                                    let submission = tokio::select! {
                                        submitted = nanocore_session::submit_effect_result(
                                            authority,
                                            &mut sender,
                                            &command,
                                            failure_result.clone(),
                                        ) => submitted,
                                        fault = coordinator.wait() => {
                                            return Err(attach_member_failure(
                                                OuterSessionFailure::terminal(
                                                    OuterSessionStage::Result,
                                                    operation,
                                                    None,
                                                    "nanohost epoch member failed",
                                                ),
                                                fault,
                                            ));
                                        }
                                    };
                                    if submission.is_ok() {
                                        continue;
                                    }
                                    let submission_failure = submission.expect_err(
                                        "typed failure submission was not acknowledged",
                                    );
                                    let delivery_uncertain = submission_failure.disposition()
                                        == OuterSessionDisposition::Reconnect;
                                    if delivery_uncertain
                                        && !matches!(
                                            command.kind,
                                            RuntimeEffectKind::InspectImage
                                                | RuntimeEffectKind::InspectStorage
                                        )
                                    {
                                        *pending_result = Some((
                                            command,
                                            ExecutedEffectResult::Json(failure_result),
                                        ));
                                        return Err(submission_failure
                                            .with_reconnect_after(Some(generation)));
                                    }
                                    return Err(
                                        submission_failure.with_reconnect_after(Some(generation))
                                    );
                                }
                                Err(error) => {
                                    let operation = match command.kind {
                                        RuntimeEffectKind::OpenBridge => {
                                            OuterSessionOperation::OpenBridge
                                        }
                                        RuntimeEffectKind::CreateSandbox => {
                                            OuterSessionOperation::CreateSandbox
                                        }
                                        RuntimeEffectKind::DeleteSandbox => {
                                            OuterSessionOperation::DeleteSandbox
                                        }
                                        RuntimeEffectKind::ImportReference => {
                                            OuterSessionOperation::ImportReference
                                        }
                                        RuntimeEffectKind::ExportFile => {
                                            OuterSessionOperation::ExportFile
                                        }
                                        RuntimeEffectKind::CloseBridge => {
                                            OuterSessionOperation::CloseBridge
                                        }
                                        RuntimeEffectKind::AcquireImage
                                        | RuntimeEffectKind::BuildImage => {
                                            unreachable!("definite image failure handled above")
                                        }
                                        RuntimeEffectKind::InspectImage
                                        | RuntimeEffectKind::InspectStorage => {
                                            unreachable!("definite inspection failure handled above")
                                        }
                                        RuntimeEffectKind::PurgeStorage => {
                                            OuterSessionOperation::PurgeStorage
                                        }
                                        RuntimeEffectKind::CollectWorkspace => {
                                            OuterSessionOperation::CollectWorkspace
                                        }
                                    };
                                    return Err(OuterSessionFailure::terminal(
                                        OuterSessionStage::Execute,
                                        operation,
                                        None,
                                        error,
                                    )
                                    .with_reconnect_after(Some(generation)));
                                }
                            };
                            if command.kind == RuntimeEffectKind::BuildImage
                                || command.kind == RuntimeEffectKind::CollectWorkspace
                            {
                                command.input = serde_json::json!({});
                            }
                            *pending_result = Some((command, result));
                        }
                    }
                }
            },
        ),
        )
        .await;
        match session_result {
            Ok(generation) => reconnect_after = Some(generation),
            Err(failure) => match failure.disposition() {
                OuterSessionDisposition::Reconnect => {
                    // Observe the predecessor's retained result separately from the next poll; this projection never decides retry or effect ownership.
                    let retained = pending_result
                        .as_ref()
                        .map(|(command, _)| OuterSessionOperation::from(command.kind))
                        .unwrap_or(OuterSessionOperation::None);
                    let _ = writeln!(std::io::stderr().lock(), "{failure}");
                    let _ = writeln!(
                        std::io::stderr().lock(),
                        "nanohost retained effect after connection loss: operation={}",
                        retained.as_str()
                    );
                    reconnect_after = failure.reconnect_after();
                    note_outer_session_reconnect_delay();
                    tokio::select! {
                        biased;
                        () = member_failure.cancelled() => {
                            return Err(OuterSessionFailure::terminal(
                                OuterSessionStage::Connect,
                                OuterSessionOperation::None,
                                None,
                                "nanohost epoch member failed",
                            )
                            .with_reconnect_after(reconnect_after)
                            .into());
                        }
                        () = tokio::time::sleep(OUTER_SESSION_RECONNECT_DELAY) => {}
                    }
                }
                OuterSessionDisposition::Terminal => {
                    if initial_startup_deadline.is_some() {
                        coordinator.invalidate_startup();
                    } else {
                        coordinator.invalidate_terminal_session();
                    }
                    return Err(failure.into());
                }
            },
        }
    }
}

/// Maps one closed local image administration failure to bounded stderr text.
fn image_store_cli_error_message(error: image_store_cli::ImageStoreCliError) -> &'static str {
    match error {
        image_store_cli::ImageStoreCliError::Store(image_store::StoreError::Busy) => {
            "nanohost image store busy"
        }
        image_store_cli::ImageStoreCliError::Reason(reason) => reason,
        image_store_cli::ImageStoreCliError::Usage
        | image_store_cli::ImageStoreCliError::Store(_) => "nanohost image command failed",
    }
}

/// Reports the version, performs fixed local inspection or image maintenance, or starts the Epoch.
fn main() {
    let args = std::env::args().collect::<Vec<_>>();
    if args.get(1).map(String::as_str) == Some("--version") && args.len() == 2 {
        println!(env!("CARGO_PKG_VERSION"));
        return;
    }
    if args.get(1).map(String::as_str) == Some("inspect") && args.len() == 2 {
        match live_inspection::cli() {
            Ok(()) => {}
            Err(_) => {
                eprintln!("nanohost inspection request invalid or incomplete");
                std::process::exit(1);
            }
        }
        return;
    }
    match image_store_cli::dispatch(&args[1..]) {
        Ok(image_store_cli::ImageStoreCliOutcome::Completed(output)) => {
            println!("{output}");
            return;
        }
        Ok(image_store_cli::ImageStoreCliOutcome::NotHandled) => {}
        Err(error) => {
            eprintln!("{}", image_store_cli_error_message(error));
            std::process::exit(1);
        }
    }
    if args.len() != 1 {
        eprintln!("nanohost arguments invalid");
        std::process::exit(1);
    }
    if let Err(message) = workspace_collect::verify_host_git() {
        eprintln!("{message}");
        std::process::exit(1);
    }
    rustls::crypto::ring::default_provider()
        .install_default()
        .expect("nanohost TLS provider installation failed");
    let telemetry = telemetry::initialize();
    let runtime =
        tokio::runtime::Runtime::new().expect("nanohost Tokio runtime construction failed");
    let result = runtime.block_on(run());
    telemetry::shutdown(telemetry);
    if let Err(message) = result {
        eprintln!("{message}");
        std::process::exit(message.process_exit_status());
    }
}

fn note_outer_session_reconnect_delay() {
    #[cfg(test)]
    tests::note_outer_session_reconnect_delay();
}

/// Test cuts around readiness consumption and expired marker publication.
#[derive(Clone, Copy, PartialEq, Eq)]
enum RebuildMarkerBoundary {
    BeforeCommit,
    DecisionMade,
    BeforeRemoval,
    BeforeRenewalPublish,
}

fn note_rebuild_marker_boundary(_boundary: RebuildMarkerBoundary) {
    #[cfg(test)]
    tests::run_rebuild_marker_hook(_boundary);
}

#[cfg(test)]
thread_local! {
    /// Runs once on this thread between the committed readiness acknowledgement and the writer release.
    pub(crate) static WRITER_RELEASE_PAUSE: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
}

fn note_writer_release_boundary() {
    #[cfg(test)]
    if let Some(pause) = WRITER_RELEASE_PAUSE.take() {
        pause();
    }
}

#[cfg(test)]
mod app_replacement_tests;
#[cfg(test)]
mod credential_carrier_acceptance_tests;
#[cfg(test)]
mod openshell_provider_tests;
#[cfg(test)]
mod openshell_upgrade_tests;

#[cfg(test)]
mod startup_tls_tests;

#[cfg(test)]
mod epoch_rebuild_tests;

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::collections::BTreeMap;
    use std::sync::Mutex;
    use std::time::{Duration, Instant, SystemTime};

    tokio::task_local! {
        static OUTER_SESSION_RECONNECT_DELAY_STARTED: RefCell<Option<tokio::sync::oneshot::Sender<tokio::time::Instant>>>;
    }
    type MarkerPause = (super::RebuildMarkerBoundary, Box<dyn FnOnce()>);

    thread_local! {
        static REBUILD_MARKER_HOOK: RefCell<Option<MarkerPause>> = const { RefCell::new(None) };
    }

    /// Reports the first delay start only to the fixture that owns this session.
    pub(super) fn note_outer_session_reconnect_delay() {
        let _ = OUTER_SESSION_RECONNECT_DELAY_STARTED.try_with(|started| {
            if let Some(sender) = started.borrow_mut().take() {
                let _ = sender.send(tokio::time::Instant::now());
            }
        });
    }

    pub(super) fn run_rebuild_marker_hook(boundary: super::RebuildMarkerBoundary) {
        let hook =
            REBUILD_MARKER_HOOK.with_borrow_mut(|hook| hook.take_if(|(at, _)| *at == boundary));
        if let Some((_, hook)) = hook {
            hook();
        }
    }

    use super::{
        CREDENTIAL_HELD_EXIT_STATUS, NanoHostRunFailure, image_store_cli_error_message,
        parse_nanohost_session_inputs, parse_sandbox_environment, parse_storage_attachment,
        render_sandbox_policy, storage_targets_allowed,
    };
    use crate::epoch_coordinator::{RuntimeBackend, configured_backend};
    use crate::nanocore_session::{OuterSessionFailure, OuterSessionOperation, OuterSessionStage};

    /// Subprocess fixture for the real Core enrollment regression, not a standalone oracle.
    ///
    /// The Core test always supplies its fixture and verifies actual admission counts.
    /// Like the existing slot subprocess fixtures, ordinary Cargo runs do not supply a peer.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn core_enrollment_client_fixture() {
        let Ok(path) = std::env::var("OPENKIT_CORE_ENROLLMENT_FIXTURE") else {
            return;
        };
        let fixture: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).expect("read enrollment fixture"))
                .expect("parse enrollment fixture");
        let environment: BTreeMap<String, String> = serde_json::from_value(
            fixture
                .get("environment")
                .expect("fixture environment")
                .clone(),
        )
        .expect("parse fixture environment");
        let inputs = parse_nanohost_session_inputs(&environment).expect("valid session inputs");
        // Reuse the existing inert coordinator fixture: no daemon, backend, or container starts.
        let root = std::path::Path::new(&path)
            .parent()
            .expect("fixture parent")
            .join("native-client-runtime-fixture");
        std::fs::create_dir_all(&root).expect("create native fixture root");
        let (mut coordinator, _) =
            crate::epoch_coordinator::EpochCoordinator::collection_fixture(&root);
        let _gateway = bind_session_fixture_provider(&mut coordinator).await;
        let result = super::run_sessions(
            inputs,
            coordinator,
            None,
            tokio::time::Instant::now() + Duration::from_secs(30),
        )
        .await;
        match result {
            // The Core test stops the service only after the native client validates admission.
            // This is a deliberate out-of-scope readiness refusal, not readiness acceptance.
            Err(NanoHostRunFailure::OuterSession(failure))
                if failure.reason() == "outer-session readiness rejected"
                    && failure.status() == Some(409) => {}
            Err(NanoHostRunFailure::OuterSession(failure)) => panic!(
                "native client refused: {} status={:?}",
                failure.reason(),
                failure.status()
            ),
            _ => panic!("native service must reach the post-admission boundary"),
        }
    }

    /// Only proved cleanup or pre-helper refusal can settle an import as effect-local failure.
    #[test]
    fn import_failure_settlement_requires_definite_local_proof() {
        use crate::epoch_coordinator::{
            REFERENCE_IMPORT_CLEANUP_PROVED_FAILURE, RuntimeEffectKind,
        };
        let mut command = super::PolledEffectCommand {
            kind: RuntimeEffectKind::ImportReference,
            request_id: "ab".repeat(32),
            input: serde_json::json!({}),
            file_data: None,
            admission_failure: None,
            trace_context: opentelemetry::Context::new(),
        };
        assert!(super::is_definite_import_failure(
            &command,
            REFERENCE_IMPORT_CLEANUP_PROVED_FAILURE
        ));
        assert!(!super::is_definite_import_failure(
            &command,
            "reference.import failed or unknown"
        ));
        assert!(!super::is_definite_import_failure(
            &command,
            "reference.import request rejected"
        ));
        command.admission_failure = Some("reference.import entry kind missing");
        assert!(super::is_definite_import_failure(
            &command,
            command.admission_failure.unwrap()
        ));
        command.admission_failure = None;
        command.kind = RuntimeEffectKind::ExportFile;
        assert!(!super::is_definite_import_failure(
            &command,
            REFERENCE_IMPORT_CLEANUP_PROVED_FAILURE
        ));
    }

    /// Binds the coordinator to a healthy, authenticated test Gateway for the session lifetime.
    pub(super) async fn bind_session_fixture_provider(
        coordinator: &mut crate::epoch_coordinator::EpochCoordinator,
    ) -> crate::openshell_client::tests::CreateGatewayFixture {
        let tls = crate::openshell_client::tests::ProviderTlsFixture::new();
        let gateway = tls.receiver("provider-readiness", None).await;
        let mut client = tls.provider("default");
        tls.connect(&mut client, &gateway).await.unwrap();
        coordinator.fixture_bound_gateway(client);
        gateway
    }

    /// Drains the request while driving the fixture connection, including DATA after HEADERS.
    pub(super) async fn read_session_fixture_body(
        connection: &mut h2::server::Connection<tokio::net::TcpStream, bytes::Bytes>,
        mut body: h2::RecvStream,
    ) -> Vec<u8> {
        use std::task::Poll;

        let mut bytes = Vec::new();
        while let Some(chunk) = std::future::poll_fn(|cx| {
            if let Poll::Ready(chunk) = body.poll_data(cx) {
                return Poll::Ready(chunk);
            }
            match connection.poll_closed(cx) {
                Poll::Ready(result) => {
                    result.expect("fixture H2 connection");
                    Poll::Ready(None)
                }
                Poll::Pending => body.poll_data(cx),
            }
        })
        .await
        {
            let chunk = chunk.expect("fixture request DATA");
            body.flow_control().release_capacity(chunk.len()).unwrap();
            bytes.extend_from_slice(&chunk);
        }
        bytes
    }

    /// Projects the static Core Create corpus into the current C1 carriage without changing its ordinary payload.
    pub(crate) fn c1_fixture_placement(
        command: &serde_json::Value,
        origin_host_epoch_id: &str,
        provider_gateway_ref: &str,
        provider_workspace: &str,
        create_principal_ref: &str,
    ) -> serde_json::Value {
        use sha2::{Digest, Sha256};

        let object = command.as_object().expect("Create command object");
        let mut payload = object.clone();
        payload.remove("sandboxId");
        payload.remove("placement");
        payload.remove("requestId");
        let digest = format!(
            "sha256:{:x}",
            Sha256::digest(
                super::canonical_create_payload(&serde_json::Value::Object(payload))
                    .expect("fixture Create payload")
                    .as_bytes()
            )
        );
        let storage_ref = object["storage"]["storageRef"].as_str().unwrap();
        let writer_generation = object["storage"]["attachmentGeneration"].as_u64().unwrap();
        serde_json::json!({
            "schemaVersion": 1,
            "sandboxRuntimeId": "sbxi_019af584-1234-7abc-8123-456789abcdef",
            "runtimeTargetId": "original-target",
            "originHostEpochId": origin_host_epoch_id,
            "storageRef": storage_ref,
            "writerGeneration": writer_generation,
            "providerGatewayRef": provider_gateway_ref,
            "providerWorkspace": provider_workspace,
            "providerAddress": "nh-keplbp5c6sa3ohuf",
            "providerMappingVersion": 1,
            "createAttemptId": object["leaseId"].as_str().unwrap(),
            "createOperationId": object["requestId"].as_str().unwrap(),
            "createPayloadDigest": digest,
            "createPrincipalRef": create_principal_ref,
            "createDeadline": "2099-01-01T00:00:00Z",
            "providerRequestUuid": null,
            "providerNativeId": null,
            "releaseProofRef": null,
        })
    }

    /// Returns the exact non-secret execution-host environment projection.
    fn valid_nanohost_environment() -> BTreeMap<String, String> {
        [
            (
                "OPENKIT_NANOHOST_IDENTITY_ID",
                "host_00000000-0000-7001-8000-000000000001",
            ),
            ("OPENKIT_NANOHOST_DEPLOYMENT_ID", "deployment-main"),
            (
                "OPENKIT_NANOHOST_NANOCORE_RENDEZVOUS_URL",
                "http://127.0.0.1:3000",
            ),
            (
                "OPENKIT_NANOHOST_TOKEN_SLOT_A_SECRET_FILE",
                "/etc/openkit/nanohost-token-a",
            ),
            (
                "OPENKIT_NANOHOST_TOKEN_SLOT_A_COMPANION_FILE",
                "/etc/openkit/nanohost-token-a.json",
            ),
            (
                "OPENKIT_NANOHOST_TOKEN_SLOT_B_SECRET_FILE",
                "/etc/openkit/nanohost-token-b",
            ),
            (
                "OPENKIT_NANOHOST_TOKEN_SLOT_B_COMPANION_FILE",
                "/etc/openkit/nanohost-token-b.json",
            ),
        ]
        .into_iter()
        .map(|(key, value)| (key.to_string(), value.to_string()))
        .collect()
    }

    pub(super) fn loopback_session_inputs(
        root: &std::path::Path,
        url: &str,
    ) -> super::NanoHostSessionInputs {
        use crate::credential_slots::{
            CredentialSlot, SlotPairPaths, SlotWriteMaterial, write_credential_slot,
        };
        use crate::nanocore_session::{TlsTrustMaterial, prepare_verified_session_transport};

        let mut environment = valid_nanohost_environment();
        environment.insert(
            "OPENKIT_NANOHOST_NANOCORE_RENDEZVOUS_URL".into(),
            url.to_string(),
        );
        let slot_paths = SlotPairPaths {
            slot_a_secret: root.join("token-a"),
            slot_a_companion: root.join("token-a-meta"),
            slot_b_secret: root.join("token-b"),
            slot_b_companion: root.join("token-b-meta"),
        };
        let selection_context = super::CredentialSelectionContext {
            identity_id: environment["OPENKIT_NANOHOST_IDENTITY_ID"].clone(),
            deployment_id: environment["OPENKIT_NANOHOST_DEPLOYMENT_ID"].clone(),
        };
        write_credential_slot(
            &slot_paths,
            CredentialSlot::A,
            &SlotWriteMaterial {
                token_id: "admission-fixture".into(),
                issuance_generation: 1,
                identity_id: selection_context.identity_id.clone(),
                deployment_id: selection_context.deployment_id.clone(),
                secret: "okt_FAKE_4930".into(),
            },
        )
        .unwrap();
        super::NanoHostSessionInputs {
            rebuild_marker: root.join("fence-started"),
            transport: prepare_verified_session_transport(url, &TlsTrustMaterial::Platform)
                .unwrap(),
            rendezvous_url: url.to_string(),
            slot_paths,
            selection_context,
        }
    }

    #[test]
    fn sandbox_environment_accepts_only_bounded_string_entries() {
        let accepted = serde_json::json!({
            "GITHUB_TOKEN": "secret-value",
            "_SECOND": "line one\nline two"
        });
        assert_eq!(
            parse_sandbox_environment(Some(&accepted))
                .expect("valid sandbox environment")
                .get("GITHUB_TOKEN")
                .map(String::as_str),
            Some("secret-value")
        );
        for rejected in [
            serde_json::json!([]),
            serde_json::json!({"bad-name": "secret"}),
            serde_json::json!({"VALID": 1}),
            serde_json::json!({"VALID": "contains\0nul"}),
        ] {
            assert!(parse_sandbox_environment(Some(&rejected)).is_err());
        }
    }

    /// Proved native create cleanup settles once and retains the same healthy transport session.
    #[test]
    fn create_failure_keeps_session_only_after_proved_cleanup() {
        check_create_session_outcomes(&[
            "error-phase",
            "refused-create-invalid-argument",
            "refused-create-failed-precondition",
            "refused-create-resource-exhausted",
            "refused-create-observation-unavailable",
            "unavailable",
            "deadline",
            "aborted",
            "already-exists",
            "invalid-response",
            "wrong-name",
            "wrong-id",
            "wrong-error-id",
            "wrong-pending-name",
            "observation-unproved",
        ]);
    }

    /// A pre-identity refusal grants no mutation against a foreign occupant at the original address.
    #[test]
    fn refused_create_with_foreign_occupant_fences_without_delete() {
        check_create_session_outcomes(&["refused-create-foreign-occupant"]);
    }

    /// Drives the real Host session and checks Gateway calls, Core settlement, and retained storage.
    fn check_create_session_outcomes(cases: &'static [&'static str]) {
        crate::openshell_client::tests::on_create_fixture_stack(move || {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    use crate::epoch_coordinator::{EpochCoordinator, EpochFault};
                    use crate::openshell_client::tests::ProviderTlsFixture;
                    use std::task::Poll;
                    use tokio::net::TcpListener;

                    let tls = ProviderTlsFixture::new();
                    for &case in cases {
                        let clean = matches!(
                            case,
                            "refused-create-invalid-argument"
                                | "refused-create-failed-precondition"
                                | "refused-create-resource-exhausted"
                        );
                        let foreign = case == "refused-create-foreign-occupant";
                        let root = std::env::temp_dir().join(format!(
                            "nanohost-create-session-{}-{case}",
                            std::process::id()
                        ));
                        std::fs::create_dir_all(&root).unwrap();
                        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                        let inputs = loopback_session_inputs(
                            &root,
                            &format!("http://{}", listener.local_addr().unwrap()),
                        );
                        let fixture_store = crate::persistent_volume::tests::test_store(&root.join("volumes"));
                        crate::persistent_volume::tests::stored_association(
                            &fixture_store,
                            "wst_019af584-1234-7abc-8123-456789abcdef",
                            "nh-keplbp5c6sa3ohuf",
                            1,
                        );
                        let (mut coordinator, worktree) = EpochCoordinator::collection_fixture(&root);
                        let layout = crate::persistent_volume::tests::stored_layout();
                        let storage = coordinator.inspect_storage("storage-one", 1);
                        coordinator.fixture_storage_layout = Some(layout.clone());
                        let provider_gateway_ref = tls.gateway_ref.clone();
                        let create_principal_ref = tls.principal_ref.clone();
                        let physical_epoch = coordinator.physical_epoch().to_string();
                        let mut placement_command: serde_json::Value = serde_json::from_str::<serde_json::Value>(
                            include_str!("core-effect-command-fixture.json"),
                        )
                        .unwrap()
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|entry| entry["kind"] == "sandbox.create")
                        .unwrap()["command"]
                        .clone();
                        placement_command.as_object_mut().unwrap().remove("sandboxId");
                        placement_command["storage"] = serde_json::json!({"storageRef": "wst_019af584-1234-7abc-8123-456789abcdef",
                            "scopeDigest": storage["scopeDigest"], "attachmentGeneration": 1,
                            "layoutDigest": layout.layout_digest(),
                            "targets": [{"target": "/workspace", "volumeRef": "wst_019af584-1234-7abc-8123-456789abcdef-volume"}]});
                        let placement = c1_fixture_placement(
                            &placement_command,
                            &physical_epoch,
                            &provider_gateway_ref,
                            "default",
                            &create_principal_ref,
                        );
                        let gateway = tls.receiver(case, Some(placement.clone())).await;
                        let mut client = tls.provider("default");
                        tls.connect(&mut client, &gateway).await.unwrap();
                        coordinator.fixture_bound_gateway(client);
                        coordinator.fixture_image_probe("/usr/bin/true".into());
                        let reports = coordinator.fixture_invalidation_reports(&root);
                        let members = coordinator.fixture_invalidation_requester();
                        std::fs::write(worktree.join("retained"), b"retained Worker bytes").unwrap();
                        let (continued_tx, continued_rx) = tokio::sync::oneshot::channel();
                        let mut peer = tokio::spawn(async move {
                            let (socket, _) = listener.accept().await.unwrap();
                            let mut connection = h2::server::handshake(socket).await.unwrap();
                            let mut command_issued = false;
                            let mut result_seen = false;
                            let mut followup_create_poll = false;
                            let mut continued = Some(continued_tx);
                            'requests: while let Some(request) = connection.accept().await {
                                let (request, mut respond) = request.expect("Core peer accept");
                                let path = request.uri().path().to_string();
                                assert!(
                                    !foreign || !command_issued,
                                    "the Host must fence before another Core request after foreign occupancy"
                                );
                                let is_create_result = path.ends_with("/sandbox.create/result");
                                if is_create_result {
                                    assert!(
                                        clean,
                                        "uncertain create cannot publish a definite result: {case}"
                                    );
                                    assert!(!result_seen, "exactly one failed-create result");
                                }
                                // The test can inject the member fault once it has the continuation.
                                // That fault can cancel a later poll without a response.
                                let is_trailing_effect_poll = continued.is_none()
                                    && request.method() == http::Method::POST
                                    && path.strip_prefix("/api/nanohost/transport/effects/")
                                        .is_some_and(|effect| !effect.is_empty() && !effect.contains('/'));
                                let mut body = request.into_body();
                                let mut bytes = Vec::new();
                                // Drive incoming frames while leaving new requests for accept().
                                loop {
                                    let read = std::future::poll_fn(|cx| {
                                        if let Poll::Ready(chunk) = body.poll_data(cx) {
                                            return Poll::Ready(Some(chunk));
                                        }
                                        match connection.poll_closed(cx) {
                                            Poll::Pending => body.poll_data(cx).map(Some),
                                            Poll::Ready(result) => {
                                                result.expect("Core peer connection");
                                                Poll::Ready(None)
                                            }
                                        }
                                    })
                                    .await;
                                    let Some(read) = read else {
                                        break 'requests;
                                    };
                                    match read {
                                        Some(Ok(chunk)) => {
                                            body.flow_control().release_capacity(chunk.len()).unwrap();
                                            bytes.extend_from_slice(&chunk);
                                        }
                                        Some(Err(error))
                                            if is_trailing_effect_poll
                                                && error.is_reset()
                                                && error.is_remote()
                                                && error.reason() == Some(h2::Reason::CANCEL) =>
                                        {
                                            continue 'requests;
                                        }
                                        Some(Err(error)) => panic!("Core peer body for {path}: {error}"),
                                        None => break,
                                    }
                                }
                                let payload = if path.ends_with("/session/admit") {
                                    Some(
                                        serde_json::json!({"connectionGeneration": 1, "deploymentId": "deployment-main",
                                        "identityId": "host_00000000-0000-7001-8000-000000000001", "mayCarryWork": true, "role": "authoritative"}),
                                    )
                                } else if is_create_result {
                                    assert_eq!(
                                        serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
                                        serde_json::json!({"requestId": "a".repeat(64), "failureCode": "effect_failed"})
                                    );
                                    result_seen = true;
                                    None
                                } else if path.ends_with("/sandbox.create") && !command_issued {
                                    command_issued = true;
                                    let fixture: serde_json::Value =
                                        serde_json::from_str(include_str!("core-effect-command-fixture.json"))
                                            .unwrap();
                                    let mut command = fixture
                                        .as_array()
                                        .unwrap()
                                        .iter()
                                        .find(|entry| entry["kind"] == "sandbox.create")
                                        .unwrap()["command"]
                                        .clone();
                                    command.as_object_mut().unwrap().remove("sandboxId");
                                    command["storage"] = serde_json::json!({"storageRef": "wst_019af584-1234-7abc-8123-456789abcdef",
                                        "scopeDigest": storage["scopeDigest"], "attachmentGeneration": 1,
                                        "layoutDigest": layout.layout_digest(),
                                        "targets": [{"target": "/workspace", "volumeRef": "wst_019af584-1234-7abc-8123-456789abcdef-volume"}]});
                                    command["placement"] = placement.clone();
                                    Some(command)
                                } else {
                                    if result_seen && path.ends_with("/sandbox.create") {
                                        followup_create_poll = true;
                                    } else if result_seen
                                        && followup_create_poll
                                        && let Some(tx) = continued.take()
                                    {
                                        let _ = tx.send(());
                                    }
                                    None
                                };
                                let response = http::Response::builder()
                                    .status(if payload.is_some() { 200 } else { 204 })
                                    .header(
                                        crate::nanocore_session::NANOHOST_TRANSPORT_REVISION_HEADER,
                                        crate::nanocore_session::NANOHOST_TRANSPORT_REVISION.trim(),
                                    )
                                    .body(())
                                    .unwrap();
                                let mut stream = respond.send_response(response, payload.is_none()).unwrap();
                                if let Some(payload) = payload {
                                    stream
                                        .send_data(
                                            bytes::Bytes::from(serde_json::to_vec(&payload).unwrap()),
                                            true,
                                        )
                                        .unwrap();
                                }
                            }
                        });
                        let host = super::run_sessions(
                            inputs,
                            coordinator,
                            None,
                            tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
                        );
                        tokio::pin!(host);
                        if clean {
                            tokio::select! {
                                biased;
                                result = &mut peer => { result.expect("Core peer assertions"); panic!("Core peer ended"); }
                                result = &mut host => {
                                    let failure = result.unwrap_err();
                                    let observed: Vec<serde_json::Value> = std::fs::read_dir(&reports).unwrap()
                                        .map(|entry| serde_json::from_slice(&std::fs::read(entry.unwrap().path()).unwrap()).unwrap())
                                        .collect();
                                    let expected_loss = "create-request-unproved";
                                    assert!(observed.iter().any(|report| report["fields"]["certainty_loss"] == expected_loss),
                                        "the intended native create failure must precede Host termination");
                                    panic!("proved-clean create ended Host for {case}: observed_create_loss={expected_loss} {failure}");
                                },
                                continued = tokio::time::timeout(Duration::from_secs(5), continued_rx) => continued.expect("continued poll").unwrap(),
                            }
                            assert!(!root.join("fence-started").exists());
                            // This is the real retained store after detach, not the create return value.
                            let store = crate::persistent_volume::tests::test_store(&root.join("volumes"));
                            let inspection = store.inspect("wst_019af584-1234-7abc-8123-456789abcdef", 1);
                            assert_eq!(inspection["state"], "available");
                            assert_eq!(inspection["attachment"], serde_json::Value::Null);
                            members.send(Some(EpochFault::MemberExited(None))).unwrap();
                        }
                        let outcome = tokio::time::timeout(Duration::from_secs(5), &mut host).await;
                        {
                            let calls = gateway.calls.lock().unwrap();
                            let methods: Vec<_> = calls
                                .iter()
                                .map(|(method, _)| method.as_str())
                                .filter(|method| *method != "Health")
                                .collect();
                            assert!(!methods.contains(&"DeleteSandbox"),
                                "a Create refusal cannot authorize Delete for {case}: {methods:?}");
                            assert_eq!(methods.iter().filter(|method| **method == "CreateSandbox").count(), 1);
                            if case.starts_with("refused-create-") {
                                assert_eq!(methods, ["CreateSandbox", "GetSandbox"],
                                    "a pre-identity refusal requires one inspection of the original address");
                            }
                        }
                        let outcome = outcome.unwrap().unwrap_err();
                        peer.abort();
                        if let Err(error) = peer.await {
                            assert!(error.is_cancelled(), "Core peer assertions: {error}");
                        }
                        gateway.peer.abort();
                        if let Err(error) = gateway.peer.await {
                            assert!(error.is_cancelled(), "Gateway peer assertions: {error}");
                        }
                        let super::NanoHostRunFailure::OuterSession(failure) = outcome else {
                            panic!("outer failure expected")
                        };
                        assert_eq!(
                            failure.disposition(),
                            crate::nanocore_session::OuterSessionDisposition::Terminal
                        );
                        assert!(
                            root.join("fence-started").exists(),
                            "terminal create must fence"
                        );
                        assert_eq!(
                            std::fs::read(worktree.join("retained")).unwrap(),
                            b"retained Worker bytes"
                        );
                        if matches!(
                            case,
                            "error-phase"
                                | "refused-create-foreign-occupant"
                                | "refused-create-observation-unavailable"
                        ) {
                            let store = crate::persistent_volume::tests::test_store(&root.join("volumes"));
                            assert_eq!(store.inspect("wst_019af584-1234-7abc-8123-456789abcdef", 1)["state"], "attached");
                            // Runtime spec "Redacted contents and bounds": unknown create cleanup
                            // keeps the original bounded request lineage rather than erasing it.
                            let reports: Vec<serde_json::Value> = std::fs::read_dir(&reports)
                                .unwrap()
                                .map(|entry| {
                                    serde_json::from_slice(&std::fs::read(entry.unwrap().path()).unwrap())
                                        .unwrap()
                                })
                                .collect();
                            assert_eq!(reports.len(), 1);
                            assert_eq!(
                                reports[0]["fields"]["operation"],
                                "sandbox.create",
                                "Host failed before the Create outcome: {}",
                                failure.reason()
                            );
                            assert_eq!(reports[0]["fields"]["sandbox"], "nh-keplbp5c6sa3ohuf");
                            assert_eq!(reports[0]["fields"]["attempt"], "a".repeat(64));
                            assert_eq!(
                                reports[0]["fields"]["certainty_loss"],
                                if case == "error-phase" {
                                    "ready-error-phase"
                                } else {
                                    "create-request-unproved"
                                }
                            );
                        }
                        std::fs::remove_dir_all(&root).unwrap();
                    }
                });
        });
    }

    #[test]
    fn epoch_fence_refusal_is_not_a_definite_create_failure() {
        let command = crate::nanocore_session::PolledEffectCommand {
            kind: super::RuntimeEffectKind::CreateSandbox,
            request_id: "a".repeat(64),
            input: serde_json::json!({}),
            file_data: None,
            admission_failure: None,
            trace_context: opentelemetry::Context::new(),
        };
        assert!(!super::is_definite_create_failure(
            &command,
            crate::epoch_coordinator::STORAGE_WRITE_EPOCH_FENCED
        ));
        assert!(super::is_definite_create_failure(
            &command,
            crate::epoch_coordinator::SANDBOX_CREATE_PRE_MUTATION_STORAGE_REFUSAL
        ));
    }

    /// A pre-mutation storage refusal is request-local Create failure, not an outer-session failure.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn pre_mutation_storage_refusal_settles_create_without_session_abort() {
        use crate::epoch_coordinator::EpochFault;
        use crate::openshell_client::tests::ProviderTlsFixture;
        use sha2::{Digest, Sha256};
        use tokio::net::TcpListener;

        let root = std::env::temp_dir().join(format!(
            "nanohost-premutation-refusal-{}",
            uuid::Uuid::now_v7()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let inputs =
            loopback_session_inputs(&root, &format!("http://{}", listener.local_addr().unwrap()));
        let (mut coordinator, _) =
            crate::epoch_coordinator::EpochCoordinator::collection_fixture(&root);
        let layout = crate::persistent_volume::tests::stored_layout();
        coordinator.fixture_storage_layout = Some(layout.clone());
        coordinator.fixture_invalidation_reports(&root);
        let members = coordinator.fixture_invalidation_requester();

        let tls = ProviderTlsFixture::new();
        let storage_ref = "wst_019af584-1234-7abc-8123-456789abcdef";
        let operation_id = "a".repeat(64);
        let attempt_id = "attempt_019af584-1234-7abc-8123-456789abcdef";
        let address = "nh-keplbp5c6sa3ohuf";
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("core-effect-command-fixture.json")).unwrap();
        let mut command = fixture
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["kind"] == "sandbox.create")
            .unwrap()["command"]
            .clone();
        command.as_object_mut().unwrap().remove("sandboxId");
        command["leaseId"] = attempt_id.into();
        command["storage"] = serde_json::json!({
            "storageRef": storage_ref,
            "scopeDigest": format!("sha256:{}", "b".repeat(64)),
            "attachmentGeneration": 2,
            "layoutDigest": layout.layout_digest(),
            "targets": [{"target": "/workspace", "volumeRef": format!("{storage_ref}-volume")}]
        });
        let mut payload = command.as_object().unwrap().clone();
        payload.remove("requestId");
        let digest = format!(
            "sha256:{:x}",
            Sha256::digest(
                super::canonical_create_payload(&serde_json::Value::Object(payload))
                    .unwrap()
                    .as_bytes()
            )
        );
        let record = serde_json::json!({
            "schemaVersion": 1,
            "sandboxRuntimeId": "sbxi_019af584-1234-7abc-8123-456789abcdef",
            "runtimeTargetId": "original-target",
            "originHostEpochId": coordinator.physical_epoch(),
            "storageRef": storage_ref,
            "writerGeneration": 2,
            "providerGatewayRef": tls.gateway_ref,
            "providerWorkspace": "default",
            "providerAddress": address,
            "providerMappingVersion": 1,
            "createAttemptId": attempt_id,
            "createOperationId": operation_id,
            "createPayloadDigest": digest,
            "createPrincipalRef": tls.principal_ref,
            "createDeadline": "2099-01-01T00:00:00Z",
            "providerRequestUuid": null,
            "providerNativeId": null,
            "releaseProofRef": null,
        });
        let receiver = tls
            .receiver("incarnation-owned", Some(record.clone()))
            .await;
        let mut client = tls.provider("default");
        tls.connect(&mut client, &receiver).await.unwrap();
        client.provider_readiness().await.unwrap();
        coordinator.fixture_bound_gateway(client);
        command["requestId"] = operation_id.clone().into();
        command["placement"] = record;

        let (continued_tx, continued_rx) = tokio::sync::oneshot::channel();
        let peer = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut connection = h2::server::handshake(socket).await.unwrap();
            let mut command_issued = false;
            let mut result_seen = false;
            let mut continued = Some(continued_tx);
            while let Some(request) = connection.accept().await {
                let accepted = match request {
                    Ok(accepted) => accepted,
                    Err(error) if result_seen => {
                        let _ = error;
                        break;
                    }
                    Err(error) => {
                        panic!("Core peer connection failed before the Create result: {error}")
                    }
                };
                let (request, mut respond) = accepted;
                let path = request.uri().path().to_string();
                let mut body = request.into_body();
                let mut bytes = Vec::new();
                while let Some(chunk) = body.data().await {
                    let chunk = match chunk {
                        Ok(chunk) => chunk,
                        Err(_) if !path.ends_with("/sandbox.create/result") => break,
                        Err(error) => panic!("Core peer result body failed: {error}"),
                    };
                    body.flow_control().release_capacity(chunk.len()).unwrap();
                    bytes.extend_from_slice(&chunk);
                }
                let payload = if path.ends_with("/session/admit") {
                    Some(serde_json::json!({
                        "connectionGeneration": 1, "deploymentId": "deployment-main",
                        "identityId": "host_00000000-0000-7001-8000-000000000001",
                        "mayCarryWork": true, "role": "authoritative"
                    }))
                } else if path.ends_with("/sandbox.create/result") {
                    assert!(!result_seen, "exactly one failed-create result");
                    assert_eq!(
                        serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
                        serde_json::json!({"requestId": operation_id, "failureCode": "effect_failed"})
                    );
                    result_seen = true;
                    None
                } else if path.ends_with("/sandbox.create") && !command_issued {
                    command_issued = true;
                    Some(command.clone())
                } else {
                    if result_seen
                        && path.starts_with("/api/nanohost/transport/effects/")
                        && !path.ends_with("/result")
                        && let Some(tx) = continued.take()
                    {
                        let _ = tx.send(());
                    }
                    None
                };
                let response = http::Response::builder()
                    .status(if payload.is_some() { 200 } else { 204 })
                    .header(
                        crate::nanocore_session::NANOHOST_TRANSPORT_REVISION_HEADER,
                        crate::nanocore_session::NANOHOST_TRANSPORT_REVISION.trim(),
                    )
                    .body(())
                    .unwrap();
                let mut stream = match respond.send_response(response, payload.is_none()) {
                    Ok(stream) => stream,
                    Err(error) if result_seen => {
                        let _ = error;
                        break;
                    }
                    Err(error) => {
                        panic!("Core peer response failed before the Create result: {error}")
                    }
                };
                if let Some(payload) = payload {
                    stream
                        .send_data(
                            bytes::Bytes::from(serde_json::to_vec(&payload).unwrap()),
                            true,
                        )
                        .unwrap();
                }
            }
        });

        let host = super::run_sessions(
            inputs,
            coordinator,
            None,
            tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
        );
        tokio::pin!(host);
        tokio::select! {
            biased;
            result = &mut host => {
                let failure = result.unwrap_err();
                panic!("pre-mutation storage refusal aborted the outer session: {failure}");
            }
            continued = tokio::time::timeout(Duration::from_secs(30), continued_rx) => {
                continued.expect("continued poll deadline").unwrap();
            }
        }
        assert!(!root.join("fence-started").exists());
        members.send(Some(EpochFault::MemberExited(None))).unwrap();
        let outcome = tokio::time::timeout(Duration::from_secs(10), &mut host).await;
        peer.abort();
        receiver.peer.abort();
        match peer.await {
            Ok(()) => {}
            Err(error) if error.is_cancelled() => {}
            Err(error) => panic!("Core peer assertion failed: {error}"),
        }
        let failure = outcome.unwrap().unwrap_err();
        let NanoHostRunFailure::OuterSession(failure) = failure else {
            panic!("outer failure expected")
        };
        assert_eq!(failure.reason(), "nanohost epoch member failed");
        assert!(root.join("fence-started").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    /// A clean seed refusal settles once and continues; cleanup uncertainty still fences the Host.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn seed_refusal_keeps_the_session_only_after_proved_cleanup() {
        use tokio::net::TcpListener;

        for (clean, storage_error) in [
            (true, crate::persistent_volume::IMAGE_SEED_REJECTED),
            (true, "private Docker seed copy failed"),
            (true, "private Docker seed extraction failed"),
            (false, "persistent storage seed cleanup uncertain"),
        ] {
            let root = std::env::temp_dir().join(format!(
                "nanohost-seed-session-{}-{clean}",
                std::process::id()
            ));
            std::fs::create_dir_all(&root).unwrap();
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let inputs = loopback_session_inputs(
                &root,
                &format!("http://{}", listener.local_addr().unwrap()),
            );
            let (mut coordinator, _) =
                crate::epoch_coordinator::EpochCoordinator::collection_fixture(&root);
            let tls = crate::openshell_client::tests::ProviderTlsFixture::new();
            let gateway = tls.receiver("provider-readiness", None).await;
            let mut client = tls.provider("default");
            tls.connect(&mut client, &gateway).await.unwrap();
            coordinator.fixture_bound_gateway(client);
            let provider_gateway_ref = tls.gateway_ref.clone();
            let create_principal_ref = tls.principal_ref.clone();
            let physical_epoch = coordinator.physical_epoch().to_string();
            coordinator.fixture_storage_failure = Some(storage_error);
            coordinator.fixture_invalidation_reports(&root);
            let members = coordinator.fixture_invalidation_requester();
            let (continued_tx, continued_rx) = tokio::sync::oneshot::channel();
            let mut peer = tokio::spawn(async move {
                let (socket, _) = listener.accept().await.unwrap();
                let mut connection = h2::server::handshake(socket).await.unwrap();
                let mut command_issued = false;
                let mut result_seen = false;
                let mut followup_create_poll = false;
                let mut continued = Some(continued_tx);
                'requests: while let Some(request) = connection.accept().await {
                    let (request, mut respond) = request.unwrap();
                    let path = request.uri().path().to_string();
                    let mut body = request.into_body();
                    let mut bytes = Vec::new();
                    // Keep driving HTTP/2 while a request body is pending.
                    while let Some(chunk) = tokio::select! {
                        biased;
                        chunk = body.data() => chunk,
                        result = std::future::poll_fn(|cx| connection.poll_closed(cx)) => {
                            result.expect("seed peer connection");
                            break 'requests;
                        }
                    } {
                        let chunk = match chunk {
                            Ok(chunk) => chunk,
                            Err(error)
                                if command_issued
                                    && error.is_reset()
                                    && error.is_remote()
                                    && error.reason() == Some(h2::Reason::CANCEL) =>
                            {
                                continue 'requests;
                            }
                            Err(error) => panic!("seed peer body for {path}: {error}"),
                        };
                        body.flow_control().release_capacity(chunk.len()).unwrap();
                        bytes.extend_from_slice(&chunk);
                    }
                    let payload = if path.ends_with("/session/admit") {
                        Some(serde_json::json!({
                            "connectionGeneration": 1, "deploymentId": "deployment-main",
                            "identityId": "host_00000000-0000-7001-8000-000000000001", "mayCarryWork": true, "role": "authoritative"
                        }))
                    } else if path.ends_with("/sandbox.create/result") {
                        assert!(clean, "uncertain cleanup cannot publish a definite result");
                        assert!(!result_seen, "exactly one failed-create result");
                        assert_eq!(
                            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
                            serde_json::json!({"requestId": "a".repeat(64), "failureCode": "effect_failed"})
                        );
                        result_seen = true;
                        None
                    } else if path.ends_with("/sandbox.create") && !command_issued {
                        command_issued = true;
                        let fixture: serde_json::Value =
                            serde_json::from_str(include_str!("core-effect-command-fixture.json"))
                                .unwrap();
                        let mut command = fixture
                            .as_array()
                            .unwrap()
                            .iter()
                            .find(|entry| entry["kind"] == "sandbox.create")
                            .unwrap()["command"]
                            .clone();
                        command.as_object_mut().unwrap().remove("sandboxId");
                        command["placement"] = c1_fixture_placement(
                            &command,
                            &physical_epoch,
                            &provider_gateway_ref,
                            "default",
                            &create_principal_ref,
                        );
                        Some(command)
                    } else {
                        if result_seen && path.ends_with("/sandbox.create") {
                            // Empty polling is allowed; it never reissues the accepted command.
                            followup_create_poll = true;
                        } else if result_seen
                            && followup_create_poll
                            && let Some(tx) = continued.take()
                        {
                            // A further request proves the Host consumed the empty create response.
                            let _ = tx.send(());
                        }
                        None
                    };
                    let response = http::Response::builder()
                        .status(if payload.is_some() { 200 } else { 204 })
                        .header(
                            crate::nanocore_session::NANOHOST_TRANSPORT_REVISION_HEADER,
                            crate::nanocore_session::NANOHOST_TRANSPORT_REVISION.trim(),
                        )
                        .body(())
                        .unwrap();
                    let mut stream = respond.send_response(response, payload.is_none()).unwrap();
                    if let Some(payload) = payload {
                        stream
                            .send_data(
                                bytes::Bytes::from(serde_json::to_vec(&payload).unwrap()),
                                true,
                            )
                            .unwrap();
                    }
                }
            });
            let host = super::run_sessions(
                inputs,
                coordinator,
                None,
                tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
            );
            tokio::pin!(host);
            if clean {
                tokio::select! {
                    biased;
                    result = &mut peer => {
                        result.expect("seed peer assertions must propagate");
                        panic!("seed peer ended before healthy continued polling");
                    }
                    result = &mut host => panic!("clean seed refusal ended the Host: {}", result.unwrap_err()),
                    continued = tokio::time::timeout(Duration::from_secs(5), continued_rx) => continued.expect("continued poll").unwrap(),
                }
                assert!(!root.join("fence-started").exists());
                members
                    .send(Some(crate::epoch_coordinator::EpochFault::MemberExited(
                        None,
                    )))
                    .unwrap();
            }
            let outcome = tokio::time::timeout(Duration::from_secs(5), &mut host).await;
            peer.abort();
            match peer.await {
                Ok(()) => {}
                Err(error) if error.is_cancelled() => {}
                Err(error) => panic!("seed peer assertion failed: {error}"),
            }
            let failure = outcome.unwrap().unwrap_err();
            let super::NanoHostRunFailure::OuterSession(failure) = failure else {
                panic!("outer failure expected")
            };
            assert_eq!(
                failure.disposition(),
                crate::nanocore_session::OuterSessionDisposition::Terminal
            );
            assert_eq!(
                failure.reason(),
                if clean {
                    "nanohost epoch member failed"
                } else {
                    "persistent storage seed cleanup uncertain"
                }
            );
            assert!(root.join("fence-started").exists());
            std::fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn retained_mount_targets_must_be_writable_under_the_admitted_policy() {
        let policy = render_sandbox_policy(&serde_json::json!({
            "additionalFilesystemGrants": [],
            "additionalNetworkEndpoints": []
        }))
        .unwrap();
        let storage = parse_storage_attachment(Some(&serde_json::json!({
            "storageRef": "storage-one",
            "scopeDigest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "attachmentGeneration": 1,
            "layoutDigest": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "targets": [
                {"target": "/sandbox", "volumeRef": "sandbox-volume"},
                {"target": "/workspace", "volumeRef": "workspace-volume"}
            ]
        })))
        .unwrap();
        assert!(storage_targets_allowed(&policy, &storage));

        let mut outside_policy = storage;
        outside_policy.targets[0].target = "/data".into();
        assert!(!storage_targets_allowed(&policy, &outside_policy));
    }

    /// Exercises the actual TCP timeout arm and production invalidation export without host effects.
    #[tokio::test]
    async fn tcp_startup_deadline_exports_epoch_creation_failure() {
        use tokio::net::{TcpSocket, TcpStream};

        struct FixtureRoot(std::path::PathBuf);
        impl Drop for FixtureRoot {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let root = FixtureRoot(std::env::temp_dir().join(format!(
            "nanohost-tcp-deadline-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos(),
        )));
        let socket = TcpSocket::new_v4().unwrap();
        socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        // Linux admits one queued connection with backlog zero; retain it and never accept.
        let listener = socket.listen(0).unwrap();
        let address = listener.local_addr().unwrap();
        let _queued = TcpStream::connect(address).await.unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(50), TcpStream::connect(address))
                .await
                .is_err(),
            "fixture must prove a pending TCP connection before paused time starts"
        );
        let url = format!("https://{address}");
        std::fs::create_dir_all(&root.0).unwrap();
        let inputs = loopback_session_inputs(&root.0, &url);
        let (mut coordinator, _) =
            crate::epoch_coordinator::EpochCoordinator::collection_fixture(&root.0);
        let reports = coordinator.fixture_invalidation_reports(&root.0);
        tokio::time::pause();
        let started = tokio::time::Instant::now();
        let failure = super::run_sessions(
            inputs,
            coordinator,
            None,
            started + super::STARTUP_READINESS_HARD_LIMIT,
        )
        .await
        .expect_err("queued listener must expire TCP startup");
        let elapsed = tokio::time::Instant::now() - started;
        // Tokio rounds the absolute deadline to its next millisecond timer tick.
        assert!(
            elapsed >= super::STARTUP_READINESS_HARD_LIMIT
                && elapsed <= super::STARTUP_READINESS_HARD_LIMIT + Duration::from_millis(1)
        );
        let reports = std::fs::read_dir(reports)
            .unwrap()
            .map(|entry| {
                serde_json::from_slice::<serde_json::Value>(
                    &std::fs::read(entry.unwrap().path()).unwrap(),
                )
                .unwrap()
            })
            .collect::<Vec<_>>();
        assert_eq!(
            reports.len(),
            1,
            "TCP deadline must export the startup invalidation report"
        );
        assert_eq!(reports[0]["trigger"], "epoch-creation-failure");
        assert_eq!(
            reports[0]["fields"]["readiness"],
            "last_succeeded=unavailable"
        );
        assert_eq!(reports[0]["complete"], true);
        assert!(root.0.join("fence-started").is_file());
        assert!(
            matches!(failure, super::NanoHostRunFailure::OuterSession(ref failure)
            if failure.reason() == "outer-session startup hard bound exceeded")
        );
    }

    /// Drives production admission, reconnect, readiness, and member supervision over loopback.
    #[tokio::test]
    #[ignore = "CARRIED(p1-a11): requires live OpenShell/systemd real runtime unavailable in container CI"]
    async fn a2_2_post_admission_core_outage_over_300s_preserves_nanohost_epoch() {
        use crate::credential_slots::{
            CredentialSlot, SlotPairPaths, SlotWriteMaterial, write_credential_slot,
        };
        use crate::epoch_coordinator::EpochFault;
        use crate::nanocore_session::{
            OuterSessionDisposition, TlsTrustMaterial, prepare_verified_session_transport,
        };
        use tokio::net::{TcpListener, TcpStream};

        // Start the real isolated runtime; only the Core peer uses loopback fault injection.
        struct FixtureRoot(std::path::PathBuf);
        impl Drop for FixtureRoot {
            fn drop(&mut self) {
                std::fs::remove_dir_all(&self.0).unwrap();
            }
        }
        let root = FixtureRoot(std::env::temp_dir().join(format!(
            "nanohost-outage-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        )));
        std::fs::create_dir_all(&root.0).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let url = format!("http://{address}");
        let mut environment = valid_nanohost_environment();
        environment.insert(
            "OPENKIT_NANOHOST_NANOCORE_RENDEZVOUS_URL".into(),
            url.clone(),
        );
        let slot_paths = SlotPairPaths {
            slot_a_secret: root.0.join("token-a"),
            slot_a_companion: root.0.join("token-a-meta"),
            slot_b_secret: root.0.join("token-b"),
            slot_b_companion: root.0.join("token-b-meta"),
        };
        let selection_context = super::CredentialSelectionContext {
            identity_id: environment["OPENKIT_NANOHOST_IDENTITY_ID"].clone(),
            deployment_id: environment["OPENKIT_NANOHOST_DEPLOYMENT_ID"].clone(),
        };
        write_credential_slot(
            &slot_paths,
            CredentialSlot::A,
            &SlotWriteMaterial {
                token_id: "outage-fixture".into(),
                issuance_generation: 1,
                identity_id: selection_context.identity_id.clone(),
                deployment_id: selection_context.deployment_id.clone(),
                secret: "okt_FAKE_be33".into(),
            },
        )
        .unwrap();
        let inputs = super::NanoHostSessionInputs {
            rebuild_marker: root.0.join("fence-started"),
            transport: prepare_verified_session_transport(&url, &TlsTrustMaterial::Platform)
                .unwrap(),
            rendezvous_url: url,
            slot_paths,
            selection_context,
        };
        let before = crate::epoch_coordinator::runtime_start_counts();
        let runtime_root = root.0.clone();
        let coordinator = tokio::task::spawn_blocking(move || {
            crate::epoch_rebuild_tests::start_runtime(&runtime_root)
        })
        .await
        .unwrap();
        let physical_epoch = coordinator.physical_epoch().to_string();
        let reports = root.0.join("reports");
        let members = coordinator.fixture_invalidation_requester();
        let (observations, mut observed) = tokio::sync::mpsc::unbounded_channel();

        /// Acts as Core authority: each physical connection gets one admission and readiness.
        async fn core_peer(
            socket: TcpStream,
            generation: u64,
            mut delayed_ack: Option<tokio::sync::oneshot::Receiver<()>>,
            observations: tokio::sync::mpsc::UnboundedSender<(u64, String)>,
        ) {
            let mut connection = h2::server::handshake(socket).await.unwrap();
            let mut epoch = None;
            let mut admitted = false;
            let mut ready_reported = false;
            while let Some(request) = connection.accept().await {
                let (request, mut respond) = request.unwrap();
                let path = request.uri().path().to_string();
                let mut body = request.into_body();
                let mut bytes = Vec::new();
                while let Some(chunk) = body.data().await {
                    let chunk = chunk.unwrap();
                    body.flow_control().release_capacity(chunk.len()).unwrap();
                    bytes.extend_from_slice(&chunk);
                }
                if path == "/api/nanohost/transport/session/admit" {
                    assert!(!admitted, "exactly one admission per physical connection");
                    admitted = true;
                    assert_eq!(bytes, b"{}");
                    let body = serde_json::json!({
                        "connectionGeneration": generation, "deploymentId": "deployment-main",
                        "identityId": "host_00000000-0000-7001-8000-000000000001", "mayCarryWork": true, "role": "authoritative"
                    });
                    let mut response = respond
                        .send_response(
                            http::Response::builder()
                                .status(200)
                                .header(
                                    crate::nanocore_session::NANOHOST_TRANSPORT_REVISION_HEADER,
                                    crate::nanocore_session::NANOHOST_TRANSPORT_REVISION.trim(),
                                )
                                .body(())
                                .unwrap(),
                            false,
                        )
                        .unwrap();
                    response
                        .send_data(bytes::Bytes::from(serde_json::to_vec(&body).unwrap()), true)
                        .unwrap();
                } else {
                    assert!(admitted);
                    if path == "/api/nanohost/transport/session/readiness" {
                        assert!(epoch.is_none(), "exactly one readiness per generation");
                        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                        assert_eq!(body.as_object().unwrap().len(), 1);
                        epoch = Some(body["physicalEpoch"].as_str().unwrap().to_string());
                        if let Some(release) = delayed_ack.take() {
                            observations
                                .send((generation, epoch.clone().unwrap()))
                                .unwrap();
                            // Hold the old response callback across physical disconnect and successor readiness.
                            release.await.unwrap();
                            let _ = respond.send_response(
                                http::Response::builder().status(204).body(()).unwrap(),
                                true,
                            );
                            return;
                        }
                    } else {
                        // No command or result is supplied: reconnect must not create a Sandbox or launch a worker.
                        assert!(
                            path.starts_with("/api/nanohost/transport/effects/")
                                && !path.ends_with("/result"),
                            "unexpected effect: {path}"
                        );
                        if !ready_reported {
                            observations
                                .send((generation, epoch.clone().expect("readiness before work")))
                                .unwrap();
                            ready_reported = true;
                        }
                    }
                    respond
                        .send_response(
                            http::Response::builder().status(204).body(()).unwrap(),
                            true,
                        )
                        .unwrap();
                }
            }
        }

        let host = super::run_sessions(
            inputs,
            coordinator,
            None,
            tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
        );
        tokio::pin!(host);
        let (socket, _) = tokio::select! {
            result = &mut host => panic!("Host ended before admission: {}", result.unwrap_err()),
            accepted = tokio::time::timeout(Duration::from_secs(5), listener.accept()) => accepted.unwrap().unwrap(),
        };
        let socket = socket.into_std().unwrap();
        let disconnect = socket.try_clone().unwrap();
        let socket = TcpStream::from_std(socket).unwrap();
        let (release_old_ack, old_ack) = tokio::sync::oneshot::channel();
        let old_peer = tokio::spawn(core_peer(socket, 1, Some(old_ack), observations.clone()));
        let first = tokio::select! {
            result = &mut host => panic!("Host ended before readiness: {}", result.unwrap_err()),
            observation = tokio::time::timeout(Duration::from_secs(5), observed.recv()) => observation.unwrap().unwrap(),
        };
        assert_eq!(first, (1, physical_epoch.clone()));
        disconnect.shutdown(std::net::Shutdown::Both).unwrap();
        drop(disconnect);
        let (socket, _) = tokio::select! {
            result = &mut host => panic!("Host ended before lost-ACK reconnect: {}", result.unwrap_err()),
            accepted = tokio::time::timeout(Duration::from_secs(5), listener.accept()) => accepted.unwrap().unwrap(),
        };
        let peer = tokio::spawn(core_peer(socket, 2, None, observations.clone()));
        let reconnected = tokio::select! {
            result = &mut host => panic!("Host ended before acknowledged successor readiness: {}", result.unwrap_err()),
            observation = tokio::time::timeout(Duration::from_secs(5), observed.recv()) => observation.unwrap().unwrap(),
        };
        assert_eq!(
            reconnected,
            (2, physical_epoch.clone()),
            "reconnect must reuse the runtime epoch"
        );
        drop(listener);
        peer.abort();
        assert!(peer.await.unwrap_err().is_cancelled());
        assert!(
            TcpStream::connect(address).await.is_err(),
            "Core endpoint must refuse connections"
        );

        tokio::time::pause();
        // Yield while polling the real loop so it observes close/refusal and installs its retry timer.
        for _ in 0..200 {
            tokio::select! {
                biased;
                result = &mut host => panic!("Host ended during outage: {}", result.unwrap_err()),
                () = tokio::task::yield_now() => {}
            }
        }
        tokio::time::advance(Duration::from_secs(301)).await;
        for _ in 0..200 {
            tokio::select! {
                biased;
                result = &mut host => panic!("Host ended beyond the aggregate deadline: {}", result.unwrap_err()),
                () = tokio::task::yield_now() => {}
            }
        }
        assert!(
            observed.try_recv().is_err(),
            "Host must stay non-ready during refusal"
        );
        tokio::time::resume();

        let listener = TcpListener::bind(address).await.unwrap();
        let (socket, _) = tokio::select! {
            result = &mut host => panic!("Host ended before successor: {}", result.unwrap_err()),
            accepted = tokio::time::timeout(Duration::from_secs(5), listener.accept()) => accepted.unwrap().unwrap(),
        };
        let peer = tokio::spawn(core_peer(socket, 3, None, observations));
        let successor = tokio::select! {
            result = &mut host => panic!("Host ended before successor readiness: {}", result.unwrap_err()),
            observation = tokio::time::timeout(Duration::from_secs(5), observed.recv()) => observation.unwrap().unwrap(),
        };
        assert_eq!(successor, (3, physical_epoch));
        release_old_ack.send(()).unwrap();
        old_peer.await.unwrap();
        let after = crate::epoch_coordinator::runtime_start_counts();
        assert_eq!((after.0 - before.0, after.1 - before.1), (1, 1));
        eprintln!(
            "A2.2 actual runtime starts={} epoch issuances={} connection generations=1->2->3",
            after.0 - before.0,
            after.1 - before.1
        );
        assert!(
            observed.try_recv().is_err(),
            "only one successor becomes ready"
        );
        tokio::select! {
            result = &mut host => panic!("Host ended after successor readiness: {}", result.unwrap_err()),
            extra = tokio::time::timeout(Duration::from_millis(20), listener.accept()) => assert!(extra.is_err(), "only one physical successor connection"),
        }
        members.send(Some(EpochFault::MemberExited(None))).unwrap();
        let terminal = tokio::time::timeout(Duration::from_secs(5), &mut host)
            .await
            .unwrap()
            .unwrap_err();
        let super::NanoHostRunFailure::OuterSession(terminal) = terminal else {
            panic!("expected classified member failure")
        };
        assert_eq!(terminal.disposition(), OuterSessionDisposition::Terminal);
        assert_eq!(terminal.reason(), "nanohost epoch member failed");
        let reports = std::fs::read_dir(reports)
            .unwrap()
            .map(|entry| {
                serde_json::from_slice::<serde_json::Value>(
                    &std::fs::read(entry.unwrap().path()).unwrap(),
                )
                .unwrap()
            })
            .collect::<Vec<_>>();
        assert_eq!(reports.len(), 1);
        assert_eq!(reports[0]["trigger"], "member-exit");
        assert_eq!(reports[0]["complete"], true);
        assert_eq!(
            reports[0]["fields"]["readiness"],
            "last_succeeded=core-acknowledgement"
        );
        peer.abort();
        assert!(peer.await.unwrap_err().is_cancelled());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn ready_epoch_terminal_poll_exports_terminal_session_failure() {
        use tokio::net::{TcpListener, TcpStream};

        struct FixtureRoot(std::path::PathBuf);
        impl Drop for FixtureRoot {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let root = FixtureRoot(std::env::temp_dir().join(format!(
            "nanohost-terminal-session-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        )));
        std::fs::create_dir_all(&root.0).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let inputs = loopback_session_inputs(&root.0, &format!("http://{address}"));
        let (mut coordinator, _) =
            crate::epoch_coordinator::EpochCoordinator::collection_fixture(&root.0);
        let _gateway = bind_session_fixture_provider(&mut coordinator).await;
        let reports = coordinator.fixture_invalidation_reports(&root.0);
        let marker = root.0.join("fence-started");

        async fn core_peer(socket: TcpStream) {
            let mut connection = h2::server::handshake(socket).await.unwrap();
            let mut admitted = false;
            let mut ready = false;
            while let Some(request) = connection.accept().await {
                let (request, mut respond) = request.unwrap();
                let path = request.uri().path().to_string();
                let bytes = read_session_fixture_body(&mut connection, request.into_body()).await;
                if path == "/api/nanohost/transport/session/admit" {
                    assert!(!admitted);
                    admitted = true;
                    assert_eq!(bytes, b"{}");
                    let payload = serde_json::json!({
                        "connectionGeneration": 1, "deploymentId": "deployment-main",
                        "identityId": "host_00000000-0000-7001-8000-000000000001", "mayCarryWork": true, "role": "authoritative"
                    });
                    let mut response = respond
                        .send_response(
                            http::Response::builder()
                                .status(200)
                                .header(
                                    crate::nanocore_session::NANOHOST_TRANSPORT_REVISION_HEADER,
                                    crate::nanocore_session::NANOHOST_TRANSPORT_REVISION.trim(),
                                )
                                .body(())
                                .unwrap(),
                            false,
                        )
                        .unwrap();
                    response
                        .send_data(
                            bytes::Bytes::from(serde_json::to_vec(&payload).unwrap()),
                            true,
                        )
                        .unwrap();
                } else if path == "/api/nanohost/transport/session/readiness" {
                    assert!(admitted);
                    assert!(!ready);
                    ready = true;
                    respond
                        .send_response(
                            http::Response::builder().status(204).body(()).unwrap(),
                            true,
                        )
                        .unwrap();
                } else {
                    assert!(ready, "poll follows readiness");
                    respond
                        .send_response(
                            http::Response::builder().status(400).body(()).unwrap(),
                            true,
                        )
                        .unwrap();
                }
            }
        }

        let host = super::run_sessions(
            inputs,
            coordinator,
            None,
            tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
        );
        tokio::pin!(host);
        let (socket, _) = tokio::select! {
            result = &mut host => panic!("Host ended before admission: {}", result.unwrap_err()),
            accepted = tokio::time::timeout(Duration::from_secs(5), listener.accept()) => accepted.unwrap().unwrap(),
        };
        let peer = tokio::spawn(core_peer(socket));
        let terminal = tokio::time::timeout(Duration::from_secs(5), &mut host)
            .await
            .expect("terminal poll")
            .expect_err("poll rejection is terminal");
        assert_eq!(terminal.process_exit_status(), 1);
        let super::NanoHostRunFailure::OuterSession(failure) = terminal else {
            panic!("expected the original outer-session failure");
        };
        assert_eq!(
            failure.disposition(),
            crate::nanocore_session::OuterSessionDisposition::Terminal
        );
        assert_eq!(failure.reason(), "effect command poll rejected");
        assert_eq!(failure.status(), Some(400));
        let rendered = super::NanoHostRunFailure::OuterSession(failure).to_string();
        assert!(rendered.contains("effect command poll rejected"));
        let reports = std::fs::read_dir(reports)
            .unwrap()
            .map(|entry| {
                serde_json::from_slice::<serde_json::Value>(
                    &std::fs::read(entry.unwrap().path()).unwrap(),
                )
                .unwrap()
            })
            .collect::<Vec<_>>();
        assert_eq!(reports.len(), 1);
        assert_eq!(reports[0]["trigger"], "terminal-session-failure");
        assert_eq!(reports[0]["complete"], true);
        assert!(
            marker.is_file(),
            "terminal session failure preserves a fence marker"
        );
        peer.abort();
        let _ = peer.await;
    }

    /// Chooses the scripted Core action from the connection index, request path and nth hit on that path.
    type CoreScript = std::sync::Arc<dyn Fn(usize, &str, usize) -> CoreAction + Send + Sync>;

    type CoreLog = std::sync::Arc<Mutex<Vec<(usize, String, Vec<u8>, u16)>>>;

    /// What the scripted Core does with one request on one physical connection.
    enum CoreAction {
        Status(u16),
        Command(Vec<u8>),
        Close,
    }

    const B3_REQUEST_ID: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B3_ACQUIRE_POLL: &str = "/api/nanohost/transport/effects/image.acquire";
    const B3_ACQUIRE_RESULT: &str = "/api/nanohost/transport/effects/image.acquire/result";

    /// One acquire command whose local digest is absent from the store, so execution fails definitively.
    fn b3_failing_acquire_command() -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "requestId": B3_REQUEST_ID,
            "backendSessionId": "nh-1111111111111111-2222222222222222",
            "leaseId": "attempt_00000000-0000-7000-8000-000000000001",
            "packageSnapshotId": "snapshot_producer_pin",
            "imageReference": format!("sha256:{}", "c".repeat(64)),
        }))
        .unwrap()
    }

    /// Serves the real admission and readiness routes, then lets the script decide every other request.
    async fn b3_core_peer(
        socket: tokio::net::TcpStream,
        connection_index: usize,
        log: CoreLog,
        script: CoreScript,
    ) {
        let mut connection = h2::server::handshake(socket).await.unwrap();
        let mut seen_on_path = BTreeMap::<String, usize>::new();
        while let Some(request) = connection.accept().await {
            let (request, mut respond) = request.unwrap();
            let path = request.uri().path().to_string();
            let bytes = read_session_fixture_body(&mut connection, request.into_body()).await;
            let respond_with = |respond: &mut h2::server::SendResponse<bytes::Bytes>,
                                status: u16,
                                payload: Option<Vec<u8>>| {
                let mut response = http::Response::builder().status(status);
                if path == "/api/nanohost/transport/session/admit" {
                    response = response.header(
                        crate::nanocore_session::NANOHOST_TRANSPORT_REVISION_HEADER,
                        crate::nanocore_session::NANOHOST_TRANSPORT_REVISION.trim(),
                    );
                }
                let end = payload.is_none();
                let mut stream = respond
                    .send_response(response.body(()).unwrap(), end)
                    .unwrap();
                if let Some(payload) = payload {
                    stream.send_data(bytes::Bytes::from(payload), true).unwrap();
                }
            };
            if path == "/api/nanohost/transport/session/admit" {
                let payload = serde_json::json!({
                    "connectionGeneration": connection_index + 1,
                    "deploymentId": "deployment-main",
                    "identityId": "host_00000000-0000-7001-8000-000000000001",
                    "mayCarryWork": true,
                    "role": "authoritative"
                });
                log.lock()
                    .unwrap()
                    .push((connection_index, path.clone(), bytes, 200));
                respond_with(
                    &mut respond,
                    200,
                    Some(serde_json::to_vec(&payload).unwrap()),
                );
                continue;
            }
            if path == "/api/nanohost/transport/session/readiness" {
                log.lock()
                    .unwrap()
                    .push((connection_index, path.clone(), bytes, 204));
                respond_with(&mut respond, 204, None);
                continue;
            }
            let nth = {
                let count = seen_on_path.entry(path.clone()).or_default();
                *count += 1;
                *count
            };
            match script(connection_index, &path, nth) {
                CoreAction::Close => {
                    log.lock().unwrap().push((connection_index, path, bytes, 0));
                    return;
                }
                CoreAction::Status(status) => {
                    log.lock()
                        .unwrap()
                        .push((connection_index, path.clone(), bytes, status));
                    respond_with(&mut respond, status, None);
                }
                CoreAction::Command(payload) => {
                    log.lock()
                        .unwrap()
                        .push((connection_index, path.clone(), bytes, 200));
                    respond_with(&mut respond, 200, Some(payload));
                }
            }
        }
    }

    /// Accepts every physical connection the production loop opens and numbers them.
    fn b3_accept_loop(
        listener: tokio::net::TcpListener,
        log: CoreLog,
        script: CoreScript,
    ) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let mut index = 0;
            while let Ok((socket, _)) = listener.accept().await {
                tokio::spawn(b3_core_peer(socket, index, log.clone(), script.clone()));
                index += 1;
            }
        })
    }

    struct B3Root(std::path::PathBuf);
    impl Drop for B3Root {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn b3_root(label: &str) -> B3Root {
        let root = std::env::temp_dir().join(format!(
            "nanohost-b3-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        B3Root(root)
    }

    /// Waits until the scripted Core has logged `done`, failing at that assertion instead of hanging.
    async fn b3_wait_for(
        host: &mut (impl std::future::Future<Output = Result<(), super::NanoHostRunFailure>> + Unpin),
        log: &CoreLog,
        what: &str,
        done: impl Fn(&[(usize, String, Vec<u8>, u16)]) -> bool,
    ) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        loop {
            if done(&log.lock().unwrap()) {
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for {what}; log: {:?}",
                log.lock()
                    .unwrap()
                    .iter()
                    .map(|e| (e.0, e.1.clone(), e.3))
                    .collect::<Vec<_>>()
            );
            tokio::select! {
                result = &mut *host => panic!("the host ended while waiting for {what}: {:?}", result.err().map(|e| e.to_string())),
                () = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
        }
    }

    fn b3_result_entries(
        log: &[(usize, String, Vec<u8>, u16)],
    ) -> Vec<&(usize, String, Vec<u8>, u16)> {
        log.iter()
            .filter(|entry| entry.1 == B3_ACQUIRE_RESULT)
            .collect()
    }

    fn b3_is_effect_poll(entry: &(usize, String, Vec<u8>, u16)) -> bool {
        entry.1.starts_with("/api/nanohost/transport/effects/") && !entry.1.ends_with("/result")
    }

    /// B3: the production `run_sessions` loop keeps one image result across repeated empty `503`
    /// while a resident Worker stream keeps moving, and polls again only after the `204`, on the
    /// same connection.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn run_sessions_defers_image_result_on_503_while_worker_stream_moves_then_polls() {
        let root = b3_root("deferral-loop");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let inputs = loopback_session_inputs(&root.0, &format!("http://{address}"));
        let (mut coordinator, _) =
            crate::epoch_coordinator::EpochCoordinator::collection_fixture(&root.0);
        let _gateway = bind_session_fixture_provider(&mut coordinator).await;
        let _reports = coordinator.fixture_invalidation_reports(&root.0);
        let projection = coordinator.outer_route_projection();
        let log: CoreLog = Default::default();
        // Acceptance is withheld (empty 503) until the test releases it, after the nested Worker
        // heartbeat has been acknowledged inside that window.
        let release = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let release_in_script = release.clone();
        let script: CoreScript = std::sync::Arc::new(move |_, path, nth| match path {
            B3_ACQUIRE_POLL if nth == 1 => CoreAction::Command(b3_failing_acquire_command()),
            B3_ACQUIRE_RESULT if !release_in_script.load(std::sync::atomic::Ordering::SeqCst) => {
                CoreAction::Status(503)
            }
            B3_ACQUIRE_RESULT => CoreAction::Status(204),
            _ => CoreAction::Status(204),
        });
        let accept = b3_accept_loop(listener, log.clone(), script);
        let host = super::run_sessions(
            inputs,
            coordinator,
            None,
            tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
        );
        tokio::pin!(host);
        // A resident Worker stream: a nested request forwarded through the production projection.
        let (nested_client_io, nested_server_io) = tokio::io::duplex(1024 * 1024);
        let nested_projection = projection.clone();
        let nested_server = tokio::spawn(async move {
            let mut connection = h2::server::handshake(nested_server_io).await.unwrap();
            while let Some(incoming) = connection.accept().await {
                let (request, respond) = incoming.unwrap();
                let projection = nested_projection.clone();
                tokio::spawn(async move {
                    let _ = projection
                        .forward(
                            crate::sandbox_bridge::RouteFamily::WorkerControl,
                            request,
                            respond,
                            "binding",
                            "sandbox-binding",
                        )
                        .await;
                });
            }
        });
        let (worker, nested_connection) = h2::client::handshake(nested_client_io).await.unwrap();
        let nested_driver = tokio::spawn(nested_connection);

        b3_wait_for(&mut host, &log, "the first deferred result", |entries| {
            b3_result_entries(entries)
                .iter()
                .any(|entry| entry.3 == 503)
        })
        .await;
        // The stream must move, with its ACK, while acceptance is still withheld: every ACK is
        // checked against the Core log of that same moment (no 204, no lifecycle poll yet).
        let mut moved = 0;
        let stream_deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        while b3_result_entries(&log.lock().unwrap()).len() < 4 || moved < 3 {
            assert!(
                tokio::time::Instant::now() < stream_deadline,
                "the deferral window did not reach three answers in 20 s"
            );
            let request = http::Request::builder()
                .method(http::Method::POST)
                .uri("/worker-control/heartbeat")
                .body(())
                .unwrap();
            let sent = tokio::time::Instant::now();
            let (response, _output) = worker
                .clone()
                .ready()
                .await
                .unwrap()
                .send_request(request, true)
                .unwrap();
            let status = tokio::select! {
                response = tokio::time::timeout(Duration::from_secs(5), response) => response
                    .unwrap_or_else(|_| panic!("the Worker stream stalled during the deferral; Core saw {:?}", log.lock().unwrap().iter().map(|e| (e.0, e.1.clone(), e.3)).collect::<Vec<_>>()))
                    .expect("Worker stream response")
                    .status(),
                result = &mut host => panic!("the host ended during the deferral: {:?}", result.err().map(|e| e.to_string())),
            };
            let acked_in = sent.elapsed();
            assert_eq!(
                status,
                http::StatusCode::NO_CONTENT,
                "the Worker stream must progress during the deferral"
            );
            {
                let entries = log.lock().unwrap();
                let results = b3_result_entries(&entries);
                assert!(
                    !results.is_empty() && results.iter().all(|entry| entry.3 == 503),
                    "the Worker ACK must arrive while acceptance is still withheld: {:?}",
                    results.iter().map(|entry| entry.3).collect::<Vec<_>>()
                );
                let first = entries
                    .iter()
                    .position(|entry| entry.1 == B3_ACQUIRE_RESULT)
                    .unwrap();
                assert!(
                    !entries[first..].iter().any(b3_is_effect_poll),
                    "no lifecycle poll inside the recorded deferral window"
                );
            }
            assert!(
                acked_in < Duration::from_secs(2),
                "the Worker ACK took {acked_in:?}: carriage waited on the deferral"
            );
            moved += 1;
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        release.store(true, std::sync::atomic::Ordering::SeqCst);
        b3_wait_for(&mut host, &log, "the poll after the 204", |entries| {
            let results = b3_result_entries(entries);
            results.last().is_some_and(|last| last.3 == 204)
                && entries
                    .iter()
                    .rev()
                    .take_while(|entry| entry.1 != B3_ACQUIRE_RESULT)
                    .any(b3_is_effect_poll)
        })
        .await;
        let entries = log.lock().unwrap().clone();
        let results = b3_result_entries(&entries);
        assert_eq!(
            results.iter().map(|entry| entry.3).collect::<Vec<_>>(),
            std::iter::repeat_n(503, results.len() - 1)
                .chain([204])
                .collect::<Vec<_>>(),
            "only empty 503 answers while withheld, then one acceptance"
        );
        assert!(
            results.len() >= 4,
            "at least three deferrals before acceptance"
        );
        assert!(
            results
                .windows(2)
                .all(|pair| pair[0].2 == pair[1].2 && pair[0].0 == pair[1].0),
            "the identical result bytes are redelivered on one connection"
        );
        let first = entries
            .iter()
            .position(|entry| entry.1 == B3_ACQUIRE_RESULT)
            .unwrap();
        let last = entries
            .iter()
            .rposition(|entry| entry.1 == B3_ACQUIRE_RESULT)
            .unwrap();
        assert!(
            !entries[first..=last].iter().any(b3_is_effect_poll),
            "no lifecycle poll while the result is deferred"
        );
        let poll_after = entries[last + 1..]
            .iter()
            .find(|entry| b3_is_effect_poll(entry))
            .expect("poll after 204");
        assert_eq!(
            poll_after.0, results[0].0,
            "polling resumes on the same connection"
        );
        assert_eq!(
            entries
                .iter()
                .filter(|entry| entry.1 == B3_ACQUIRE_POLL && entry.3 == 200)
                .count(),
            1,
            "the command was delivered once and never re-executed"
        );
        accept.abort();
        nested_driver.abort();
        nested_server.abort();
    }

    /// B3: an operator close during the deferral ends the wait through the existing physical-close
    /// path; each successor resends the exact original request and result from the real pending
    /// slot before its first poll, and the command is never executed again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn run_sessions_resends_retained_image_result_before_first_poll_on_each_successor() {
        let root = b3_root("operator-exit");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let inputs = loopback_session_inputs(&root.0, &format!("http://{address}"));
        let (mut coordinator, _) =
            crate::epoch_coordinator::EpochCoordinator::collection_fixture(&root.0);
        let _gateway = bind_session_fixture_provider(&mut coordinator).await;
        let _reports = coordinator.fixture_invalidation_reports(&root.0);
        let log: CoreLog = Default::default();
        let script: CoreScript =
            std::sync::Arc::new(|connection, path, nth| match (connection, path) {
                // The first connection loses its result: delivery is unknown.
                (0, B3_ACQUIRE_POLL) if nth == 1 => {
                    CoreAction::Command(b3_failing_acquire_command())
                }
                (0, B3_ACQUIRE_RESULT) => CoreAction::Close,
                // The successor defers once, then the operator closes the connection during the deferral.
                (1, B3_ACQUIRE_RESULT) if nth == 1 => CoreAction::Status(503),
                (1, B3_ACQUIRE_RESULT) => CoreAction::Close,
                (2, B3_ACQUIRE_RESULT) => CoreAction::Status(204),
                _ => CoreAction::Status(204),
            });
        let accept = b3_accept_loop(listener, log.clone(), script);
        let host = super::run_sessions(
            inputs,
            coordinator,
            None,
            tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
        );
        tokio::pin!(host);
        b3_wait_for(
            &mut host,
            &log,
            "the second successor's first poll",
            |entries| {
                entries
                    .iter()
                    .any(|entry| entry.0 == 2 && b3_is_effect_poll(entry))
            },
        )
        .await;
        let entries = log.lock().unwrap().clone();
        let results = b3_result_entries(&entries);
        assert_eq!(
            results
                .iter()
                .map(|entry| (entry.0, entry.3))
                .collect::<Vec<_>>(),
            vec![(0, 0), (1, 503), (1, 0), (2, 204)],
            "the result is resent to each successor"
        );
        assert!(
            results.windows(2).all(|pair| pair[0].2 == pair[1].2),
            "every resend carries the exact original bytes"
        );
        for connection in [1, 2] {
            let own = entries
                .iter()
                .filter(|entry| entry.0 == connection)
                .collect::<Vec<_>>();
            let first_work = own
                .iter()
                .find(|entry| !entry.1.starts_with("/api/nanohost/transport/session/"))
                .expect("work on the successor");
            assert_eq!(
                first_work.1, B3_ACQUIRE_RESULT,
                "the pending slot resends before the first poll on connection {connection}"
            );
        }
        assert_eq!(
            entries
                .iter()
                .filter(|entry| entry.1 == B3_ACQUIRE_POLL && entry.3 == 200)
                .count(),
            1,
            "zero re-execution: the command was delivered once"
        );
        accept.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn admission_rejection_waits_before_the_next_physical_connection() {
        use tokio::net::TcpListener;

        struct FixtureRoot(std::path::PathBuf);
        impl Drop for FixtureRoot {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let root = FixtureRoot(std::env::temp_dir().join(format!(
            "nanohost-reconnect-delay-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        )));
        std::fs::create_dir_all(&root.0).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let inputs = loopback_session_inputs(&root.0, &format!("http://{address}"));
        let (mut coordinator, _) =
            crate::epoch_coordinator::EpochCoordinator::collection_fixture(&root.0);
        let _gateway = bind_session_fixture_provider(&mut coordinator).await;
        let (delay_tx, delay_rx) = tokio::sync::oneshot::channel();
        let host = OUTER_SESSION_RECONNECT_DELAY_STARTED.scope(
            RefCell::new(Some(delay_tx)),
            super::run_sessions(
                inputs,
                coordinator,
                None,
                tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
            ),
        );
        tokio::pin!(host);
        let (socket, _) = tokio::select! {
            result = &mut host => panic!("Host ended before admission: {}", result.unwrap_err()),
            accepted = tokio::time::timeout(Duration::from_secs(5), listener.accept()) => {
                accepted.unwrap().unwrap()
            }
        };
        let peer = tokio::spawn(async move {
            let mut connection = h2::server::handshake(socket).await.unwrap();
            let (request, mut respond) = connection.accept().await.unwrap().unwrap();
            assert_eq!(
                read_session_fixture_body(&mut connection, request.into_body()).await,
                b"{}"
            );
            respond
                .send_response(
                    http::Response::builder().status(503).body(()).unwrap(),
                    true,
                )
                .unwrap();
            let _ = connection.accept().await;
        });
        let armed = tokio::select! {
            biased;
            result = &mut host => panic!("Host ended on admission rejection: {}", result.unwrap_err()),
            accepted = listener.accept() => panic!("reconnected before the delay was armed: {accepted:?}"),
            observed = tokio::time::timeout(Duration::from_secs(5), delay_rx) =>
                observed.expect("admission rejection must arm the reconnect delay").unwrap(),
        };
        let accepted = tokio::select! {
            biased;
            result = &mut host => panic!("Host ended before reconnect: {}", result.unwrap_err()),
            accepted = tokio::time::timeout(Duration::from_secs(5), listener.accept()) =>
                accepted.expect("the delayed reconnect reaches the listener").unwrap(),
        };
        assert!(
            armed.elapsed() >= Duration::from_millis(250),
            "reconnected before the 250ms delay"
        );
        drop(accepted);
        peer.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn member_loss_during_admission_stops_before_readiness() {
        use crate::epoch_coordinator::{EpochCoordinator, EpochFault};
        use tokio::net::TcpListener;

        struct FixtureRoot(std::path::PathBuf);
        impl Drop for FixtureRoot {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let root = FixtureRoot(std::env::temp_dir().join(format!(
            "nanohost-admit-member-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        )));
        std::fs::create_dir_all(&root.0).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let inputs = loopback_session_inputs(&root.0, &format!("http://{address}"));
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        let _gateway = bind_session_fixture_provider(&mut coordinator).await;
        coordinator.fixture_invalidation_reports(&root.0);
        let members = coordinator.fixture_invalidation_requester();
        let host = super::run_sessions(
            inputs,
            coordinator,
            None,
            tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
        );
        tokio::pin!(host);
        let (socket, _) = tokio::select! {
            result = &mut host => panic!("Host ended before admission: {}", result.unwrap_err()),
            accepted = tokio::time::timeout(Duration::from_secs(5), listener.accept()) => {
                accepted.unwrap().unwrap()
            }
        };
        let (arrived_tx, arrived_rx) = tokio::sync::oneshot::channel();
        let admitted = tokio::spawn(async move {
            let mut connection = h2::server::handshake(socket).await.unwrap();
            let (request, respond) = connection.accept().await.unwrap().unwrap();
            assert_eq!(
                request.uri().path(),
                "/api/nanohost/transport/session/admit"
            );
            let _held = (request, respond);
            let _ = arrived_tx.send(());
            std::future::pending::<()>().await
        });
        tokio::select! {
            result = &mut host => panic!("Host ended before the stalled admission: {}", result.unwrap_err()),
            arrived = tokio::time::timeout(Duration::from_secs(5), arrived_rx) => {
                arrived.expect("admission request").unwrap();
            }
        };
        members.send(Some(EpochFault::MemberExited(None))).unwrap();
        let terminal = tokio::time::timeout(Duration::from_secs(5), &mut host)
            .await
            .expect("member loss must not wait out the startup deadline")
            .unwrap_err();
        let super::NanoHostRunFailure::OuterSession(terminal) = terminal else {
            panic!("expected classified member failure")
        };
        assert_eq!(terminal.reason(), "nanohost epoch member failed");
        assert!(root.0.join("fence-started").is_file());
        admitted.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn initial_admission_refusal_exports_epoch_creation_failure() {
        use crate::epoch_coordinator::EpochCoordinator;
        use tokio::net::TcpListener;

        struct FixtureRoot(std::path::PathBuf);
        impl Drop for FixtureRoot {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let root = FixtureRoot(std::env::temp_dir().join(format!(
            "nanohost-admit-401-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        )));
        std::fs::create_dir_all(&root.0).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let inputs = loopback_session_inputs(&root.0, &format!("http://{address}"));
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        let _gateway = bind_session_fixture_provider(&mut coordinator).await;
        let reports = coordinator.fixture_invalidation_reports(&root.0);
        let host = super::run_sessions(
            inputs,
            coordinator,
            None,
            tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
        );
        tokio::pin!(host);
        let (socket, _) = tokio::select! {
            result = &mut host => panic!("Host ended before admission: {}", result.unwrap_err()),
            accepted = tokio::time::timeout(Duration::from_secs(5), listener.accept()) => {
                accepted.unwrap().unwrap()
            }
        };
        let peer = tokio::spawn(async move {
            let mut connection = h2::server::handshake(socket).await.unwrap();
            let (request, mut respond) = connection.accept().await.unwrap().unwrap();
            assert_eq!(
                read_session_fixture_body(&mut connection, request.into_body()).await,
                b"{}"
            );
            respond
                .send_response(
                    http::Response::builder().status(401).body(()).unwrap(),
                    true,
                )
                .unwrap();
            let _ = connection.accept().await;
        });
        let terminal = tokio::time::timeout(Duration::from_secs(5), &mut host)
            .await
            .expect("initial admission refusal must finish inside the startup budget")
            .unwrap_err();
        let super::NanoHostRunFailure::OuterSession(terminal) = terminal else {
            panic!("expected a terminal admission refusal")
        };
        assert_eq!(terminal.reason(), "outer-session admission rejected");
        let reports = std::fs::read_dir(reports)
            .unwrap()
            .map(|entry| {
                serde_json::from_slice::<serde_json::Value>(
                    &std::fs::read(entry.unwrap().path()).unwrap(),
                )
                .unwrap()
            })
            .collect::<Vec<_>>();
        assert_eq!(reports.len(), 1);
        assert_eq!(reports[0]["trigger"], "epoch-creation-failure");
        assert!(root.0.join("fence-started").is_file());
        peer.await.unwrap();
    }

    #[test]
    fn empty_image_store_configuration_precedes_epoch_and_outer_session_activation() {
        let valid_environment = valid_nanohost_environment();
        assert!(parse_nanohost_session_inputs(&valid_environment).is_ok());
        for required in [
            "OPENKIT_NANOHOST_IDENTITY_ID",
            "OPENKIT_NANOHOST_DEPLOYMENT_ID",
            "OPENKIT_NANOHOST_NANOCORE_RENDEZVOUS_URL",
            "OPENKIT_NANOHOST_TOKEN_SLOT_A_SECRET_FILE",
            "OPENKIT_NANOHOST_TOKEN_SLOT_A_COMPANION_FILE",
            "OPENKIT_NANOHOST_TOKEN_SLOT_B_SECRET_FILE",
            "OPENKIT_NANOHOST_TOKEN_SLOT_B_COMPANION_FILE",
        ] {
            let mut missing = valid_environment.clone();
            missing.remove(required);
            assert!(
                parse_nanohost_session_inputs(&missing).is_err(),
                "accepted missing {required}"
            );
            let mut empty = valid_environment.clone();
            empty.insert(required.to_string(), String::new());
            assert!(
                parse_nanohost_session_inputs(&empty).is_err(),
                "accepted empty {required}"
            );
        }
        for (key, value) in [
            (
                "OPENKIT_NANOHOST_NANOCORE_RENDEZVOUS_URL",
                "http://nanocore.example:3000",
            ),
            ("OPENKIT_NANOHOST_TOKEN_SLOT_A_SECRET_FILE", "relative/a"),
            ("OPENKIT_NANOHOST_NANOCORE_CA_FILE", "relative/ca.pem"),
        ] {
            let mut rejected = valid_environment.clone();
            rejected.insert(key.to_string(), value.to_string());
            assert!(
                parse_nanohost_session_inputs(&rejected).is_err(),
                "accepted invalid {key}"
            );
        }
        let mut duplicate_slots = valid_environment.clone();
        duplicate_slots.insert(
            "OPENKIT_NANOHOST_TOKEN_SLOT_B_SECRET_FILE".to_string(),
            "/etc/openkit/nanohost-token-a".to_string(),
        );
        assert!(parse_nanohost_session_inputs(&duplicate_slots).is_err());
        let mut raw_token = valid_environment.clone();
        raw_token.insert(
            "OPENKIT_NANOHOST_TOKEN".to_string(),
            "okt_FAKE_597c".to_string(),
        );
        assert!(parse_nanohost_session_inputs(&raw_token).is_err());
        let mut retired_required_images = valid_environment.clone();
        retired_required_images.insert(
            "OPENKIT_NANOHOST_REQUIRED_IMAGE_DIGESTS".to_string(),
            "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
        );
        assert!(parse_nanohost_session_inputs(&retired_required_images).is_err());

        let production = include_str!("main.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("main production section");
        let rebuild = production
            .split_once("fn prepare_epoch_rebuild(")
            .expect("epoch rebuild preparation owner")
            .1
            .split_once("async fn run()")
            .expect("end of epoch rebuild preparation")
            .0;
        assert!(rebuild.contains("epoch_evidence::observe_recovery_at("));
        let run = production
            .split_once("fn run()")
            .expect("NanoHost run path")
            .1
            .split_once("fn main()")
            .expect("end of NanoHost run path")
            .0;
        let binding_start = run
            .find("parse_nanohost_session_inputs(")
            .expect("bounded NanoHost session-input parsing");
        let binding_end = run[binding_start..]
            .find(';')
            .map(|offset| binding_start + offset + 1)
            .expect("complete session input binding");
        let barrier = run
            .find("start_barrier::require_previous_failure_group_gone(")
            .expect("failure-group start barrier");
        let evidence = run
            .find("EpochEvidenceWriter::new")
            .expect("private evidence writer");
        let recovery = run
            .find("prepare_epoch_rebuild(")
            .expect("recovery observation");
        let image_store = run.find("ImageStore::open").expect("Image Store open");
        let plan = run.find("EpochPlan::fresh").expect("Runtime Epoch plan");
        let image_backend = run
            .find("DockerImageBackend::new")
            .expect("private image backend");
        let start = run
            .find("EpochCoordinator::start(")
            .expect("Runtime Epoch start");
        let session_activation = run
            .find("run_outer_session(")
            .expect("authoritative NanoCore HTTP/2 client activation");
        for (owner, first_effect) in [
            ("evidence writer", evidence),
            ("recovery observation", recovery),
            ("Image Store", image_store),
            ("Runtime Epoch plan", plan),
            ("private image backend", image_backend),
        ] {
            assert!(
                binding_end < first_effect,
                "session parsing occurs after {owner}"
            );
        }
        assert!(
            binding_end < barrier && barrier < evidence,
            "start barrier is outside validation-to-evidence"
        );
        assert!(!run.contains("required_deployment"));
        assert!(!production.contains("OPENKIT_NANOHOST_REQUIRED_IMAGE_DIGESTS"));
        assert!(start < session_activation);

        let (session_call, after_session_call) = run[session_activation..]
            .split_once("\n        .await;\n        match session_result")
            .expect("awaited outer-session runner");
        for required_input in [
            "session_inputs.rendezvous_url",
            "selection_context",
            "presentation",
            "reconnect_after",
        ] {
            assert!(
                session_call.contains(required_input),
                "outer-session activation omits {required_input}"
            );
        }
        assert!(!session_call.contains("|_generation, _sender|"));
        assert!(!session_call.contains("std::future::pending"));
        assert!(session_call.contains("coordinator.wait()"));
        assert!(session_call.contains("execute_effect_command(coordinator"));
        assert!(session_call.contains("route_projection"));
        let effect_owner = production
            .split_once("fn execute_effect_command(")
            .expect("fixed effect execution owner")
            .1
            .split_once("async fn run()")
            .expect("end of fixed effect execution owner")
            .0;
        assert!(effect_owner.contains("final_status"));
        assert!(!effect_owner.contains("process_group_absent"));
        let epoch_source = include_str!("epoch_coordinator.rs");
        let export_owner = epoch_source
            .split_once("pub fn export_file(")
            .expect("terminal file export owner")
            .1
            .split_once("/// Waits for the monitor")
            .expect("end of terminal file export owner")
            .0;
        assert!(
            !export_owner.contains("monitor_exit"),
            "per-Turn export must not consume the Harness-lifetime monitor exit"
        );
        let bridge_owner = production
            .split_once("RuntimeEffectKind::OpenBridge =>")
            .expect("static Harness bridge owner")
            .1
            .split_once("RuntimeEffectKind::CloseBridge =>")
            .expect("end of static Harness bridge owner")
            .0;
        assert!(bridge_owner.contains("string(\"sandboxIntegrationBindingRef\")"));
        assert!(bridge_owner.contains("WorkerBootstrapRequest"));
        assert!(bridge_owner.contains("sandbox_integration_binding_ref"));
        assert!(!session_call.contains("workerControlToken"));
        assert!(!session_call.contains("workerInferenceToken"));
        assert!(!run.contains("spawn_blocking(move ||"));
        assert!(!after_session_call.contains("coordinator.wait()"));

        let build_command = production
            .split_once("RuntimeEffectKind::BuildImage =>")
            .expect("image.build command owner")
            .1
            .split_once("RuntimeEffectKind::ExportFile")
            .expect("end of image.build command owner")
            .0;
        let context_ref_parse = build_command
            .find("string(\"contextRef\")")
            .expect("resolved empty-context reference parse");
        let definition = build_command
            .find("let definition = BuildDefinition")
            .expect("build definition construction");
        let coordinator = build_command
            .find("coordinator.execute_image_build")
            .expect("attempt-local build dispatch");
        assert!(context_ref_parse < definition);
        assert!(definition < coordinator);

        let file_effects = production
            .split_once("RuntimeEffectKind::ExportFile")
            .expect("directional file-effect parsing")
            .1
            .split_once("Ok(serde_json::json!")
            .expect("file-effect result projection")
            .0;
        assert!(!file_effects.starts_with(" | RuntimeEffectKind::ImportReference"));
        for field in [
            "maxByteLength",
            "terminalBarrierProved",
            "content-length",
            "x-openkit-request-id",
            "x-openkit-relative-path",
        ] {
            assert!(
                file_effects.contains(field),
                "missing directional field {field}"
            );
        }

        let unit = include_str!("../deploy/openkit-nanohost.service");
        assert!(unit.contains("EnvironmentFile=/etc/openkit/nanohost.env"));
        assert!(!unit.contains("okt_"));
    }

    #[test]
    fn nhc_imp_5o_resolves_the_fixed_nameserver_source_before_epoch_planning() {
        let production = include_str!("main.rs")
            .split_once("#[cfg(test)]")
            .expect("main production section")
            .0;
        let run = production
            .split_once("async fn run()")
            .expect("NanoHost async run path")
            .1
            .split_once("\nfn main()")
            .expect("end of NanoHost run path")
            .0;
        let resolver_source = run
            .find("/run/systemd/resolve/resolv.conf")
            .expect("fixed resolver source");
        let resolver_validation = run
            .find("resolve_epoch_nameservers")
            .expect("resolver validation");
        let epoch_plan = run.find("EpochPlan::fresh").expect("epoch planning");

        assert_eq!(run.matches("/run/systemd/resolve/resolv.conf").count(), 1);
        assert!(resolver_source < resolver_validation && resolver_validation < epoch_plan);
    }

    #[test]
    fn credential_unavailable_exit_is_held_and_other_terminals_stay_restartable() {
        let held = NanoHostRunFailure::from(OuterSessionFailure::terminal(
            OuterSessionStage::Connect,
            OuterSessionOperation::None,
            None,
            "outer-session credential unavailable",
        ));
        assert_eq!(held.process_exit_status(), CREDENTIAL_HELD_EXIT_STATUS);
        assert_eq!(CREDENTIAL_HELD_EXIT_STATUS, 78);
        let rejected = NanoHostRunFailure::from(OuterSessionFailure::terminal(
            OuterSessionStage::Admission,
            OuterSessionOperation::None,
            Some(401),
            "outer-session admission rejected",
        ));
        assert_eq!(rejected.process_exit_status(), CREDENTIAL_HELD_EXIT_STATUS);
        let conflict = NanoHostRunFailure::from(OuterSessionFailure::terminal(
            OuterSessionStage::Admission,
            OuterSessionOperation::None,
            Some(409),
            "outer-session admission rejected",
        ));
        assert_eq!(conflict.process_exit_status(), 1);
        let connect = NanoHostRunFailure::from(OuterSessionFailure::terminal(
            OuterSessionStage::Connect,
            OuterSessionOperation::None,
            None,
            "nanohost NanoCore rendezvous failed",
        ));
        assert_eq!(connect.process_exit_status(), 1);
        let startup = NanoHostRunFailure::from("nanohost epoch startup failed");
        assert_eq!(startup.process_exit_status(), 1);
    }

    #[test]
    fn wp3a_u3a1_accepts_only_the_closed_docker_backend() {
        assert_eq!(configured_backend("docker"), Ok(RuntimeBackend::Docker));

        for backend in ["", "containerd", "podman", "external", "custom"] {
            assert!(
                configured_backend(backend).is_err(),
                "accepted backend {backend}"
            );
        }
    }

    #[test]
    fn wp5_f6_returns_the_bounded_session_error_after_coordinator_teardown() {
        let production = include_str!("main.rs")
            .split_once("#[cfg(test)]")
            .expect("main production section")
            .0;
        let run = production
            .split_once("async fn run()")
            .expect("NanoHost async run path")
            .1
            .split_once("\nfn main()")
            .expect("end of NanoHost run path")
            .0;
        let coordinator = run
            .find("let coordinator = EpochCoordinator::start(")
            .expect("Runtime Epoch coordinator creation");
        let session = run
            .find("nanocore_session::run_outer_session(")
            .expect("post-readiness outer session");
        let classified = run
            .find("match failure.disposition()")
            .expect("classified outer-session disposition");
        let reconnect = run[classified..]
            .find("OuterSessionDisposition::Reconnect")
            .map(|offset| classified + offset)
            .expect("silent reconnect disposition");
        let terminal = run[classified..]
            .find("OuterSessionDisposition::Terminal => {")
            .map(|offset| classified + offset)
            .expect("original terminal classification return");
        assert!(coordinator < session && session < classified);
        assert!(classified <= reconnect && reconnect < terminal);
        assert!(run[reconnect..terminal].contains("reconnect_after = failure.reconnect_after();"));
        let terminal_path = &run[terminal..];
        assert!(terminal_path.contains("coordinator.invalidate_startup();"));
        assert!(terminal_path.contains("return Err(failure.into());"));
        assert!(!run[reconnect..terminal].contains("eprintln!"));
        assert!(!run.contains("nanohost outer session failed"));
        assert!(!run.contains("std::mem::forget(coordinator)"));

        let run_failure_display = production
            .split_once("impl std::fmt::Display for NanoHostRunFailure")
            .expect("bounded run failure display")
            .1
            .split_once("/// Calls the one existing local owner")
            .expect("end of run failure display")
            .0;
        assert!(
            run_failure_display.contains(
                "Self::OuterSession(failure) => {\n                std::fmt::Display::fmt(failure, formatter)"
            )
        );

        let main = production
            .split_once("let result = runtime.block_on(run());")
            .expect("saved Tokio runtime result")
            .1;
        let (shutdown, main) = main
            .split_once("if let Err(message) = result")
            .expect("Tokio runtime failure branch");
        assert!(shutdown.contains("telemetry::shutdown(telemetry);"));
        assert!(main.contains("eprintln!(\"{message}\")"));
    }

    #[test]
    fn wp5_r8_orders_verified_image_input_before_build_and_retains_only_results() {
        let production = include_str!("main.rs")
            .split_once("#[cfg(test)]")
            .expect("main production section")
            .0;
        let build = production
            .split_once("RuntimeEffectKind::BuildImage =>")
            .expect("image.build owner")
            .1
            .split_once("RuntimeEffectKind::ExportFile =>")
            .expect("end of image.build owner")
            .0;
        let definition = build
            .find("let definition = BuildDefinition")
            .expect("verified build definition");
        let execution = build
            .find("coordinator.execute_image_build(")
            .expect("existing image build owner");
        assert!(definition < execution);
        assert!(
            !build.contains("string(\"dockerfile\")"),
            "generic control JSON must not be Dockerfile byte authority"
        );
        assert!(!build.contains("dockerfileByteLength"));

        let run = production
            .split_once("async fn run()")
            .expect("NanoHost run path")
            .1
            .split_once("\nfn main()")
            .expect("end of NanoHost run path")
            .0;
        let poll = run
            .find("poll_effect_command(")
            .expect("accepted metadata and input poll");
        let local_effect = run
            .find("execute_effect_command(coordinator, &mut command)")
            .expect("local effect dispatch");
        assert!(poll < local_effect);
        assert!(
            run.contains("empty_effect_polls == nanocore_session::EFFECT_OPERATION_COUNT")
                && run.contains("tokio::time::sleep(EFFECT_POLL_IDLE_DELAY).await"),
            "one fully empty fair poll cycle must yield before polling again"
        );
        let definite_failure = &run[local_effect..];
        assert!(definite_failure.contains("RuntimeEffectKind::BuildImage"));
        assert!(definite_failure.contains("\"failureCode\": \"effect_failed\""));
        assert!(definite_failure.contains("continue;"));
        let retained = definite_failure
            .split_once("pending_result = Some((")
            .expect("successor-only retained result")
            .1
            .split_once("return Err(submission_failure")
            .expect("result-only reconnect return")
            .0;
        assert!(retained.contains("failure_result"));
        assert!(!retained.contains("dockerfile"));
    }

    #[test]
    fn terminal_outer_failure_reports_safe_kind_and_message_without_changing_classification() {
        for (reason, kind) in [
            (
                "effect response exceeded bound",
                "effect_response_exceeded_bound",
            ),
            (
                "effect response flow control failed",
                "effect_response_flow_control_failed",
            ),
            (
                "first effect poll response lost",
                "first_effect_poll_response_lost",
            ),
            (
                "nanohost epoch member failed",
                "nanohost_epoch_member_failed",
            ),
        ] {
            let failure = OuterSessionFailure::terminal(
                OuterSessionStage::Poll,
                OuterSessionOperation::CreateSandbox,
                None,
                reason,
            );
            let classification = failure.to_string();
            let diagnostic = super::NanoHostRunFailure::from(failure).to_string();
            assert_eq!(
                classification,
                "nanohost outer session failure: disposition=terminal stage=poll operation=sandbox.create status=none"
            );
            assert_eq!(
                diagnostic,
                format!(
                    "{classification}\nnanohost outer session cause: kind={kind} message={reason:?}"
                )
            );
        }
    }

    #[test]
    fn member_failure_cause_line_names_the_observed_exit_without_changing_classification() {
        use crate::epoch_coordinator::{MemberFailure, MemberFailureSubject, MemberObservation};
        let failure = OuterSessionFailure::terminal(
            OuterSessionStage::Poll,
            OuterSessionOperation::CreateSandbox,
            None,
            "nanohost epoch member failed",
        )
        .with_member_failure(MemberFailure::new(
            MemberFailureSubject::Dockerd,
            MemberObservation::ExitCode(7),
        ));
        let classification = failure.to_string();
        let diagnostic = super::NanoHostRunFailure::from(failure).to_string();
        assert_eq!(
            classification,
            "nanohost outer session failure: disposition=terminal stage=poll operation=sandbox.create status=none"
        );
        assert!(
            !classification.contains("dockerd"),
            "the classification line stays value-free"
        );
        assert_eq!(
            diagnostic,
            format!(
                "{classification}\nnanohost outer session cause: kind=nanohost_epoch_member_failed message=\"nanohost epoch member failed\" subject=dockerd observation=exit-code code=7"
            )
        );
    }

    #[test]
    fn wp5_r7_reports_definite_effect_failure_once_and_keeps_reconnect_silent() {
        let production = include_str!("main.rs")
            .split_once("#[cfg(test)]")
            .expect("main production section")
            .0;
        let run = production
            .split_once("async fn run()")
            .expect("NanoHost run path")
            .1
            .split_once("\nfn main()")
            .expect("end of NanoHost run path")
            .0;
        let connect_failure = OuterSessionFailure::terminal(
            OuterSessionStage::Connect,
            OuterSessionOperation::None,
            None,
            "nanohost NanoCore rendezvous failed",
        );
        assert_eq!(
            connect_failure.to_string(),
            "nanohost outer session failure: disposition=terminal stage=connect operation=none status=none"
        );
        assert!(
            !connect_failure
                .to_string()
                .contains("nanohost NanoCore rendezvous failed")
        );
        let connect = run
            .split_once("let terminal_connect = |reason|")
            .expect("bounded rendezvous connect loop")
            .1
            .split_once("let session_result = nanocore_session::scope_member_failure(")
            .expect("end of rendezvous connect handling")
            .0;
        assert!(connect.contains("connect_verified_session_transport("));
        assert!(
            connect.contains("if reconnect_after.is_some()")
                && connect.contains("|| (initial_startup_deadline.is_some()")
                && connect.contains("\"nanohost NanoCore rendezvous failed\"")
                && connect.contains("| \"nanohost NanoCore TLS transport failed\"")
        );
        let retry_timer = connect.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(
            retry_timer.contains("let retry_deadline = tokio::time::Instant::now() + OUTER_SESSION_RECONNECT_DELAY; let retry_deadline = if initial_startup_deadline.is_some() { retry_deadline.min(startup_deadline) } else { retry_deadline };")
                && connect.contains("tokio::time::sleep_until(retry_deadline)")
        );
        assert!(connect.contains("Err(reason) =>"));
        assert!(connect.contains("OuterSessionFailure::terminal("));
        assert!(connect.contains("OuterSessionStage::Connect"));
        assert!(connect.contains("OuterSessionOperation::None"));
        assert!(connect.contains("reason"));
        assert!(connect.contains(".into()"));
        assert!(!connect.contains(".await?;"));
        let typed_failure = run
            .find("\"failureCode\": \"effect_failed\"")
            .expect("exact ordinary typed-failure result");
        let failure_branch = run
            .split_once("Err(_error)")
            .unwrap()
            .1
            .split_once("let failure_result")
            .unwrap()
            .0;
        assert!(failure_branch.contains("is_definite_import_failure(&command, _error)"));
        let failure_path = &run[typed_failure.saturating_sub(600)..];
        assert!(failure_path.contains("command.request_id"));
        assert!(failure_path.contains("submit_effect_result("));
        assert!(failure_path.contains("continue;"));
        assert!(
            !failure_path[..failure_path.find("continue;").expect("continued polling")]
                .contains("pending_result = Some")
        );
        for special in [
            "RuntimeEffectKind::OpenBridge",
            "RuntimeEffectKind::CreateSandbox",
            "RuntimeEffectKind::DeleteSandbox",
            "RuntimeEffectKind::ImportReference",
            "RuntimeEffectKind::ExportFile",
        ] {
            assert!(run.contains(special), "missing special path {special}");
        }

        let reconnect = run
            .find("OuterSessionDisposition::Reconnect")
            .expect("silent reconnect disposition");
        let terminal = run
            .find("OuterSessionDisposition::Terminal")
            .expect("terminal disposition");
        assert!(reconnect < terminal);
        assert!(!run[reconnect..terminal].contains("eprintln!"));
        let main = production
            .split_once("let result = runtime.block_on(run());")
            .expect("saved Tokio runtime result")
            .1;
        let (shutdown, main) = main
            .split_once("if let Err(message) = result")
            .expect("one runtime failure exit path");
        assert!(shutdown.contains("telemetry::shutdown(telemetry);"));
        assert_eq!(main.matches("eprintln!(").count(), 1);
        assert_eq!(main.matches("std::process::exit(").count(), 1);
        assert!(main.contains("std::process::exit(message.process_exit_status())"));
        assert_eq!(main.matches("std::process::exit(1)").count(), 0);
        for forbidden in [
            "requestId",
            "leaseId",
            "sandboxId",
            "imageReference",
            "authorization",
            "workerControlToken",
            "workerInferenceToken",
        ] {
            assert!(
                !main.contains(forbidden),
                "terminal display leaks {forbidden}"
            );
        }
    }

    #[test]
    fn resource_summary_carriage_is_delete_only_and_missing_means_absent() {
        use crate::epoch_coordinator::{LifecycleEffectOutput, RuntimeEffectKind};
        for kind in [
            RuntimeEffectKind::CreateSandbox,
            RuntimeEffectKind::DeleteSandbox,
            RuntimeEffectKind::OpenBridge,
            RuntimeEffectKind::CloseBridge,
        ] {
            let result = super::sandbox_lifecycle_result(
                kind,
                "fixture",
                LifecycleEffectOutput {
                    provider_native_id: None,
                    state: "unchanged".into(),
                    resource_summary: Some(serde_json::json!({"pidsPeak": 2})),
                },
            );
            assert_eq!(result["sandboxId"], "fixture");
            assert_eq!(result["state"], "unchanged");
            assert_eq!(
                result.get("resourceSummary").is_some(),
                kind == RuntimeEffectKind::DeleteSandbox
            );
        }
        let result = super::sandbox_lifecycle_result(
            RuntimeEffectKind::DeleteSandbox,
            "fixture",
            LifecycleEffectOutput {
                provider_native_id: None,
                state: "deleted".into(),
                resource_summary: None,
            },
        );
        assert_eq!(
            result,
            serde_json::json!({"sandboxId":"fixture","state":"deleted"})
        );
    }

    #[test]
    fn wp3a_u3a1_wires_typed_lifecycle_and_dependency_gates_into_the_epoch() {
        let main_source = include_str!("main.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("main production section");
        let client_source = include_str!("openshell_client.rs")
            .split("\n#[cfg(test)]\nimpl NanoHostOpenShellClient {")
            .next()
            .expect("client production section");
        let coordinator_source = include_str!("epoch_coordinator.rs")
            .split("\n#[cfg(test)]\nmod tests")
            .next()
            .expect("coordinator production section");

        assert!(main_source.contains("NanoHostOpenShellClient"));
        for operation in [
            "create_sandbox",
            "get_sandbox",
            "list_sandboxes",
            "delete_sandbox",
            "wait_deleted",
        ] {
            assert!(
                client_source.contains(operation),
                "missing typed {operation} owner"
            );
        }
        for invalidation in [
            "EpochFault::IdentityMismatch",
            "EpochFault::CreateOutcomeUncertain",
            "EpochFault::DeleteOutcomeUncertain",
        ] {
            assert!(
                coordinator_source.contains(invalidation),
                "{invalidation} is not connected to epoch invalidation"
            );
        }

        let startup = coordinator_source
            .split("pub fn start")
            .nth(1)
            .expect("coordinator start path");
        let containerd_ready = startup
            .find("containerd_socket()")
            .expect("containerd socket proof");
        let dockerd_ready = startup
            .find("docker_socket()")
            .expect("dockerd socket proof");
        let gateway_connected = startup.find("health").expect("typed Gateway health proof");
        assert!(containerd_ready < dockerd_ready && dockerd_ready < gateway_connected);
        assert!(startup[gateway_connected..].contains("terminate_children"));
    }

    #[test]
    fn readiness_accepts_an_empty_image_store_without_acquisition() {
        let main_source = include_str!("main.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("main production section");
        let coordinator_source = include_str!("epoch_coordinator.rs")
            .split("\n#[cfg(test)]\nmod tests")
            .next()
            .expect("coordinator production section");
        let rebuild = main_source
            .split_once("fn prepare_epoch_rebuild(")
            .expect("epoch rebuild preparation owner")
            .1
            .split_once("async fn run()")
            .expect("end of epoch rebuild preparation")
            .0;
        assert!(rebuild.contains("remove_prior_epoch_roots("));
        let run_source = main_source
            .split_once("fn run()")
            .expect("NanoHost run path")
            .1
            .split_once("fn main()")
            .expect("end of NanoHost run path")
            .0;
        let prior_epoch_cleanup = run_source
            .find("prepare_epoch_rebuild(")
            .expect("prior epoch cleanup");
        let store_open = run_source
            .find("ImageStore::open")
            .expect("Image Store open");
        let backend = run_source
            .find("DockerImageBackend::new")
            .expect("private image backend");
        let start = run_source
            .find("EpochCoordinator::start(")
            .expect("Runtime Epoch start");
        assert!(prior_epoch_cleanup < store_open && store_open < backend && backend < start);
        assert!(!run_source.contains("required_images"));
        assert!(!run_source.contains("required_deployment"));

        let startup = coordinator_source
            .split_once("pub fn start")
            .expect("coordinator start path")
            .1
            .split_once("/// Creates a sandbox")
            .expect("end of coordinator start path")
            .0;
        let containerd_ready = startup
            .find("containerd_socket()")
            .expect("containerd socket proof");
        let dockerd_ready = startup
            .find("docker_socket()")
            .expect("dockerd socket proof");
        let gateway_spawn = startup
            .find("plan.members()[3]")
            .expect("Gateway member spawn");
        let typed_health = startup
            .find("client.health()")
            .expect("typed Gateway health");
        assert!(
            containerd_ready < dockerd_ready
                && dockerd_ready < gateway_spawn
                && gateway_spawn < typed_health
        );
        assert!(!startup.contains("import_required_images("));
        for forbidden in [
            "acquire_registry",
            "acquire_build",
            "build_image",
            "pull_image",
        ] {
            assert!(
                !main_source.contains(forbidden) && !startup.contains(forbidden),
                "readiness invokes forbidden acquisition path {forbidden}"
            );
        }
    }

    #[test]
    fn wp3b_main_installs_one_ring_provider_before_runtime_entry() {
        let production = include_str!("main.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("main production section");
        let main_body = production
            .split_once("fn main() {")
            .expect("binary process entry")
            .1;
        let ring_provider = "rustls::crypto::ring::default_provider()";
        let image_cli = main_body
            .find("image_store_cli::dispatch(&args[1..])")
            .expect("local image administration entry");

        assert_eq!(main_body.matches(ring_provider).count(), 1);
        assert_eq!(main_body.matches("install_default()").count(), 1);
        let install = main_body
            .find(ring_provider)
            .expect("ring provider selection");
        let require_success = main_body[install..]
            .find(".install_default()\n        .expect(")
            .map(|offset| install + offset)
            .expect("provider installation Result must be required");
        let runtime_entry = main_body.find("run()").expect("runtime entry");
        assert!(
            image_cli < install && install <= require_success && require_success < runtime_entry
        );
        assert!(!main_body[..runtime_entry].contains("aws_lc_rs::default_provider"));
    }

    /// Waits for the fence worker to finish its marker attempt and publish its report.
    fn wait_for_marker_fence(reports: &std::path::Path) {
        let limit = Instant::now() + Duration::from_secs(5);
        while !std::fs::read_dir(reports).unwrap().any(|entry| {
            entry
                .unwrap()
                .path()
                .extension()
                .is_some_and(|suffix| suffix == "json")
        }) {
            assert!(Instant::now() < limit, "monitor did not publish a report");
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    /// Runs real readiness and fencing, then exits without destructors at the selected cut.
    #[tokio::test]
    async fn rebuild_marker_process_child() {
        let Some(root) = std::env::var_os("NANOHOST_FIXTURE_MARKER_ROOT") else {
            return;
        };
        let root = std::path::PathBuf::from(root);
        let cut = std::env::var("NANOHOST_FIXTURE_MARKER_CUT").unwrap();
        use super::RebuildMarkerBoundary::{
            BeforeCommit, BeforeRemoval, BeforeRenewalPublish, DecisionMade,
        };
        if cut == "expired-renewal" {
            let marker = super::RebuildMarker::new(root.join("fence-started"));
            let state = root.join("state");
            let first = crate::epoch_evidence::observe_recovery_at(&state, &marker)
                .unwrap()
                .fence_started
                .unwrap();
            REBUILD_MARKER_HOOK.set(Some((
                BeforeRenewalPublish,
                Box::new(|| std::process::exit(78)),
            )));
            let mut evidence =
                crate::epoch_evidence::EpochEvidenceWriter::new(root.join("expiry-reports"))
                    .unwrap();
            super::prepare_epoch_rebuild(
                &state,
                &root.join("run"),
                &marker,
                &mut evidence,
                first + Duration::from_secs(301),
            )
            .unwrap();
            panic!("the child did not exit before expired marker publication");
        }
        let (mut coordinator, _) = super::EpochCoordinator::collection_fixture(&root);
        let reports = coordinator.fixture_invalidation_reports(&root);
        let initial = crate::epoch_evidence::observe_recovery_at(
            &root.join("state"),
            &coordinator.rebuild_marker(),
        )
        .unwrap()
        .fence_started
        .unwrap();
        let mut fence_started = Some(initial);
        let mut startup_deadline =
            Some(tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT);
        let requester = coordinator.fixture_invalidation_requester();
        let fail = move || {
            requester
                .send(Some(super::EpochFault::MemberExited(None)))
                .unwrap();
            wait_for_marker_fence(&reports);
        };
        let exit_code = match cut.as_str() {
            "refused" => {
                REBUILD_MARKER_HOOK.set(Some((BeforeCommit, Box::new(fail))));
                let refusal = super::commit_acknowledged_readiness(
                    &mut coordinator,
                    &mut fence_started,
                    &mut startup_deadline,
                )
                .expect_err("the monitor won the readiness decision");
                assert_eq!(refusal.reason(), "nanohost epoch member failed");
                assert_eq!(fence_started, Some(initial));
                assert!(startup_deadline.is_some());
                73
            }
            "decision" => {
                REBUILD_MARKER_HOOK.set(Some((DecisionMade, Box::new(|| std::process::exit(74)))));
                super::commit_acknowledged_readiness(
                    &mut coordinator,
                    &mut fence_started,
                    &mut startup_deadline,
                )
                .unwrap();
                panic!("the child did not exit at the decision");
            }
            "committed" => {
                REBUILD_MARKER_HOOK.set(Some((BeforeRemoval, Box::new(|| std::process::exit(75)))));
                super::commit_acknowledged_readiness(
                    &mut coordinator,
                    &mut fence_started,
                    &mut startup_deadline,
                )
                .unwrap();
                panic!("the child did not exit before removal");
            }
            "failure-before-removal" => {
                REBUILD_MARKER_HOOK.set(Some((BeforeRemoval, Box::new(fail))));
                super::commit_acknowledged_readiness(
                    &mut coordinator,
                    &mut fence_started,
                    &mut startup_deadline,
                )
                .unwrap();
                assert!(fence_started.is_none() && startup_deadline.is_none());
                76
            }
            "failure-after-removal" => {
                super::commit_acknowledged_readiness(
                    &mut coordinator,
                    &mut fence_started,
                    &mut startup_deadline,
                )
                .unwrap();
                assert!(
                    !root.join("fence-started").exists(),
                    "successful consumption must remove T0"
                );
                fail();
                77
            }
            _ => panic!("unknown child cut"),
        };
        std::process::exit(exit_code);
    }

    /// Runs the marker child at a selected readiness or publication boundary.
    fn run_rebuild_marker_child(
        root: &std::path::Path,
        cut: &str,
        staged_cut: bool,
    ) -> std::process::Output {
        let mut command = std::process::Command::new("setsid");
        command
            .args(["-w", "nice", "-n", "19"])
            .arg(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "tests::rebuild_marker_process_child",
                "--test-threads=1",
            ])
            .env("NANOHOST_FIXTURE_MARKER_ROOT", root)
            .env("NANOHOST_FIXTURE_MARKER_CUT", cut)
            .env_remove("NANOHOST_FIXTURE_STOP_AFTER_REPLACEMENT_STAGE");
        if staged_cut {
            command.env("NANOHOST_FIXTURE_STOP_AFTER_REPLACEMENT_STAGE", "1");
        }
        command.output().unwrap()
    }

    /// Restarts the production rebuild preparation from each child cut and observes the 300 s bound.
    #[tokio::test]
    async fn rebuild_marker_survives_readiness_stops_and_preserves_later_failures() {
        use crate::epoch_evidence::{EpochEvidenceWriter, RebuildMarker, observe_recovery_at};
        for (cut, expected_exit, expired) in [
            ("refused", 73, true),
            ("decision", 74, true),
            ("committed", 75, true),
            ("failure-before-removal", 76, false),
            ("failure-after-removal", 77, false),
            ("expired-renewal", 78, true),
        ] {
            let root = std::env::temp_dir()
                .join(format!("nanohost-marker-restart-{}", uuid::Uuid::now_v7()));
            let state = root.join("state");
            let run = root.join("run");
            std::fs::create_dir_all(state.join("epoch-prior")).unwrap();
            std::fs::create_dir(&run).unwrap();
            let marker_path = root.join("fence-started");
            let t0 = SystemTime::now() - Duration::from_secs(240);
            RebuildMarker::new(marker_path.clone())
                .record_observed_start_at(t0)
                .unwrap();
            let output = run_rebuild_marker_child(&root, cut, false);
            assert_eq!(
                output.status.code(),
                Some(expected_exit),
                "child {cut}: {} {}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            if cut == "expired-renewal" {
                assert!(root.join("state-recovery").is_dir());
                assert!(!state.join("epoch-prior").exists());
            }
            let marker = RebuildMarker::new(marker_path);
            let observed = observe_recovery_at(&state, &marker).unwrap().fence_started;
            let now = t0 + Duration::from_secs(301);
            let mut evidence = EpochEvidenceWriter::new(root.join("restart-reports")).unwrap();
            let (reopened, _) =
                super::prepare_epoch_rebuild(&state, &run, &marker, &mut evidence, now).unwrap();
            let custody = root.join("state-recovery").is_dir();
            std::fs::remove_dir_all(root).unwrap();
            if expired {
                assert_eq!(observed, Some(t0), "{cut}: restart lost unremoved T0");
                assert_eq!(reopened, Some(now));
                assert!(custody, "{cut}: the expired interval must enter custody");
            } else {
                assert!(
                    observed.is_some_and(|t1| t1 > t0),
                    "{cut}: restart lost the later failure T1"
                );
                assert_eq!(reopened, observed);
                assert!(!custody, "{cut}: the later failure starts a fresh interval");
            }
        }
    }

    /// Restarts after a staged replacement and checks the actual expired custody set.
    #[tokio::test]
    async fn restart_uses_the_earliest_durable_timestamp_after_a_clock_step() {
        use crate::epoch_evidence::{EpochEvidenceWriter, RebuildMarker};
        use std::fs;
        use std::time::UNIX_EPOCH;

        for (label, backward, staged_cut) in [
            ("forward clock before rename", false, true),
            ("backward clock after rename", true, false),
            ("backward clock before rename", true, true),
        ] {
            let root = std::env::temp_dir()
                .join(format!("nanohost-restart-clock-{}", uuid::Uuid::now_v7()));
            let state = root.join("state");
            let run = root.join("run");
            fs::create_dir_all(state.join("epoch-prior")).unwrap();
            fs::write(state.join("epoch-prior/probe"), b"keep in custody").unwrap();
            fs::create_dir(&run).unwrap();
            let path = root.join("fence-started");
            let marker = RebuildMarker::new(path.clone());
            // Model the old clock at startup. The monitor samples the real current clock for T1.
            let clock_step = Duration::from_secs(120);
            let t0 = if backward {
                SystemTime::now() + clock_step
            } else {
                SystemTime::now() - clock_step
            };
            marker.record_observed_start_at(t0).unwrap();
            let original = fs::read(&path).unwrap();

            let output = run_rebuild_marker_child(&root, "failure-before-removal", staged_cut);
            assert_eq!(
                output.status.code(),
                Some(if staged_cut { 81 } else { 76 }),
                "{label}: {} {}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            );
            let stages = fs::read_dir(&root)
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .filter(|path| {
                    path.file_name()
                        .unwrap()
                        .to_string_lossy()
                        .starts_with("fence-started.staged-")
                })
                .collect::<Vec<_>>();
            let t1_nanos = if staged_cut {
                assert_eq!(fs::read(&path).unwrap(), original);
                assert_eq!(stages.len(), 1);
                let nanos: u64 = fs::read_to_string(&stages[0]).unwrap().parse().unwrap();
                assert_eq!(
                    stages[0].file_name().unwrap(),
                    format!("fence-started.staged-{nanos:032x}").as_str()
                );
                nanos
            } else {
                assert!(stages.is_empty());
                fs::read_to_string(&path).unwrap().parse().unwrap()
            };
            let t1 = UNIX_EPOCH + Duration::from_nanos(t1_nanos);
            assert_eq!(t1 < t0, backward);
            let now = t1 + Duration::from_secs(301);
            let mut evidence = EpochEvidenceWriter::new(root.join("restart-reports")).unwrap();
            let (reopened, _) =
                super::prepare_epoch_rebuild(&state, &run, &marker, &mut evidence, now).unwrap();
            let earliest_nanos = t0.min(t1).duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let custody = root
                .join("state-recovery")
                .join(format!("rebuild-{earliest_nanos}"));
            let kept = fs::read(custody.join("epoch-prior/probe"))
                .is_ok_and(|bytes| bytes == b"keep in custody");
            let leftover = stages.iter().any(|stage| stage.exists());
            fs::remove_dir_all(&root).unwrap();
            assert_eq!(
                reopened,
                Some(now),
                "{label}: restart selected a later budget"
            );
            assert!(
                kept,
                "{label}: restart did not preserve the prior root in the earliest custody set"
            );
            assert!(!leftover, "{label}: restart left a processed stage");
        }
    }

    #[test]
    fn local_image_cli_reports_busy_without_exposing_other_store_failures() {
        use crate::image_store::StoreError;
        use crate::image_store_cli::ImageStoreCliError;

        assert_eq!(
            image_store_cli_error_message(ImageStoreCliError::Store(StoreError::Busy)),
            "nanohost image store busy"
        );
        for error in [
            ImageStoreCliError::Usage,
            ImageStoreCliError::Store(StoreError::from(std::io::Error::other("fixture"))),
            ImageStoreCliError::Store(StoreError::Corrupt),
        ] {
            assert_eq!(
                image_store_cli_error_message(error),
                "nanohost image command failed"
            );
        }
    }
}

#[cfg(test)]
mod epoch_evidence;

#[cfg(test)]
mod image_import_tests;

#[cfg(test)]
mod live_inspection_tests;

#[cfg(test)]
mod epoch_inventory_tests;
