//! Sandbox Start and Stop workers plus the non-blocking owner-loop control bridge (L4a / D1–D8, O1–O3).
//!
//! Workers own zero authoritative Host state, hold zero shared Host mutexes, and never spawn
//! unmanaged tasks or threads. Every external mutation runs under `GuardedMutation` with
//! `&ExecCtx` and `SharedReceiptStore`, every blocking step runs via `AttemptHandle::run_blocking`,
//! standing services are adopted before `Running`, and all authority publications pass through
//! `OwnerControlBridge` to `HostControl::publish` / `HostControl::step` on the owner loop.

// Owner of sandbox worker attempt deadline clocks.
#![allow(clippy::disallowed_methods)]

use std::collections::HashMap;
use std::future::Future;
use std::os::fd::OwnedFd;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use openshell_sdk::raw::proto::SandboxPolicy;
use openshell_sdk::{SandboxRef, SandboxSpec};
use opentelemetry::trace::SpanContext;
use opentelemetry::{Context as OtelContext, KeyValue};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

#[cfg(test)]
use crate::contract::HostObjectAbsenceProof;
use crate::contract::{
    BoundAddress, IncarnationRow, ProviderScope, StaticProviderBinding, StorageAttachmentRequest,
    StorageTargetBinding,
};
use crate::contract::{FailureResidue, HostSandboxObjectSpec};
use crate::durable_store::PersistentVolumeStore;
use crate::epoch_runtime::{
    CredentialCarrier, DockerIngressHandle, IncarnationCreate, IncarnationCreateFailure,
    NanoHostOpenShellClient, OuterRouteProjection, SourceProjection, StandingResourceVault,
    StopContainers, StorageMount,
};
#[cfg(test)]
use crate::exec_core::create_request_id;
use crate::exec_core::{
    AttemptGrant, AttemptKey, AttemptLoans, AttemptProof, AttemptResidue, AttemptReturns,
    ControlAction, ControlEvent, HostControl, PublicationDecision, PublicationProposal,
    PublicationRefusal, RetainedCleanupFacts, SandboxFacts,
};
use crate::exec_core::{AttemptHandle, AttemptWorkResult, BlockingError};
use crate::exec_core::{CreateOutcome, SharedReceiptStore, StorageEvidence};
use crate::exec_core::{
    DispositionKind, GuardedMutation, IssueResult, ReadbackEvidence, SettledReceiptEvidence,
    ValidateDecision,
};
use crate::exec_core::{ExactStopProof, ExecutorOutcome};
use crate::exec_core::{ExecAbortReason, ExecCtx};
#[cfg(test)]
use crate::exec_core::{GuardedReceiptSettlement, ReceiptKey, SandboxStorageTuple};
use crate::exec_core::{StandingCustodyHandle, WriterAbsenceProof};
use crate::observe::Observation;

/// Non-blocking messages sent from off-loop workers to the sole `HostControl` owner loop (U4).
///
/// Only gated publication and non-terminal progress cross this channel.
/// Zero mid-attempt setters, zero re-queries by ID, zero one-shot hand-overs, zero Epoch forwarding.
#[allow(dead_code, clippy::large_enum_variant)]
pub enum ControlPublicationMsg {
    Publish {
        key: AttemptKey,
        proposal: PublicationProposal,
        reply: oneshot::Sender<PublicationDecision>,
    },
    AttachStandingBootstrap {
        key: AttemptKey,
        sandbox_id: String,
        monitor: StandingCustodyHandle,
        reply: oneshot::Sender<PublicationDecision>,
    },
    AttemptProgress {
        key: AttemptKey,
        step: Option<String>,
        progress: Option<Value>,
        facts: Option<Value>,
    },
    /// R2-5: off-loop release cleanup completion or failure for `(object_id, token)`.
    ReleaseCleanupCompleted {
        object_id: String,
        token: u64,
        outcome: Result<(), String>,
    },
}

/// Pure, synchronous owner-loop handler for `ControlPublicationMsg` (zero async, zero I/O, zero locks).
#[allow(dead_code)]
pub fn handle_owner_control_msg(
    control: &mut HostControl,
    msg: ControlPublicationMsg,
    now: Instant,
) -> Vec<ControlAction> {
    match msg {
        ControlPublicationMsg::Publish {
            key,
            proposal,
            reply,
        } => {
            let decision = control.publish(key, proposal, now);
            let _ = reply.send(decision);
            control.drain_off_loop_cleanup()
        }
        ControlPublicationMsg::AttachStandingBootstrap {
            key,
            sandbox_id,
            monitor,
            reply,
        } => {
            let decision = control.attach_standing_bootstrap(&key, &sandbox_id, monitor, now);
            let _ = reply.send(decision);
            control.drain_off_loop_cleanup()
        }
        ControlPublicationMsg::AttemptProgress {
            key,
            step,
            progress,
            facts,
        } => control.step(
            ControlEvent::AttemptProgress {
                key,
                step,
                progress,
                facts,
            },
            now,
        ),
        ControlPublicationMsg::ReleaseCleanupCompleted {
            object_id,
            token,
            outcome,
        } => control.step(
            ControlEvent::ReleaseCleanupCompleted {
                object_id,
                token,
                outcome,
            },
            now,
        ),
    }
}

/// Cloneable worker-side channel into `HostControl` on the owner loop (U4).
#[derive(Clone)]
#[allow(dead_code)]
pub struct OwnerControlBridge {
    tx: mpsc::UnboundedSender<ControlPublicationMsg>,
}

#[allow(dead_code)]
impl OwnerControlBridge {
    /// Creates a new `(bridge, owner_rx)` pair (lock-free; zero shared secret registry).
    pub fn channel() -> (Self, mpsc::UnboundedReceiver<ControlPublicationMsg>) {
        let (tx, rx) = mpsc::unbounded_channel();
        (Self { tx }, rx)
    }

    /// Submits a D7 publication proposal to `HostControl::publish` bounded by `&ExecCtx`.
    pub async fn publish(
        &self,
        key: AttemptKey,
        proposal: PublicationProposal,
        ctx: &ExecCtx,
    ) -> PublicationDecision {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self
            .tx
            .send(ControlPublicationMsg::Publish {
                key,
                proposal,
                reply: reply_tx,
            })
            .is_err()
        {
            return PublicationDecision::Revoked(PublicationRefusal::EpochInvalidated);
        }
        match ctx.run_cancellable(reply_rx).await {
            Ok(Ok(decision)) => decision,
            Ok(Err(_)) => PublicationDecision::Revoked(PublicationRefusal::EpochInvalidated),
            Err(ExecAbortReason::EpochFailed) => {
                PublicationDecision::Revoked(PublicationRefusal::EpochInvalidated)
            }
            Err(ExecAbortReason::Cancelled) => {
                PublicationDecision::Revoked(PublicationRefusal::ObjectCancelling)
            }
            Err(ExecAbortReason::DeadlineExceeded) => {
                PublicationDecision::Revoked(PublicationRefusal::DeadlineExceeded)
            }
        }
    }

    /// Submits matching `LatePhysicalEvidence` even after cancel/deadline/Epoch invalidation (Delta 1 D7).
    pub async fn publish_late_evidence(
        &self,
        key: AttemptKey,
        sandbox_id: String,
        native_id: Option<String>,
        cleanup_facts: Option<RetainedCleanupFacts>,
        release_proof: Option<ExactStopProof>,
    ) -> PublicationDecision {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self
            .tx
            .send(ControlPublicationMsg::Publish {
                key,
                proposal: PublicationProposal::LatePhysicalEvidence {
                    sandbox_id,
                    native_id,
                    cleanup_facts,
                    release_proof,
                },
                reply: reply_tx,
            })
            .is_err()
        {
            return PublicationDecision::Revoked(PublicationRefusal::EpochInvalidated);
        }
        reply_rx.await.unwrap_or(PublicationDecision::Revoked(
            PublicationRefusal::EpochInvalidated,
        ))
    }

    /// Attaches a standing `WorkerBootstrapMonitor` under the D7 publication gate (D3, D7).
    pub async fn attach_standing_bootstrap(
        &self,
        key: AttemptKey,
        sandbox_id: String,
        monitor: StandingCustodyHandle,
        ctx: &ExecCtx,
    ) -> PublicationDecision {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self
            .tx
            .send(ControlPublicationMsg::AttachStandingBootstrap {
                key,
                sandbox_id,
                monitor,
                reply: reply_tx,
            })
            .is_err()
        {
            return PublicationDecision::Revoked(PublicationRefusal::EpochInvalidated);
        }
        match ctx.run_cancellable(reply_rx).await {
            Ok(Ok(decision)) => decision,
            _ => PublicationDecision::Revoked(PublicationRefusal::EpochInvalidated),
        }
    }

    /// Reports non-terminal progress facts for an active attempt to `HostControl`.
    pub(super) fn report_progress(
        &self,
        key: AttemptKey,
        step: Option<String>,
        progress: Option<Value>,
        facts: Option<Value>,
    ) {
        let _ = self.tx.send(ControlPublicationMsg::AttemptProgress {
            key,
            step,
            progress,
            facts,
        });
    }

    /// R2-5: delivers the off-loop release cleanup completion/failure event to the owner loop.
    pub fn notify_release_cleanup_completed(
        &self,
        object_id: String,
        token: u64,
        outcome: Result<(), String>,
    ) {
        let _ = self
            .tx
            .send(ControlPublicationMsg::ReleaseCleanupCompleted {
                object_id,
                token,
                outcome,
            });
    }
}

impl super::file_transfer::ProviderPublisher for OwnerControlBridge {
    fn publish<'a>(
        &'a self,
        key: AttemptKey,
        proposal: PublicationProposal,
    ) -> Pin<Box<dyn Future<Output = PublicationDecision> + Send + 'a>> {
        let tx = self.tx.clone();
        Box::pin(async move {
            let (reply_tx, reply_rx) = oneshot::channel();
            if tx
                .send(ControlPublicationMsg::Publish {
                    key,
                    proposal,
                    reply: reply_tx,
                })
                .is_err()
            {
                return PublicationDecision::Revoked(PublicationRefusal::EpochInvalidated);
            }
            reply_rx.await.unwrap_or(PublicationDecision::Revoked(
                PublicationRefusal::EpochInvalidated,
            ))
        })
    }
}

/// Immutable per-Epoch backend handles cloned into Sandbox Start workers (zero mutexes, zero `EpochCoordinator`).
#[derive(Clone)]
#[allow(dead_code)]
pub struct SandboxWorkerDeps {
    pub physical_epoch: String,
    pub client: NanoHostOpenShellClient,
    pub persistent_volumes: PersistentVolumeStore,
    pub docker_socket: PathBuf,
    pub run_root: PathBuf,
    pub mount_namespace: Option<Arc<OwnedFd>>,
    pub docker_ingress: Option<DockerIngressHandle>,
    pub source_projection: Option<SourceProjection>,
    pub route_projection: OuterRouteProjection,
    pub receipts: SharedReceiptStore,
    pub owner: OwnerControlBridge,
    pub vault: StandingResourceVault,
    pub startup_context: SpanContext,
    #[cfg(test)]
    pub fixture_stop_cgroup_root: Option<PathBuf>,
    #[cfg(test)]
    pub fixture_storage_layout: Option<crate::durable_store::ImageStorageLayout>,
    #[cfg(test)]
    pub fixture_storage_failure: Option<&'static str>,
    #[cfg(test)]
    pub has_s0_docker: bool,
}

/// Narrow per-Epoch backend handles cloned into Sandbox Stop workers ONLY (U10 Ruling 7 / H10 / R2-8).
///
/// Intentionally omits Run-only ports (`route_projection`, `mount_namespace`, Run-only storage
/// fixtures) and implements NO conversion from `SandboxWorkerDeps`.
#[derive(Clone)]
#[allow(dead_code)]
pub struct SandboxStopWorkerDeps {
    pub physical_epoch: String,
    pub client: NanoHostOpenShellClient,
    pub persistent_volumes: PersistentVolumeStore,
    pub docker_socket: PathBuf,
    pub run_root: PathBuf,
    pub docker_ingress: Option<DockerIngressHandle>,
    pub source_projection: Option<SourceProjection>,
    pub receipts: SharedReceiptStore,
    pub owner: OwnerControlBridge,
    pub vault: StandingResourceVault,
    pub startup_context: SpanContext,
    #[cfg(test)]
    pub fixture_stop_cgroup_root: Option<PathBuf>,
}

impl SandboxStopWorkerDeps {
    async fn trigger_epoch_fence(&self, fault: crate::epoch_runtime::EpochFault) {
        self.vault.trigger_epoch_fence(fault).await;
    }

    pub async fn run_stop_attempt(
        self,
        grant: AttemptGrant,
        loans: AttemptLoans,
        handle: AttemptHandle,
    ) -> AttemptWorkResult {
        run_sandbox_stop_attempt(self, grant, loans, handle).await
    }
}

impl SandboxWorkerDeps {
    /// Triggers the real `EpochMemberMonitor` fence (export-before-fence + member reap) and
    /// waits until `fence-started` has been written before returning from an Epoch-fencing worker.
    async fn trigger_epoch_fence(&self, fault: crate::epoch_runtime::EpochFault) {
        self.vault.trigger_epoch_fence(fault).await;
    }
}

impl OwnerControlBridge {
    pub fn handle_message(
        control: &mut HostControl,
        msg: ControlPublicationMsg,
        now: Instant,
    ) -> Vec<ControlAction> {
        handle_owner_control_msg(control, msg, now)
    }
}

impl SandboxWorkerDeps {
    pub fn start_effect_observation(
        operation: &'static str,
        startup_context: &SpanContext,
    ) -> Observation {
        start_effect_observation(operation, startup_context)
    }

    pub fn finish_effect_observation(observation: &mut Observation, outcome: &ExecutorOutcome) {
        finish_effect_observation(observation, outcome);
    }

    pub async fn run_start_attempt(
        self,
        grant: AttemptGrant,
        loans: AttemptLoans,
        handle: AttemptHandle<true>,
    ) -> AttemptWorkResult {
        run_sandbox_start_attempt(self, grant, loans, handle).await
    }
}

/// Starts one content-free local execution span linked to the Epoch's startup span (TRACE-R7).
pub fn start_effect_observation(
    operation: &'static str,
    startup_context: &SpanContext,
) -> Observation {
    Observation::start(
        "nanohost.effect",
        &OtelContext::new(),
        vec![KeyValue::new("openkit.operation", operation)],
        Some(startup_context),
    )
}

/// Finishes a local execution span before returning an `AttemptWorkResult` (TRACE-R7).
pub fn finish_effect_observation(observation: &mut Observation, outcome: &ExecutorOutcome) {
    let returned = !matches!(outcome, ExecutorOutcome::Unknown { .. });
    observation.finish(returned);
    // Core tells people only that the Host refused; the reason stays in the journal of this Host.
    let (end, reason, detail) = match outcome {
        ExecutorOutcome::Failed { cause, detail, .. } => ("failed", cause, detail),
        ExecutorOutcome::Unknown { what, detail, .. } => ("ended unproved", what, detail),
        ExecutorOutcome::Succeeded { .. } | ExecutorOutcome::Absent { .. } => return,
    };
    let inner = detail.as_ref().and_then(|value| value["cause"].as_str());
    eprintln!(
        "nanohost effect {end}: {reason}{}{}",
        if inner.is_some() { ": " } else { "" },
        inner.unwrap_or_default()
    );
}

/// Maps an `ExecAbortReason` to a canonical `ExecutorOutcome` (pre-contact vs post-contact vs Stop).
fn abort_outcome(
    started: bool,
    mutating: bool,
    abort: ExecAbortReason,
    is_release: bool,
) -> ExecutorOutcome {
    if is_release {
        let what = match abort {
            ExecAbortReason::Cancelled => "sandbox_stop_cancelled",
            ExecAbortReason::DeadlineExceeded => "sandbox_stop_pending_deadline",
            ExecAbortReason::EpochFailed => "sandbox_stop_epoch_fault",
        };
        return ExecutorOutcome::Unknown {
            what: what.to_owned(),
            inspection: "epoch_replacement_required".to_owned(),
            detail: None,
        };
    }
    if started && mutating {
        let what = match abort {
            ExecAbortReason::Cancelled => "cancelled_after_contact",
            ExecAbortReason::DeadlineExceeded => "deadline_exceeded_after_contact",
            ExecAbortReason::EpochFailed => "epoch_failed_after_contact",
        };
        return ExecutorOutcome::Unknown {
            what: what.to_owned(),
            inspection: "inspect_host_state".to_owned(),
            detail: None,
        };
    }
    let cause = match abort {
        ExecAbortReason::Cancelled => "cancelled",
        ExecAbortReason::DeadlineExceeded => "deadline_exceeded",
        ExecAbortReason::EpochFailed => "epoch_failed",
    };
    ExecutorOutcome::Failed {
        cause: cause.to_owned(),
        residue: FailureResidue::None,
        detail: None,
    }
}

