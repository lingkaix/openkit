//! NanoHost service binary entrypoint.
//!
//! This crate is the sole NanoHost Rust application. Internal role modules
//! mark responsibility boundaries inside one binary; they are not separate
//! crates or public interfaces.

mod credential_carrier;
mod credential_slots;
mod docker_ingress;
mod environment_provider;
mod epoch_coordinator;
#[cfg(not(test))]
mod epoch_evidence;
mod file_transfer;
mod filesystem_capacity;
mod host_kernel;
mod image_acquisition;
mod image_store;
mod image_store_cli;
mod live_inspection;
mod nanocore_session;
mod object_contract;
mod object_executors;
#[allow(dead_code)] // Inventory and stop adapters await their qualified producer.
mod openshell_address;
mod openshell_client;
mod openshell_policy;
mod sandbox_stop;
// Static provider activation is live. Stock delegated refresh is not projected.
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
mod receipt_store;
mod resource_summary;
mod runtime_identity;
mod sandbox_bridge;
mod start_barrier;
mod telemetry;
mod workspace_collect;

use std::collections::{BTreeMap, HashMap};
use std::fs::read_to_string;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use credential_slots::{CredentialSelectionContext, SlotPairPaths};
use epoch_coordinator::{
    DockerImageBackend, EpochCoordinator, EpochFault, EpochPlan, RuntimeBackend, RuntimeEffectKind,
    STARTUP_READINESS_HARD_LIMIT, configured_backend, resolve_epoch_nameservers,
};
use epoch_evidence::{REBUILD_HARD_LIMIT, measure_fence_to_ready};
use host_kernel::{HostKernel, KernelAction, KernelEvent};
use image_store::ImageStore;
use nanocore_session::{
    OuterSessionDisposition, OuterSessionFailure, OuterSessionOperation, OuterSessionStage,
    PolledEffectCommand, TlsTrustMaterial, VerifiedSessionTransport,
};
use object_executors::ObjectExecutorRuntime;
use openshell_client::{
    LifecycleEffectKind, LifecycleEffectRequest, NanoHostOpenShellClient, WorkerBootstrapRequest,
};
use openshell_sdk::SandboxSpec;
use openshell_sdk::raw::proto::SandboxPolicy;
use persistent_volume::{PersistentVolumeStore, StorageAttachmentRequest, StorageTargetBinding};
use receipt_store::{
    CreateAdmission, CreateOutcome, ReceiptStore, StopAdmission, StorageEvidence, outcome_digest,
};
use sandbox_bridge::{
    FILE_EFFECT_MAX_BYTES, FileEffectKind, FileEffectPresence, FileEffectRequest,
    RetainedExportResult,
};

/// The original attachment could not be selected. No resident received the body.
const REFERENCE_IMPORT_BINDING_REFUSED: &str = "reference.import attachment binding refused";

/// Identifies an import failure whose local owner permits typed settlement.
fn is_definite_import_failure(command: &PolledEffectCommand, error: &str) -> bool {
    command.kind == RuntimeEffectKind::ImportReference
        && (command.admission_failure.is_some()
            || error == REFERENCE_IMPORT_BINDING_REFUSED
            || error == epoch_coordinator::REFERENCE_IMPORT_CLEANUP_PROVED_FAILURE)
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

/// One effect execution observation; completed replies stay until acknowledged.
enum ExecutedEffectResult {
    /// Compact Create evidence, committed by the session before reply.
    Create(CreateOutcome),
    /// An unproved Stop ended the Epoch before any result could be made.
    StopEpochFault(EpochFault),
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
    if kind == RuntimeEffectKind::DeleteSandbox
        && let Some(summary) = output.resource_summary
    {
        result["resourceSummary"] = summary;
    }
    result
}

/// Canonicalizes all observed targets, including retained inactive targets.
fn create_storage_outcome(
    storage: &StorageAttachmentRequest,
    generation: u64,
    inspection: &serde_json::Value,
) -> serde_json::Value {
    let mut targets = inspection["targets"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    targets.sort_by(|left, right| {
        left["target"]
            .as_str()
            .unwrap_or_default()
            .encode_utf16()
            .cmp(right["target"].as_str().unwrap_or_default().encode_utf16())
    });
    serde_json::json!({
        "storageRef": storage.storage_ref,
        "attachmentGeneration": generation,
        "scopeDigest": inspection["scopeDigest"],
        "layoutDigest": inspection["layoutDigest"],
        "targets": targets,
    })
}

/// Commits the identity of the complete local failure evidence without retaining its target array.
fn create_failure(
    evidence: StorageEvidence,
    storage: Option<serde_json::Value>,
) -> Result<CreateOutcome, &'static str> {
    let mut evidence_body = serde_json::to_value(evidence).expect("closed storage evidence tag");
    if let Some(storage) = storage {
        evidence_body["storage"] = storage;
    }
    Ok(CreateOutcome::EffectFailed {
        storage_evidence: evidence,
        outcome_digest: outcome_digest(&serde_json::json!({
            "failureCode": "effect_failed",
            "storageEvidence": evidence_body,
        }))?,
    })
}

/// Classifies a no-Sandbox outcome from exact physical Volume evidence.
fn inspect_create_failure(
    coordinator: &EpochCoordinator,
    sandbox_id: &str,
    storage: &StorageAttachmentRequest,
) -> Result<CreateOutcome, &'static str> {
    if !coordinator.has_no_live_sandbox(sandbox_id) {
        return create_failure(StorageEvidence::Unusable, None);
    }
    let generation = storage.attachment_generation;
    let inspection = coordinator.inspect_storage(&storage.storage_ref, generation);
    let state = inspection["state"].as_str();
    if generation == 1 && state == Some("missing") {
        return create_failure(StorageEvidence::NotTouched, None);
    }
    if state == Some("available")
        && inspection["attachment"].is_null()
        && inspection["scopeDigest"] == storage.scope_digest
        && inspection["layoutDigest"] == storage.layout_digest
        && inspection["targets"].as_array().is_some_and(|targets| {
            storage.targets.iter().all(|expected| {
                targets.iter().any(|target| {
                    target["target"] == expected.target
                        && target["volumeRef"] == expected.volume_ref
                        && target["initialized"] == true
                })
            })
        })
    {
        return create_failure(
            StorageEvidence::DetachedAvailable,
            Some(create_storage_outcome(storage, generation, &inspection)),
        );
    }
    if generation > 1 && state == Some("conflicted") {
        let prior = coordinator.inspect_storage(&storage.storage_ref, generation - 1);
        if prior["state"] == "available"
            && prior["attachment"].is_null()
            && prior["scopeDigest"] == storage.scope_digest
        {
            return create_failure(
                StorageEvidence::PriorAvailable,
                Some(create_storage_outcome(storage, generation - 1, &prior)),
            );
        }
    }
    create_failure(StorageEvidence::Unusable, None)
}

/// Enters the Create owners after pure parsing, with a typed definite or uncertain outcome.
fn execute_create_command(
    coordinator: &mut EpochCoordinator,
    command: &PolledEffectCommand,
) -> Result<CreateOutcome, &'static str> {
    let input = &command.input;
    let required = |name: &str| {
        input[name]
            .as_str()
            .filter(|value| !value.is_empty() && !value.contains(['\r', '\n', '\0']))
            .ok_or("sandbox Create input invalid")
    };
    let parsed = (|| {
        let incarnation_id = required("incarnationId")?;
        let (_, name) = openshell_address::command_address(input).ok_or("sandbox address invalid")?;
        let sandbox_id = name.as_str();
        if command.origin_physical_epoch.as_deref() != Some(coordinator.physical_epoch())
        {
            return Err("sandbox Create scope invalid");
        }
        let image_digest = required("imageDigest")?;
        let request = LifecycleEffectRequest::new(
            &command.request_id,
            required("leaseId")?,
            sandbox_id,
            LifecycleEffectKind::CreateSandbox,
        );
        let spec = SandboxSpec {
            image: Some(image_digest.to_owned()),
            labels: HashMap::new(),
            environment: parse_sandbox_environment(input.get("environment"))?,
            providers: Vec::new(),
            gpu: false,
            ..Default::default()
        };
        let credentials = credential_carrier::parse_bindings(input.get("credentialBindings"))?;
        let policy =
            render_sandbox_policy(input.get("policyIntent").ok_or("sandbox policy missing")?)?;
        let storage = parse_storage_attachment(input.get("storage"))?;
        if !storage_targets_allowed(&policy, &storage) {
            return Err("sandbox storage targets not writable by policy");
        }
        Ok((
            name,
            incarnation_id,
            image_digest,
            request,
            spec,
            credentials,
            policy,
            storage,
        ))
    })();
    let Ok((name, incarnation_id, image_digest, request, spec, credentials, policy, storage)) =
        parsed
    else {
        return create_failure(StorageEvidence::NotTouched, None);
    };
    let sandbox_id = name.as_str();
    if coordinator
        .reserve_incarnation(incarnation_id, &request, &storage)
        .is_err()
    {
        return create_failure(StorageEvidence::NotTouched, None);
    }
    let mut mounts = match coordinator.prepare_storage(sandbox_id, image_digest, &storage) {
        Ok(mounts) => mounts,
        Err("persistent storage seed cleanup uncertain") => {
            return Err("persistent storage seed cleanup uncertain");
        }
        Err(_) => {
            coordinator.retire_unmaterialized_incarnation(&request);
            return inspect_create_failure(coordinator, sandbox_id, &storage);
        }
    };
    if coordinator
        .prepare_credentials(sandbox_id, image_digest, credentials, &mut mounts)
        .is_err()
    {
        if coordinator
            .release_unsubmitted_storage(sandbox_id, &storage)
            .is_err()
        {
            return create_failure(StorageEvidence::Unusable, None);
        }
        coordinator.retire_unmaterialized_incarnation(&request);
        return inspect_create_failure(coordinator, sandbox_id, &storage);
    }
    if let epoch_coordinator::ReservedCreate::Rejected =
        coordinator.create_reserved_incarnation(&request, spec, policy, &mounts)?
    {
        return inspect_create_failure(coordinator, sandbox_id, &storage);
    }
    let inspection =
        coordinator.inspect_storage(&storage.storage_ref, storage.attachment_generation);
    if inspection["state"] != "attached"
        || inspection["attachment"]["sandboxId"] != sandbox_id
        || inspection["scopeDigest"] != storage.scope_digest
        || inspection["layoutDigest"] != storage.layout_digest
    {
        return Err("sandbox storage attachment proof unavailable");
    }
    let result = serde_json::json!({
        "sandboxId": input["sandboxId"],
        "state": "created",
        "storage": create_storage_outcome(&storage, storage.attachment_generation, &inspection),
    });
    Ok(CreateOutcome::Created {
        outcome_digest: outcome_digest(&result)?,
    })
}