/// Canonical create command JSON preserved verbatim inside `HostSandboxObjectSpec` for `ReceiptStore`.
pub fn canonical_create_input(spec: &HostSandboxObjectSpec) -> Value {
    spec.create_input.clone()
}

/// Parses bounded non-secret environment variables for Sandbox creation.
pub fn parse_sandbox_environment(
    value: Option<&Value>,
) -> Result<HashMap<String, String>, &'static str> {
    let Some(value) = value else {
        return Ok(HashMap::new());
    };
    let object = value.as_object().ok_or("sandbox environment invalid")?;
    if object.len() > 128 {
        return Err("sandbox environment invalid");
    }
    let mut environment = HashMap::with_capacity(object.len());
    for (name, value) in object {
        if name.is_empty() || name.len() > 256 {
            return Err("sandbox environment invalid");
        }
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
        environment.insert(name.clone(), value.to_owned());
    }
    Ok(environment)
}

/// Parses one Core-owned storage association without admitting host paths.
pub fn parse_storage_attachment(
    value: Option<&Value>,
) -> Result<StorageAttachmentRequest, &'static str> {
    let object = value
        .and_then(Value::as_object)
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
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty() && !value.chars().any(char::is_control))
            .map(str::to_string)
            .ok_or("sandbox storage attachment invalid")
    };
    let targets = object
        .get("targets")
        .and_then(Value::as_array)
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
                    .and_then(Value::as_str)
                    .ok_or("sandbox storage target invalid")?
                    .to_owned(),
                volume_ref: target
                    .get("volumeRef")
                    .and_then(Value::as_str)
                    .ok_or("sandbox storage target invalid")?
                    .to_owned(),
            })
        })
        .collect::<Result<Vec<_>, &'static str>>()?;
    Ok(StorageAttachmentRequest {
        storage_ref: string("storageRef")?,
        scope_digest: string("scopeDigest")?,
        attachment_generation: object
            .get("attachmentGeneration")
            .and_then(Value::as_u64)
            .filter(|generation| *generation > 0 && *generation <= 9_007_199_254_740_991)
            .ok_or("sandbox storage attachment generation invalid")?,
        layout_digest: string("layoutDigest")?,
        targets,
    })
}

/// Requires every retained mount target to be writable under the admitted policy.
pub fn storage_targets_allowed(policy: &SandboxPolicy, storage: &StorageAttachmentRequest) -> bool {
    policy.filesystem.as_ref().is_some_and(|filesystem| {
        storage.targets.iter().all(|binding| {
            filesystem
                .read_write
                .iter()
                .any(|grant| Path::new(&binding.target).starts_with(grant))
        })
    })
}

/// Projects writer absence independently from initialized or readable retained bytes.
/// Verifies that every duplicated identity, image, policy, and storage target field in
/// `createInput` matches the admitted outer `HostSandboxObjectSpec` (H-P2 / B1).
fn verify_create_input_matches_spec(
    spec: &HostSandboxObjectSpec,
    input: &Value,
    storage: &StorageAttachmentRequest,
) -> Result<(), &'static str> {
    if input.get("incarnationId").and_then(Value::as_str) != Some(spec.incarnation_id.as_str())
        || input.get("sandboxId").and_then(Value::as_str) != Some(spec.sandbox_id.as_str())
        || input.get("backendSessionId").and_then(Value::as_str)
            != Some(spec.backend_session_id.as_str())
        || input.get("packageSnapshotId").and_then(Value::as_str)
            != Some(spec.package_snapshot_id.as_str())
        || input.get("leaseId").and_then(Value::as_str) != Some(spec.lease_id.as_str())
        || input.get("imageDigest").and_then(Value::as_str) != Some(spec.image_digest.as_str())
    {
        return Err("sandbox Create input identity disagrees with admitted spec");
    }
    if let Some(input_policy) = input.get("policyIntent")
        && crate::contract::Contract::canonical_json_string(input_policy)
            != crate::contract::Contract::canonical_json_string(&spec.policy_intent)
    {
        return Err("sandbox Create input policy disagrees with admitted spec");
    }
    if storage.storage_ref != spec.storage.storage_ref
        || storage.attachment_generation != spec.storage.attachment_generation
        || storage.scope_digest != spec.storage.scope_digest
        || storage.layout_digest != spec.storage.layout_digest
    {
        return Err("sandbox Create input storage disagrees with admitted spec");
    }
    if spec.storage.targets.len() != storage.targets.len()
        || spec
            .storage
            .targets
            .iter()
            .zip(storage.targets.iter())
            .any(|(expected, actual)| {
                actual.target != expected.target || actual.volume_ref != expected.volume_ref
            })
    {
        return Err("sandbox Create input storage targets disagree with admitted spec");
    }
    Ok(())
}

/// Projects the exact detached writer observation JSON carried inside an `ExactStop` proof.
pub fn stopped_writer_projection(storage_ref: &str, scope_digest: &str, generation: u64) -> Value {
    json!({
        "state": "detached",
        "storageRef": storage_ref,
        "scopeDigest": scope_digest,
        "attachmentGeneration": generation,
    })
}

fn create_storage_outcome(
    storage: &StorageAttachmentRequest,
    generation: u64,
    inspection: &Value,
) -> Value {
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
    json!({
        "storageRef": storage.storage_ref,
        "attachmentGeneration": generation,
        "scopeDigest": inspection["scopeDigest"],
        "layoutDigest": inspection["layoutDigest"],
        "targets": targets,
    })
}

fn create_failure_digest(
    evidence: StorageEvidence,
    storage: Option<Value>,
) -> Result<(StorageEvidence, String), &'static str> {
    let mut evidence_body = serde_json::to_value(evidence).expect("closed storage evidence tag");
    if let Some(storage) = storage {
        evidence_body["storage"] = storage;
    }
    let digest = crate::exec_core::ReceiptStore::outcome_digest(&json!({
        "failureCode": "effect_failed",
        "storageEvidence": evidence_body,
    }))?;
    Ok((evidence, digest))
}

fn inspect_create_failure(
    volumes: &PersistentVolumeStore,
    has_no_live: bool,
    storage: &StorageAttachmentRequest,
) -> Result<(StorageEvidence, String), &'static str> {
    if !has_no_live {
        return create_failure_digest(StorageEvidence::Unusable, None);
    }
    let generation = storage.attachment_generation;
    let inspection = volumes.inspect(&storage.storage_ref, generation);
    let state = inspection["state"].as_str();
    if generation == 1 && state == Some("missing") {
        return create_failure_digest(StorageEvidence::NotTouched, None);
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
        return create_failure_digest(
            StorageEvidence::DetachedAvailable,
            Some(create_storage_outcome(storage, generation, &inspection)),
        );
    }
    if generation > 1 && state == Some("conflicted") {
        let prior = volumes.inspect(&storage.storage_ref, generation - 1);
        if prior["state"] == "available"
            && prior["attachment"].is_null()
            && prior["scopeDigest"] == storage.scope_digest
        {
            return create_failure_digest(
                StorageEvidence::PriorAvailable,
                Some(create_storage_outcome(storage, generation - 1, &prior)),
            );
        }
    }
    create_failure_digest(StorageEvidence::Unusable, None)
}

struct ValidatedCreateInput {
    name: String,
    sandbox_spec: SandboxSpec,
    credentials: Vec<crate::contract::CredentialBinding>,
    policy: SandboxPolicy,
    storage: StorageAttachmentRequest,
}

struct LiveCreatedSandbox {
    sandbox: SandboxRef,
    carrier: Option<CredentialCarrier>,
    outcome_digest: String,
}

/// Executes one `sandbox.run` attempt via `GuardedMutation`, `&ExecCtx`, `SharedReceiptStore`,
/// and `OwnerControlBridge` (D1–D8, O2, D11).
#[allow(dead_code)]
pub async fn run_sandbox_start_attempt(
    deps: SandboxWorkerDeps,
    grant: AttemptGrant,
    loans: AttemptLoans,
    handle: AttemptHandle<true>,
) -> AttemptWorkResult {
    let mut observation = start_effect_observation("sandbox.run", &deps.startup_context);
    let result =
        run_sandbox_start_inner(&deps, &grant, loans.has_live_sandbox_named, &handle).await;
    finish_effect_observation(&mut observation, &result.outcome);
    result
}

async fn run_sandbox_start_inner(
    deps: &SandboxWorkerDeps,
    grant: &AttemptGrant,
    has_live_sandbox_named: bool,
    handle: &AttemptHandle<true>,
) -> AttemptWorkResult {
    let spec = match crate::contract::Contract::parse_sandbox_spec(&grant.spec) {
        Ok(spec) => spec,
        Err(reason) => {
            return AttemptWorkResult::simple(
                ExecutorOutcome::Failed {
                    cause: reason.to_owned(),
                    residue: FailureResidue::None,
                    detail: None,
                },
                AttemptResidue::None,
            );
        }
    };

    // R5 / H-P6: A new Epoch adopts no live Sandbox; inspect ReceiptStore in-memory index
    // for prior-Epoch Create recovery (zero disk I/O, zero blocking-pool task).
    if spec.origin_physical_epoch != deps.physical_epoch {
        if let Err(abort) = grant.ctx.check() {
            return AttemptWorkResult::simple(
                abort_outcome(false, true, abort, false),
                AttemptResidue::None,
            );
        }
        let (receipt_status, receipt_record) =
            deps.receipts.lookup_receipt(&spec.create_request_id);
        return AttemptWorkResult::simple(
            ExecutorOutcome::Failed {
                cause: "prior_epoch_receipt".to_owned(),
                residue: FailureResidue::None,
                detail: Some(json!({
                    "receiptStatus": receipt_status,
                    "receiptRecord": receipt_record.and_then(|r| serde_json::to_value(r).ok()),
                    "receiptPhysicalEpoch": deps.physical_epoch,
                    "originPhysicalEpoch": spec.origin_physical_epoch,
                    "createRequestId": spec.create_request_id,
                    "incarnationId": spec.incarnation_id,
                    "sandboxId": spec.sandbox_id,
                })),
            },
            AttemptResidue::None,
        );
    }

    let create_input = canonical_create_input(&spec);
    let receipt_key = crate::exec_core::ReceiptStore::create_key(
        spec.create_request_id.clone(),
        spec.lease_id.clone(),
        spec.sandbox_id.clone(),
        spec.incarnation_id.clone(),
        spec.storage.storage_ref.clone(),
        spec.storage.attachment_generation,
    );

    // An open Create leaves the carrier here, because the Stop has to remove it.
    let mut carrier = None;
    let carrier_ref = &mut carrier;
    let disposition = GuardedMutation::guarded_with_receipt(
        &grant.ctx,
        &deps.receipts,
        receipt_key.clone(),
        |ctx| {
            let ctx = ctx.clone();
            let spec_ref = &spec;
            let input_ref = &create_input;
            async move {
                if let Err(abort) = ctx.check() {
                    return ValidateDecision::Refused {
                        cause: abort.to_string(),
                    };
                }
                if crate::exec_core::ReceiptStore::create_request_id(input_ref).as_deref()
                    != Some(spec_ref.create_request_id.as_str())
                {
                    return ValidateDecision::Refused {
                        cause: "sandbox Create request digest mismatch".to_owned(),
                    };
                }
                if !crate::contract::Contract::is_incarnation(&spec_ref.incarnation_id)
                    || !crate::contract::Contract::is_incarnation(&spec_ref.sandbox_id)
                    || !crate::contract::Contract::is_incarnation(&spec_ref.backend_session_id)
                {
                    return ValidateDecision::Refused {
                        cause: "sandbox Create identity invalid".to_owned(),
                    };
                }
                let Some((_, name)) = crate::contract::Contract::command_address(input_ref) else {
                    return ValidateDecision::Refused {
                        cause: "sandbox address invalid".to_owned(),
                    };
                };
                let environment = match parse_sandbox_environment(input_ref.get("environment")) {
                    Ok(env) => env,
                    Err(reason) => {
                        return ValidateDecision::Refused {
                            cause: reason.to_owned(),
                        };
                    }
                };
                let credentials = match crate::contract::Contract::parse_bindings(
                    input_ref.get("credentialBindings"),
                ) {
                    Ok(bindings) => bindings,
                    Err(reason) => {
                        return ValidateDecision::Refused {
                            cause: reason.to_owned(),
                        };
                    }
                };
                let policy =
                    match crate::contract::Contract::render_sandbox_policy(&spec_ref.policy_intent)
                    {
                        Ok(policy) => policy,
                        Err(reason) => {
                            return ValidateDecision::Refused {
                                cause: reason.to_owned(),
                            };
                        }
                    };
                let storage = match parse_storage_attachment(input_ref.get("storage")) {
                    Ok(storage) => storage,
                    Err(reason) => {
                        return ValidateDecision::Refused {
                            cause: reason.to_owned(),
                        };
                    }
                };
                // H-P2 / B1: verify every duplicated identity, image, policy, and storage field
                // in `createInput` matches the admitted outer spec BEFORE receipt admission.
                if let Err(reason) = verify_create_input_matches_spec(spec_ref, input_ref, &storage)
                {
                    return ValidateDecision::Refused {
                        cause: reason.to_owned(),
                    };
                }
                if !storage_targets_allowed(&policy, &storage) {
                    return ValidateDecision::Refused {
                        cause: "sandbox storage targets not writable by policy".to_owned(),
                    };
                }
                let sandbox_spec = SandboxSpec {
                    image: Some(spec_ref.image_digest.clone()),
                    labels: HashMap::new(),
                    environment,
                    providers: Vec::new(),
                    gpu: false,
                    ..Default::default()
                };
                ValidateDecision::Proceed(ValidatedCreateInput {
                    name,
                    sandbox_spec,
                    credentials,
                    policy,
                    storage,
                })
            }
        },
        |ctx, prepared| {
            let ctx = ctx.clone();
            let spec_ref = &spec;
            async move {
                issue_sandbox_create(
                    deps,
                    handle,
                    spec_ref,
                    prepared,
                    has_live_sandbox_named,
                    carrier_ref,
                    &ctx,
                )
                .await
            }
        },
    )
    .await;

    let (outcome_digest, live_created) = match disposition.into_kind() {
        DispositionKind::NoIssue {
            cause,
            residue,
            abort,
        } => {
            if let Some(abort) = abort {
                return AttemptWorkResult::simple(
                    abort_outcome(false, true, abort, false),
                    AttemptResidue::None,
                );
            }
            // Only read back settled `EffectFailed` when admission succeeded (a pre-admission
            // refusal such as retired Q or invalid spec stays `Failed` + `not_touched`, D6/B10).
            if !cause.starts_with("receipt admission failed before dispatch:")
                && let Ok(ReadbackEvidence::Settled(SettledReceiptEvidence::Create(
                    CreateOutcome::EffectFailed {
                        storage_evidence,
                        outcome_digest,
                    },
                ))) = GuardedMutation::readback(&deps.receipts, &receipt_key)
            {
                let settled_residue = match storage_evidence {
                    StorageEvidence::Unusable => FailureResidue::Unknown,
                    StorageEvidence::NotTouched
                    | StorageEvidence::PriorAvailable
                    | StorageEvidence::DetachedAvailable => FailureResidue::None,
                };
                return AttemptWorkResult {
                    outcome: ExecutorOutcome::Failed {
                        cause: "effect_failed".to_owned(),
                        residue: settled_residue,
                        detail: Some(json!({
                            "failureCode": "effect_failed",
                            "storageEvidence": storage_evidence,
                            "outcomeDigest": outcome_digest,
                            "receiptPhysicalEpoch": deps.physical_epoch,
                            "createRequestId": spec.create_request_id,
                            "incarnationId": spec.incarnation_id,
                            "sandboxId": spec.sandbox_id,
                        })),
                    },
                    returns: AttemptReturns::default(),
                    residue: crate::exec_core::AttemptResidue::from_failure(settled_residue),
                    proof: Some(AttemptProof::StorageEvidence(storage_evidence)),
                };
            }
            let detail = json!({
                "failureCode": "effect_failed",
                "storageEvidence": StorageEvidence::NotTouched,
                "receiptPhysicalEpoch": deps.physical_epoch,
                "createRequestId": spec.create_request_id,
                "incarnationId": spec.incarnation_id,
                "sandboxId": spec.sandbox_id,
                "cause": cause,
            });
            return AttemptWorkResult::simple(
                ExecutorOutcome::Failed {
                    cause: "effect_failed".to_owned(),
                    residue,
                    detail: Some(detail),
                },
                crate::exec_core::AttemptResidue::from_failure(residue),
            );
        }
        DispositionKind::PartialWork {
            cause,
            cleanup_facts,
            storage_evidence,
        } => {
            let residue = match storage_evidence {
                Some(StorageEvidence::Unusable) => FailureResidue::Unknown,
                _ => FailureResidue::Present,
            };
            let _ = deps
                .owner
                .publish_late_evidence(
                    grant.key.clone(),
                    spec.sandbox_id.clone(),
                    cleanup_facts.native_id.clone(),
                    Some(cleanup_facts.clone()),
                    None,
                )
                .await;
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause,
                    residue,
                    detail: Some(json!({
                        "failureCode": "effect_failed",
                        "storageEvidence": storage_evidence.unwrap_or(StorageEvidence::Unusable),
                        "receiptPhysicalEpoch": deps.physical_epoch,
                        "createRequestId": spec.create_request_id,
                        "incarnationId": spec.incarnation_id,
                        "sandboxId": spec.sandbox_id,
                    })),
                },
                returns: AttemptReturns {
                    sandbox_id: Some(spec.sandbox_id.clone()),
                    carrier: carrier.take().map(|held| deps.vault.hold_carrier(held)),
                    bridge: None,
                    late_native_id: cleanup_facts.native_id.clone(),
                    cleanup_facts: Some(cleanup_facts),
                },
                residue: crate::exec_core::AttemptResidue::from_failure(residue),
                proof: storage_evidence.map(AttemptProof::StorageEvidence),
            };
        }
        DispositionKind::PendingRecovery {
            what, inspection, ..
        } => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Unknown {
                    what,
                    inspection,
                    detail: None,
                },
                returns: AttemptReturns {
                    sandbox_id: Some(spec.sandbox_id.clone()),
                    carrier: carrier.take().map(|held| deps.vault.hold_carrier(held)),
                    ..AttemptReturns::default()
                },
                residue: AttemptResidue::Unknown,
                proof: None,
            };
        }
        DispositionKind::EpochFault { reason } => {
            // U6: single EpochOwner::close closes permits, revokes material, and wakes monitor directly.
            grant.ctx.invalidate_epoch(reason.clone());
            deps.trigger_epoch_fence(crate::epoch_runtime::EpochFault::TerminalSession)
                .await;
            return AttemptWorkResult::simple(
                ExecutorOutcome::Unknown {
                    what: reason,
                    inspection: "epoch_replacement_required".to_owned(),
                    detail: None,
                },
                AttemptResidue::Unknown,
            );
        }
        DispositionKind::ProvedOutcome { value, replayed } => match (value, replayed) {
            (Some(created), _) => (created.outcome_digest.clone(), Some(created)),
            (
                None,
                Some(SettledReceiptEvidence::Create(CreateOutcome::Created { outcome_digest })),
            ) => (outcome_digest, None),
            (
                None,
                Some(SettledReceiptEvidence::Create(CreateOutcome::EffectFailed {
                    storage_evidence,
                    outcome_digest,
                })),
            ) => {
                let residue = match storage_evidence {
                    StorageEvidence::Unusable => FailureResidue::Unknown,
                    StorageEvidence::NotTouched
                    | StorageEvidence::PriorAvailable
                    | StorageEvidence::DetachedAvailable => FailureResidue::None,
                };
                return AttemptWorkResult {
                    outcome: ExecutorOutcome::Failed {
                        cause: "effect_failed".to_owned(),
                        residue,
                        detail: Some(json!({
                            "failureCode": "effect_failed",
                            "storageEvidence": storage_evidence,
                            "outcomeDigest": outcome_digest,
                            "receiptPhysicalEpoch": deps.physical_epoch,
                            "createRequestId": spec.create_request_id,
                            "incarnationId": spec.incarnation_id,
                            "sandboxId": spec.sandbox_id,
                        })),
                    },
                    returns: AttemptReturns::default(),
                    residue: crate::exec_core::AttemptResidue::from_failure(residue),
                    proof: Some(AttemptProof::StorageEvidence(storage_evidence)),
                };
            }
            _ => {
                return AttemptWorkResult::simple(
                    ExecutorOutcome::Unknown {
                        what: "unexpected sandbox Create receipt replay".to_owned(),
                        inspection: "required".to_owned(),
                        detail: None,
                    },
                    AttemptResidue::Unknown,
                );
            }
        },
    };

    // Publish standing Sandbox facts to HostControl under the D7 gate.
    let (native_id, sandbox_name) = if let Some(created) = live_created {
        let native_id = created.sandbox.id.clone();
        let sandbox_name = created.sandbox.name.clone();
        let (carrier_handle, credential_view_custody) = match created.carrier {
            Some(c) => {
                let (h, view_id) = deps.vault.store_carrier(c);
                (Some(h), Some(view_id))
            }
            None => (None, None),
        };
        let carrier_custody_id = carrier_handle.as_ref().map(|h| h.id());
        let facts = SandboxFacts::new_created(
            spec.incarnation_id.clone(),
            spec.sandbox_id.clone(),
            spec.sandbox_binding_ref.clone(),
            spec.sandbox_integration_binding_ref.clone(),
            spec.origin_physical_epoch.clone(),
            Some(native_id.clone()),
            spec.storage.storage_ref.clone(),
            spec.storage.attachment_generation,
            spec.storage.scope_digest.clone(),
            spec.storage.layout_digest.clone(),
            credential_view_custody,
        );
        let decision = deps
            .owner
            .publish(
                grant.key.clone(),
                PublicationProposal::NewSandboxFacts {
                    sandbox_id: spec.sandbox_id.clone(),
                    facts,
                    carrier: carrier_handle,
                },
                &grant.ctx,
            )
            .await;
        if decision != PublicationDecision::Accepted {
            let mut retire_ids = Vec::new();
            if let Some(id) = carrier_custody_id {
                retire_ids.push(id);
            }
            if let Some(id) = credential_view_custody {
                retire_ids.push(id);
            }
            if !retire_ids.is_empty() {
                let rollback_deadline =
                    crate::exec_core::Clock::now(&crate::exec_core::SystemClock::new())
                        + Duration::from_millis(crate::contract::Contract::cancel_join_grace_ms());
                let _ = deps
                    .vault
                    .retire_and_join_custody_ids(&retire_ids, rollback_deadline)
                    .await;
            }
            // Delta 1 D7: even when new authority is revoked on cancel/deadline, publish matching
            // late native_id evidence so subsequent Stop knows the exact physical target.
            let _ = deps
                .owner
                .publish_late_evidence(
                    grant.key.clone(),
                    spec.sandbox_id.clone(),
                    Some(native_id.clone()),
                    None,
                    None,
                )
                .await;
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "cancelled_after_create".to_owned(),
                    residue: FailureResidue::Present,
                    detail: Some(json!({
                        "state": "created",
                        "outcomeDigest": outcome_digest,
                        "receiptPhysicalEpoch": deps.physical_epoch,
                        "createRequestId": spec.create_request_id,
                        "incarnationId": spec.incarnation_id,
                        "sandboxId": spec.sandbox_id,
                        "bridgeOpen": false,
                    })),
                },
                returns: AttemptReturns {
                    sandbox_id: Some(spec.sandbox_id.clone()),
                    carrier: None,
                    bridge: None,
                    late_native_id: Some(native_id),
                    cleanup_facts: None,
                },
                residue: AttemptResidue::Present,
                proof: Some(AttemptProof::CreateReceipt { outcome_digest }),
            };
        }
        (Some(native_id), sandbox_name)
    } else {
        let name = crate::contract::Contract::sandbox_name(&spec.incarnation_id)
            .unwrap_or_else(|_| spec.incarnation_id.clone());
        let native = grant
            .sandbox_facts
            .as_ref()
            .and_then(|f| f.native_id.clone());
        (native, name)
    };

    // Report settled Create immediately in Attempting.facts while opening the Worker Shim bridge.
    deps.owner.report_progress(
        grant.key.clone(),
        Some("bridge_open".to_owned()),
        None,
        Some(json!({
            "state": "created",
            "outcomeDigest": outcome_digest,
            "receiptPhysicalEpoch": deps.physical_epoch,
            "createRequestId": spec.create_request_id,
            "incarnationId": spec.incarnation_id,
            "sandboxId": spec.sandbox_id,
            "bridgeOpen": false,
        })),
    );

    let cancelled_after_create = |digest: &str| AttemptWorkResult {
        outcome: ExecutorOutcome::Failed {
            cause: "cancelled_after_create".to_owned(),
            residue: FailureResidue::Present,
            detail: Some(json!({
                "state": "created",
                "outcomeDigest": digest,
                "receiptPhysicalEpoch": deps.physical_epoch,
                "createRequestId": spec.create_request_id,
                "incarnationId": spec.incarnation_id,
                "sandboxId": spec.sandbox_id,
                "bridgeOpen": false,
            })),
        },
        returns: AttemptReturns::default(),
        residue: AttemptResidue::Present,
        proof: Some(AttemptProof::CreateReceipt {
            outcome_digest: digest.to_owned(),
        }),
    };

    if grant.ctx.check().is_err() {
        return cancelled_after_create(&outcome_digest);
    }

    // Step 2: Open Worker Shim bridge natively async under `&ExecCtx` (D5, D3 standing adoption).
    let scope = ProviderScope {
        gateway: deps.client.endpoint(),
        workspace: crate::contract::Contract::GATEWAY_WORKSPACE,
        host_epoch: &deps.physical_epoch,
    };
    let mut rows = [IncarnationRow {
        scope,
        incarnation: &spec.incarnation_id,
        mapping_version: 1,
        create_intent: &spec.create_request_id,
        native_id: native_id.as_deref(),
        attachment_generation: spec.storage.attachment_generation,
        stopped: false,
    }];
    let bridge_res: Result<(StandingCustodyHandle, StandingCustodyHandle), &'static str> = async {
        let address = BoundAddress::from_rows(scope, &mut rows, &spec.incarnation_id)
            .map_err(|_| "bridge open address conflicts")?;
        let Some(observed) = deps
            .client
            .inspect_incarnation_with_ctx(&grant.ctx, &address)
            .await
            .map_err(|_| "bridge open incarnation proof unavailable")?
        else {
            return Err("bridge open incarnation not found");
        };
        if observed.name != sandbox_name {
            return Err("bridge open sandbox name mismatch");
        }
        grant.ctx.check().map_err(|_| "bridge open aborted")?;
        let open_req_id = spec
            .bridge_open_request_id
            .clone()
            .unwrap_or_else(|| spec.create_request_id.clone());
        deps.vault
            .open_and_store_bridge_with_ctx(
                &deps.client,
                &grant.ctx,
                &open_req_id,
                &observed.id,
                &observed.name,
                &spec.sandbox_integration_binding_ref,
                &spec.sandbox_binding_ref,
                deps.route_projection.clone(),
            )
            .await
    }
    .await;

    let (bridge_handle, boot_handle) = match bridge_res {
        Ok(pair) => pair,
        Err(_) => {
            if grant.ctx.check().is_err() {
                return cancelled_after_create(&outcome_digest);
            }
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "bridge_open_failed".to_owned(),
                    residue: FailureResidue::Present,
                    detail: Some(json!({
                        "state": "created",
                        "outcomeDigest": outcome_digest,
                        "receiptPhysicalEpoch": deps.physical_epoch,
                        "createRequestId": spec.create_request_id,
                        "incarnationId": spec.incarnation_id,
                        "sandboxId": spec.sandbox_id,
                        "bridgeOpen": false,
                        "accepted": false,
                        "integrationReady": false,
                        "bridgeState": "binding-conflict",
                    })),
                },
                returns: AttemptReturns::default(),
                residue: AttemptResidue::Present,
                proof: Some(AttemptProof::CreateReceipt { outcome_digest }),
            };
        }
    };
    let bridge_custody_id = bridge_handle.id();
    let boot_custody_id = boot_handle.id();

    // Delta 1 D3: adopt standing Bridge + BootstrapMonitor under the incarnation BEFORE `Running`.
    let bridge_record = StandingCustodyHandle::bridge_record(spec.incarnation_id.clone());
    let bootstrap_record = StandingCustodyHandle::bootstrap_record(spec.incarnation_id.clone());
    if handle.adopt_standing(bridge_record.clone()).is_err()
        || handle.adopt_standing(bootstrap_record.clone()).is_err()
    {
        let rollback_deadline = crate::exec_core::Clock::now(&crate::exec_core::SystemClock::new())
            + Duration::from_millis(crate::contract::Contract::cancel_join_grace_ms());
        let _ = deps
            .vault
            .retire_and_join_custody_ids(&[bridge_custody_id, boot_custody_id], rollback_deadline)
            .await;
        return cancelled_after_create(&outcome_digest);
    }

    let bridge_pub = deps
        .owner
        .publish(
            grant.key.clone(),
            PublicationProposal::AdoptStandingService {
                sandbox_id: spec.sandbox_id.clone(),
                service: bridge_record,
                bridge: Some(bridge_handle),
            },
            &grant.ctx,
        )
        .await;
    if bridge_pub != PublicationDecision::Accepted {
        let rollback_deadline = crate::exec_core::Clock::now(&crate::exec_core::SystemClock::new())
            + Duration::from_millis(crate::contract::Contract::cancel_join_grace_ms());
        let _ = deps
            .vault
            .retire_and_join_custody_ids(&[bridge_custody_id, boot_custody_id], rollback_deadline)
            .await;
        return cancelled_after_create(&outcome_digest);
    }
    let boot_service_pub = deps
        .owner
        .publish(
            grant.key.clone(),
            PublicationProposal::AdoptStandingService {
                sandbox_id: spec.sandbox_id.clone(),
                service: bootstrap_record,
                bridge: None,
            },
            &grant.ctx,
        )
        .await;
    if boot_service_pub != PublicationDecision::Accepted {
        let rollback_deadline = crate::exec_core::Clock::now(&crate::exec_core::SystemClock::new())
            + Duration::from_millis(crate::contract::Contract::cancel_join_grace_ms());
        let _ = deps
            .vault
            .retire_and_join_custody_ids(&[boot_custody_id], rollback_deadline)
            .await;
        return cancelled_after_create(&outcome_digest);
    }
    let boot_attach = deps
        .owner
        .attach_standing_bootstrap(
            grant.key.clone(),
            spec.sandbox_id.clone(),
            boot_handle,
            &grant.ctx,
        )
        .await;
    if boot_attach != PublicationDecision::Accepted {
        let rollback_deadline = crate::exec_core::Clock::now(&crate::exec_core::SystemClock::new())
            + Duration::from_millis(crate::contract::Contract::cancel_join_grace_ms());
        let _ = deps
            .vault
            .retire_and_join_custody_ids(&[boot_custody_id], rollback_deadline)
            .await;
        return cancelled_after_create(&outcome_digest);
    }

    let running_facts = json!({
        "state": "open",
        "createState": "created",
        "outcomeDigest": outcome_digest,
        "receiptPhysicalEpoch": deps.physical_epoch,
        "createRequestId": spec.create_request_id,
        "incarnationId": spec.incarnation_id,
        "sandboxId": spec.sandbox_id,
        "bridgeOpen": true,
        "accepted": true,
        "integrationReady": true,
    });

    let marked = deps
        .owner
        .publish(
            grant.key.clone(),
            PublicationProposal::TransitionRunning {
                facts: running_facts.clone(),
            },
            &grant.ctx,
        )
        .await;
    if marked != PublicationDecision::Accepted {
        return cancelled_after_create(&outcome_digest);
    }

    AttemptWorkResult::simple(
        ExecutorOutcome::Succeeded {
            result: running_facts,
        },
        AttemptResidue::None,
    )
}