type EffectExecution = Result<ExecutedEffectResult, &'static str>;

/// Calls the one existing local owner selected by a fixed effect path.
///
/// # Errors
///
/// Rejects missing or malformed operation-specific input and preserves the
/// underlying owner's bounded failure instead of fabricating success.
fn execute_effect_command(
    coordinator: &mut EpochCoordinator,
    command: &mut PolledEffectCommand,
) -> EffectExecution {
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
        RuntimeEffectKind::CreateSandbox => {
            let outcome = execute_create_command(coordinator, command)?;
            Ok(ExecutedEffectResult::Create(outcome))
        }
        RuntimeEffectKind::DeleteSandbox => {
            let incarnation = string("incarnationId")?;
            let name = string("sandboxId")?;
            let origin = command
                .origin_physical_epoch
                .as_deref()
                .ok_or("Sandbox stop origin unavailable")?;
            let Some((_, locator)) = openshell_address::command_address(&command.input) else {
                return Ok(ExecutedEffectResult::Json(serde_json::json!({"failureCode": "effect_failed"})));
            };
            let result = if command.input.get("originalStorage").is_some() {
                // A read-only selector never authorizes a same-Epoch stop.
                serde_json::json!({"failureCode": "effect_failed"})
            } else {
                match coordinator.stop_incarnation(incarnation, origin, &locator) {
                    Ok(proof) if proof.state == "deleted" => {
                        if let Some(storage) = coordinator.stopped_storage(incarnation, origin) {
                            let mut result = serde_json::json!({
                            "state": "deleted",
                            "proofKind": "exact",
                            "sandboxId": name,
                            "incarnationId": incarnation,
                            "originPhysicalEpoch": origin,
                            "observingPhysicalEpoch": coordinator.physical_epoch(),
                            "writerObservation": stopped_writer_projection(
                                &storage.storage_ref,
                                &storage.scope_digest,
                                storage.attachment_generation,
                            ),
                            });
                            if let Some(summary) = proof.resource_summary {
                                result["resourceSummary"] = summary;
                            }
                            result
                        } else {
                            serde_json::json!({"state": "stop-pending"})
                        }
                    }
                    Ok(_) => serde_json::json!({"state": "stop-pending"}),
                    Err(epoch_coordinator::StopIncarnationError::Refused) => {
                        serde_json::json!({"failureCode": "effect_failed"})
                    }
                    Err(epoch_coordinator::StopIncarnationError::Epoch(fault)) => {
                        return Ok(ExecutedEffectResult::StopEpochFault(fault));
                    }
                }
            };
            Ok(ExecutedEffectResult::Json(result))
        }
        RuntimeEffectKind::CloseBridge => {
            let incarnation_id = string("incarnationId")?;
            let generation = command.input["attachmentGeneration"]
                .as_u64()
                .unwrap_or_default();
            let Some((_, name)) = openshell_address::command_address(&command.input) else {
                return Ok(ExecutedEffectResult::Json(serde_json::json!({"failureCode": "effect_failed"})));
            };
            let sandbox_id = name.as_str();
            if !coordinator.has_live_incarnation_bridge(incarnation_id)
                || !coordinator
                    .prove_incarnation(incarnation_id, Some(generation))
                    .is_ok_and(|sandbox| sandbox.name == sandbox_id)
            {
                return Ok(ExecutedEffectResult::Json(
                    serde_json::json!({"failureCode": "effect_failed"}),
                ));
            }
            let kind = LifecycleEffectKind::CloseBridge;
            let request = LifecycleEffectRequest::new(
                &command.request_id,
                string("leaseId")?,
                sandbox_id,
                kind,
            );
            let state = coordinator.execute_incarnation_bridge(incarnation_id, &request, None)?;
            Ok(ExecutedEffectResult::Json(sandbox_lifecycle_result(
                command.kind,
                string("sandboxId")?,
                state,
            )))
        }
        RuntimeEffectKind::OpenBridge => {
            let sandbox_integration_binding_ref =
                string("sandboxIntegrationBindingRef")?.to_string();
            let incarnation_id = string("incarnationId")?;
            let generation = command.input["attachmentGeneration"]
                .as_u64()
                .unwrap_or_default();
            let reference = coordinator
                .can_start_incarnation_bridge(incarnation_id)
                .then(|| {
                    coordinator
                        .prove_incarnation(incarnation_id, Some(generation))
                        .ok()
                })
                .flatten();
            let Some(sandbox) = reference else {
                return Ok(ExecutedEffectResult::Json(serde_json::json!({
                    "accepted": false,
                    "integrationReady": false,
                    "state": "binding-conflict",
                })));
            };
            let sandbox_id = sandbox.name.clone();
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
            let state = coordinator.execute_incarnation_bridge(
                incarnation_id,
                &request,
                Some(bootstrap),
            )?;
            Ok(ExecutedEffectResult::Json(serde_json::json!({
                "accepted": true,
                "integrationReady": true,
                "state": state.state,
            })))
        }
        RuntimeEffectKind::AcquireImage
        | RuntimeEffectKind::BuildImage
        | RuntimeEffectKind::InspectImage => {
            Err("image operations migrated to object exchange")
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
                        "launchId",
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
            let Some((_, sandbox_id)) = openshell_address::command_address(&command.input)
                .filter(|(id, name)| coordinator.prove_incarnation(id, None)
                    .is_ok_and(|sandbox| &sandbox.name == name))
            else {
                return Ok(ExecutedEffectResult::Json(serde_json::json!({
                    "state": "refused", "reasonCode": "binding_conflict",
                })));
            };
            let request = FileEffectRequest {
                artifact_submission: live,
                request_id: command.request_id.clone(),
                sandbox_id,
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
            let sandbox = coordinator
                .prove_incarnation(
                    &file_data.incarnation_id,
                    Some(file_data.attachment_generation),
                )
                .map_err(|_| REFERENCE_IMPORT_BINDING_REFUSED)?
                .clone();
            if let Some(metadata) = command.input.get("providerBinding") {
                Ok(ExecutedEffectResult::Json(
                    coordinator.import_static_provider(
                        &sandbox,
                        &command.request_id,
                        &file_data.relative_path,
                        &file_data.entry,
                        metadata,
                    )?,
                ))
            } else {
                let carriage = coordinator.import_reference(
                    &sandbox,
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
        RuntimeEffectKind::InspectStorage => {
            let generation = command
                .input
                .get("attachmentGeneration")
                .and_then(serde_json::Value::as_u64)
                .filter(|generation| *generation > 0 && *generation <= 9_007_199_254_740_991)
                .ok_or("storage.inspect attachment generation invalid")?;
            let mut inspection = coordinator.inspect_storage(string("storageRef")?, generation);
            if let Some(name) = inspection["attachment"]["sandboxId"].as_str() {
                let id = coordinator.incarnation_id_for_name(name)
                    .ok_or("storage attachment identity unproved")?;
                inspection["attachment"]["sandboxId"] = serde_json::json!(id);
            }
            Ok(ExecutedEffectResult::Json(inspection))
        }
        RuntimeEffectKind::PurgeStorage => {
            let generation = command
                .input
                .get("attachmentGeneration")
                .and_then(serde_json::Value::as_u64)
                .filter(|generation| *generation > 0 && *generation <= 9_007_199_254_740_991)
                .ok_or("storage.purge attachment generation invalid")?;
            Ok(ExecutedEffectResult::Json(
                coordinator.purge_storage(string("storageRef")?, generation),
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

/// Projects writer absence independently from initialized or readable retained bytes.
fn stopped_writer_projection(
    storage_ref: &str,
    scope_digest: &str,
    generation: u64,
) -> serde_json::Value {
    serde_json::json!({
        "state": "detached",
        "storageRef": storage_ref,
        "scopeDigest": scope_digest,
        "attachmentGeneration": generation,
    })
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
    marker: &Path,
    now: SystemTime,
) -> Result<(Option<SystemTime>, tokio::time::Instant), &'static str> {
    sandbox_stop::require_prior_mounts_absent(state_root)?;
    sandbox_stop::require_prior_mounts_absent(run_root)?;
    let recovery = epoch_evidence::observe_recovery_at(state_root, run_root, marker)
        .map_err(|_| "nanohost recovery observation failed")?;
    let elapsed = recovery
        .fence_started
        .map(|started| now.duration_since(started))
        .transpose()
        .map_err(|_| "epoch rebuild hard bound exceeded")?;
    let expired = elapsed.is_some_and(|elapsed| elapsed > REBUILD_HARD_LIMIT);
    let mut fence_started = recovery.fence_started;
    if expired || recovery.absent_prior_epochs.is_some() {
        if fence_started.is_none() {
            epoch_evidence::record_fence_started_at(marker, now)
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
        // Counts and fixed tokens only: directory names come from the filesystem and stay unlogged.
        eprintln!(
            "nanohost prior epoch absent residual_inventory={residual_inventory} fence={fence}"
        );
    }
    // A missed interval remains a measured violation. Only a proved process-start
    // boundary can preserve its roots and start another bounded fresh attempt.
    let mut startup_deadline = tokio::time::Instant::now() + STARTUP_READINESS_HARD_LIMIT;
    if expired {
        recovery
            .custody_prior_epoch_roots(state_root, run_root)
            .map_err(|_| "nanohost prior-epoch custody failed")?;
        epoch_evidence::clear_fence_started_at(marker)
            .and_then(|()| epoch_evidence::record_fence_started_at(marker, now))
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
    let (fence_started, startup_deadline) = prepare_epoch_rebuild(
        Path::new("/var/lib/openkit/nanohost"),
        Path::new("/run/openkit/nanohost"),
        &session_inputs.rebuild_marker,
        SystemTime::now(),
    )?;
    let mut image_store =
        Some(ImageStore::open_fixed().map_err(|_| "nanohost image store unavailable")?);
    let plan = EpochPlan::fresh(
        Path::new("/var/lib/openkit/nanohost"),
        Path::new("/run/openkit/nanohost"),
        Path::new("/usr/lib/openkit/openshell-gateway"),
        &nameservers,
    )
    .map_err(|_| "nanohost epoch planning failed")?;
    let receipt_store = ReceiptStore::open_fixed(
        &session_inputs.selection_context,
        &session_inputs.rebuild_marker,
        &epoch_coordinator::physical_epoch_for_plan(&plan),
    )
    .map_err(|_| "nanohost receipt store unavailable")?;
    let mut image_backend = Some(DockerImageBackend::new(plan.docker_socket().to_path_buf()));
    let mut persistent_volumes = Some(
        PersistentVolumeStore::open_fixed(plan.docker_socket().to_path_buf())
            .map_err(|_| "nanohost persistent volume store unavailable")?,
    );
    let client = NanoHostOpenShellClient::new(
        plan.gateway_endpoint(),
        plan.gateway_auth_path().to_path_buf(),
    );
    let coordinator = EpochCoordinator::start(
        &plan,
        client,
        &mut image_store,
        &mut image_backend,
        &mut persistent_volumes,
        startup_deadline,
    )
    .map_err(|_| "nanohost epoch startup failed")?;
    run_sessions(
        session_inputs,
        coordinator,
        receipt_store,
        fence_started,
        startup_deadline,
    )
    .await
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

/// Closes Stop result carriage on a terminal Epoch fault, not a Stop result.
fn stop_epoch_result_failure(fault: EpochFault) -> OuterSessionFailure {
    attach_member_failure(
        OuterSessionFailure::terminal(
            OuterSessionStage::Result,
            OuterSessionOperation::DeleteSandbox,
            None,
            "nanohost epoch member failed",
        ),
        fault,
    )
}

/// Identifies a finished physical proof eligible for submission across an Epoch fault.
fn is_proved_stop_result(command: &PolledEffectCommand, result: &ExecutedEffectResult) -> bool {
    command.kind == RuntimeEffectKind::DeleteSandbox
        && matches!(result, ExecutedEffectResult::Json(body) if body["state"] == "deleted"
            && body["proofKind"] == "exact")
}

/// Stages a proved Stop in the existing result slot before checking member liveness.
///
/// A terminal Stop with no reply still ends carriage. Other effects retain the
/// Harness export-before-fence checkpoint before result publication.
fn stage_stop_or_check_liveness(
    command: PolledEffectCommand,
    executed: EffectExecution,
    pending_result: &mut Option<(PolledEffectCommand, ExecutedEffectResult)>,
    check_member_liveness: impl FnOnce() -> Result<(), EpochFault>,
) -> Result<Option<(PolledEffectCommand, EffectExecution)>, OuterSessionFailure> {
    let executed = match executed {
        Ok(ExecutedEffectResult::StopEpochFault(fault)) => {
            return Err(stop_epoch_result_failure(fault));
        }
        Ok(result) if is_proved_stop_result(&command, &result) => {
            *pending_result = Some((command, result));
            return Ok(None);
        }
        other => other,
    };
    check_member_liveness().map_err(|fault| {
        let reason = if matches!(fault, EpochFault::CreateOutcomeUncertain(_)) {
            executed
                .as_ref()
                .err()
                .copied()
                .unwrap_or("nanohost epoch member failed")
        } else {
            "nanohost epoch member failed"
        };
        attach_member_failure(
            OuterSessionFailure::terminal(
                OuterSessionStage::Execute,
                OuterSessionOperation::from(command.kind),
                None,
                reason,
            ),
            fault,
        )
    })?;
    Ok(Some((command, executed)))
}

/// Drains the same accepted Stop reply before it handles an observed Epoch fault.
///
/// An unresponsive peer must not delay the terminal fence indefinitely. A failed or
/// unacknowledged delivery does not reopen admission or make another Stop result.
async fn submit_stop_before_fault(
    submit: impl Future<Output = Result<(), OuterSessionFailure>>,
    epoch_fault: impl Future<Output = EpochFault>,
) -> Result<(), OuterSessionFailure> {
    const STOP_RESULT_DRAIN_LIMIT: Duration = Duration::from_secs(5);
    tokio::pin!(submit);
    tokio::select! {
        biased;
        fault = epoch_fault => {
            match tokio::time::timeout(STOP_RESULT_DRAIN_LIMIT, submit).await {
                Ok(Ok(())) => {}
                Ok(Err(failure)) => eprintln!("nanohost Stop result before Epoch fault: {failure}"),
                Err(_) => eprintln!("nanohost Stop result not acknowledged before Epoch fault"),
            }
            Err(stop_epoch_result_failure(fault))
        }
        result = &mut submit => result,
    }
}

/// Admits one attempt to submit an unproved Stop only while the Epoch is live.
async fn submit_live_stop(
    submit: impl Future<Output = Result<(), OuterSessionFailure>>,
    signal: &epoch_coordinator::MemberFailureSignal,
    epoch_fault: impl Future<Output = EpochFault>,
) -> Result<(), OuterSessionFailure> {
    let submit_if_admitted = async {
        // The observation under the fence publisher's gate admits this attempt.
        // Release the gate before polling the transport future.
        if signal.observed_failed() {
            return None;
        }
        Some(submit.await)
    };
    tokio::pin!(epoch_fault);
    tokio::select! {
        biased;
        () = signal.cancelled() => Err(stop_epoch_result_failure(epoch_fault.await)),
        fault = &mut epoch_fault => Err(stop_epoch_result_failure(fault)),
        submitted = submit_if_admitted => match submitted {
            Some(result) if !signal.is_failed() => result,
            _ => Err(stop_epoch_result_failure(epoch_fault.await)),
        },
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

/// Records readiness and consumes the rebuild marker unless the monitor has failed.
///
/// The last liveness check stays outside the commit gate so that gate is never
/// held across a monitor join. Marker removal also stays outside the gate: the
/// permit and the post-removal recheck are the ordering protocol, and a removal
/// that loses to `fail` restores the marker instead of clearing the local guards.
fn commit_acknowledged_readiness(
    coordinator: &mut EpochCoordinator,
    fence_started: &mut Option<SystemTime>,
    initial_startup_deadline: &mut Option<tokio::time::Instant>,
    clear_marker: impl FnOnce() -> std::io::Result<()>,
    restore_marker: impl FnOnce(SystemTime) -> std::io::Result<()>,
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
    note_readiness_commit_boundary();
    let signal = coordinator.member_failure_signal();
    let epoch = signal
        .begin_consumption()
        .map_err(|()| readiness_member_failure())?;
    let removed = if let Some(started) = *fence_started {
        match clear_marker() {
            Ok(()) => Some(started),
            Err(_) => {
                return Err(if signal.observed_failed() {
                    readiness_member_failure()
                } else {
                    OuterSessionFailure::terminal(
                        OuterSessionStage::Readiness,
                        OuterSessionOperation::None,
                        None,
                        "epoch rebuild marker could not be consumed",
                    )
                });
            }
        }
    } else {
        None
    };
    match signal.finish_consumption(epoch, || {
        *fence_started = None;
        *initial_startup_deadline = None;
    }) {
        Ok(()) => coordinator.release_renewed_writers().map_err(|reason| {
            OuterSessionFailure::terminal(
                OuterSessionStage::Readiness,
                OuterSessionOperation::None,
                None,
                reason,
            )
        }),
        Err(()) => {
            if let Some(started) = removed {
                let _ = restore_marker(started);
            }
            Err(readiness_member_failure())
        }
    }
}

/// Applies pure kernel actions to the off-loop executor runtime and reports whether an exchange
/// should be sent immediately (or returns a terminal failure on `EndGeneration`).
fn apply_kernel_actions(
    actions: Vec<KernelAction>,
    object_runtime: &mut ObjectExecutorRuntime,
    authority: Option<&str>,
    sender: Option<&h2::client::SendRequest<bytes::Bytes>>,
) -> Result<bool, OuterSessionFailure> {
    let mut should_exchange = false;
    for action in actions {
        match action {
            KernelAction::SendExchange => should_exchange = true,
            KernelAction::EndGeneration { reason } => {
                return Err(OuterSessionFailure::terminal(
                    OuterSessionStage::Execute,
                    OuterSessionOperation::None,
                    None,
                    reason,
                ));
            }
            other => object_runtime.dispatch_action(other, authority, sender),
        }
    }
    Ok(should_exchange)
}

/// Non-blockingly drains completed/progress events from off-loop workers into `HostKernel`.
fn drain_object_events(
    kernel: &mut HostKernel,
    object_runtime: &mut ObjectExecutorRuntime,
    kernel_origin: tokio::time::Instant,
    authority: Option<&str>,
    sender: Option<&h2::client::SendRequest<bytes::Bytes>>,
) -> Result<bool, OuterSessionFailure> {
    let mut should_exchange = false;
    while let Some(event) = object_runtime.try_recv() {
        let now_ms = kernel_origin.elapsed().as_millis() as u64;
        let actions = kernel.decide(event, now_ms);
        if apply_kernel_actions(actions, object_runtime, authority, sender)? {
            should_exchange = true;
        }
    }
    Ok(should_exchange)
}

/// Runs one `POST /api/nanohost/transport/objects/exchange` round-trip and feeds the resulting
/// `HostDesiredSet` back into `HostKernel`.
#[allow(clippy::too_many_arguments)]
async fn run_object_exchange(
    kernel: &mut HostKernel,
    object_runtime: &mut ObjectExecutorRuntime,
    kernel_origin: tokio::time::Instant,
    coordinator: &mut EpochCoordinator,
    authority: &str,
    sender: &mut h2::client::SendRequest<bytes::Bytes>,
    generation: u64,
) -> Result<bool, OuterSessionFailure> {
    let now_ms = kernel_origin.elapsed().as_millis() as u64;
    let Some(inventory) = kernel.snapshot_inventory(now_ms) else {
        return Ok(false);
    };
    kernel.note_exchange_sent(now_ms);
    let exchanged = tokio::select! {
        res = nanocore_session::exchange_objects(authority, sender, &inventory) => res,
        fault = coordinator.wait() => {
            return Err(attach_member_failure(
                OuterSessionFailure::terminal(
                    OuterSessionStage::Poll,
                    OuterSessionOperation::None,
                    None,
                    "nanohost epoch member failed",
                ),
                fault,
            ));
        }
    };
    match exchanged {
        Ok((desired, canonical_bytes)) => {
            let recv_ms = kernel_origin.elapsed().as_millis() as u64;
            let actions = kernel.decide(
                KernelEvent::DesiredReceived {
                    desired,
                    canonical_bytes,
                },
                recv_ms,
            );
            apply_kernel_actions(actions, object_runtime, Some(authority), Some(sender))
                .map_err(|failure| failure.with_reconnect_after(Some(generation)))
        }
        Err(failure) => {
            let err_ms = kernel_origin.elapsed().as_millis() as u64;
            let _ = kernel.decide(KernelEvent::ExchangeFailed, err_ms);
            Err(failure.with_reconnect_after(Some(generation)))
        }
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
    mut receipt_store: ReceiptStore,
    mut fence_started: Option<SystemTime>,
    initial_startup_deadline: tokio::time::Instant,
) -> Result<(), NanoHostRunFailure> {
    // r15: advertise the same two slots that Create admits on this Epoch.
    coordinator.set_max_slots(2);
    let kernel_origin = tokio::time::Instant::now();
    let mut kernel = HostKernel::new(2, 0);
    let mut object_runtime = ObjectExecutorRuntime::new(coordinator.image_executor_handle());
    let selection_context = session_inputs.selection_context.clone();
    let route_projection = coordinator.outer_route_projection();
    let mut reconnect_after = None;
    let mut initial_startup_deadline = Some(initial_startup_deadline);
    let mut pending_result: Option<(PolledEffectCommand, ExecutedEffectResult)> = None;
    let mut retained_cursor = None;
    loop {
        let presentation = nanocore_session::select_and_present_credential(
            &session_inputs.slot_paths,
            &selection_context,
        );
        let terminal_connect = |reason| {
            OuterSessionFailure::terminal(
                OuterSessionStage::Connect,
                OuterSessionOperation::None,
                None,
                reason,
            )
            .with_reconnect_after(reconnect_after)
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
        let receipt_store_id = receipt_store.instance_id().to_owned();
        let member_failure = coordinator.member_failure_signal();
        let session_result = nanocore_session::scope_member_failure(
            member_failure.clone(),
            Box::pin(async {
            if let Err(reason) = coordinator.capture_readiness_inventory(&receipt_store).await {
                // Do not advertise placement for an unreadable or unassigned footprint.
                // On a live Epoch the existing reconnect wait preserves its original claims.
                return Err(if initial_startup_deadline.is_some() {
                    OuterSessionFailure::terminal(
                        OuterSessionStage::Readiness, OuterSessionOperation::None, None, reason,
                    ).with_reconnect_after(reconnect_after)
                } else {
                    OuterSessionFailure::reconnect(
                        OuterSessionStage::Readiness, OuterSessionOperation::None, None,
                        reason, reconnect_after,
                    )
                });
            }
            nanocore_session::run_outer_session(
            io,
            &session_inputs.rendezvous_url,
            &selection_context,
            &presentation,
            reconnect_after,
            (
                &physical_epoch,
                &receipt_store_id,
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
                let readiness_commit = receipt_store.record_readiness(generation).map_err(|_| {
                    OuterSessionFailure::terminal(
                        OuterSessionStage::Readiness,
                        OuterSessionOperation::CreateSandbox,
                        None,
                        "receipt readiness commit unavailable",
                    )
                }).and_then(|()| commit_acknowledged_readiness(
                    &mut coordinator,
                    &mut fence_started,
                    &mut initial_startup_deadline,
                    || epoch_evidence::clear_fence_started_at(&session_inputs.rebuild_marker),
                    |started| epoch_evidence::record_fence_started_at(&session_inputs.rebuild_marker, started),
                ));
                let receipt_store = &mut receipt_store;
                let retained_cursor = &mut retained_cursor;
                let coordinator = &mut coordinator;
                let pending_result = &mut pending_result;
                let kernel = &mut kernel;
                let object_runtime = &mut object_runtime;
                let authority = session_inputs.rendezvous_url.as_str();
                let route_projection = route_projection.clone();
                let connected_physical_epoch = physical_epoch.clone();
                let connected_store_id = receipt_store_id.clone();
                async move {
                    readiness_commit?;
                    route_projection.bind(authority, sender.clone()).await;
                    let connect_ms = kernel_origin.elapsed().as_millis() as u64;
                    let connect_actions = kernel.decide(
                        KernelEvent::SessionConnected {
                            physical_epoch: connected_physical_epoch,
                            connection_generation: generation,
                            receipt_store_id: connected_store_id,
                        },
                        connect_ms,
                    );
                    let mut exchange_due = apply_kernel_actions(
                        connect_actions,
                        object_runtime,
                        Some(authority),
                        Some(&sender),
                    )
                    .map_err(|failure| failure.with_reconnect_after(Some(generation)))?;
                    let mut last_exchange_at = tokio::time::Instant::now();
                    if exchange_due {
                        exchange_due = run_object_exchange(
                            kernel,
                            object_runtime,
                            kernel_origin,
                            coordinator,
                            authority,
                            &mut sender,
                            generation,
                        )
                        .await?;
                        last_exchange_at = tokio::time::Instant::now();
                    }
                    let mut cursor =
                        nanocore_session::effect_cursor_start(pending_result.is_some());
                    let mut empty_effect_polls = 0;
                    let mut poll_receipts = true;
                    let mut drain_receipts = true;
                    loop {
                        if drain_object_events(
                            kernel,
                            object_runtime,
                            kernel_origin,
                            Some(authority),
                            Some(&sender),
                        )
                        .map_err(|failure| failure.with_reconnect_after(Some(generation)))?
                        {
                            exchange_due = true;
                        }
                        let tick_ms = kernel_origin.elapsed().as_millis() as u64;
                        let tick_actions = kernel.decide(KernelEvent::Tick, tick_ms);
                        if apply_kernel_actions(
                            tick_actions,
                            object_runtime,
                            Some(authority),
                            Some(&sender),
                        )
                        .map_err(|failure| failure.with_reconnect_after(Some(generation)))?
                        {
                            exchange_due = true;
                        }
                        if exchange_due
                            || kernel.is_dirty()
                            || last_exchange_at.elapsed() >= EFFECT_POLL_IDLE_DELAY
                        {
                            exchange_due = run_object_exchange(
                                kernel,
                                object_runtime,
                                kernel_origin,
                                coordinator,
                                authority,
                                &mut sender,
                                generation,
                            )
                            .await?;
                            last_exchange_at = tokio::time::Instant::now();
                            // If reconciling Desired transitioned an object (e.g. Queued -> Attempting),
                            // report the transition immediately so Core observes it without delay.
                            if exchange_due || kernel.is_dirty() {
                                exchange_due = run_object_exchange(
                                    kernel,
                                    object_runtime,
                                    kernel_origin,
                                    coordinator,
                                    authority,
                                    &mut sender,
                                    generation,
                                )
                                .await?;
                                last_exchange_at = tokio::time::Instant::now();
                            }
                        }
                        if let Some((command, result)) = pending_result.as_ref() {
                            let operation = OuterSessionOperation::from(command.kind);
                            let submission = {
                                let submit = async {
                                    match result {
                                        ExecutedEffectResult::Create(_) => {
                                            unreachable!("Create outcomes are delivered from the receipt store")
                                        }
                                        ExecutedEffectResult::StopEpochFault(_) => {
                                            unreachable!("a terminal Stop has no result to submit")
                                        }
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
                                };
                                if is_proved_stop_result(command, result) {
                                    submit_stop_before_fault(submit, coordinator.wait()).await
                                } else if command.kind == RuntimeEffectKind::DeleteSandbox {
                                    // Keep the nested transport future off the session stack.
                                    Box::pin(submit_live_stop(
                                        submit,
                                        &coordinator.member_failure_signal(),
                                        coordinator.wait(),
                                    )).await
                                } else {
                                    tokio::select! {
                                        submitted = submit => submitted,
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
                                    }
                                }
                            };
                            if let Err(failure) = submission {
                                clear_pending_after_failure(pending_result, &failure);
                                return Err(failure.with_reconnect_after(Some(generation)));
                            }
                            *pending_result = None;
                            continue;
                        }
                        if poll_receipts {
                            let exchanged = tokio::select! {
                                result = Box::pin(nanocore_session::exchange_create_receipts(
                                    authority, &mut sender, receipt_store, retained_cursor,
                                )) => result?,
                                fault = coordinator.wait() => {
                                    return Err(attach_member_failure(
                                        OuterSessionFailure::terminal(
                                            OuterSessionStage::Poll,
                                            OuterSessionOperation::CreateSandbox,
                                            None,
                                            "nanohost epoch member failed",
                                        ),
                                        fault,
                                    ));
                                }
                            };
                            if drain_receipts && exchanged {
                                continue;
                            }
                            drain_receipts = false;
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
                        poll_receipts = cursor == nanocore_session::EFFECT_OPERATION_COUNT;
                        let command = match polled_command {
                            Ok(command) => command,
                            Err(failure) => {
                                return Err(failure.with_reconnect_after(Some(generation)));
                            }
                        };
                        if command.is_none() {
                            empty_effect_polls += 1;
                            if empty_effect_polls == nanocore_session::EFFECT_OPERATION_COUNT {
                                let sleep = tokio::time::sleep(EFFECT_POLL_IDLE_DELAY);
                                tokio::pin!(sleep);
                                tokio::select! {
                                    biased;
                                    Some(event) = object_runtime.recv() => {
                                        let event_ms = kernel_origin.elapsed().as_millis() as u64;
                                        let actions = kernel.decide(event, event_ms);
                                        if apply_kernel_actions(
                                            actions,
                                            object_runtime,
                                            Some(authority),
                                            Some(&sender),
                                        )
                                        .map_err(|failure| failure.with_reconnect_after(Some(generation)))?
                                        {
                                            exchange_due = true;
                                        }
                                    }
                                    fault = coordinator.wait() => {
                                        return Err(attach_member_failure(
                                            OuterSessionFailure::terminal(
                                                OuterSessionStage::Poll,
                                                OuterSessionOperation::None,
                                                None,
                                                "nanohost epoch member failed",
                                            ),
                                            fault,
                                        ));
                                    }
                                    () = &mut sleep => {}
                                }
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
                            let create_admission = if command.kind == RuntimeEffectKind::CreateSandbox {
                                Some(receipt_store.admit(
                                    &command.request_id,
                                    command.origin_physical_epoch.as_deref().unwrap_or_default(),
                                    &command.input,
                                ).map_err(|_| OuterSessionFailure::terminal(
                                    OuterSessionStage::Execute,
                                    OuterSessionOperation::CreateSandbox,
                                    Some(409),
                                    "sandbox Create admission refused",
                                ))?)
                            } else {
                                None
                            };
                            let stop_admission = if command.kind
                                == RuntimeEffectKind::DeleteSandbox
                                && openshell_address::command_address(&command.input).is_some()
                                && command.origin_physical_epoch.as_deref()
                                    == Some(coordinator.physical_epoch())
                            {
                                let incarnation = command
                                    .input
                                    .get("incarnationId")
                                    .and_then(serde_json::Value::as_str);
                                let sandbox_id = command
                                    .input
                                    .get("sandboxId")
                                    .and_then(serde_json::Value::as_str);
                                let origin = coordinator.physical_epoch();
                                if let (Some(incarnation), Some(sandbox_id)) =
                                    (incarnation, sandbox_id)
                                {
                                    // G5: check durable receipt store first so replay succeeds
                                    // even after stopped_storage is evicted or across restart.
                                    let existing_replay = receipt_store
                                        .lookup_stop_replay(
                                            &command.request_id,
                                            origin,
                                            sandbox_id,
                                            incarnation,
                                        )
                                        .map_err(|_| {
                                            OuterSessionFailure::terminal(
                                                OuterSessionStage::Execute,
                                                OuterSessionOperation::DeleteSandbox,
                                                Some(409),
                                                "sandbox Stop receipt lookup refused",
                                            )
                                        })?;
                                    if let Some(admitted) = existing_replay {
                                        Some((
                                            admitted,
                                            sandbox_id.to_owned(),
                                            incarnation.to_owned(),
                                        ))
                                    } else {
                                        let storage = coordinator
                                            .stopped_storage(incarnation, origin)
                                            .or_else(|| {
                                                coordinator.admitted_storage(incarnation, origin)
                                            })
                                            .cloned();
                                        if let Some(storage) = storage {
                                            let admitted = receipt_store
                                                .admit_stop(
                                                    &command.request_id,
                                                    origin,
                                                    sandbox_id,
                                                    incarnation,
                                                    &storage.storage_ref,
                                                    &storage.scope_digest,
                                                    storage.attachment_generation,
                                                )
                                                .map_err(|_| {
                                                    OuterSessionFailure::terminal(
                                                        OuterSessionStage::Execute,
                                                        OuterSessionOperation::DeleteSandbox,
                                                        Some(409),
                                                        "sandbox Stop admission refused",
                                                    )
                                                })?;
                                            Some((
                                                admitted,
                                                sandbox_id.to_owned(),
                                                incarnation.to_owned(),
                                            ))
                                        } else {
                                            None
                                        }
                                    }
                                } else {
                                    None
                                }
                            } else {
                                None
                            };
                            let executed = match (&create_admission, &stop_admission) {
                                (Some(CreateAdmission::Replay(outcome)), _) => {
                                    Ok(ExecutedEffectResult::Create(outcome.clone()))
                                }
                                (
                                    _,
                                    Some((
                                        StopAdmission::Replay {
                                            storage_ref,
                                            scope_digest,
                                            attachment_generation,
                                            ..
                                        },
                                        sandbox_id,
                                        incarnation,
                                    )),
                                ) => {
                                    // G5: return A's retained stop proof without touching G+1.
                                    let origin = coordinator.physical_epoch();
                                    Ok(ExecutedEffectResult::Json(serde_json::json!({
                                        "state": "deleted",
                                        "proofKind": "exact",
                                        "sandboxId": sandbox_id,
                                        "incarnationId": incarnation,
                                        "originPhysicalEpoch": origin,
                                        "observingPhysicalEpoch": origin,
                                        "writerObservation": stopped_writer_projection(
                                            storage_ref,
                                            scope_digest,
                                            *attachment_generation,
                                        ),
                                    })))
                                }
                                (_, Some((StopAdmission::InFlight, ..))) => {
                                    // The original owns the mutation and publishes its result
                                    // under this same request ID. Never execute a second Stop.
                                    continue;
                                }
                                // A wrong-Epoch Delete has no effect: Core proves older-Epoch
                                // absence by the qualified successor, never by a Stop here.
                                _ if command.kind == RuntimeEffectKind::DeleteSandbox
                                    && command.origin_physical_epoch.as_deref()
                                        != Some(coordinator.physical_epoch()) =>
                                {
                                    Ok(ExecutedEffectResult::Json(
                                        serde_json::json!({"failureCode": "effect_failed"}),
                                    ))
                                }
                                _ => {
                                    let res = execute_effect_command(coordinator, &mut command);
                                    if matches!(
                                        stop_admission,
                                        Some((StopAdmission::First, ..))
                                    ) && let Ok(ExecutedEffectResult::Json(ref val)) = res
                                        && val.get("state").and_then(serde_json::Value::as_str)
                                            == Some("deleted")
                                    {
                                        // G5: persist replay proof BEFORE publishing result.
                                        receipt_store::stop_outcome_digest(val)
                                            .and_then(|digest| receipt_store.settle_stop(&command.request_id, &digest))
                                            .map_err(|_| {
                                                OuterSessionFailure::terminal(
                                                    OuterSessionStage::Execute,
                                                    OuterSessionOperation::DeleteSandbox,
                                                    None,
                                                    "sandbox Stop receipt settlement unavailable",
                                                )
                                            })?;
                                    }
                                    res
                                }
                            };
                            let Some((mut command, executed)) = stage_stop_or_check_liveness(
                                command,
                                executed,
                                pending_result,
                                || coordinator.check_member_liveness(),
                            ).map_err(|failure| failure.with_reconnect_after(Some(generation)))?
                            else {
                                continue;
                            };
                            let result = match executed {
                                Ok(ExecutedEffectResult::Create(outcome)) => {
                                    if matches!(create_admission, Some(CreateAdmission::First)) {
                                        receipt_store.settle(&command.request_id, outcome.clone())
                                            .map_err(|_| OuterSessionFailure::terminal(
                                                OuterSessionStage::Execute,
                                                OuterSessionOperation::CreateSandbox,
                                                None,
                                                "sandbox Create receipt settlement unavailable",
                                            ))?;
                                    }
                                    let mut live = outcome.live_result();
                                    if let Some(binding) = openshell_address::receipt_binding(&command.input) {
                                        live["hostBinding"] = binding;
                                    }
                                    command.input = serde_json::Value::Null;
                                    tokio::select! {
                                        result = Box::pin(nanocore_session::submit_effect_result(
                                            authority, &mut sender, &command, live,
                                        )) => result?,
                                        fault = coordinator.wait() => {
                                            return Err(attach_member_failure(
                                                OuterSessionFailure::terminal(
                                                    OuterSessionStage::Result,
                                                    OuterSessionOperation::CreateSandbox,
                                                    None,
                                                    "nanohost epoch member failed",
                                                ),
                                                fault,
                                            ));
                                        }
                                    }
                                    continue;
                                }
                                Ok(result) => result,
                                Err(_error)
                                    if is_definite_import_failure(&command, _error)
                                        || matches!(
                                            command.kind,
                                            RuntimeEffectKind::InspectStorage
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
                                            RuntimeEffectKind::InspectStorage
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
                                        | RuntimeEffectKind::BuildImage
                                        | RuntimeEffectKind::InspectImage => {
                                            unreachable!("image operations migrated to object exchange")
                                        }
                                        RuntimeEffectKind::InspectStorage => {
                                            unreachable!("definite inspection failure handled above")
                                        }
                                        RuntimeEffectKind::PurgeStorage => {
                                            OuterSessionOperation::PurgeStorage
                                        }
                                        RuntimeEffectKind::CollectWorkspace => {
                                            OuterSessionOperation::CollectWorkspace
                                        }
                                    };
                                    let scoped_create =
                                        command.kind == RuntimeEffectKind::CreateSandbox
                                            && command.input["incarnationId"].as_str()
                                                .is_some_and(|id| {
                                                    coordinator.has_create_sibling(id)
                                                });
                                    if scoped_create || matches!(command.kind,
                                        RuntimeEffectKind::OpenBridge
                                            | RuntimeEffectKind::CloseBridge
                                            | RuntimeEffectKind::ImportReference
                                            | RuntimeEffectKind::ExportFile
                                    ) {
                                        return Err(OuterSessionFailure::reconnect(
                                            OuterSessionStage::Execute, operation, None,
                                            error, Some(generation),
                                        ));
                                    }
                                    return Err(OuterSessionFailure::terminal(
                                        OuterSessionStage::Execute,
                                        operation,
                                        None,
                                        error,
                                    )
                                    .with_reconnect_after(Some(generation)));
                                }
                            };
                            if command.kind == RuntimeEffectKind::CollectWorkspace {
                                command.input = serde_json::json!({});
                            }
                            *pending_result = Some((command, result));
                        }
                    }
                }
            },
            ).await
            }),
        )
        .await;
        match session_result {
            Ok(generation) => {
                let dc_ms = kernel_origin.elapsed().as_millis() as u64;
                let _ = kernel.decide(KernelEvent::SessionDisconnected, dc_ms);
                reconnect_after = Some(generation);
            }
            Err(failure) => match failure.disposition() {
                OuterSessionDisposition::Reconnect => {
                    let dc_ms = kernel_origin.elapsed().as_millis() as u64;
                    let _ = kernel.decide(KernelEvent::SessionDisconnected, dc_ms);
                    let _ = drain_object_events(
                        &mut kernel,
                        &mut object_runtime,
                        kernel_origin,
                        None,
                        None,
                    );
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

fn note_readiness_commit_boundary() {
    #[cfg(test)]
    tests::run_readiness_commit_hook();
}

/// Starts the real session loop with isolated receipt files for the local transport fixtures.
#[cfg(test)]
async fn run_sessions_fixture(
    inputs: NanoHostSessionInputs,
    coordinator: EpochCoordinator,
    fence_started: Option<SystemTime>,
    deadline: tokio::time::Instant,
) -> Result<(), NanoHostRunFailure> {
    let root = inputs.rebuild_marker.parent().expect("fixture marker root");
    let receipts = ReceiptStore::open(
        &root.join("nanohost-receipts"),
        &root.join("unused-receipt-volume-root"),
        &root.join("unused-receipt-rebuild-marker"),
        &inputs.selection_context,
        coordinator.physical_epoch(),
    )
    .expect("fixture receipt store");
    run_sessions(inputs, coordinator, receipts, fence_started, deadline).await
}

#[cfg(test)]
mod app_replacement_tests;
#[cfg(test)]
mod create_receipt_witness_tests;
#[cfg(test)]
mod credential_carrier_acceptance_tests;
#[cfg(test)]
mod openshell_provider_tests;
#[cfg(test)]
mod openshell_upgrade_tests;
#[cfg(test)]
mod session_test_peer;
#[cfg(all(test, target_os = "linux"))]
mod slow_pull_tests;

#[cfg(test)]
mod startup_tls_tests;

#[cfg(test)]
mod epoch_rebuild_tests;

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;

    pub(super) static OUTER_SESSION_RECONNECT_DELAYS: AtomicU64 = AtomicU64::new(0);
    static READINESS_COMMIT_HOOK: Mutex<Option<Box<dyn FnOnce() + Send>>> = Mutex::new(None);

    pub(super) fn note_outer_session_reconnect_delay() {
        OUTER_SESSION_RECONNECT_DELAYS.fetch_add(1, Ordering::Relaxed);
    }

    pub(super) fn run_readiness_commit_hook() {
        let hook = READINESS_COMMIT_HOOK
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        if let Some(hook) = hook {
            hook();
        }
    }

    fn install_readiness_commit_hook(hook: impl FnOnce() + Send + 'static) {
        *READINESS_COMMIT_HOOK
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(Box::new(hook));
    }

    fn clear_readiness_commit_hook() {
        READINESS_COMMIT_HOOK
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
    }

    use super::{
        CREDENTIAL_HELD_EXIT_STATUS, NanoHostRunFailure, image_store_cli_error_message,
        parse_nanohost_session_inputs, parse_sandbox_environment, parse_storage_attachment,
        render_sandbox_policy, storage_targets_allowed,
    };
    use crate::epoch_coordinator::{RuntimeBackend, configured_backend};
    use crate::nanocore_session::{OuterSessionFailure, OuterSessionOperation, OuterSessionStage};

    #[tokio::test]
    async fn stop_result_submission_finishes_when_the_epoch_fault_is_ready_first() {
        let mut submitted = false;
        let failure = super::submit_stop_before_fault(
            async {
                // The reply is accepted locally but its send has not completed.
                tokio::task::yield_now().await;
                submitted = true;
                Ok(())
            },
            std::future::ready(crate::epoch_coordinator::EpochFault::DeleteOutcomeUncertain),
        )
        .await
        .expect_err("the fault remains terminal after the reply is submitted");
        assert!(submitted);
        assert!(
            failure
                .to_string()
                .contains("stage=result operation=sandbox.delete")
        );
    }

    #[tokio::test]
    async fn stop_checkpoint_stages_scoped_reply_before_handling_member_fault() {
        use crate::epoch_coordinator::{EpochFault, RuntimeEffectKind};
        use std::cell::Cell;

        let epoch = "hepoch_019af584-8888-7abc-8abc-aabbccddeeff";
        let request_id = "ab".repeat(32);
        let proof = serde_json::json!({
            "state": "deleted",
            "proofKind": "exact",
            "sandboxId": "sbxi_019af584-1234-7abc-8abc-aabbccddeeff",
            "incarnationId": "sbxi_019af584-1234-7abc-8abc-aabbccddeeff",
            "originPhysicalEpoch": epoch,
            "observingPhysicalEpoch": epoch,
        });
        let command = || super::PolledEffectCommand {
            kind: RuntimeEffectKind::DeleteSandbox,
            request_id: request_id.clone(),
            origin_physical_epoch: Some(epoch.into()),
            input: serde_json::Value::Null,
            file_data: None,
            admission_failure: None,
            trace_context: opentelemetry::Context::new(),
        };
        // Execution has returned its proof. The member fault is ready but no reply is stored yet.
        let fault = Cell::new(Some(EpochFault::MemberExited(None)));
        let mut pending = None;
        let continuing = super::stage_stop_or_check_liveness(
            command(),
            Ok(super::ExecutedEffectResult::Json(proof.clone())),
            &mut pending,
            || Err(fault.take().expect("pending member fault")),
        )
        .expect("stage the existing reply without taking the fault");
        assert!(continuing.is_none());
        let (queued_command, super::ExecutedEffectResult::Json(queued_proof)) = pending
            .take()
            .expect("completed Stop staged in result slot")
        else {
            panic!("staged Stop must have a wire result");
        };
        let mut submitted = None;
        let failure = super::submit_stop_before_fault(
            async {
                tokio::task::yield_now().await;
                submitted = Some((queued_command.request_id, queued_proof));
                Ok(())
            },
            std::future::ready(fault.take().expect("fault was not consumed at staging")),
        )
        .await
        .expect_err("member fault remains terminal after submission");
        assert_eq!(submitted, Some((request_id.clone(), proof)));
        assert!(
            failure
                .to_string()
                .contains("stage=result operation=sandbox.delete")
        );

        // Without a reply, the same checkpoint still reports the member fault.
        fault.set(Some(EpochFault::MemberExited(None)));
        let Err(failure) = super::stage_stop_or_check_liveness(
            command(),
            Err("no Stop result"),
            &mut pending,
            || Err(fault.take().expect("pending member fault")),
        ) else {
            panic!("a Stop without a reply must propagate the member fault");
        };
        assert!(
            failure
                .to_string()
                .contains("stage=execute operation=sandbox.delete")
        );
        assert!(pending.is_none());
        assert!(fault.take().is_none());

        for unproved in [
            serde_json::json!({"state": "stop-pending"}),
            serde_json::json!({"failureCode": "effect_failed"}),
        ] {
            let Err(failure) = super::stage_stop_or_check_liveness(
                command(),
                Ok(super::ExecutedEffectResult::Json(unproved)),
                &mut pending,
                || Err(EpochFault::DeleteOutcomeUncertain),
            ) else {
                panic!("An unproved Stop must propagate the Epoch fault before staging");
            };
            assert!(failure.to_string().contains("operation=sandbox.delete"));
            assert!(pending.is_none());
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
            origin_physical_epoch: None,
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

    /// Returns the exact non-secret execution-host environment projection.
    fn valid_nanohost_environment() -> BTreeMap<String, String> {
        [
            ("OPENKIT_NANOHOST_IDENTITY_ID", "integration_nanohost_main"),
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
    /// Recreates the first-party request id after replacing fixture storage facts.
    fn stamp_fixture_create(command: &mut serde_json::Value) -> String {
        command.as_object_mut().unwrap().remove("requestId");
        let request_id = crate::receipt_store::create_request_id(command).unwrap();
        command["requestId"] = serde_json::json!(request_id);
        request_id
    }

    #[test]
    fn create_failure_keeps_session_only_after_proved_cleanup() {
        crate::openshell_client::tests::on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    use crate::epoch_coordinator::{EpochCoordinator, EpochFault};
                    use crate::openshell_client::tests::create_gateway_fixture_for;

                    const INCARNATION: &str = "sbxi_00000000-0000-7000-8000-000000000001";
                    const SANDBOX: &str = INCARNATION;
                    const LOCATOR: &str = "nh-asjzlhxwhcrey2dr";
                    const EPOCH: &str = "hepoch_019af584-0000-7abc-8123-456789abcdef";
                    use std::task::Poll;
                    use tokio::net::TcpListener;

                    for case in [
                        "error-phase",
                        "invalid-argument",
                        "invalid-argument-delete-not-found",
                        "failed-precondition",
                        "resource-exhausted",
                        "delete-unproved",
                        "absence-error",
                        "delete-not-found-unproved",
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
                    ] {
                        let clean = matches!(
                            case,
                            "invalid-argument"
                                | "invalid-argument-delete-not-found"
                                | "failed-precondition"
                                | "resource-exhausted"
                        );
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
                        let (client, gateway) =
                            create_gateway_fixture_for(case, LOCATOR, Some((INCARNATION, EPOCH))).await;
                        let (mut coordinator, worktree) =
                            EpochCoordinator::collection_fixture_for(&root, LOCATOR);
                        let docker_reads = coordinator.fixture_empty_stop_daemon(&root);
                        let layout = crate::persistent_volume::tests::stored_layout();
                        let storage = coordinator.inspect_storage("storage-one", 1);
                        coordinator.fixture_storage_layout = Some(layout.clone());
                        coordinator.fixture_gateway(client);
                        coordinator.fixture_image_probe("/usr/bin/true".into());
                        coordinator.fixture_invalidation_reports(&root);
                        let members = coordinator.fixture_invalidation_requester();
                        std::fs::write(worktree.join("retained"), b"retained Worker bytes").unwrap();
                        let (continued_tx, continued_rx) = tokio::sync::oneshot::channel();
                        let observed_key = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
                        let peer_key = observed_key.clone();
                        let mut peer = tokio::spawn(async move {
                            let (socket, _) = listener.accept().await.unwrap();
                            let mut connection = h2::server::handshake(socket).await.unwrap();
                            let mut command_issued = false;
                            let mut create_key = String::new();
                            let mut result_seen = false;
                            let mut followup_create_poll = false;
                            let mut continued = Some(continued_tx);
                            'requests: while let Some(request) = connection.accept().await {
                                let (request, mut respond) = request.expect("Core peer accept");
                                let path = request.uri().path().to_string();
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
                                        "identityId": "integration_nanohost_main", "mayCarryWork": true, "role": "authoritative"}),
                                    )
                                } else if is_create_result {
                                    let result: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                        assert_eq!(result["requestId"], create_key);
                        assert_eq!(result["failureCode"], "effect_failed");
                        assert!(result["outcomeDigest"].as_str().unwrap().starts_with("sha256:"));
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
                                    assert_eq!(command["sandboxId"], SANDBOX);
                                    assert_eq!(command["incarnationId"], INCARNATION);
                                    command["storage"] = serde_json::json!({"storageRef": "storage-one",
                                        "scopeDigest": storage["scopeDigest"], "attachmentGeneration": 1,
                                        "layoutDigest": layout.layout_digest(),
                                        "targets": [{"target": "/workspace", "volumeRef": "storage-one-volume"}]});
                                    create_key = stamp_fixture_create(&mut command);
                                    *peer_key.lock().unwrap() = create_key.clone();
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
                                    .header("x-openkit-origin-physical-epoch", EPOCH)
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
                        let host = super::run_sessions_fixture(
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
                                    panic!("proved-clean create ended Host for {case}: {failure}");
                                },
                                continued = tokio::time::timeout(Duration::from_secs(5), continued_rx) => continued.expect("continued poll").unwrap(),
                            }
                            assert!(!root.join("fence-started").exists());
                            // This is the real retained store after detach, not the create return value.
                            let store = crate::persistent_volume::tests::test_store(&root.join("volumes"));
                            let inspection = store.inspect("storage-one", 1);
                            assert_eq!(inspection["state"], "available");
                            assert_eq!(inspection["attachment"], serde_json::Value::Null);
                            members.send(Some(EpochFault::MemberExited(None))).unwrap();
                        }
                        let outcome = tokio::time::timeout(Duration::from_secs(5), &mut host)
                            .await
                            .unwrap()
                            .unwrap_err();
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
                            "error-phase" | "delete-unproved" | "absence-error" | "delete-not-found-unproved"
                        ) {
                            let store = crate::persistent_volume::tests::test_store(&root.join("volumes"));
                            assert_eq!(store.inspect("storage-one", 1)["state"], "attached");
                        }
                        let calls = gateway.calls.lock().unwrap();
                        assert_eq!(
                            calls
                                .iter()
                                .filter(|(method, _)| method == "CreateSandbox")
                                .count(),
                            1
                        );
                        let methods: Vec<_> = calls.iter().map(|(method, _)| method.as_str()).collect();
                        assert!(
                            !methods.contains(&"DeleteSandbox"),
                            "{case}: Create recovery must use the exact Stop owner"
                        );
                        if clean {
                            assert_eq!(methods, ["CreateSandbox", "ListSandboxes"], "{case}");
                            assert!(docker_reads.load(std::sync::atomic::Ordering::Relaxed) >= 2);
                        }
                        drop(calls);
                        std::fs::remove_dir_all(&root).unwrap();
                    }
                });
        });
    }

    /// A clean seed refusal settles once and continues; cleanup uncertainty still fences the Host.
    #[tokio::test]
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
            coordinator.fixture_storage_failure = Some(storage_error);
            coordinator.fixture_invalidation_reports(&root);
            let members = coordinator.fixture_invalidation_requester();
            let (continued_tx, continued_rx) = tokio::sync::oneshot::channel();
            let mut peer = tokio::spawn(async move {
                let (socket, _) = listener.accept().await.unwrap();
                let mut connection = h2::server::handshake(socket).await.unwrap();
                let mut command_issued = false;
                let mut create_key = String::new();
                let mut result_seen = false;
                let mut followup_create_poll = false;
                let mut continued = Some(continued_tx);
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
                    let payload = if path.ends_with("/session/admit") {
                        Some(serde_json::json!({
                            "connectionGeneration": 1, "deploymentId": "deployment-main",
                            "identityId": "integration_nanohost_main", "mayCarryWork": true, "role": "authoritative"
                        }))
                    } else if path.ends_with("/sandbox.create/result") {
                        assert!(clean, "uncertain cleanup cannot publish a definite result");
                        assert!(!result_seen, "exactly one failed-create result");
                        let result: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                        assert_eq!(result["requestId"], create_key);
                        assert_eq!(result["failureCode"], "effect_failed");
                        assert!(
                            result["outcomeDigest"]
                                .as_str()
                                .unwrap()
                                .starts_with("sha256:")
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
                        create_key = stamp_fixture_create(&mut command);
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
                            "x-openkit-origin-physical-epoch",
                            "hepoch_019af584-0000-7abc-8123-456789abcdef",
                        )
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
            let host = super::run_sessions_fixture(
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
        use crate::credential_slots::SlotPairPaths;
        use crate::nanocore_session::{TlsTrustMaterial, prepare_verified_session_transport};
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
        let inputs = super::NanoHostSessionInputs {
            rebuild_marker: root.0.join("fence-started"),
            transport: prepare_verified_session_transport(&url, &TlsTrustMaterial::Platform)
                .unwrap(),
            rendezvous_url: url,
            slot_paths: SlotPairPaths {
                slot_a_secret: root.0.join("absent-a"),
                slot_a_companion: root.0.join("absent-a-metadata"),
                slot_b_secret: root.0.join("absent-b"),
                slot_b_companion: root.0.join("absent-b-metadata"),
            },
            selection_context: super::CredentialSelectionContext {
                identity_id: "fixture-host".into(),
                deployment_id: "fixture-deployment".into(),
            },
        };
        let (mut coordinator, _) =
            crate::epoch_coordinator::EpochCoordinator::collection_fixture(&root.0);
        coordinator.fixture_invalidation_reports(&root.0);
        tokio::time::pause();
        let started = tokio::time::Instant::now();
        let failure = super::run_sessions_fixture(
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
        assert!(root.0.join("fence-started").is_file());
        assert!(
            matches!(failure, super::NanoHostRunFailure::OuterSession(ref failure)
            if failure.reason() == "outer-session startup hard bound exceeded")
        );
    }

    /// Drives production admission, reconnect, readiness, and member supervision over loopback.
    #[tokio::test]
    async fn post_admission_core_outage_over_300s_preserves_nanohost_epoch() {
        use crate::credential_slots::{
            CredentialSlot, SlotPairPaths, SlotWriteMaterial, write_credential_slot,
        };
        use crate::epoch_coordinator::{EpochCoordinator, EpochFault};
        use crate::nanocore_session::{
            OuterSessionDisposition, TlsTrustMaterial, prepare_verified_session_transport,
        };
        use tokio::net::{TcpListener, TcpStream};

        // Only synthetic fixture files and loopback sockets are used; no deployed backend starts.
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
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        let physical_epoch = coordinator.physical_epoch().to_string();
        coordinator.fixture_invalidation_reports(&root.0);
        let members = coordinator.fixture_invalidation_requester();
        let (observations, mut observed) = tokio::sync::mpsc::unbounded_channel();

        /// Acts as Core authority: each physical connection gets one admission and readiness.
        async fn core_peer(
            socket: TcpStream,
            generation: u64,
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
                        "identityId": "integration_nanohost_main", "mayCarryWork": true, "role": "authoritative"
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
                        let receipt_store = body["receiptStoreId"].as_str().unwrap();
                        let physical_epoch = body["physicalEpoch"].as_str().unwrap();
                        let host_sequence = body["hostSequence"].as_u64().unwrap();
                        assert!(crate::receipt_store::hex_id(receipt_store));
                        assert!(host_sequence > 0);
                        assert_eq!(
                            body,
                            serde_json::json!({
                                "physicalEpoch": physical_epoch,
                                "receiptStoreId": receipt_store,
                                "freshEmpty": true,
                                "predecessorFenced": true,
                                "ready": true,
                                "deleteRepeat": true,
                                "hostSequence": host_sequence,
                                "liveSandboxes": [],
                                "liveMounts": [],
                            })
                        );
                        epoch = Some(physical_epoch.to_string());
                    } else if !path.ends_with("/receipts/poll") {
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

        let host = super::run_sessions_fixture(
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
        let peer = tokio::spawn(core_peer(socket, 1, observations.clone()));
        let first = tokio::select! {
            result = &mut host => panic!("Host ended before readiness: {}", result.unwrap_err()),
            observation = tokio::time::timeout(Duration::from_secs(5), observed.recv()) => observation.unwrap().unwrap(),
        };
        assert_eq!(first, (1, physical_epoch.clone()));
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
        let peer = tokio::spawn(core_peer(socket, 2, observations));
        let successor = tokio::select! {
            result = &mut host => panic!("Host ended before successor readiness: {}", result.unwrap_err()),
            observation = tokio::time::timeout(Duration::from_secs(5), observed.recv()) => observation.unwrap().unwrap(),
        };
        assert_eq!(successor, (2, physical_epoch));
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
        peer.abort();
        assert!(peer.await.unwrap_err().is_cancelled());
    }

    #[tokio::test]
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
        coordinator.fixture_invalidation_reports(&root.0);
        let marker = root.0.join("fence-started");

        async fn core_peer(socket: TcpStream) {
            let mut connection = h2::server::handshake(socket).await.unwrap();
            let mut admitted = false;
            let mut ready = false;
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
                    assert!(!admitted);
                    admitted = true;
                    assert_eq!(bytes, b"{}");
                    let payload = serde_json::json!({
                        "connectionGeneration": 1, "deploymentId": "deployment-main",
                        "identityId": "integration_nanohost_main", "mayCarryWork": true, "role": "authoritative"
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
                            http::Response::builder()
                                .status(if path.ends_with("/receipts/poll") {
                                    204
                                } else {
                                    400
                                })
                                .body(())
                                .unwrap(),
                            true,
                        )
                        .unwrap();
                }
            }
        }

        let host = super::run_sessions_fixture(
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
            "backendSessionId": "sbxi_019af584-1234-7abc-8abc-aabbccddeeff",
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
            let mut body = request.into_body();
            let mut bytes = Vec::new();
            while let Some(chunk) = body.data().await {
                let chunk = chunk.unwrap();
                body.flow_control().release_capacity(chunk.len()).unwrap();
                bytes.extend_from_slice(&chunk);
            }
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
                    "identityId": "integration_nanohost_main",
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
    #[tokio::test]
    async fn run_sessions_defers_image_result_on_503_while_worker_stream_moves_then_polls() {
        let root = b3_root("deferral-loop");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let inputs = loopback_session_inputs(&root.0, &format!("http://{address}"));
        let (mut coordinator, _) =
            crate::epoch_coordinator::EpochCoordinator::collection_fixture(&root.0);
        coordinator.fixture_invalidation_reports(&root.0);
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
        let host = super::run_sessions_fixture(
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
    #[tokio::test]
    async fn run_sessions_resends_retained_image_result_before_first_poll_on_each_successor() {
        let root = b3_root("operator-exit");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let inputs = loopback_session_inputs(&root.0, &format!("http://{address}"));
        let (mut coordinator, _) =
            crate::epoch_coordinator::EpochCoordinator::collection_fixture(&root.0);
        coordinator.fixture_invalidation_reports(&root.0);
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
        let host = super::run_sessions_fixture(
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

    #[tokio::test]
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
        let (coordinator, _) =
            crate::epoch_coordinator::EpochCoordinator::collection_fixture(&root.0);
        let host = super::run_sessions_fixture(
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
        let (flushed_tx, mut flushed_rx) = tokio::sync::oneshot::channel();
        let peer = tokio::spawn(async move {
            let mut connection = h2::server::handshake(socket).await.unwrap();
            let (request, mut respond) = connection.accept().await.unwrap().unwrap();
            let mut body = request.into_body();
            while let Some(chunk) = body.data().await {
                let chunk = chunk.unwrap();
                body.flow_control().release_capacity(chunk.len()).unwrap();
            }
            respond
                .send_response(
                    http::Response::builder().status(503).body(()).unwrap(),
                    true,
                )
                .unwrap();
            let next = connection.accept();
            tokio::pin!(next);
            std::future::poll_fn(|context| {
                let _ = std::future::Future::poll(next.as_mut(), context);
                std::task::Poll::Ready(())
            })
            .await;
            let _ = flushed_tx.send(());
            let _ = next.await;
        });
        tokio::time::pause();
        let mut flushed = false;
        for _ in 0..2000 {
            tokio::select! {
                biased;
                result = &mut host => panic!("Host ended on admission rejection: {}", result.unwrap_err()),
                accepted = listener.accept() => panic!("reconnected before the delay: {accepted:?}"),
                result = &mut flushed_rx => {
                    result.expect("admission response flushed");
                    flushed = true;
                    break;
                }
                () = tokio::task::yield_now() => {}
            }
        }
        assert!(flushed, "the admission rejection must reach the host");
        let armed_at = OUTER_SESSION_RECONNECT_DELAYS.load(std::sync::atomic::Ordering::Relaxed);
        let mut armed = false;
        for _ in 0..2000 {
            tokio::select! {
                biased;
                result = &mut host => panic!("Host ended on admission rejection: {}", result.unwrap_err()),
                accepted = listener.accept() => panic!("reconnected before the delay: {accepted:?}"),
                () = tokio::time::advance(Duration::ZERO) => {}
            }
            if OUTER_SESSION_RECONNECT_DELAYS.load(std::sync::atomic::Ordering::Relaxed) > armed_at
            {
                armed = true;
                break;
            }
        }
        assert!(armed, "admission rejection must arm the reconnect delay");
        tokio::time::advance(Duration::from_millis(249)).await;
        for _ in 0..50 {
            tokio::select! {
                biased;
                result = &mut host => panic!("Host ended during the reconnect delay: {}", result.unwrap_err()),
                accepted = listener.accept() => panic!("reconnected 1ms early: {accepted:?}"),
                () = tokio::task::yield_now() => {}
            }
        }
        tokio::time::advance(Duration::from_millis(2)).await;
        let mut reconnected = false;
        for _ in 0..200 {
            tokio::select! {
                biased;
                result = &mut host => panic!("Host ended at the reconnect delay: {}", result.unwrap_err()),
                accepted = listener.accept() => {
                    accepted.expect("the delayed reconnect reaches the listener");
                    reconnected = true;
                    break;
                }
                () = tokio::task::yield_now() => {}
            }
        }
        assert!(reconnected, "reconnect must follow the 250ms delay");
        peer.abort();
    }

    #[tokio::test]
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
        coordinator.fixture_invalidation_reports(&root.0);
        let members = coordinator.fixture_invalidation_requester();
        let host = super::run_sessions_fixture(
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

    #[tokio::test]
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
        coordinator.fixture_invalidation_reports(&root.0);
        let host = super::run_sessions_fixture(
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
            let mut body = request.into_body();
            while let Some(chunk) = body.data().await {
                let chunk = chunk.unwrap();
                body.flow_control().release_capacity(chunk.len()).unwrap();
            }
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
            binding_end < barrier && barrier < recovery,
            "start barrier is outside validation-to-recovery"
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
        assert!(session_call.contains("poll_effect_command("));
        assert!(session_call.contains("route_projection"));
        let effect_owner = production
            .split_once("RuntimeEffectKind::ExportFile =>")
            .expect("terminal export")
            .1
            .split_once("RuntimeEffectKind::ImportReference =>")
            .expect("end of terminal export")
            .0;
        let barrier = effect_owner.find("let terminal_barrier_proved").unwrap();
        let final_status = effect_owner.find("let final_status").unwrap();
        let export = effect_owner
            .find("export_file(&request, terminal_barrier_proved, final_status)")
            .expect("both proofs reach the export owner");
        assert!(barrier < export && final_status < export);
        assert!(!production.contains("process_group_absent"));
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
        let accepted = run.find("if let Some(mut command) = command").unwrap();
        let completion = run.find("let result = match executed").unwrap();
        assert!(poll < accepted && accepted < completion);
        assert!(
            run.contains("empty_effect_polls == nanocore_session::EFFECT_OPERATION_COUNT")
                && run.contains("tokio::time::sleep(EFFECT_POLL_IDLE_DELAY).await"),
            "one fully empty fair poll cycle must yield before polling again"
        );
        let definite_failure = &run[completion..];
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
            .split_once("/// Settles one definite native Sandbox deletion")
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

    #[tokio::test]
    async fn failure_between_liveness_and_marker_consumption_preserves_marker() {
        struct ClearHook;
        impl Drop for ClearHook {
            fn drop(&mut self) {
                clear_readiness_commit_hook();
            }
        }
        let _clear_hook = ClearHook;

        let root = std::env::temp_dir().join(format!(
            "nanohost-readiness-commit-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).expect("temp epoch root");
        let (mut coordinator, _) = super::EpochCoordinator::collection_fixture(&root);
        coordinator.fixture_invalidation_reports(&root);
        let members = coordinator.fixture_invalidation_requester();
        let signal = coordinator.member_failure_signal();
        let marker = root.join("fence-started");
        let started = std::time::SystemTime::now();
        crate::epoch_evidence::record_fence_started_at(&marker, started).expect("recovery marker");
        let mut fence_started = Some(started);
        let mut initial_startup_deadline =
            Some(tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT);
        let hook_members = members.clone();
        let hook_signal = signal.clone();
        install_readiness_commit_hook(move || {
            hook_members
                .send(Some(super::EpochFault::MemberExited(None)))
                .expect("monitor fence request");
            while !hook_signal.is_failed() {
                std::thread::yield_now();
            }
        });

        let committed = super::commit_acknowledged_readiness(
            &mut coordinator,
            &mut fence_started,
            &mut initial_startup_deadline,
            || crate::epoch_evidence::clear_fence_started_at(&marker),
            |started| crate::epoch_evidence::record_fence_started_at(&marker, started),
        );

        assert_eq!(
            committed.expect_err("fenced epoch").reason(),
            "nanohost epoch member failed"
        );
        assert!(signal.is_failed());
        assert!(
            marker.is_file(),
            "readiness must not consume a marker after the epoch was fenced"
        );
        assert!(fence_started.is_some());
        assert!(initial_startup_deadline.is_some());
        drop(coordinator);
        std::fs::remove_dir_all(root).expect("remove temp epoch root");
    }

    #[tokio::test]
    async fn stalled_marker_removal_does_not_block_monitor_fence() {
        let root = std::env::temp_dir().join(format!(
            "nanohost-blocked-marker-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).expect("temp epoch root");
        let (mut coordinator, _) = super::EpochCoordinator::collection_fixture(&root);
        coordinator.fixture_invalidation_reports(&root);
        let members = coordinator.fixture_invalidation_requester();
        let signal = coordinator.member_failure_signal();
        let marker = root.join("fence-started");
        let started = std::time::SystemTime::now();
        crate::epoch_evidence::record_fence_started_at(&marker, started).expect("recovery marker");
        let mut fence_started = Some(started);
        let mut initial_startup_deadline =
            Some(tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT);
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let observer = std::thread::spawn(move || {
            entered_rx.recv().expect("marker removal entered");
            members
                .send(Some(super::EpochFault::MemberExited(None)))
                .expect("monitor fence request");
            while !signal.is_failed() {
                std::thread::yield_now();
            }
            release_tx.send(()).expect("release marker removal");
        });
        let committed = super::commit_acknowledged_readiness(
            &mut coordinator,
            &mut fence_started,
            &mut initial_startup_deadline,
            || {
                entered_tx.send(()).expect("observe marker removal");
                release_rx.recv().expect("marker removal released");
                crate::epoch_evidence::clear_fence_started_at(&marker)
            },
            |started| crate::epoch_evidence::record_fence_started_at(&marker, started),
        );
        observer.join().expect("observer");
        assert_eq!(
            committed
                .expect_err("fenced during marker removal")
                .reason(),
            "nanohost epoch member failed"
        );
        assert!(
            marker.is_file(),
            "a removal that loses to fencing must restore the marker"
        );
        assert!(fence_started.is_some());
        assert!(initial_startup_deadline.is_some());
        drop(coordinator);
        std::fs::remove_dir_all(root).expect("remove temp epoch root");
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