async fn issue_sandbox_create(
    deps: &SandboxWorkerDeps,
    handle: &AttemptHandle<true>,
    spec: &HostSandboxObjectSpec,
    prepared: ValidatedCreateInput,
    has_live_sandbox_named: bool,
    carrier: &mut Option<CredentialCarrier>,
    ctx: &ExecCtx,
) -> IssueResult<LiveCreatedSandbox> {
    let name = prepared.name;
    let storage = prepared.storage;
    let credentials = prepared.credentials;
    let mut cleanup_facts = RetainedCleanupFacts::default();

    // Stage 1: prepare storage and optional credential carrier inside `handle.run_blocking`.
    let mut volumes_for_prep = deps.persistent_volumes.clone();
    let name_for_prep = name.clone();
    let storage_for_prep = storage.clone();
    let image_digest = spec.image_digest.clone();
    let mount_namespace = deps.mount_namespace.clone();
    let run_root = deps.run_root.clone();
    let ctx_for_prep = ctx.clone();
    #[cfg(test)]
    let fixture_storage_failure = deps.fixture_storage_failure;
    #[cfg(test)]
    let fixture_storage_layout = deps.fixture_storage_layout.clone();
    #[cfg(test)]
    let has_s0_docker = deps.has_s0_docker;

    enum LocalPrepResult {
        Ready {
            mounts: Vec<StorageMount>,
            carrier: Option<CredentialCarrier>,
        },
        StorageFailed {
            seed_uncertain: bool,
        },
        CredsFailed {
            unsubmitted_release_failed: bool,
        },
        AbortedAfterAttach {
            unwind_ok: bool,
        },
    }

    let prep = handle
        .run_blocking("sandbox-create-prepare", move || {
            if ctx_for_prep.check().is_err() {
                return LocalPrepResult::StorageFailed {
                    seed_uncertain: false,
                };
            }
            #[cfg(test)]
            if let Some(error) = fixture_storage_failure {
                return LocalPrepResult::StorageFailed {
                    seed_uncertain: error == "persistent storage seed cleanup uncertain",
                };
            }
            let mounts_res: Result<Vec<StorageMount>, &'static str> = (|| {
                #[cfg(test)]
                if let Some(layout) = &fixture_storage_layout {
                    let mut mounts: Vec<StorageMount> = volumes_for_prep
                        .attach_with_ctx(
                            &name_for_prep,
                            &storage_for_prep,
                            layout,
                            &ctx_for_prep,
                            || {
                                ctx_for_prep
                                    .check()
                                    .map_err(|_| "sandbox Create aborted before storage attach")
                            },
                        )?
                        .into_iter()
                        .map(StorageMount::from)
                        .collect();
                    if has_s0_docker {
                        return Ok(mounts);
                    }
                    for mount in &mut mounts {
                        mount.source = Path::new(crate::contract::Contract::PERSISTENT_VOLUME_ROOT)
                            .join("create-fixture")
                            .join(
                                mount
                                    .source
                                    .file_name()
                                    .ok_or("fixture volume name unavailable")?,
                            );
                    }
                    return Ok(mounts);
                }
                let layout =
                    volumes_for_prep.inspect_image_with_ctx(&image_digest, &ctx_for_prep)?;
                ctx_for_prep
                    .check()
                    .map_err(|_| "sandbox Create aborted before storage attach")?;
                volumes_for_prep
                    .attach_with_ctx(
                        &name_for_prep,
                        &storage_for_prep,
                        &layout,
                        &ctx_for_prep,
                        || {
                            ctx_for_prep
                                .check()
                                .map_err(|_| "sandbox Create aborted before storage attach")
                        },
                    )
                    .map(|v| v.into_iter().map(StorageMount::from).collect::<Vec<_>>())
            })();
            let mut mounts = match mounts_res {
                Ok(mounts) => mounts,
                Err("persistent storage seed cleanup uncertain") => {
                    return LocalPrepResult::StorageFailed {
                        seed_uncertain: true,
                    };
                }
                Err(_) => {
                    return LocalPrepResult::StorageFailed {
                        seed_uncertain: false,
                    };
                }
            };

            if ctx_for_prep.check().is_err() {
                let unwind_ok = volumes_for_prep
                    .release_unsubmitted_writer(
                        &WriterAbsenceProof::for_sandbox(&name_for_prep),
                        &storage_for_prep,
                    )
                    .is_ok();
                return LocalPrepResult::AbortedAfterAttach { unwind_ok };
            }

            let carrier = if credentials.is_empty() {
                None
            } else {
                let creds_res: Result<CredentialCarrier, &'static str> = (|| {
                    let layout =
                        volumes_for_prep.inspect_image_with_ctx(&image_digest, &ctx_for_prep)?;
                    ctx_for_prep
                        .check()
                        .map_err(|_| "sandbox Create aborted before credential prepare")?;
                    let volume_mounts: Vec<crate::contract::VolumeMount> = mounts
                        .iter()
                        .map(|m| crate::contract::VolumeMount {
                            source: m.source.clone(),
                            target: m.target.clone(),
                        })
                        .collect();
                    let points = volumes_for_prep.prepare_credential_targets(
                        &volume_mounts,
                        &credentials,
                        layout.uid,
                        layout.gid,
                    )?;
                    let namespace =
                        mount_namespace.ok_or("credential backend mount domain unavailable")?;
                    ctx_for_prep
                        .check()
                        .map_err(|_| "sandbox Create aborted before credential prepare")?;
                    CredentialCarrier::create_in_namespace(
                        namespace,
                        &run_root,
                        &name_for_prep,
                        credentials,
                        layout.uid,
                        layout.gid,
                        points,
                    )
                })();
                match creds_res {
                    Ok(carrier) => {
                        mounts.extend(carrier.mounts());
                        Some(carrier)
                    }
                    Err(_) => {
                        let release_failed = volumes_for_prep
                            .release_unsubmitted_writer(
                                &WriterAbsenceProof::for_sandbox(&name_for_prep),
                                &storage_for_prep,
                            )
                            .is_err();
                        return LocalPrepResult::CredsFailed {
                            unsubmitted_release_failed: release_failed,
                        };
                    }
                }
            };

            LocalPrepResult::Ready { mounts, carrier }
        })
        .await;

    let mounts = match prep {
        Ok(LocalPrepResult::Ready {
            mounts,
            carrier: prepared,
        }) => {
            cleanup_facts.storage_attached = true;
            *carrier = prepared;
            mounts
        }
        Ok(LocalPrepResult::StorageFailed {
            seed_uncertain: true,
        }) => {
            // H-P4 / O2 / B2: unproved seed helper cleanup on shared Docker/storage backend
            // MUST fence the physical Epoch while retaining the unsettled Create receipt.
            return IssueResult::EpochFault {
                reason: "persistent storage seed cleanup uncertain".to_owned(),
            };
        }
        Ok(LocalPrepResult::StorageFailed {
            seed_uncertain: false,
        })
        | Ok(LocalPrepResult::CredsFailed {
            unsubmitted_release_failed: false,
        }) => {
            return classify_pre_dispatch_storage_failure(
                deps,
                handle,
                has_live_sandbox_named,
                &storage,
            )
            .await;
        }
        Ok(LocalPrepResult::CredsFailed {
            unsubmitted_release_failed: true,
        }) => {
            return match create_failure_digest(StorageEvidence::Unusable, None) {
                Ok((storage_evidence, outcome_digest)) => IssueResult::ProvedPreDispatchFailure {
                    cause: "effect_failed".to_owned(),
                    storage_evidence,
                    outcome_digest,
                },
                Err(reason) => IssueResult::Uncertain {
                    what: reason.to_owned(),
                    inspection: "required".to_owned(),
                },
            };
        }
        Ok(LocalPrepResult::AbortedAfterAttach { unwind_ok: true }) => {
            return classify_pre_dispatch_storage_failure(
                deps,
                handle,
                has_live_sandbox_named,
                &storage,
            )
            .await;
        }
        Ok(LocalPrepResult::AbortedAfterAttach { unwind_ok: false }) => {
            cleanup_facts.storage_attached = true;
            return IssueResult::PartialWork {
                cause: "sandbox_create_cancelled_after_attach".to_owned(),
                cleanup_facts,
                storage_evidence: Some(StorageEvidence::Unusable),
                outcome_digest: None,
            };
        }
        Err(BlockingError::Aborted(_)) => {
            return classify_pre_dispatch_storage_failure(
                deps,
                handle,
                has_live_sandbox_named,
                &storage,
            )
            .await;
        }
        Err(BlockingError::Failed(_)) => {
            return IssueResult::Uncertain {
                what: "sandbox create worker panicked".to_owned(),
                inspection: "required".to_owned(),
            };
        }
    };

    // Stage 2: source projection + Docker ingress admission inside `handle.run_blocking`.
    let projection = if let Some(source_projection) = deps.source_projection.clone() {
        let name_for_proj = name.clone();
        let mounts_for_proj = mounts.clone();
        match handle
            .run_blocking("sandbox-create-projection", move || {
                source_projection.prepare(&name_for_proj, &mounts_for_proj)
            })
            .await
        {
            Ok(Ok(path)) => {
                cleanup_facts.projection_prepared = true;
                Some(path)
            }
            Ok(Err(_)) | Err(_) => {
                let unwound = unwind_pre_gateway_create(
                    deps,
                    handle,
                    &name,
                    &storage,
                    carrier,
                    &cleanup_facts,
                )
                .await;
                if unwound {
                    return classify_pre_dispatch_storage_failure(
                        deps,
                        handle,
                        has_live_sandbox_named,
                        &storage,
                    )
                    .await;
                }
                return IssueResult::PartialWork {
                    cause: "sandbox_create_projection_failed".to_owned(),
                    cleanup_facts,
                    storage_evidence: Some(StorageEvidence::Unusable),
                    outcome_digest: None,
                };
            }
        }
    } else {
        None
    };

    if let Some(path) = &projection
        && let Some(carrier_mut) = carrier.as_mut()
        && let Some(first) = mounts.iter().position(|mount| mount.credential.is_some())
    {
        carrier_mut.record_projection(path.clone(), first);
    }

    if ctx.check().is_err() {
        let unwound =
            unwind_pre_gateway_create(deps, handle, &name, &storage, carrier, &cleanup_facts).await;
        if unwound {
            return classify_pre_dispatch_storage_failure(
                deps,
                handle,
                has_live_sandbox_named,
                &storage,
            )
            .await;
        }
        return IssueResult::PartialWork {
            cause: "sandbox_create_aborted_before_gateway".to_owned(),
            cleanup_facts,
            storage_evidence: Some(StorageEvidence::Unusable),
            outcome_digest: None,
        };
    }

    if let Some(ingress) = deps.docker_ingress.clone() {
        let name_for_ing = name.clone();
        let ctx_for_ing = ctx.clone();
        match handle
            .run_blocking("sandbox-create-ingress-admit", move || {
                ingress.admit_with_ctx(&name_for_ing, &ctx_for_ing)
            })
            .await
        {
            Ok(Ok(())) => {
                cleanup_facts.ingress_admitted = true;
            }
            Ok(Err(_)) | Err(_) => {
                let unwound = unwind_pre_gateway_create(
                    deps,
                    handle,
                    &name,
                    &storage,
                    carrier,
                    &cleanup_facts,
                )
                .await;
                if unwound {
                    return classify_pre_dispatch_storage_failure(
                        deps,
                        handle,
                        has_live_sandbox_named,
                        &storage,
                    )
                    .await;
                }
                return IssueResult::PartialWork {
                    cause: "sandbox_create_ingress_refused".to_owned(),
                    cleanup_facts,
                    storage_evidence: Some(StorageEvidence::Unusable),
                    outcome_digest: None,
                };
            }
        }
    }

    // Final contact-point permit immediately before Gateway Create RPC (D5, O2).
    if ctx.check().is_err() {
        let unwound =
            unwind_pre_gateway_create(deps, handle, &name, &storage, carrier, &cleanup_facts).await;
        if unwound {
            return classify_pre_dispatch_storage_failure(
                deps,
                handle,
                has_live_sandbox_named,
                &storage,
            )
            .await;
        }
        return IssueResult::PartialWork {
            cause: "sandbox_create_aborted_before_gateway".to_owned(),
            cleanup_facts,
            storage_evidence: Some(StorageEvidence::Unusable),
            outcome_digest: None,
        };
    }

    // Stage 3: Gateway Create natively async bounded by `&ExecCtx` (zero `block_in_place`).
    let scope = ProviderScope {
        gateway: deps.client.endpoint(),
        workspace: crate::contract::Contract::GATEWAY_WORKSPACE,
        host_epoch: &deps.physical_epoch,
    };
    let mut rows = [IncarnationRow {
        scope,
        incarnation: &spec.incarnation_id,
        mapping_version: 1,
        create_intent: &spec.create_request_id,
        native_id: None,
        attachment_generation: storage.attachment_generation,
        stopped: false,
    }];
    let Ok(address) = BoundAddress::from_rows(scope, &mut rows, &spec.incarnation_id) else {
        let unwound =
            unwind_pre_gateway_create(deps, handle, &name, &storage, carrier, &cleanup_facts).await;
        if unwound {
            return classify_pre_dispatch_storage_failure(
                deps,
                handle,
                has_live_sandbox_named,
                &storage,
            )
            .await;
        }
        return IssueResult::PartialWork {
            cause: "sandbox Create original address conflicts".to_owned(),
            cleanup_facts,
            storage_evidence: Some(StorageEvidence::Unusable),
            outcome_digest: None,
        };
    };

    let create_res = deps
        .client
        .create_projected_incarnation_with_ctx(
            ctx,
            &address,
            &spec.create_request_id,
            prepared.sandbox_spec,
            prepared.policy,
            (&mounts, projection.as_deref()),
        )
        .await;

    match create_res {
        Ok(IncarnationCreate::Ready(sandbox)) => {
            if let Some(carrier_ref) = carrier.as_ref() {
                let obs_handle = handle.without_create_unwind();
                let mounts_ok = ctx
                    .run_cancellable(crate::observe::Observation::credential_mounts(
                        &obs_handle,
                        &deps.docker_socket,
                        &sandbox.id,
                        &sandbox.name,
                    ))
                    .await
                    .ok()
                    .flatten()
                    .ok_or("credential mount proof unavailable")
                    .and_then(|rows| carrier_ref.verify_mounts(&rows))
                    .is_ok();
                if !mounts_ok {
                    return IssueResult::Uncertain {
                        what: "sandbox Create credential mounts unproved".to_owned(),
                        inspection: "required".to_owned(),
                    };
                }
            }
            let volumes = deps.persistent_volumes.clone();
            let sref = storage.storage_ref.clone();
            let sgen = storage.attachment_generation;
            let inspection = match handle
                .run_blocking("sandbox-create-inspect-storage", move || {
                    volumes.inspect(&sref, sgen)
                })
                .await
            {
                Ok(inspection) => inspection,
                Err(BlockingError::Aborted(_)) => {
                    return IssueResult::Uncertain {
                        what: "sandbox create storage inspection aborted".to_owned(),
                        inspection: "required".to_owned(),
                    };
                }
                Err(BlockingError::Failed(_)) => {
                    return IssueResult::Uncertain {
                        what: "sandbox create storage inspection panicked".to_owned(),
                        inspection: "required".to_owned(),
                    };
                }
            };
            if inspection["state"] != "attached"
                || inspection["attachment"]["sandboxId"] != name
                || inspection["scopeDigest"] != storage.scope_digest
                || inspection["layoutDigest"] != storage.layout_digest
            {
                return IssueResult::Uncertain {
                    what: "sandbox storage attachment proof unavailable".to_owned(),
                    inspection: "required".to_owned(),
                };
            }
            let result_json = json!({
                "sandboxId": spec.sandbox_id,
                "state": "created",
                "storage": create_storage_outcome(&storage, storage.attachment_generation, &inspection),
            });
            let Ok(digest) = crate::exec_core::ReceiptStore::outcome_digest(&result_json) else {
                return IssueResult::Uncertain {
                    what: "sandbox Create outcome digest failed".to_owned(),
                    inspection: "required".to_owned(),
                };
            };
            IssueResult::proved_create_settled(
                LiveCreatedSandbox {
                    sandbox,
                    carrier: carrier.take(),
                    outcome_digest: digest.clone(),
                },
                digest,
            )
        }
        Ok(IncarnationCreate::Rejected(resident)) => {
            let resident_id = resident.map(|s| s.id);
            let stop_handle = handle.without_create_unwind();
            let stopped = execute_physical_stop_once(
                PhysicalStopPorts {
                    client: &deps.client,
                    persistent_volumes: &deps.persistent_volumes,
                    docker_socket: &deps.docker_socket,
                    run_root: &deps.run_root,
                    docker_ingress: &deps.docker_ingress,
                    source_projection: &deps.source_projection,
                    #[cfg(test)]
                    fixture_stop_cgroup_root: &deps.fixture_stop_cgroup_root,
                },
                &stop_handle,
                &name,
                resident_id.as_deref(),
                &storage,
                carrier,
                &[],
                ctx,
            )
            .await;
            match stopped {
                PhysicalStopStep::Deleted { .. } => {
                    classify_pre_dispatch_storage_failure(
                        deps,
                        handle,
                        has_live_sandbox_named,
                        &storage,
                    )
                    .await
                }
                PhysicalStopStep::Pending {
                    shared_host_dead: true,
                } => IssueResult::EpochFault {
                    reason: "sandbox Create rejected cleanup shared host fault".to_owned(),
                },
                PhysicalStopStep::Pending {
                    shared_host_dead: false,
                } => IssueResult::Uncertain {
                    what: "sandbox Create rejected cleanup unproved".to_owned(),
                    inspection: "required".to_owned(),
                },
            }
        }
        Err(failure) => {
            let reason = match failure {
                IncarnationCreateFailure::ObservationUnproved(reason) => reason,
                IncarnationCreateFailure::Unproved(_) => "sandbox Create provider result unproved",
            };
            // The Gateway may have the Sandbox. That is open for this Sandbox only, so its Stop decides it.
            IssueResult::Uncertain {
                what: reason.to_owned(),
                inspection: "required".to_owned(),
            }
        }
    }
}

/// Closed set of the five pre-Gateway Create unwind and failure-inspection actions (R2-3 item 5).
///
/// Encapsulated in a private submodule with module-private variants and constructors requiring
/// `&SandboxWorkerDeps`, so neither Stop (`SandboxStopWorkerDeps`) nor any other worker can
/// construct or submit a Create unwind action.
mod create_unwind {
    use super::{
        AttemptHandle, CredentialCarrier, DockerIngressHandle, PersistentVolumeStore,
        SandboxWorkerDeps, SourceProjection, StorageAttachmentRequest, StorageEvidence,
        WriterAbsenceProof, inspect_create_failure,
    };

    enum Kind {
        FailureInspect {
            volumes: PersistentVolumeStore,
            has_no_live: bool,
            storage: StorageAttachmentRequest,
        },
        CloseIngress {
            ingress: DockerIngressHandle,
            name: String,
        },
        WithdrawProjection {
            sources: SourceProjection,
            name: String,
        },
        UnwindCarrier {
            carrier: CredentialCarrier,
        },
        ReleaseStorage {
            volumes: PersistentVolumeStore,
            name: String,
            storage: StorageAttachmentRequest,
        },
    }

    pub(super) struct CreateUnwind(Kind);

    pub(super) enum Output {
        FailureInspect(Result<(StorageEvidence, String), &'static str>),
        OkFlag(bool),
        Carrier(Result<(), &'static str>, CredentialCarrier),
    }

    impl CreateUnwind {
        pub(super) fn failure_inspect(
            deps: &SandboxWorkerDeps,
            has_live_sandbox_named: bool,
            storage: &StorageAttachmentRequest,
        ) -> Self {
            Self(Kind::FailureInspect {
                volumes: deps.persistent_volumes.clone(),
                has_no_live: !has_live_sandbox_named,
                storage: storage.clone(),
            })
        }

        pub(super) fn close_ingress(deps: &SandboxWorkerDeps, name: &str) -> Option<Self> {
            deps.docker_ingress.clone().map(|ingress| {
                Self(Kind::CloseIngress {
                    ingress,
                    name: name.to_owned(),
                })
            })
        }

        pub(super) fn withdraw_projection(deps: &SandboxWorkerDeps, name: &str) -> Option<Self> {
            deps.source_projection.clone().map(|sources| {
                Self(Kind::WithdrawProjection {
                    sources,
                    name: name.to_owned(),
                })
            })
        }

        pub(super) fn unwind_carrier(
            _deps: &SandboxWorkerDeps,
            carrier: CredentialCarrier,
        ) -> Self {
            Self(Kind::UnwindCarrier { carrier })
        }

        pub(super) fn release_storage(
            deps: &SandboxWorkerDeps,
            name: &str,
            storage: &StorageAttachmentRequest,
        ) -> Self {
            Self(Kind::ReleaseStorage {
                volumes: deps.persistent_volumes.clone(),
                name: name.to_owned(),
                storage: storage.clone(),
            })
        }

        fn label(&self) -> &'static str {
            match &self.0 {
                Kind::FailureInspect { .. } => "sandbox-create-failure-inspect",
                Kind::CloseIngress { .. } => "sandbox-unwind-ingress",
                Kind::WithdrawProjection { .. } => "sandbox-unwind-projection",
                Kind::UnwindCarrier { .. } => "sandbox-unwind-carrier",
                Kind::ReleaseStorage { .. } => "sandbox-unwind-storage",
            }
        }

        fn execute(self) -> Output {
            match self.0 {
                Kind::FailureInspect {
                    volumes,
                    has_no_live,
                    storage,
                } => {
                    Output::FailureInspect(inspect_create_failure(&volumes, has_no_live, &storage))
                }
                Kind::CloseIngress { ingress, name } => Output::OkFlag(matches!(
                    ingress.close(&name),
                    Ok(Some(closed)) if closed.containers.is_empty() && closed.native_id.is_none()
                )),
                Kind::WithdrawProjection { sources, name } => Output::OkFlag(
                    sources
                        .withdraw(&name)
                        .and_then(|()| sources.require_absent(&name))
                        .is_ok(),
                ),
                Kind::UnwindCarrier { mut carrier } => {
                    let res = carrier
                        .withdraw_sources()
                        .and_then(|()| carrier.remove_after_absence());
                    Output::Carrier(res, carrier)
                }
                Kind::ReleaseStorage {
                    mut volumes,
                    name,
                    storage,
                } => Output::OkFlag(
                    volumes
                        .release_unsubmitted_writer(
                            &WriterAbsenceProof::for_sandbox(&name),
                            &storage,
                        )
                        .is_ok(),
                ),
            }
        }

        pub(super) async fn run(self, handle: &AttemptHandle<true>) -> Result<Output, String> {
            let label = self.label();
            handle
                .run_create_unwind(label, move || self.execute())
                .await
        }
    }
}

async fn classify_pre_dispatch_storage_failure<T>(
    deps: &SandboxWorkerDeps,
    handle: &AttemptHandle<true>,
    has_live_sandbox_named: bool,
    storage: &StorageAttachmentRequest,
) -> IssueResult<T> {
    #[cfg(test)]
    crate::exec_core::test_points::hit_after_layout_refusal_async().await;
    let action =
        create_unwind::CreateUnwind::failure_inspect(deps, has_live_sandbox_named, storage);
    match action.run(handle).await {
        Ok(create_unwind::Output::FailureInspect(Ok((storage_evidence, outcome_digest)))) => {
            IssueResult::ProvedPreDispatchFailure {
                cause: "effect_failed".to_owned(),
                storage_evidence,
                outcome_digest,
            }
        }
        Ok(create_unwind::Output::FailureInspect(Err(reason))) => IssueResult::Uncertain {
            what: reason.to_owned(),
            inspection: "required".to_owned(),
        },
        Ok(_) | Err(_) => IssueResult::Uncertain {
            what: "sandbox create worker panicked".to_owned(),
            inspection: "required".to_owned(),
        },
    }
}

async fn unwind_pre_gateway_create(
    deps: &SandboxWorkerDeps,
    handle: &AttemptHandle<true>,
    name: &str,
    storage: &StorageAttachmentRequest,
    carrier: &mut Option<CredentialCarrier>,
    facts: &RetainedCleanupFacts,
) -> bool {
    let mut all_ok = true;
    if facts.ingress_admitted
        && let Some(action) = create_unwind::CreateUnwind::close_ingress(deps, name)
        && !matches!(
            action.run(handle).await,
            Ok(create_unwind::Output::OkFlag(true))
        )
    {
        all_ok = false;
    }
    if facts.projection_prepared
        && let Some(action) = create_unwind::CreateUnwind::withdraw_projection(deps, name)
        && !matches!(
            action.run(handle).await,
            Ok(create_unwind::Output::OkFlag(true))
        )
    {
        all_ok = false;
    }
    if let Some(taken_carrier) = carrier.take() {
        match create_unwind::CreateUnwind::unwind_carrier(deps, taken_carrier)
            .run(handle)
            .await
        {
            Ok(create_unwind::Output::Carrier(Ok(()), _)) => {}
            Ok(create_unwind::Output::Carrier(Err(_), back)) => {
                *carrier = Some(back);
                all_ok = false;
            }
            Ok(_) | Err(_) => {
                all_ok = false;
            }
        }
    }
    if facts.storage_attached
        && !matches!(
            create_unwind::CreateUnwind::release_storage(deps, name, storage)
                .run(handle)
                .await,
            Ok(create_unwind::Output::OkFlag(true))
        )
    {
        all_ok = false;
    }
    all_ok
}

enum PhysicalStopStep {
    Deleted { resource_summary: Option<Value> },
    Pending { shared_host_dead: bool },
}

/// Whether a part that every Stop on this Host needs has failed. Only that ends the Epoch.
fn shared_stop_parts_failed(
    docker_ingress: &Option<DockerIngressHandle>,
    source_projection: &Option<SourceProjection>,
    #[cfg(test)] fixture_stop_cgroup_root: &Option<PathBuf>,
) -> bool {
    #[cfg(test)]
    let has_sources = source_projection.is_some() || fixture_stop_cgroup_root.is_none();
    #[cfg(not(test))]
    let has_sources = true;
    docker_ingress
        .as_ref()
        .is_none_or(|ingress| !ingress.is_live())
        || (has_sources
            && source_projection
                .as_ref()
                .is_none_or(|sources| sources.require_closed_gate().is_err()))
}

struct PhysicalStopPorts<'a> {
    client: &'a NanoHostOpenShellClient,
    persistent_volumes: &'a PersistentVolumeStore,
    docker_socket: &'a PathBuf,
    run_root: &'a PathBuf,
    docker_ingress: &'a Option<DockerIngressHandle>,
    source_projection: &'a Option<SourceProjection>,
    #[cfg(test)]
    fixture_stop_cgroup_root: &'a Option<PathBuf>,
}

#[allow(clippy::too_many_arguments)]
async fn execute_physical_stop_once(
    deps: PhysicalStopPorts<'_>,
    handle: &AttemptHandle,
    name: &str,
    native: Option<&str>,
    storage: &StorageAttachmentRequest,
    carrier: &mut Option<CredentialCarrier>,
    providers: &[StaticProviderBinding],
    ctx: &ExecCtx,
) -> PhysicalStopStep {
    let stop_res: Result<Option<Value>, std::borrow::Cow<'static, str>> = async {
        ctx.check()
            .map_err(|_| "original Sandbox stop allowance ended")?;
        let ingress = deps
            .docker_ingress
            .as_ref()
            .ok_or("Docker admission unavailable")?
            .clone();
        let sources = deps.source_projection.clone();
        #[cfg(not(test))]
        if sources.is_none() {
            return Err("Sandbox source projections unavailable".into());
        }
        #[cfg(test)]
        if sources.is_none() && deps.fixture_stop_cgroup_root.is_none() {
            return Err("Sandbox source projections unavailable".into());
        }

        // Step A: Close Docker ingress for `name` until all in-flight mutations join.
        let closed = loop {
            ctx.check()
                .map_err(|_| "original Sandbox stop allowance ended")?;
            let ingress_c = ingress.clone();
            let name_c = name.to_owned();
            let joined = handle
                .run_blocking("sandbox-stop-close-ingress", move || {
                    ingress_c.close(&name_c)
                })
                .await
                .map_err(|err| match err {
                    BlockingError::Aborted(_) => "original Sandbox stop allowance ended",
                    BlockingError::Failed(_) => "sandbox stop ingress close panicked",
                })??;
            if let Some(closed) = joined {
                break closed;
            }
            ctx.sleep_bounded(Duration::from_millis(20))
                .await
                .map_err(|_| "original Docker mutations remain unproved")?;
        };

        let effective_native = match (native, closed.native_id.as_deref()) {
            (Some(known), Some(seen)) if known != seen => {
                return Err("original native Sandbox identity conflicts".into());
            }
            (Some(known), _) => Some(known),
            (None, Some(seen)) => Some(seen),
            (None, None) => None,
        };
        if effective_native.is_none() && !closed.containers.is_empty() {
            return Err("original native Sandbox identity unavailable".into());
        }
        ctx.check()
            .map_err(|_| "original Sandbox stop allowance ended")?;

        // Step B: Observe private Docker containers + cgroup membership natively async.
        let containers = ctx
            .run_cancellable(StopContainers::observe(
                deps.docker_socket,
                name,
                effective_native,
                closed.containers,
                #[cfg(test)]
                deps.fixture_stop_cgroup_root.as_deref(),
            ))
            .await
            .map_err(|_| "original Sandbox stop allowance ended")??;
        ctx.check()
            .map_err(|_| "original Sandbox stop allowance ended")?;

        // Step C: Bounded pre-delete resource summary observation (single 1s cap from entry context).
        let resource_summary = match effective_native {
            Some(native_id) => {
                crate::observe::Observation::before_delete(
                    handle,
                    deps.docker_socket,
                    native_id,
                    name,
                )
                .await
            }
            None => None,
        };

        // Step D: Freeze cgroups, withdraw sources + carrier, kill+join cgroups, remove carrier, prove absence.
        ctx.check()
            .map_err(|_| "original Sandbox stop allowance ended")?;
        let containers = Arc::new(containers);
        {
            let c = Arc::clone(&containers);
            let ctx_c = ctx.clone();
            handle
                .run_blocking("sandbox-stop-freeze", move || c.freeze_with_ctx(&ctx_c))
                .await
                .map_err(|err| match err {
                    BlockingError::Aborted(_) => "original Sandbox stop allowance ended",
                    BlockingError::Failed(_) => "sandbox stop freeze panicked",
                })??;
        }
        ctx.check()
            .map_err(|_| "original Sandbox stop allowance ended")?;
        if let Some(sources_c) = sources.clone() {
            let name_c = name.to_owned();
            handle
                .run_blocking("sandbox-stop-withdraw-sources", move || {
                    sources_c.withdraw(&name_c)
                })
                .await
                .map_err(|err| match err {
                    BlockingError::Aborted(_) => "original Sandbox stop allowance ended",
                    BlockingError::Failed(_) => "sandbox stop source withdraw panicked",
                })??;
        }
        if let Some(taken_carrier) = carrier.take() {
            let (returned, res) = handle
                .run_blocking_with_loan("sandbox-stop-withdraw-carrier", taken_carrier, |c| {
                    c.withdraw_sources()
                })
                .await;
            *carrier = Some(returned);
            res.map_err(|err| match err {
                BlockingError::Aborted(_) => "original Sandbox stop allowance ended",
                BlockingError::Failed(_) => "sandbox stop carrier withdraw panicked",
            })??;
        }
        ctx.check()
            .map_err(|_| "original Sandbox stop allowance ended")?;
        {
            let c = Arc::clone(&containers);
            let ctx_c = ctx.clone();
            handle
                .run_blocking("sandbox-stop-kill-join", move || {
                    c.kill_join_with_ctx(&ctx_c)
                })
                .await
                .map_err(|err| match err {
                    BlockingError::Aborted(_) => "original Sandbox stop allowance ended",
                    BlockingError::Failed(_) => "sandbox stop kill panicked",
                })??;
        }
        ctx.check()
            .map_err(|_| "original Sandbox stop allowance ended")?;
        if let Some(taken_carrier) = carrier.take() {
            let (returned, res) = handle
                .run_blocking_with_loan("sandbox-stop-remove-carrier", taken_carrier, |c| {
                    c.remove_after_absence()
                })
                .await;
            match res {
                Ok(Ok(())) => {}
                Ok(Err(err)) => {
                    *carrier = Some(returned);
                    return Err(err.into());
                }
                Err(BlockingError::Aborted(_)) => {
                    *carrier = Some(returned);
                    return Err("original Sandbox stop allowance ended".into());
                }
                Err(BlockingError::Failed(_)) => {
                    *carrier = Some(returned);
                    return Err("sandbox stop carrier removal panicked".into());
                }
            }
        }
        if let Some(sources_c) = sources.clone() {
            let name_c = name.to_owned();
            let run_root = deps.run_root.clone();
            handle
                .run_blocking("sandbox-stop-require-absent", move || {
                    sources_c.require_absent(&name_c)?;
                    sources_c.require_carrier_absent(&run_root, &name_c)
                })
                .await
                .map_err(|err| match err {
                    BlockingError::Aborted(_) => "original Sandbox stop allowance ended",
                    BlockingError::Failed(_) => "sandbox stop source check panicked",
                })??;
        }
        ctx.check()
            .map_err(|_| "original Sandbox stop allowance ended")?;
        containers.remove_and_prove_with_ctx(ctx).await?;
        ctx.check()
            .map_err(|_| "original Sandbox stop allowance ended")?;

        // Step E: Detach persistent volume writer.
        {
            let mut volumes = deps.persistent_volumes.clone();
            let name_c = name.to_owned();
            let storage_c = storage.clone();
            handle
                .run_blocking("sandbox-stop-detach-volume", move || {
                    volumes.detach_stopped_writer(&name_c, &storage_c)
                })
                .await
                .map_err(|err| match err {
                    BlockingError::Aborted(_) => "original Sandbox stop allowance ended",
                    BlockingError::Failed(_) => "sandbox stop volume detach panicked",
                })??;
        }

        // Step F: Remove static providers after exact Sandbox absence.
        if !providers.is_empty() {
            ctx.check()
                .map_err(|_| "original Sandbox stop allowance ended")?;
            deps.client
                .remove_static_providers_with_ctx(ctx, providers)
                .await
                .map_err(|_| "Sandbox Provider cleanup unproved")?;
        }

        ctx.check()
            .map_err(|_| "original Sandbox stop allowance ended")?;
        Ok(resource_summary)
    }
    .await;

    match stop_res {
        Ok(resource_summary) => PhysicalStopStep::Deleted { resource_summary },
        Err(stage) => {
            eprintln!("nanohost Sandbox stop pending: {stage}");
            // If the attempt context already ended (T22 cancel, deadline, or epoch fence),
            // return immediately without queueing a fallback blocking job or misclassifying
            // a cancelled/expired Stop as a new shared-host Epoch fault.
            if ctx.check().is_err() {
                return PhysicalStopStep::Pending {
                    shared_host_dead: false,
                };
            }
            let shared_host_dead = shared_stop_parts_failed(
                deps.docker_ingress,
                deps.source_projection,
                #[cfg(test)]
                deps.fixture_stop_cgroup_root,
            );
            if !shared_host_dead && let Some(ingress) = deps.docker_ingress.clone() {
                let name_c = name.to_owned();
                let _ = handle
                    .run_blocking("sandbox-stop-close-fallback", move || {
                        let _ = ingress.close(&name_c);
                    })
                    .await;
            }
            PhysicalStopStep::Pending { shared_host_dead }
        }
    }
}

/// Executes one `sandbox.release` (Stop) attempt via `GuardedMutation`, `&ExecCtx`, `SharedReceiptStore`,
/// lent `carrier` + `bridge`, and `OwnerControlBridge` (D1–D8, O3, W8).
#[allow(dead_code)]
async fn run_sandbox_stop_attempt(
    deps: SandboxStopWorkerDeps,
    grant: AttemptGrant,
    mut loans: AttemptLoans,
    handle: AttemptHandle,
) -> AttemptWorkResult {
    let mut observation = start_effect_observation("sandbox.release", &deps.startup_context);
    let result = run_sandbox_stop_inner(&deps, &grant, &mut loans, &handle).await;
    finish_effect_observation(&mut observation, &result.outcome);
    result
}

async fn run_sandbox_stop_inner(
    deps: &SandboxStopWorkerDeps,
    grant: &AttemptGrant,
    loans: &mut AttemptLoans,
    handle: &AttemptHandle,
) -> AttemptWorkResult {
    let spec = match crate::contract::Contract::parse_sandbox_spec(&grant.spec) {
        Ok(spec) => spec,
        Err(reason) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Unknown {
                    what: "sandbox_release_failed".to_owned(),
                    inspection: "epoch_replacement_required".to_owned(),
                    detail: Some(json!({ "cause": reason })),
                },
                returns: AttemptReturns {
                    sandbox_id: loans.sandbox_id.take(),
                    carrier: loans.carrier.take(),
                    bridge: loans.bridge.take(),
                    late_native_id: None,
                    cleanup_facts: None,
                },
                residue: AttemptResidue::Unknown,
                proof: None,
            };
        }
    };

    if spec.origin_physical_epoch != deps.physical_epoch {
        // U3: a different Epoch NEVER produces a local absence proof (no EpochReplacement /
        // OperatorFence fabrication from prior-Epoch Create failure or Epoch names).
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Unknown {
                what: "sandbox_stop_epoch_mismatch".to_owned(),
                inspection: "epoch_replacement_required".to_owned(),
                detail: Some(json!({
                    "originPhysicalEpoch": spec.origin_physical_epoch,
                    "observingPhysicalEpoch": deps.physical_epoch,
                })),
            },
            returns: AttemptReturns {
                sandbox_id: loans.sandbox_id.take(),
                carrier: loans.carrier.take(),
                bridge: loans.bridge.take(),
                late_native_id: None,
                cleanup_facts: None,
            },
            residue: AttemptResidue::Unknown,
            proof: None,
        };
    }

    let addr_input = json!({
        "backendSessionId": spec.backend_session_id,
        "incarnationId": spec.incarnation_id,
        "packageSnapshotId": spec.package_snapshot_id,
        "sandboxId": spec.sandbox_id,
    });
    let Some((_, locator)) = crate::contract::Contract::command_address(&addr_input) else {
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Unknown {
                what: "sandbox_release_failed".to_owned(),
                inspection: "epoch_replacement_required".to_owned(),
                detail: Some(json!({ "failureCode": "effect_failed" })),
            },
            returns: AttemptReturns {
                sandbox_id: loans.sandbox_id.take(),
                carrier: loans.carrier.take(),
                bridge: loans.bridge.take(),
                late_native_id: None,
                cleanup_facts: None,
            },
            residue: AttemptResidue::Unknown,
            proof: None,
        };
    };

    let stop_key = crate::exec_core::ReceiptStore::stop_key(
        spec.delete_request_id.clone(),
        spec.sandbox_id.clone(),
        spec.incarnation_id.clone(),
    );

    // AS-13 / O3 / W8 / T22 / H-P6: Read settled Stop receipt directly from the store's
    // in-memory index FIRST — even if Epoch is invalidated or the attempt pool is saturated,
    // an already-established durable ExactStop proof answers immediately with zero pool task.
    let initial_state = match GuardedMutation::readback(&deps.receipts, &stop_key) {
        Ok(ReadbackEvidence::Settled(SettledReceiptEvidence::StopDeleted {
            ref storage_ref,
            ref scope_digest,
            attachment_generation,
            ref outcome_digest,
        })) if !outcome_digest.is_empty() => {
            let writer_observation =
                stopped_writer_projection(storage_ref, scope_digest, attachment_generation);
            match StopContainers::mint_exact_stop_proof(
                &spec,
                &deps.physical_epoch,
                writer_observation,
                None,
            ) {
                Ok(proof) => {
                    return AttemptWorkResult {
                        outcome: ExecutorOutcome::Absent { proof },
                        returns: AttemptReturns {
                            sandbox_id: loans.sandbox_id.take(),
                            carrier: loans.carrier.take(),
                            bridge: loans.bridge.take(),
                            late_native_id: None,
                            cleanup_facts: None,
                        },
                        residue: AttemptResidue::None,
                        proof: None,
                    };
                }
                Err(reason) => {
                    return AttemptWorkResult {
                        outcome: ExecutorOutcome::Unknown {
                            what: reason.to_owned(),
                            inspection: "epoch_replacement_required".to_owned(),
                            detail: None,
                        },
                        returns: AttemptReturns {
                            sandbox_id: loans.sandbox_id.take(),
                            carrier: loans.carrier.take(),
                            bridge: loans.bridge.take(),
                            late_native_id: None,
                            cleanup_facts: None,
                        },
                        residue: AttemptResidue::Unknown,
                        proof: None,
                    };
                }
            }
        }
        Ok(state) => state,
        Err(_) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Unknown {
                    what: "sandbox_release_failed".to_owned(),
                    inspection: "epoch_replacement_required".to_owned(),
                    detail: None,
                },
                returns: AttemptReturns {
                    sandbox_id: loans.sandbox_id.take(),
                    carrier: loans.carrier.take(),
                    bridge: loans.bridge.take(),
                    late_native_id: None,
                    cleanup_facts: None,
                },
                residue: AttemptResidue::Unknown,
                proof: None,
            };
        }
    };

    if let Err(abort) = grant.ctx.check() {
        return AttemptWorkResult {
            outcome: abort_outcome(false, true, abort, true),
            returns: AttemptReturns {
                sandbox_id: loans.sandbox_id.take(),
                carrier: loans.carrier.take(),
                bridge: loans.bridge.take(),
                late_native_id: None,
                cleanup_facts: None,
            },
            residue: AttemptResidue::Unknown,
            proof: None,
        };
    }

    // Step 1: Run guarded Stop admission / pending recovery + bridge close + physical absence proof.
    // H-P2: always derive Stop storage targets from the admitted spec (never override from facts).
    // D6 / H-P4: bridge close runs strictly inside `issue_sandbox_stop` AFTER receipt admission
    // and final `ctx.check()`, so cancellation/T22 during receipt wait returns `bridge` untouched.
    let parsed_targets: Vec<StorageTargetBinding> = spec
        .storage
        .targets
        .iter()
        .map(|row| StorageTargetBinding {
            target: row.target.clone(),
            volume_ref: row.volume_ref.clone(),
        })
        .collect();
    let storage_req = StorageAttachmentRequest {
        storage_ref: spec.storage.storage_ref.clone(),
        scope_digest: spec.storage.scope_digest.clone(),
        attachment_generation: spec.storage.attachment_generation,
        layout_digest: spec.storage.layout_digest.clone(),
        targets: parsed_targets,
    };
    let carrier_handle = loans.carrier.take();
    let mut carrier = carrier_handle
        .as_ref()
        .and_then(|h| deps.vault.take_carrier(h));
    let bridge_handle = loans.bridge.take();
    let mut bridge = bridge_handle
        .as_ref()
        .and_then(|h| deps.vault.take_bridge(h));
    let providers_ref: &[StaticProviderBinding] = &loans.static_provider_bindings;
    let returned_sandbox_id = loans.sandbox_id.take();
    let native_id = grant
        .sandbox_facts
        .as_ref()
        .and_then(|f| f.native_id.clone());

    let disposition = match initial_state {
        ReadbackEvidence::PendingAdmitted => {
            let carrier_ref = &mut carrier;
            let bridge_ref = &mut bridge;
            let spec_ref = &spec;
            let locator_ref = &locator;
            let storage_ref_req = &storage_req;
            let native_ref = native_id.as_deref();
            GuardedMutation::recover_pending_async(&grant.ctx, &deps.receipts, stop_key, |ctx| {
                let ctx = ctx.clone();
                async move {
                    issue_sandbox_stop(
                        deps,
                        handle,
                        spec_ref,
                        locator_ref,
                        storage_ref_req,
                        native_ref,
                        carrier_ref,
                        bridge_ref,
                        providers_ref,
                        &ctx,
                    )
                    .await
                }
            })
            .await
        }
        ReadbackEvidence::Absent | ReadbackEvidence::Settled(_) => {
            let carrier_ref = &mut carrier;
            let bridge_ref = &mut bridge;
            let spec_ref = &spec;
            let locator_ref = &locator;
            let storage_ref_req = &storage_req;
            let native_ref = native_id.as_deref();
            GuardedMutation::guarded_with_receipt(
                &grant.ctx,
                &deps.receipts,
                stop_key,
                |ctx| {
                    let ctx = ctx.clone();
                    async move {
                        if let Err(abort) = ctx.check() {
                            return ValidateDecision::Refused {
                                cause: abort.to_string(),
                            };
                        }
                        ValidateDecision::Proceed(())
                    }
                },
                |ctx, ()| {
                    let ctx = ctx.clone();
                    async move {
                        issue_sandbox_stop(
                            deps,
                            handle,
                            spec_ref,
                            locator_ref,
                            storage_ref_req,
                            native_ref,
                            carrier_ref,
                            bridge_ref,
                            providers_ref,
                            &ctx,
                        )
                        .await
                    }
                },
            )
            .await
        }
    };

    let returned_carrier = match (carrier_handle, carrier) {
        (Some(handle), Some(c)) => {
            deps.vault.restore_carrier(&handle, c);
            Some(handle)
        }
        _ => None,
    };
    let returned_bridge = match (bridge_handle, bridge) {
        (Some(handle), Some(b)) => {
            deps.vault.restore_bridge(&handle, b);
            Some(handle)
        }
        _ => None,
    };
    let returns = AttemptReturns {
        sandbox_id: returned_sandbox_id.or_else(|| Some(spec.sandbox_id.clone())),
        carrier: returned_carrier,
        bridge: returned_bridge,
        late_native_id: None,
        cleanup_facts: None,
    };

    match disposition.into_kind() {
        DispositionKind::ProvedOutcome { value, replayed } => {
            let proof = match (value, replayed) {
                (Some(proof), _) => proof,
                (
                    None,
                    Some(SettledReceiptEvidence::StopDeleted {
                        ref storage_ref,
                        ref scope_digest,
                        attachment_generation,
                        ..
                    }),
                ) => {
                    let writer_observation =
                        stopped_writer_projection(storage_ref, scope_digest, attachment_generation);
                    match StopContainers::mint_exact_stop_proof(
                        &spec,
                        &deps.physical_epoch,
                        writer_observation,
                        None,
                    ) {
                        Ok(proof) => proof,
                        Err(reason) => {
                            return AttemptWorkResult {
                                outcome: ExecutorOutcome::Unknown {
                                    what: reason.to_owned(),
                                    inspection: "epoch_replacement_required".to_owned(),
                                    detail: None,
                                },
                                returns,
                                residue: AttemptResidue::Unknown,
                                proof: None,
                            };
                        }
                    }
                }
                _ => {
                    return AttemptWorkResult {
                        outcome: ExecutorOutcome::Unknown {
                            what: "sandbox_release_failed".to_owned(),
                            inspection: "epoch_replacement_required".to_owned(),
                            detail: None,
                        },
                        returns,
                        residue: AttemptResidue::Unknown,
                        proof: None,
                    };
                }
            };
            AttemptWorkResult {
                outcome: ExecutorOutcome::Absent { proof },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            }
        }
        DispositionKind::EpochFault { reason } => {
            // U6: single EpochOwner::close closes permits, revokes material, and wakes monitor directly.
            grant.ctx.invalidate_epoch(reason.clone());
            deps.trigger_epoch_fence(crate::epoch_runtime::EpochFault::DeleteOutcomeUncertain)
                .await;
            AttemptWorkResult {
                outcome: ExecutorOutcome::Unknown {
                    what: reason,
                    inspection: "epoch_replacement_required".to_owned(),
                    detail: None,
                },
                returns,
                residue: AttemptResidue::Unknown,
                proof: None,
            }
        }
        DispositionKind::PendingRecovery {
            what, inspection, ..
        } => AttemptWorkResult {
            outcome: ExecutorOutcome::Unknown {
                what,
                inspection,
                detail: None,
            },
            returns,
            residue: AttemptResidue::Unknown,
            proof: None,
        },
        DispositionKind::NoIssue { abort, cause, .. } => AttemptWorkResult {
            outcome: if let Some(abort) = abort {
                abort_outcome(false, true, abort, true)
            } else {
                ExecutorOutcome::Unknown {
                    what: "sandbox_release_failed".to_owned(),
                    inspection: "epoch_replacement_required".to_owned(),
                    detail: Some(json!({ "cause": cause })),
                }
            },
            returns,
            residue: AttemptResidue::Unknown,
            proof: None,
        },
        DispositionKind::PartialWork { cause, .. } => AttemptWorkResult {
            outcome: ExecutorOutcome::Unknown {
                what: cause,
                inspection: "epoch_replacement_required".to_owned(),
                detail: None,
            },
            returns,
            residue: AttemptResidue::Unknown,
            proof: None,
        },
    }
}

#[allow(clippy::too_many_arguments)]
async fn issue_sandbox_stop(
    deps: &SandboxStopWorkerDeps,
    handle: &AttemptHandle,
    spec: &HostSandboxObjectSpec,
    locator: &str,
    storage_req: &StorageAttachmentRequest,
    native_id: Option<&str>,
    carrier_slot: &mut Option<CredentialCarrier>,
    bridge_slot: &mut Option<crate::epoch_runtime::OpenSandboxBridge>,
    providers: &[StaticProviderBinding],
    ctx: &ExecCtx,
) -> IssueResult<ExactStopProof> {
    if ctx.check().is_err() {
        return IssueResult::Uncertain {
            what: "sandbox_stop_aborted_before_issue".to_owned(),
            inspection: "epoch_replacement_required".to_owned(),
        };
    }
    if let Some(bridge) = bridge_slot.take() {
        let close_req_id = spec
            .bridge_close_request_id
            .as_deref()
            .unwrap_or(&spec.delete_request_id)
            .to_owned();
        deps.vault
            .close_bridge_with_ctx(
                &deps.client,
                ctx,
                &close_req_id,
                &spec.lease_id,
                locator,
                bridge,
            )
            .await;
    }
    let mut created_nothing = false;
    if native_id.is_none() {
        match deps.receipts.settled_unmaterialized_create_evidence(
            &spec.create_request_id,
            &spec.origin_physical_epoch,
            &spec.lease_id,
            &spec.sandbox_id,
            &spec.incarnation_id,
            &spec.storage.storage_ref,
            spec.storage.attachment_generation,
        ) {
            Ok(Some(StorageEvidence::NotTouched | StorageEvidence::PriorAvailable)) => {
                return build_exact_stop_issue_result(
                    deps,
                    spec,
                    &spec.storage.storage_ref,
                    &spec.storage.scope_digest,
                    spec.storage.attachment_generation,
                    None,
                );
            }
            // R6: a rejected Create that touched storage/Gateway requires historical re-proof.
            Ok(Some(StorageEvidence::DetachedAvailable)) => created_nothing = true,
            Ok(_) => {}
            Err(_) => {
                return IssueResult::Uncertain {
                    what: "sandbox_stop_create_evidence_uncertain".to_owned(),
                    inspection: "original_key_recovery_required".to_owned(),
                };
            }
        }
    }

    let mut native_id = native_id.map(str::to_owned);
    loop {
        if let Err(abort) = ctx.check() {
            return unproved_stop(abort);
        }
        let step = if created_nothing {
            match reprove_rejected_create(deps, handle, spec, locator, storage_req, ctx).await {
                Ok(RejectedReproof::Absent) => PhysicalStopStep::Deleted {
                    resource_summary: None,
                },
                Ok(RejectedReproof::Present(found_id)) => {
                    created_nothing = false;
                    native_id = Some(found_id);
                    continue;
                }
                Err(reason) => {
                    eprintln!("nanohost rejected Create stop re-proof pending: {reason}");
                    PhysicalStopStep::Pending {
                        shared_host_dead: shared_stop_parts_failed(
                            &deps.docker_ingress,
                            &deps.source_projection,
                            #[cfg(test)]
                            &deps.fixture_stop_cgroup_root,
                        ),
                    }
                }
            }
        } else {
            if native_id.is_none() {
                native_id = find_open_create(deps, spec, ctx).await;
            }
            execute_physical_stop_once(
                PhysicalStopPorts {
                    client: &deps.client,
                    persistent_volumes: &deps.persistent_volumes,
                    docker_socket: &deps.docker_socket,
                    run_root: &deps.run_root,
                    docker_ingress: &deps.docker_ingress,
                    source_projection: &deps.source_projection,
                    #[cfg(test)]
                    fixture_stop_cgroup_root: &deps.fixture_stop_cgroup_root,
                },
                handle,
                locator,
                native_id.as_deref(),
                storage_req,
                carrier_slot,
                providers,
                ctx,
            )
            .await
        };
        match step {
            PhysicalStopStep::Deleted { resource_summary } => {
                // U4: standing bootstrap monitor & static providers stay with HostControl and are
                // discarded/cleared on the owner when T20 Absent settles (T22 can never lose them).
                return build_exact_stop_issue_result(
                    deps,
                    spec,
                    &storage_req.storage_ref,
                    &storage_req.scope_digest,
                    storage_req.attachment_generation,
                    resource_summary,
                );
            }
            PhysicalStopStep::Pending {
                shared_host_dead: true,
            } => {
                if let Err(abort) = ctx.check() {
                    return unproved_stop(abort);
                }
                return IssueResult::EpochFault {
                    reason: "sandbox_stop_epoch_fault".to_owned(),
                };
            }
            PhysicalStopStep::Pending {
                shared_host_dead: false,
            } => {
                if let Err(abort) = ctx.sleep_bounded(Duration::from_millis(250)).await {
                    return unproved_stop(abort);
                }
            }
        }
    }
}

/// The result of a Stop whose allowance ended before the proof. It holds this Sandbox only.
fn unproved_stop(abort: ExecAbortReason) -> IssueResult<ExactStopProof> {
    IssueResult::Uncertain {
        what: match abort {
            ExecAbortReason::Cancelled => "sandbox_stop_cancelled",
            ExecAbortReason::DeadlineExceeded => "sandbox_stop_pending_deadline",
            ExecAbortReason::EpochFailed => "sandbox_stop_epoch_fault",
        }
        .to_owned(),
        inspection: "epoch_replacement_required".to_owned(),
    }
}

/// Asks the Gateway for the Sandbox of a Create that has no proved result, by the address of that
/// Create. An answer names the Sandbox to stop. No answer proves nothing.
async fn find_open_create(
    deps: &SandboxStopWorkerDeps,
    spec: &HostSandboxObjectSpec,
    ctx: &ExecCtx,
) -> Option<String> {
    let scope = ProviderScope {
        gateway: deps.client.endpoint(),
        workspace: crate::contract::Contract::GATEWAY_WORKSPACE,
        host_epoch: &deps.physical_epoch,
    };
    let mut rows = [IncarnationRow {
        scope,
        incarnation: &spec.incarnation_id,
        mapping_version: 1,
        create_intent: &spec.create_request_id,
        native_id: None,
        attachment_generation: spec.storage.attachment_generation,
        stopped: false,
    }];
    let address = BoundAddress::from_rows(scope, &mut rows, &spec.incarnation_id).ok()?;
    let found = deps.client.inspect_incarnation_with_ctx(ctx, &address);
    found.await.ok().flatten().map(|sandbox| sandbox.id)
}

enum RejectedReproof {
    Absent,
    Present(String),
}

/// Proves again that a rejected Create left nothing: Docker ingress closed, no Sandbox at the
/// Gateway, no container, and no writer on the volume. If a native Sandbox identity appears at
/// ingress or Gateway, switches Stop onto the physical stop path for that Sandbox.
async fn reprove_rejected_create(
    deps: &SandboxStopWorkerDeps,
    handle: &AttemptHandle,
    spec: &HostSandboxObjectSpec,
    locator: &str,
    storage_req: &StorageAttachmentRequest,
    ctx: &ExecCtx,
) -> Result<RejectedReproof, &'static str> {
    ctx.check()
        .map_err(|_| "original Sandbox stop re-proof allowance ended")?;
    let ingress = deps
        .docker_ingress
        .as_ref()
        .ok_or("Docker admission unavailable")?
        .clone();
    let name_c = locator.to_owned();
    let closed = handle
        .run_blocking("sandbox-stop-reprove-ingress", move || {
            ingress.closed_mutations(&name_c)
        })
        .await
        .map_err(|err| match err {
            BlockingError::Aborted(_) => "original Sandbox stop re-proof allowance ended",
            BlockingError::Failed(_) => "sandbox stop re-proof ingress panicked",
        })??
        .ok_or("original Docker mutations remain unproved")?;
    ctx.check()
        .map_err(|_| "original Sandbox stop re-proof allowance ended")?;
    let scope = ProviderScope {
        gateway: deps.client.endpoint(),
        workspace: crate::contract::Contract::GATEWAY_WORKSPACE,
        host_epoch: &deps.physical_epoch,
    };
    let mut rows = [IncarnationRow {
        scope,
        incarnation: &spec.incarnation_id,
        mapping_version: 1,
        create_intent: &spec.create_request_id,
        native_id: None,
        attachment_generation: spec.storage.attachment_generation,
        stopped: true,
    }];
    let address = BoundAddress::from_rows(scope, &mut rows, &spec.incarnation_id)
        .map_err(|_| "rejected Create stop address conflicts")?;
    let observed = deps
        .client
        .observe_create_rejection_scope_with_ctx(ctx, &address)
        .await?;
    if let (Some(seen), Some(sandbox)) = (closed.native_id.as_deref(), observed.as_ref())
        && seen != sandbox.id
    {
        return Err("original native Sandbox identity conflicts");
    }
    if let Some(sandbox) = observed {
        return Ok(RejectedReproof::Present(sandbox.id));
    }
    if let Some(seen) = closed.native_id {
        return Ok(RejectedReproof::Present(seen));
    }
    if !closed.containers.is_empty() {
        return Err("rejected Create has retained Docker mutations");
    }
    #[cfg(not(test))]
    if deps.source_projection.is_none() {
        return Err("Sandbox source projections unavailable");
    }
    #[cfg(test)]
    if deps.source_projection.is_none() && deps.fixture_stop_cgroup_root.is_none() {
        return Err("Sandbox source projections unavailable");
    }
    if let Some(sources) = deps.source_projection.clone() {
        let name_c = locator.to_owned();
        let run_root = deps.run_root.clone();
        handle
            .run_blocking("sandbox-stop-reprove-sources", move || {
                sources.require_absent(&name_c)?;
                sources.require_carrier_absent(&run_root, &name_c)
            })
            .await
            .map_err(|err| match err {
                BlockingError::Aborted(_) => "original Sandbox stop re-proof allowance ended",
                BlockingError::Failed(_) => "sandbox stop re-proof source check panicked",
            })??;
    }
    ctx.check()
        .map_err(|_| "original Sandbox stop re-proof allowance ended")?;
    ctx.run_cancellable(async {
        StopContainers::observe(
            &deps.docker_socket,
            locator,
            None,
            closed.containers,
            #[cfg(test)]
            deps.fixture_stop_cgroup_root.as_deref(),
        )
        .await?
        .prove_absent()
        .await
    })
    .await
    .map_err(|_| "original Sandbox stop re-proof allowance ended")??;
    ctx.check()
        .map_err(|_| "original Sandbox stop re-proof allowance ended")?;
    let volumes = deps.persistent_volumes.clone();
    let name_c = locator.to_owned();
    let storage_c = storage_req.clone();
    handle
        .run_blocking("sandbox-stop-reprove-writer", move || {
            volumes.require_stopped_writer_detached(&name_c, &storage_c)
        })
        .await
        .map_err(|err| match err {
            BlockingError::Aborted(_) => "original Sandbox stop re-proof allowance ended",
            BlockingError::Failed(_) => "sandbox stop re-proof volume check panicked",
        })??;
    Ok(RejectedReproof::Absent)
}

fn build_exact_stop_issue_result(
    deps: &SandboxStopWorkerDeps,
    spec: &HostSandboxObjectSpec,
    storage_ref: &str,
    scope_digest: &str,
    attachment_generation: u64,
    resource_summary: Option<Value>,
) -> IssueResult<ExactStopProof> {
    let writer_observation =
        stopped_writer_projection(storage_ref, scope_digest, attachment_generation);
    let proof_json = json!({
        "state": "deleted",
        "proofKind": "exact",
        "sandboxId": spec.sandbox_id,
        "incarnationId": spec.incarnation_id,
        "originPhysicalEpoch": spec.origin_physical_epoch,
        "observingPhysicalEpoch": deps.physical_epoch,
        "writerObservation": writer_observation,
    });
    let Ok(digest) = crate::exec_core::ReceiptStore::stop_outcome_digest(&proof_json) else {
        return IssueResult::Uncertain {
            what: "sandbox_stop_receipt_settlement_unavailable".to_owned(),
            inspection: "epoch_replacement_required".to_owned(),
        };
    };
    let Ok(proof) = StopContainers::mint_exact_stop_proof(
        spec,
        &deps.physical_epoch,
        writer_observation,
        resource_summary,
    ) else {
        return IssueResult::Uncertain {
            what: "sandbox_stop_epoch_mismatch".to_owned(),
            inspection: "epoch_replacement_required".to_owned(),
        };
    };
    IssueResult::proved_stop_settled(
        proof,
        storage_ref.to_owned(),
        scope_digest.to_owned(),
        attachment_generation,
        digest,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::{
        HostDesiredObject, HostDesiredSet, HostObjectKind, HostObjectWant, HostSessionRef,
    };
    use crate::exec_core::CredentialSelectionContext;
    use crate::exec_core::ReceiptStore;
    use crate::exec_core::StagedTempDir;
    use crate::exec_core::{AttemptRuntime, LaneConfig, SpawnOutcome};
    use crate::exec_core::{Clock, EpochCancelToken, ManualClock};

    fn test_temp_dir(prefix: &str) -> StagedTempDir {
        StagedTempDir::create(&std::env::temp_dir(), prefix).expect("create test temp dir")
    }

    fn test_deps(
        dir: &Path,
        epoch: &str,
    ) -> (
        SandboxWorkerDeps,
        mpsc::UnboundedReceiver<ControlPublicationMsg>,
    ) {
        let context = CredentialSelectionContext {
            identity_id: "id-1".to_owned(),
            deployment_id: "dep-1".to_owned(),
        };
        let store = ReceiptStore::open(
            &dir.join("receipts"),
            &dir.join("volumes"),
            &dir.join("rebuild-marker"),
            &context,
            epoch,
        )
        .expect("open test receipt store");
        let (owner, rx) = OwnerControlBridge::channel();
        let deps = SandboxWorkerDeps {
            physical_epoch: epoch.to_owned(),
            client: NanoHostOpenShellClient::new(
                "http://127.0.0.1:1".to_owned(),
                dir.join("missing-auth"),
            ),
            persistent_volumes: crate::durable_store::tests::test_store(&dir.join("volumes")),
            docker_socket: dir.join("docker.sock"),
            run_root: dir.join("run"),
            mount_namespace: None,
            docker_ingress: None,
            source_projection: None,
            route_projection: OuterRouteProjection::new(),
            receipts: SharedReceiptStore::try_new(store).expect("open shared store"),
            owner,
            vault: StandingResourceVault::new(),
            startup_context: SpanContext::empty_context(),
            fixture_stop_cgroup_root: None,
            fixture_storage_layout: None,
            fixture_storage_failure: None,
            has_s0_docker: false,
        };
        (deps, rx)
    }

    fn valid_sandbox_spec(epoch: &str, incarnation: &str) -> Value {
        let create_input = json!({
            "backendSessionId": incarnation,
            "environment": {},
            "imageDigest": "sha256:0000000000000000000000000000000000000000000000000000000000000001",
            "incarnationId": incarnation,
            "leaseId": "lease-1",
            "packageSnapshotId": "snap-1",
            "policyIntent": { "version": 1, "filesystem": { "readOnly": [], "readWrite": ["/workspace"] } },
            "sandboxId": incarnation,
            "storage": {
                "attachmentGeneration": 1,
                "layoutDigest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "scopeDigest": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                "storageRef": "vol-1",
                "targets": [{ "target": "/workspace", "volumeRef": "main" }]
            }
        });
        let create_req_id = create_request_id(&create_input).expect("canonical create id");
        json!({
            "incarnationId": incarnation,
            "sandboxId": incarnation,
            "attemptId": "lease-1",
            "leaseId": "lease-1",
            "packageSnapshotId": "snap-1",
            "backendSessionId": incarnation,
            "originPhysicalEpoch": epoch,
            "createRequestId": create_req_id,
            "deleteRequestId": "1111111111111111111111111111111111111111111111111111111111111111",
            "imageDigest": "sha256:0000000000000000000000000000000000000000000000000000000000000001",
            "sandboxBindingRef": "sbx-bind-1",
            "sandboxIntegrationBindingRef": "int-bind-1",
            "policyIntent": { "version": 1, "filesystem": { "readOnly": [], "readWrite": ["/workspace"] } },
            "storage": {
                "storageRef": "vol-1",
                "scopeDigest": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                "attachmentGeneration": 1,
                "layoutDigest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "targets": [{ "target": "/workspace", "volumeRef": "main" }]
            },
            "createInput": create_input
        })
    }

    #[tokio::test]
    async fn l4a_sandbox_start_prior_epoch_writes_zero_receipts() {
        let dir = test_temp_dir("l4a-prior");
        let current_epoch = "hepoch_019af584-0000-7abc-8123-456789abcdef";
        let prior_epoch = "hepoch_019af584-0000-7abc-8123-456789abcde0";
        let (deps, _rx) = test_deps(dir.path(), current_epoch);
        let clock = Arc::new(ManualClock::new(1_000));
        let epoch_cancel = EpochCancelToken::new();
        let mut control = HostControl::new(2, clock.clone() as Arc<dyn Clock>, epoch_cancel);
        let (runtime, mut done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));

        let _ = control.step(
            ControlEvent::SessionConnected {
                physical_epoch: current_epoch.to_owned(),
                connection_generation: 1,
                receipt_store_id: "store-1".to_owned(),
            },
            clock.now(),
        );
        let spec = valid_sandbox_spec(prior_epoch, "sbx-prior");
        let desired = HostDesiredSet {
            schema_version: 1,
            revision: 1,
            session: HostSessionRef {
                physical_epoch: current_epoch.to_owned(),
                connection_generation: 1,
            },
            objects: vec![HostDesiredObject {
                id: "sbx-prior".to_owned(),
                kind: HostObjectKind::Sandbox,
                want: HostObjectWant::Run,
                spec,
            }],
        };
        let actions = control.step(ControlEvent::DesiredReceived { desired }, clock.now());
        let (grant, loans) = actions
            .into_iter()
            .find_map(|a| match a {
                ControlAction::SpawnAttempt { grant, loans } => Some((grant, loans)),
                _ => None,
            })
            .expect("spawn sandbox start");

        assert!(matches!(
            runtime.spawn_sandbox_create(grant, loans, move |g, l, h| run_sandbox_start_attempt(
                deps, g, l, h
            )),
            SpawnOutcome::Registered { .. }
        ));
        let notice = done_rx.recv().await.expect("attempt exit");
        assert!(matches!(
            notice.outcome(),
            ExecutorOutcome::Failed { cause, residue: FailureResidue::None, .. }
                if cause == "prior_epoch_receipt"
        ));
    }

    #[tokio::test]
    async fn committed_admission_and_readback_resolve_the_same_create_and_stop_keys() {
        use crate::exec_core::GuardedReceiptAdmission;

        let dir = test_temp_dir("receipt-admission");
        let epoch = "hepoch_019af584-0000-7abc-8123-456789abcdef";
        let inc = "sbxi_019af584-0000-7abc-8123-456789abcdef";
        let other = "sbxi_019af584-0000-7abc-8123-456789abcde0";
        let (deps, _rx) = test_deps(dir.path(), epoch);
        let store = &deps.receipts;
        let spec =
            crate::contract::Contract::parse_sandbox_spec(&valid_sandbox_spec(epoch, inc)).unwrap();
        let create = |generation| {
            ReceiptStore::create_key(
                spec.create_request_id.clone(),
                spec.lease_id.clone(),
                spec.sandbox_id.clone(),
                spec.incarnation_id.clone(),
                spec.storage.storage_ref.clone(),
                generation,
            )
        };
        let stop = |incarnation: &str| {
            ReceiptStore::stop_key(
                spec.delete_request_id.clone(),
                incarnation.to_owned(),
                incarnation.to_owned(),
            )
        };
        let digest = format!("sha256:{}", "c".repeat(64));
        for (key, wrong, settlement, expected, mismatch) in [
            (
                create(spec.storage.attachment_generation),
                create(spec.storage.attachment_generation + 1),
                GuardedReceiptSettlement::CreateCreated {
                    outcome_digest: digest.clone(),
                },
                SettledReceiptEvidence::Create(CreateOutcome::Created {
                    outcome_digest: digest.clone(),
                }),
                "create receipt readback key mismatch",
            ),
            (
                stop(inc),
                stop(other),
                GuardedReceiptSettlement::StopDeleted {
                    storage_ref: spec.storage.storage_ref.clone(),
                    scope_digest: spec.storage.scope_digest.clone(),
                    attachment_generation: spec.storage.attachment_generation,
                    outcome_digest: digest.clone(),
                },
                SettledReceiptEvidence::StopDeleted {
                    storage_ref: spec.storage.storage_ref.clone(),
                    scope_digest: spec.storage.scope_digest.clone(),
                    attachment_generation: spec.storage.attachment_generation,
                    outcome_digest: digest.clone(),
                },
                "stop receipt readback key mismatch",
            ),
        ] {
            assert!(matches!(
                store.seed_admitted_for_test(&key).unwrap(),
                GuardedReceiptAdmission::First(_)
            ));
            assert!(matches!(
                store.seed_admitted_for_test(&key).unwrap(),
                GuardedReceiptAdmission::PendingInFlight
            ));
            assert_eq!(
                GuardedMutation::readback(store, &key).unwrap(),
                ReadbackEvidence::PendingAdmitted
            );
            let check_mismatch = || {
                assert_eq!(
                    store.seed_admitted_for_test(&wrong).unwrap_err(),
                    "receipt key mismatch"
                );
                assert_eq!(
                    GuardedMutation::readback(store, &wrong).unwrap_err(),
                    mismatch
                );
            };
            check_mismatch();
            store.seed_settled_for_test(&key, settlement).unwrap();
            check_mismatch();
            let GuardedReceiptAdmission::Replay(replayed) =
                store.seed_admitted_for_test(&key).unwrap()
            else {
                panic!("settled receipt must replay");
            };
            assert_eq!(replayed, expected);
            assert_eq!(
                GuardedMutation::readback(store, &key).unwrap(),
                ReadbackEvidence::Settled(expected)
            );
        }

        let fresh = ReceiptStore::stop_key("2".repeat(64), inc.to_owned(), inc.to_owned());
        assert_eq!(
            GuardedMutation::readback(store, &fresh).unwrap(),
            ReadbackEvidence::Absent
        );
        assert!(matches!(
            store.seed_admitted_for_test(&fresh).unwrap(),
            GuardedReceiptAdmission::First(_)
        ));
    }

    #[tokio::test]
    async fn l4a_sandbox_stop_settled_receipt_replays_even_when_epoch_invalidated() {
        let dir = test_temp_dir("l4a-stop-replay");
        let epoch = "hepoch_019af584-0000-7abc-8123-456789abcdef";
        let inc = "sbxi_019af584-0000-7abc-8123-456789abcdef";
        let (deps, _rx) = test_deps(dir.path(), epoch);
        let stop_key = ReceiptKey::Stop {
            delete_request_id: "1111111111111111111111111111111111111111111111111111111111111111"
                .to_owned(),
            sandbox_id: inc.to_owned(),
            incarnation_id: inc.to_owned(),
        };
        deps.receipts
            .seed_admitted_for_test(&stop_key)
            .expect("admit stop receipt");
        deps.receipts
            .seed_settled_for_test(
                &stop_key,
                GuardedReceiptSettlement::StopDeleted {
                    storage_ref: "vol-1".to_owned(),
                    scope_digest:
                        "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                            .to_owned(),
                    attachment_generation: 1,
                    outcome_digest:
                        "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
                            .to_owned(),
                },
            )
            .expect("settle stop receipt");

        let clock = Arc::new(ManualClock::new(1_000));
        let epoch_cancel = EpochCancelToken::new();
        epoch_cancel.invalidate("simulated epoch fault");
        let grant = AttemptGrant::for_unit_test(
            AttemptKey::new("sbx-1", crate::exec_core::AttemptId::for_test(1)),
            HostObjectKind::Sandbox,
            crate::exec_core::AttemptOp::StopObject,
            valid_sandbox_spec(epoch, inc),
            ExecCtx::bind_deadline(
                crate::exec_core::AttemptId::for_test(1),
                clock.now() + Duration::from_secs(90),
                clock.clone() as Arc<dyn Clock>,
                crate::exec_core::AttemptCancelHandle::new(),
                epoch_cancel,
            ),
            None,
        );
        let stop_deps = SandboxStopWorkerDeps {
            physical_epoch: deps.physical_epoch,
            client: deps.client,
            persistent_volumes: deps.persistent_volumes,
            docker_socket: deps.docker_socket,
            run_root: deps.run_root,
            docker_ingress: deps.docker_ingress,
            source_projection: deps.source_projection,
            receipts: deps.receipts,
            owner: deps.owner,
            vault: deps.vault,
            startup_context: deps.startup_context,
            fixture_stop_cgroup_root: deps.fixture_stop_cgroup_root,
        };
        let (runtime, mut done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
        assert!(matches!(
            runtime.spawn(
                grant,
                crate::exec_core::test_points::empty_loans_for_test(),
                move |g, l, h| { stop_deps.run_stop_attempt(g, l, h) }
            ),
            SpawnOutcome::Registered { .. }
        ));
        let notice = done_rx.recv().await.expect("stop replay exit");
        assert!(matches!(
            notice.outcome(),
            ExecutorOutcome::Absent { proof }
                if matches!(proof.as_wire_proof(), HostObjectAbsenceProof::ExactStop { .. })
        ));
        assert!(notice.proof().is_none());
    }

    #[tokio::test]
    async fn l4a_sandbox_start_invalid_spec_writes_zero_receipts() {
        let dir = test_temp_dir("l4a-invalid-spec");
        let epoch = "hepoch_019af584-0000-7abc-8123-456789abcdef";
        let inc = "sbxi_019af584-0000-7abc-8123-456789abcdef";
        let (deps, _rx) = test_deps(dir.path(), epoch);
        let receipts_check = deps.receipts.clone();
        let mut spec = valid_sandbox_spec(epoch, inc);
        // Corrupt createRequestId so pre-commit validation refuses without writing any receipt.
        spec["createRequestId"] =
            json!("2222222222222222222222222222222222222222222222222222222222222222");
        let clock = Arc::new(ManualClock::new(1_000));
        let grant = AttemptGrant::for_unit_test(
            AttemptKey::new("sbx-bad", crate::exec_core::AttemptId::for_test(1)),
            HostObjectKind::Sandbox,
            crate::exec_core::AttemptOp::StartObject,
            spec,
            ExecCtx::bind_deadline(
                crate::exec_core::AttemptId::for_test(1),
                clock.now() + Duration::from_secs(90),
                clock.clone() as Arc<dyn Clock>,
                crate::exec_core::AttemptCancelHandle::new(),
                EpochCancelToken::new(),
            ),
            None,
        );
        let (runtime, mut done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
        assert!(matches!(
            runtime.spawn_sandbox_create(
                grant,
                crate::exec_core::test_points::empty_loans_for_test(),
                move |g, l, h| { run_sandbox_start_attempt(deps, g, l, h) },
            ),
            SpawnOutcome::Registered { .. }
        ));
        let notice = done_rx.recv().await.expect("invalid spec exit");
        assert!(matches!(
            notice.outcome(),
            ExecutorOutcome::Failed {
                residue: FailureResidue::None,
                ..
            }
        ));
        let key = ReceiptKey::Create {
            request_id: "2222222222222222222222222222222222222222222222222222222222222222"
                .to_owned(),
            attempt_id: "lease-1".to_owned(),
            sandbox_id: inc.to_owned(),
            incarnation_id: inc.to_owned(),
            storage_ref: "vol-1".to_owned(),
            attachment_generation: 1,
        };
        assert_eq!(
            GuardedMutation::readback(&receipts_check, &key).expect("readback"),
            ReadbackEvidence::Absent
        );
    }

    #[tokio::test]
    async fn l4a_owner_control_bridge_enforces_d7_and_allows_late_evidence() {
        let epoch = "hepoch_019af584-0000-7abc-8123-456789abcdef";
        let inc = "sbxi_019af584-0000-7abc-8123-456789abcdef";
        let clock = Arc::new(ManualClock::new(1_000));
        let epoch_cancel = EpochCancelToken::new();
        let mut control = HostControl::new(2, clock.clone() as Arc<dyn Clock>, epoch_cancel);
        let (bridge, mut rx) = OwnerControlBridge::channel();

        let _ = control.step(
            ControlEvent::SessionConnected {
                physical_epoch: epoch.to_owned(),
                connection_generation: 1,
                receipt_store_id: "store-1".to_owned(),
            },
            clock.now(),
        );
        let desired = HostDesiredSet {
            schema_version: 1,
            revision: 1,
            session: HostSessionRef {
                physical_epoch: epoch.to_owned(),
                connection_generation: 1,
            },
            objects: vec![HostDesiredObject {
                id: inc.to_owned(),
                kind: HostObjectKind::Sandbox,
                want: HostObjectWant::Run,
                spec: valid_sandbox_spec(epoch, inc),
            }],
        };
        let actions = control.step(ControlEvent::DesiredReceived { desired }, clock.now());
        let grant = actions
            .into_iter()
            .find_map(|a| match a {
                ControlAction::SpawnAttempt { grant, .. } => Some(grant),
                _ => None,
            })
            .expect("spawn sandbox");

        let facts = SandboxFacts {
            incarnation_id: inc.to_owned(),
            sandbox_id: inc.to_owned(),
            sandbox_binding_ref: "sbx-bind-1".to_owned(),
            sandbox_integration_binding_ref: "int-bind-1".to_owned(),
            origin_physical_epoch: epoch.to_owned(),
            native_id: None,
            storage: SandboxStorageTuple {
                storage_ref: "vol-1".to_owned(),
                attachment_generation: 1,
                scope_digest: format!("sha256:{}", "b".repeat(64)),
                layout_digest: format!("sha256:{}", "a".repeat(64)),
            },
            credential_view_custody: None,
            bridge_open: false,
            static_provider_names: Vec::new(),
            standing_services: Vec::new(),
            cleanup_facts: None,
        };

        let (decision, _) = tokio::join!(
            bridge.publish(
                grant.key.clone(),
                PublicationProposal::NewSandboxFacts {
                    sandbox_id: inc.to_owned(),
                    facts: facts.clone(),
                    carrier: None,
                },
                &grant.ctx,
            ),
            async {
                let msg = rx.recv().await.expect("owner publish msg");
                let _ = handle_owner_control_msg(&mut control, msg, clock.now());
            }
        );
        assert_eq!(decision, PublicationDecision::Accepted);

        // Withdraw object -> subsequent NewSandboxFacts is revoked, but LatePhysicalEvidence is accepted.
        let withdraw = HostDesiredSet {
            schema_version: 1,
            revision: 2,
            session: HostSessionRef {
                physical_epoch: epoch.to_owned(),
                connection_generation: 1,
            },
            objects: vec![HostDesiredObject {
                id: inc.to_owned(),
                kind: HostObjectKind::Sandbox,
                want: HostObjectWant::Absent,
                spec: valid_sandbox_spec(epoch, inc),
            }],
        };
        let _ = control.step(
            ControlEvent::DesiredReceived { desired: withdraw },
            clock.now(),
        );

        let (late_decision, _) = tokio::join!(
            bridge.publish_late_evidence(
                grant.key.clone(),
                inc.to_owned(),
                Some("native-late-42".to_owned()),
                None,
                None,
            ),
            async {
                let msg = rx.recv().await.expect("owner late evidence msg");
                let _ = handle_owner_control_msg(&mut control, msg, clock.now());
            }
        );
        assert_eq!(late_decision, PublicationDecision::Accepted);
        assert_eq!(
            control
                .sandbox_facts(inc)
                .and_then(|f| f.native_id.as_deref()),
            Some("native-late-42")
        );
    }

    #[test]
    fn l4a_pure_parsers_validate_environment_and_storage() {
        assert!(parse_sandbox_environment(None).is_ok());
        assert!(parse_sandbox_environment(Some(&json!({ "FOO_1": "bar" }))).is_ok());
        assert!(parse_sandbox_environment(Some(&json!({ "1BAD": "bar" }))).is_err());
        assert!(parse_sandbox_environment(Some(&json!({ "FOO": "a\0b" }))).is_err());

        let valid_storage = json!({
            "storageRef": "vol-1",
            "scopeDigest": "sha256:bbbb",
            "attachmentGeneration": 1,
            "layoutDigest": "sha256:aaaa",
            "targets": [{ "target": "/workspace", "volumeRef": "main" }]
        });
        assert!(parse_storage_attachment(Some(&valid_storage)).is_ok());
        assert!(parse_storage_attachment(Some(&json!({}))).is_err());
    }
}
