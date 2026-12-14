//! Sandbox Start and Stop workers plus the non-blocking owner-loop control bridge (L4a / D1–D8, O1–O3).
//!
//! Workers own zero authoritative Host state, hold zero shared Host mutexes, and never spawn
//! unmanaged tasks or threads. Every external mutation runs under `GuardedMutation` with
//! `&ExecCtx` and `SharedReceiptStore`, every blocking step runs via `AttemptHandle::run_blocking`,
//! standing services are adopted before `Running`, and all authority publications pass through
//! `OwnerControlBridge` to `HostControl::publish` / `HostControl::step` on the owner loop.

use std::collections::HashMap;
use std::future::Future;
use std::os::fd::OwnedFd;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use openshell_sdk::{SandboxRef, SandboxSpec};
use openshell_sdk::raw::proto::SandboxPolicy;
use opentelemetry::trace::SpanContext;
use opentelemetry::{Context as OtelContext, KeyValue};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

use crate::attempt_runtime::{
    AttemptHandle, AttemptWorkResult, attempt_residue_from_failure,
};
use crate::credential_carrier::{self, CredentialCarrier};
use crate::docker_ingress::DockerIngressHandle;
use crate::epoch_coordinator::WriterAbsenceProof;
use crate::exec_ctx::{ExecAbortReason, ExecCtx};
use crate::nanocore_session::OuterRouteProjection;
use crate::guarded_mutation::{
    DispositionKind, GuardedMutation, GuardedReceiptSettlement, IssueResult, ReadbackEvidence,
    ReceiptKey, SettledReceiptEvidence, ValidateDecision,
};
use crate::host_control::{
    AttemptGrant, AttemptKey, AttemptLoans, AttemptProof, AttemptResidue, AttemptReturns,
    ControlAction, ControlEvent, HostControl, PublicationDecision, PublicationProposal,
    PublicationRefusal, RetainedCleanupFacts, SandboxFacts, SandboxStorageTuple,
    StandingServiceKind, StandingServiceRecord,
};
use crate::host_kernel::ExecutorOutcome;
use crate::object_contract::{
    FailureResidue, HostObjectAbsenceProof, HostSandboxObjectSpec, parse_sandbox_spec,
};
use crate::openshell_address::{self, BoundAddress, IncarnationRow, ProviderScope};
use crate::openshell_client::{
    IncarnationCreate, IncarnationCreateFailure, LifecycleEffectKind, LifecycleEffectRequest,
    LifecycleEffectResult, NanoHostOpenShellClient, WorkerBootstrapMonitor,
    WorkerBootstrapRequest,
};
use crate::openshell_policy::render_sandbox_policy;
use crate::openshell_provider_delivery::StaticProviderBinding;
use crate::persistent_volume::{
    PersistentVolumeStore, StorageAttachmentRequest, StorageMount, StorageTargetBinding,
};
use crate::receipt_store::{
    CreateOutcome, SharedReceiptStore, StorageEvidence, create_request_id, outcome_digest,
    stop_outcome_digest,
};
use crate::sandbox_bridge::OpenSandboxBridge;
use crate::sandbox_stop::{SourceProjection, StopContainers};
use crate::staging::{RevocableView, SecretBuf};
use crate::telemetry::Observation;

/// Non-blocking messages sent from off-loop workers to the sole `HostControl` owner loop (D1, D7, D8).
#[allow(dead_code)]
pub(crate) enum OwnerControlMsg {
    Publish {
        key: AttemptKey,
        proposal: PublicationProposal,
        reply: oneshot::Sender<PublicationDecision>,
    },
    RegisterSecret {
        key: AttemptKey,
        buf: SecretBuf,
        reply: oneshot::Sender<RevocableView>,
    },
    AttachStandingBootstrap {
        key: AttemptKey,
        sandbox_id: String,
        monitor: WorkerBootstrapMonitor,
        reply: oneshot::Sender<PublicationDecision>,
    },
    TakeStandingBootstrap {
        sandbox_id: String,
        reply: oneshot::Sender<Option<WorkerBootstrapMonitor>>,
    },
    StaticProviderBindings {
        sandbox_id: String,
        reply: oneshot::Sender<Vec<StaticProviderBinding>>,
    },
    ClearStaticProviders {
        sandbox_id: String,
        reply: oneshot::Sender<()>,
    },
    SetSandboxCreateRequest {
        sandbox_id: String,
        create_request_id: String,
        reply: oneshot::Sender<()>,
    },
    HasLiveSandboxNamed {
        sandbox_name: String,
        reply: oneshot::Sender<bool>,
    },
    AttemptProgress {
        key: AttemptKey,
        step: Option<String>,
        progress: Option<Value>,
        facts: Option<Value>,
    },
    MarkRunning {
        key: AttemptKey,
        facts: Value,
        sandbox_facts: Option<SandboxFacts>,
        carrier: Option<CredentialCarrier>,
        reply: oneshot::Sender<PublicationDecision>,
    },
    InvalidateEpoch {
        reason: String,
    },
}

/// Pure, synchronous owner-loop handler for `OwnerControlMsg` (zero async, zero I/O, zero locks).
#[allow(dead_code)]
pub(crate) fn handle_owner_control_msg(
    control: &mut HostControl,
    msg: OwnerControlMsg,
    now: Instant,
) -> Vec<ControlAction> {
    match msg {
        OwnerControlMsg::Publish {
            key,
            proposal,
            reply,
        } => {
            let decision = control.publish(key, proposal, now);
            let _ = reply.send(decision);
            Vec::new()
        }
        OwnerControlMsg::RegisterSecret { key, buf, reply } => {
            let view = if control.check_publication_gate(&key, now).is_ok() {
                control.register_secret(key, buf)
            } else {
                buf.zero_now();
                buf.revocable_view()
            };
            let _ = reply.send(view);
            Vec::new()
        }
        OwnerControlMsg::AttachStandingBootstrap {
            key,
            sandbox_id,
            monitor,
            reply,
        } => {
            let decision = control.attach_standing_bootstrap(&key, &sandbox_id, monitor, now);
            let _ = reply.send(decision);
            Vec::new()
        }
        OwnerControlMsg::TakeStandingBootstrap { sandbox_id, reply } => {
            let monitor = control.take_standing_bootstrap(&sandbox_id);
            let _ = reply.send(monitor);
            Vec::new()
        }
        OwnerControlMsg::StaticProviderBindings { sandbox_id, reply } => {
            let bindings = control.static_provider_bindings(&sandbox_id);
            let _ = reply.send(bindings);
            Vec::new()
        }
        OwnerControlMsg::ClearStaticProviders { sandbox_id, reply } => {
            control.clear_static_providers(&sandbox_id);
            let _ = reply.send(());
            Vec::new()
        }
        OwnerControlMsg::SetSandboxCreateRequest {
            sandbox_id,
            create_request_id,
            reply,
        } => {
            control.set_sandbox_create_request(&sandbox_id, create_request_id);
            let _ = reply.send(());
            Vec::new()
        }
        OwnerControlMsg::HasLiveSandboxNamed {
            sandbox_name,
            reply,
        } => {
            let live = control.has_live_sandbox_named(&sandbox_name);
            let _ = reply.send(live);
            Vec::new()
        }
        OwnerControlMsg::AttemptProgress {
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
        OwnerControlMsg::MarkRunning {
            key,
            facts,
            sandbox_facts,
            carrier,
            reply,
        } => {
            if let Err(refusal) = control.check_publication_gate(&key, now) {
                let _ = reply.send(PublicationDecision::Revoked(refusal));
                return Vec::new();
            }
            let actions = control.step(
                ControlEvent::AttemptRunning {
                    key,
                    facts,
                    sandbox_facts,
                    carrier,
                },
                now,
            );
            let _ = reply.send(PublicationDecision::Accepted);
            actions
        }
        OwnerControlMsg::InvalidateEpoch { reason } => {
            control.step(ControlEvent::InvalidateEpoch { reason }, now)
        }
    }
}

/// Cloneable worker-side channel into `HostControl` on the owner loop (D1, D7, D8).
#[derive(Clone)]
#[allow(dead_code)]
pub(crate) struct OwnerControlBridge {
    tx: mpsc::UnboundedSender<OwnerControlMsg>,
}

#[allow(dead_code)]
impl OwnerControlBridge {
    /// Creates a new `(bridge, owner_rx)` pair.
    pub(crate) fn channel() -> (Self, mpsc::UnboundedReceiver<OwnerControlMsg>) {
        let (tx, rx) = mpsc::unbounded_channel();
        (Self { tx }, rx)
    }

    /// Submits a D7 publication proposal to `HostControl::publish` bounded by `&ExecCtx`.
    pub(crate) async fn publish(
        &self,
        key: AttemptKey,
        proposal: PublicationProposal,
        ctx: &ExecCtx,
    ) -> PublicationDecision {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self
            .tx
            .send(OwnerControlMsg::Publish {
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
    pub(crate) async fn publish_late_evidence(
        &self,
        key: AttemptKey,
        sandbox_id: String,
        native_id: Option<String>,
        cleanup_facts: Option<RetainedCleanupFacts>,
        release_proof: Option<HostObjectAbsenceProof>,
    ) -> PublicationDecision {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self
            .tx
            .send(OwnerControlMsg::Publish {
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
        reply_rx
            .await
            .unwrap_or(PublicationDecision::Revoked(PublicationRefusal::EpochInvalidated))
    }

    /// Registers a `SecretBuf` under `key` in `HostControl`'s synchronous revocation registry (D8).
    pub(crate) async fn register_secret(&self, key: AttemptKey, buf: SecretBuf) -> Option<RevocableView> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(OwnerControlMsg::RegisterSecret {
                key,
                buf,
                reply: reply_tx,
            })
            .ok()?;
        reply_rx.await.ok()
    }

    /// Attaches a standing `WorkerBootstrapMonitor` under the D7 publication gate (D3, D7).
    pub(crate) async fn attach_standing_bootstrap(
        &self,
        key: AttemptKey,
        sandbox_id: String,
        monitor: WorkerBootstrapMonitor,
        ctx: &ExecCtx,
    ) -> PublicationDecision {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self
            .tx
            .send(OwnerControlMsg::AttachStandingBootstrap {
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

    /// Takes any standing `WorkerBootstrapMonitor` for `sandbox_id` during Stop, bounded by `ctx`.
    pub(crate) async fn take_standing_bootstrap(
        &self,
        sandbox_id: String,
        ctx: &ExecCtx,
    ) -> Option<WorkerBootstrapMonitor> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(OwnerControlMsg::TakeStandingBootstrap {
                sandbox_id,
                reply: reply_tx,
            })
            .ok()?;
        ctx.run_cancellable(reply_rx).await.ok()?.ok().flatten()
    }

    /// Snapshots active static provider bindings for `sandbox_id` during Stop cleanup,
    /// observing cancellation/deadline on `ctx` (D3 / Class D).
    pub(crate) async fn static_provider_bindings(
        &self,
        sandbox_id: String,
        ctx: &ExecCtx,
    ) -> Result<Vec<StaticProviderBinding>, ExecAbortReason> {
        ctx.check()?;
        let (reply_tx, reply_rx) = oneshot::channel();
        if self
            .tx
            .send(OwnerControlMsg::StaticProviderBindings {
                sandbox_id,
                reply: reply_tx,
            })
            .is_err()
        {
            return Ok(Vec::new());
        }
        match ctx.run_cancellable(reply_rx).await {
            Ok(Ok(bindings)) => Ok(bindings),
            Ok(Err(_)) => Ok(Vec::new()),
            Err(abort) => Err(abort),
        }
    }

    /// Clears static provider bindings in `HostControl` after proved Stop removal, bounded by `ctx`.
    pub(crate) async fn clear_static_providers(&self, sandbox_id: String, ctx: &ExecCtx) {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self
            .tx
            .send(OwnerControlMsg::ClearStaticProviders {
                sandbox_id,
                reply: reply_tx,
            })
            .is_ok()
        {
            let _ = ctx.run_cancellable(reply_rx).await;
        }
    }

    /// Records the `create_request_id` on the owned Sandbox row for readiness confirmation.
    pub(crate) async fn set_sandbox_create_request(
        &self,
        sandbox_id: String,
        create_request_id: String,
        ctx: &ExecCtx,
    ) {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self
            .tx
            .send(OwnerControlMsg::SetSandboxCreateRequest {
                sandbox_id,
                create_request_id,
                reply: reply_tx,
            })
            .is_ok()
        {
            let _ = ctx.run_cancellable(reply_rx).await;
        }
    }

    /// Checks whether `HostControl` currently owns a live Sandbox with `sandbox_name`.
    /// When `ctx` is live, observes cancellation on `ctx`; during post-cancel unwind
    /// classification, still awaits the owner reply so proved storage evidence is not lost.
    pub(crate) async fn has_live_sandbox_named(
        &self,
        sandbox_name: String,
        ctx: &ExecCtx,
    ) -> Result<bool, ExecAbortReason> {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self
            .tx
            .send(OwnerControlMsg::HasLiveSandboxNamed {
                sandbox_name,
                reply: reply_tx,
            })
            .is_err()
        {
            return Ok(true);
        }
        if ctx.check().is_ok() {
            match ctx.run_cancellable(reply_rx).await {
                Ok(Ok(live)) => Ok(live),
                Ok(Err(_)) => Ok(true),
                Err(abort) => Err(abort),
            }
        } else {
            Ok(reply_rx.await.unwrap_or(true))
        }
    }

    /// Reports non-terminal progress facts for an active attempt to `HostControl`.
    pub(crate) fn report_progress(
        &self,
        key: AttemptKey,
        step: Option<String>,
        progress: Option<Value>,
        facts: Option<Value>,
    ) {
        let _ = self.tx.send(OwnerControlMsg::AttemptProgress {
            key,
            step,
            progress,
            facts,
        });
    }

    /// Transitions a Sandbox attempt to `Running` under the D7 publication gate before attempt exit.
    pub(crate) async fn mark_running(
        &self,
        key: AttemptKey,
        facts: Value,
        sandbox_facts: Option<SandboxFacts>,
        carrier: Option<CredentialCarrier>,
        ctx: &ExecCtx,
    ) -> PublicationDecision {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self
            .tx
            .send(OwnerControlMsg::MarkRunning {
                key,
                facts,
                sandbox_facts,
                carrier,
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

    /// Latches monotonic Epoch invalidation on `HostControl` (I8, O2, O3).
    pub(crate) fn invalidate_epoch(&self, reason: impl Into<String>) {
        let _ = self.tx.send(OwnerControlMsg::InvalidateEpoch {
            reason: reason.into(),
        });
    }
}

impl crate::file_transfer::ProviderPublisher for OwnerControlBridge {
    fn publish<'a>(
        &'a self,
        key: AttemptKey,
        proposal: PublicationProposal,
    ) -> Pin<Box<dyn Future<Output = PublicationDecision> + Send + 'a>> {
        let tx = self.tx.clone();
        Box::pin(async move {
            let (reply_tx, reply_rx) = oneshot::channel();
            if tx
                .send(OwnerControlMsg::Publish {
                    key,
                    proposal,
                    reply: reply_tx,
                })
                .is_err()
            {
                return PublicationDecision::Revoked(PublicationRefusal::EpochInvalidated);
            }
            reply_rx
                .await
                .unwrap_or(PublicationDecision::Revoked(PublicationRefusal::EpochInvalidated))
        })
    }
}

impl crate::file_transfer::SecretRegistrar for OwnerControlBridge {
    fn register_secret(&self, key: AttemptKey, buf: SecretBuf) -> RevocableView {
        let view = buf.revocable_view();
        let (reply_tx, _reply_rx) = oneshot::channel();
        if self
            .tx
            .send(OwnerControlMsg::RegisterSecret {
                key,
                buf,
                reply: reply_tx,
            })
            .is_err()
        {
            view.zero_now();
        }
        view
    }
}

/// Immutable per-Epoch backend handles cloned into Sandbox Start/Stop workers (zero mutexes, zero `EpochCoordinator`).
#[derive(Clone)]
#[allow(dead_code)]
pub(crate) struct SandboxWorkerDeps {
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
    /// Optional handle to the real `EpochMemberMonitor` fence channel + completion signal so
    /// an Epoch-fencing worker fault writes `fence-started` and reaps Epoch members before exit.
    pub epoch_fence: Option<(
        std::sync::mpsc::SyncSender<Option<crate::epoch_coordinator::EpochFault>>,
        crate::epoch_coordinator::MemberFailureSignal,
    )>,
    pub startup_context: SpanContext,
    #[cfg(test)]
    pub fixture_stop_cgroup_root: Option<PathBuf>,
    #[cfg(test)]
    pub fixture_storage_layout: Option<crate::persistent_volume::ImageStorageLayout>,
    #[cfg(test)]
    pub fixture_storage_failure: Option<&'static str>,
    #[cfg(test)]
    pub has_s0_docker: bool,
}

impl SandboxWorkerDeps {
    /// Triggers the real `EpochMemberMonitor` fence (export-before-fence + member reap) and
    /// waits until `fence-started` has been written before returning from an Epoch-fencing worker.
    async fn trigger_epoch_fence(&self, fault: crate::epoch_coordinator::EpochFault) {
        if let Some((fence_tx, fence_done)) = &self.epoch_fence {
            match fence_tx.try_send(Some(fault)) {
                Ok(()) | Err(std::sync::mpsc::TrySendError::Full(_)) => {
                    fence_done.cancelled().await;
                }
                Err(std::sync::mpsc::TrySendError::Disconnected(_)) => {}
            }
        }
    }
}

/// Starts one content-free local execution span linked to the Epoch's startup span (TRACE-R7).
pub(crate) fn start_effect_observation(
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
pub(crate) fn finish_effect_observation(observation: &mut Observation, outcome: &ExecutorOutcome) {
    let returned = !matches!(outcome, ExecutorOutcome::Unknown { .. });
    observation.finish(returned);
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

/// Canonical create command JSON reconstructed from `HostSandboxObjectSpec` for `ReceiptStore`.
pub(crate) fn canonical_create_input(spec: &HostSandboxObjectSpec) -> Value {
    if let Some(input) = &spec.create_input {
        return input.clone();
    }
    let mut obj = json!({
        "backendSessionId": spec.backend_session_id,
        "environment": spec.environment.clone().unwrap_or_default(),
        "imageDigest": spec.image_digest,
        "incarnationId": spec.incarnation_id,
        "leaseId": spec.lease_id,
        "packageSnapshotId": spec.package_snapshot_id,
        "policyIntent": spec.policy_intent,
        "sandboxId": spec.sandbox_id,
        "storage": {
            "attachmentGeneration": spec.storage.attachment_generation,
            "layoutDigest": spec.storage.layout_digest,
            "scopeDigest": spec.storage.scope_digest,
            "storageRef": spec.storage.storage_ref,
            "targets": spec.storage.targets,
        },
    });
    if let Some(bindings) = &spec.credential_bindings {
        obj["credentialBindings"] = Value::Array(bindings.clone());
    }
    obj
}

/// Parses bounded non-secret environment variables for Sandbox creation.
pub(crate) fn parse_sandbox_environment(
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
pub(crate) fn parse_storage_attachment(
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
pub(crate) fn storage_targets_allowed(
    policy: &SandboxPolicy,
    storage: &StorageAttachmentRequest,
) -> bool {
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
        && crate::object_contract::canonical_json_string(input_policy)
            != crate::object_contract::canonical_json_string(&spec.policy_intent)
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

/// Single H-P2 helper verifying settled Stop receipt storage/generation/epoch match before
/// constructing `HostObjectAbsenceProof::ExactStop`.
fn exact_stop_proof_from_settled(
    spec: &HostSandboxObjectSpec,
    observing_physical_epoch: &str,
    storage_ref: &str,
    scope_digest: &str,
    attachment_generation: u64,
) -> Result<HostObjectAbsenceProof, &'static str> {
    if spec.origin_physical_epoch != observing_physical_epoch
        || storage_ref != spec.storage.storage_ref
        || scope_digest != spec.storage.scope_digest
        || attachment_generation != spec.storage.attachment_generation
    {
        return Err("sandbox_stop_receipt_target_mismatch");
    }
    Ok(HostObjectAbsenceProof::ExactStop {
        incarnation_id: spec.incarnation_id.clone(),
        sandbox_id: spec.sandbox_id.clone(),
        origin_physical_epoch: spec.origin_physical_epoch.clone(),
        observing_physical_epoch: observing_physical_epoch.to_owned(),
        writer_observation: stopped_writer_projection(
            storage_ref,
            scope_digest,
            attachment_generation,
        ),
        resource_summary: None,
    })
}

pub(crate) fn stopped_writer_projection(
    storage_ref: &str,
    scope_digest: &str,
    generation: u64,
) -> Value {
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
    let digest = outcome_digest(&json!({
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

fn harness_bridge_is_live(
    bridge: Option<&OpenSandboxBridge>,
    bootstrap_monitor: Option<&WorkerBootstrapMonitor>,
) -> bool {
    bridge.is_some_and(OpenSandboxBridge::harness_ready)
        && bootstrap_monitor.is_some_and(WorkerBootstrapMonitor::is_live)
}

struct ValidatedCreateInput {
    name: String,
    sandbox_spec: SandboxSpec,
    credentials: Vec<credential_carrier::CredentialBinding>,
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
pub(crate) async fn run_sandbox_start_attempt(
    deps: SandboxWorkerDeps,
    grant: AttemptGrant,
    _loans: AttemptLoans,
    handle: AttemptHandle,
) -> AttemptWorkResult {
    let mut observation = start_effect_observation("sandbox.run", &deps.startup_context);
    let result = run_sandbox_start_inner(&deps, &grant, &handle).await;
    finish_effect_observation(&mut observation, &result.outcome);
    result
}

async fn run_sandbox_start_inner(
    deps: &SandboxWorkerDeps,
    grant: &AttemptGrant,
    handle: &AttemptHandle,
) -> AttemptWorkResult {
    let spec = match parse_sandbox_spec(&grant.spec) {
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

    // R5: A new Epoch adopts no live Sandbox; inspect ReceiptStore for prior-Epoch Create recovery.
    if spec.origin_physical_epoch != deps.physical_epoch {
        let receipts = deps.receipts.clone();
        let req_id = spec.create_request_id.clone();
        let lookup = grant
            .ctx
            .run_cancellable(handle.run_blocking("prior-epoch-create-lookup", move || {
                receipts.lookup_receipt(&req_id)
            }))
            .await;
        let (receipt_status, receipt_record) = match lookup {
            Ok(Ok(pair)) => pair,
            Ok(Err(_)) => {
                return AttemptWorkResult::simple(
                    ExecutorOutcome::Failed {
                        cause: "prior_epoch_receipt_lookup_failed".to_owned(),
                        residue: FailureResidue::None,
                        detail: None,
                    },
                    AttemptResidue::None,
                );
            }
            Err(abort) => {
                return AttemptWorkResult::simple(
                    abort_outcome(false, true, abort, false),
                    AttemptResidue::None,
                );
            }
        };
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
    let receipt_key = ReceiptKey::Create {
        request_id: spec.create_request_id.clone(),
        attempt_id: spec.lease_id.clone(),
        sandbox_id: spec.sandbox_id.clone(),
        storage_ref: spec.storage.storage_ref.clone(),
        attachment_generation: spec.storage.attachment_generation,
    };

    let disposition = GuardedMutation::guarded_async(
        &grant.ctx,
        Some(&deps.receipts),
        Some(receipt_key.clone()),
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
                if create_request_id(input_ref).as_deref()
                    != Some(spec_ref.create_request_id.as_str())
                {
                    return ValidateDecision::Refused {
                        cause: "sandbox Create request digest mismatch".to_owned(),
                    };
                }
                if !openshell_address::is_incarnation(&spec_ref.incarnation_id)
                    || !openshell_address::is_incarnation(&spec_ref.sandbox_id)
                    || !openshell_address::is_incarnation(&spec_ref.backend_session_id)
                {
                    return ValidateDecision::Refused {
                        cause: "sandbox Create identity invalid".to_owned(),
                    };
                }
                let Some((_, name)) = openshell_address::command_address(input_ref) else {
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
                let credentials =
                    match credential_carrier::parse_bindings(input_ref.get("credentialBindings")) {
                        Ok(bindings) => bindings,
                        Err(reason) => {
                            return ValidateDecision::Refused {
                                cause: reason.to_owned(),
                            };
                        }
                    };
                let policy = match render_sandbox_policy(&spec_ref.policy_intent) {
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
            async move { issue_sandbox_create(deps, grant, handle, spec_ref, prepared, &ctx).await }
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
            if !cause.starts_with("receipt admission failed before dispatch:") {
                let receipts_for_read = deps.receipts.clone();
                let key_for_read = receipt_key.clone();
                if let Ok(Ok(ReadbackEvidence::Settled(SettledReceiptEvidence::Create(
                    CreateOutcome::EffectFailed {
                        storage_evidence,
                        outcome_digest,
                    },
                )))) = handle
                    .run_blocking("sandbox-create-readback-failure", move || {
                        GuardedMutation::readback(&receipts_for_read, &key_for_read)
                    })
                    .await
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
                        residue: attempt_residue_from_failure(settled_residue),
                        proof: Some(AttemptProof::StorageEvidence(storage_evidence)),
                    };
                }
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
                attempt_residue_from_failure(residue),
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
                    carrier: None,
                    bridge: None,
                    late_native_id: cleanup_facts.native_id.clone(),
                    cleanup_facts: Some(cleanup_facts),
                },
                residue: attempt_residue_from_failure(residue),
                proof: storage_evidence.map(AttemptProof::StorageEvidence),
            };
        }
        DispositionKind::PendingRecovery {
            what, inspection, ..
        } => {
            return AttemptWorkResult::simple(
                ExecutorOutcome::Unknown {
                    what,
                    inspection,
                    detail: None,
                },
                AttemptResidue::Unknown,
            );
        }
        DispositionKind::EpochFault { reason } => {
            deps.trigger_epoch_fence(crate::epoch_coordinator::EpochFault::TerminalSession)
                .await;
            deps.owner.invalidate_epoch(reason.clone());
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
                    residue: attempt_residue_from_failure(residue),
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
        let credential_view = created.carrier.as_ref().map(CredentialCarrier::mount_view);
        let facts = SandboxFacts {
            incarnation_id: spec.incarnation_id.clone(),
            sandbox_id: spec.sandbox_id.clone(),
            sandbox_binding_ref: spec.sandbox_binding_ref.clone(),
            sandbox_integration_binding_ref: spec.sandbox_integration_binding_ref.clone(),
            origin_physical_epoch: spec.origin_physical_epoch.clone(),
            native_id: Some(native_id.clone()),
            storage: SandboxStorageTuple {
                storage_ref: spec.storage.storage_ref.clone(),
                attachment_generation: spec.storage.attachment_generation,
                scope_digest: spec.storage.scope_digest.clone(),
                layout_digest: spec.storage.layout_digest.clone(),
            },
            credential_view,
            bridge_open: false,
            static_provider_names: Vec::new(),
            standing_services: Vec::new(),
            cleanup_facts: None,
        };
        let decision = deps
            .owner
            .publish(
                grant.key.clone(),
                PublicationProposal::NewSandboxFacts {
                    sandbox_id: spec.sandbox_id.clone(),
                    facts,
                    carrier: created.carrier,
                },
                &grant.ctx,
            )
            .await;
        if decision != PublicationDecision::Accepted {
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
        deps.owner
            .set_sandbox_create_request(
                spec.sandbox_id.clone(),
                spec.create_request_id.clone(),
                &grant.ctx,
            )
            .await;
        (Some(native_id), sandbox_name)
    } else {
        let name = openshell_address::sandbox_name(&spec.incarnation_id)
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
        workspace: openshell_address::GATEWAY_WORKSPACE,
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
    let bridge_res: Result<(OpenSandboxBridge, WorkerBootstrapMonitor), &'static str> = async {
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
        grant
            .ctx
            .check()
            .map_err(|_| "bridge open aborted")?;
        let open_req_id = spec
            .bridge_open_request_id
            .clone()
            .unwrap_or_else(|| spec.create_request_id.clone());
        let request = LifecycleEffectRequest::new(
            &open_req_id,
            &spec.sandbox_integration_binding_ref,
            &observed.name,
            LifecycleEffectKind::OpenBridge,
        );
        let bootstrap = WorkerBootstrapRequest {
            sandbox_id: observed.id.clone(),
            request_id: open_req_id,
            sandbox_integration_binding_ref: spec.sandbox_integration_binding_ref.clone(),
            sandbox_binding_ref: spec.sandbox_binding_ref.clone(),
        };
        let outcome = deps
            .client
            .execute_lifecycle_effect_with_ctx(
                &grant.ctx,
                &request,
                None,
                Some(bootstrap),
                Some(deps.route_projection.clone()),
            )
            .await
            .map_err(|_| "bridge result unavailable")?;
        match outcome {
            LifecycleEffectResult::BridgeOpened {
                bridge,
                exec_monitor,
            } => {
                if !harness_bridge_is_live(Some(&bridge), Some(&exec_monitor)) {
                    exec_monitor.discard_after_sandbox_deletion();
                    return Err("bridge result unavailable");
                }
                Ok((bridge, exec_monitor))
            }
            _ => Err("bridge result conflicts with its original"),
        }
    }
    .await;

    let (bridge, exec_monitor) = match bridge_res {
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

    // Delta 1 D3: adopt standing Bridge + BootstrapMonitor under the incarnation BEFORE `Running`.
    let bridge_record = StandingServiceRecord {
        kind: StandingServiceKind::Bridge,
        incarnation_id: spec.incarnation_id.clone(),
        service_id: format!("bridge:{}", spec.incarnation_id),
    };
    let bootstrap_record = StandingServiceRecord {
        kind: StandingServiceKind::BootstrapMonitor,
        incarnation_id: spec.incarnation_id.clone(),
        service_id: format!("bootstrap:{}", spec.incarnation_id),
    };
    if handle.adopt_standing(bridge_record.clone()).is_err()
        || handle.adopt_standing(bootstrap_record.clone()).is_err()
    {
        exec_monitor.discard_after_sandbox_deletion();
        return cancelled_after_create(&outcome_digest);
    }

    let bridge_pub = deps
        .owner
        .publish(
            grant.key.clone(),
            PublicationProposal::AdoptStandingService {
                sandbox_id: spec.sandbox_id.clone(),
                service: bridge_record,
                bridge: Some(bridge),
            },
            &grant.ctx,
        )
        .await;
    if bridge_pub != PublicationDecision::Accepted {
        exec_monitor.discard_after_sandbox_deletion();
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
        exec_monitor.discard_after_sandbox_deletion();
        return cancelled_after_create(&outcome_digest);
    }
    let boot_attach = deps
        .owner
        .attach_standing_bootstrap(
            grant.key.clone(),
            spec.sandbox_id.clone(),
            exec_monitor,
            &grant.ctx,
        )
        .await;
    if boot_attach != PublicationDecision::Accepted {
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
        .mark_running(grant.key.clone(), running_facts.clone(), None, None, &grant.ctx)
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
    _grant: &AttemptGrant,
    handle: &AttemptHandle,
    spec: &HostSandboxObjectSpec,
    prepared: ValidatedCreateInput,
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
                    let mut mounts = volumes_for_prep.attach_with_ctx(
                        &name_for_prep,
                        &storage_for_prep,
                        layout,
                        &ctx_for_prep,
                        || {
                            ctx_for_prep
                                .check()
                                .map_err(|_| "sandbox Create aborted before storage attach")
                        },
                    )?;
                    if has_s0_docker {
                        return Ok(mounts);
                    }
                    for mount in &mut mounts {
                        mount.source =
                            Path::new(crate::persistent_volume::PERSISTENT_VOLUME_ROOT)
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
                volumes_for_prep.attach_with_ctx(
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
                    let points = volumes_for_prep.prepare_credential_targets(
                        &mounts,
                        &credentials,
                        layout.uid,
                        layout.gid,
                    )?;
                    let namespace = mount_namespace
                        .ok_or("credential backend mount domain unavailable")?;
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

    let (mounts, mut carrier) = match prep {
        Ok(LocalPrepResult::Ready { mounts, carrier }) => {
            cleanup_facts.storage_attached = true;
            (mounts, carrier)
        }
        Ok(LocalPrepResult::StorageFailed {
            seed_uncertain: true,
        }) => {
            return IssueResult::Uncertain {
                what: "persistent storage seed cleanup uncertain".to_owned(),
                inspection: "required".to_owned(),
            };
        }
        Ok(LocalPrepResult::StorageFailed {
            seed_uncertain: false,
        })
        | Ok(LocalPrepResult::CredsFailed {
            unsubmitted_release_failed: false,
        }) => {
            return classify_pre_dispatch_storage_failure(deps, handle, &name, &storage, ctx).await;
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
            return classify_pre_dispatch_storage_failure(deps, handle, &name, &storage, ctx).await;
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
        Err(_) => {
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
                    &mut carrier,
                    &cleanup_facts,
                )
                .await;
                if unwound {
                    return classify_pre_dispatch_storage_failure(deps, handle, &name, &storage, ctx)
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
        let unwound = unwind_pre_gateway_create(
            deps,
            handle,
            &name,
            &storage,
            &mut carrier,
            &cleanup_facts,
        )
        .await;
        if unwound {
            return classify_pre_dispatch_storage_failure(deps, handle, &name, &storage, ctx).await;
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
                    &mut carrier,
                    &cleanup_facts,
                )
                .await;
                if unwound {
                    return classify_pre_dispatch_storage_failure(deps, handle, &name, &storage, ctx)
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
        let unwound = unwind_pre_gateway_create(
            deps,
            handle,
            &name,
            &storage,
            &mut carrier,
            &cleanup_facts,
        )
        .await;
        if unwound {
            return classify_pre_dispatch_storage_failure(deps, handle, &name, &storage, ctx).await;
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
        workspace: openshell_address::GATEWAY_WORKSPACE,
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
        let unwound = unwind_pre_gateway_create(
            deps,
            handle,
            &name,
            &storage,
            &mut carrier,
            &cleanup_facts,
        )
        .await;
        if unwound {
            return classify_pre_dispatch_storage_failure(deps, handle, &name, &storage, ctx).await;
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
                let mounts_ok = ctx
                    .run_cancellable(crate::resource_summary::observe_credential_mounts(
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
            let Ok(inspection) = handle
                .run_blocking("sandbox-create-inspect-storage", move || {
                    volumes.inspect(&sref, sgen)
                })
                .await
            else {
                return IssueResult::Uncertain {
                    what: "sandbox create storage inspection panicked".to_owned(),
                    inspection: "required".to_owned(),
                };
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
            let Ok(digest) = outcome_digest(&result_json) else {
                return IssueResult::Uncertain {
                    what: "sandbox Create outcome digest failed".to_owned(),
                    inspection: "required".to_owned(),
                };
            };
            IssueResult::Proved {
                value: LiveCreatedSandbox {
                    sandbox,
                    carrier,
                    outcome_digest: digest.clone(),
                },
                settlement: Some(GuardedReceiptSettlement::CreateCreated {
                    outcome_digest: digest,
                }),
            }
        }
        Ok(IncarnationCreate::Rejected(resident)) => {
            let absent = resident.is_none();
            let resident_id = resident.map(|s| s.id);
            let stopped = execute_physical_stop_once(
                deps,
                handle,
                &name,
                resident_id.as_deref(),
                &storage,
                &mut carrier,
                &[],
                absent,
                ctx,
            )
            .await;
            match stopped {
                PhysicalStopStep::Deleted { .. } => {
                    classify_pre_dispatch_storage_failure(deps, handle, &name, &storage, ctx).await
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
                IncarnationCreateFailure::Unproved(_, _) => {
                    "sandbox Create provider result unproved"
                }
            };
            IssueResult::EpochFault {
                reason: reason.to_owned(),
            }
        }
    }
}

async fn classify_pre_dispatch_storage_failure<T>(
    deps: &SandboxWorkerDeps,
    handle: &AttemptHandle,
    sandbox_name: &str,
    storage: &StorageAttachmentRequest,
    ctx: &ExecCtx,
) -> IssueResult<T> {
    let has_no_live = match deps
        .owner
        .has_live_sandbox_named(sandbox_name.to_owned(), ctx)
        .await
    {
        Ok(live) => !live,
        Err(_) => {
            return IssueResult::Uncertain {
                what: "sandbox create failure classification aborted".to_owned(),
                inspection: "required".to_owned(),
            };
        }
    };
    let volumes = deps.persistent_volumes.clone();
    let storage_clone = storage.clone();
    match handle
        .run_blocking("sandbox-create-failure-inspect", move || {
            inspect_create_failure(&volumes, has_no_live, &storage_clone)
        })
        .await
    {
        Ok(Ok((storage_evidence, outcome_digest))) => IssueResult::ProvedPreDispatchFailure {
            cause: "effect_failed".to_owned(),
            storage_evidence,
            outcome_digest,
        },
        Ok(Err(reason)) => IssueResult::Uncertain {
            what: reason.to_owned(),
            inspection: "required".to_owned(),
        },
        Err(_) => IssueResult::Uncertain {
            what: "sandbox create worker panicked".to_owned(),
            inspection: "required".to_owned(),
        },
    }
}

async fn unwind_pre_gateway_create(
    deps: &SandboxWorkerDeps,
    handle: &AttemptHandle,
    name: &str,
    storage: &StorageAttachmentRequest,
    carrier: &mut Option<CredentialCarrier>,
    facts: &RetainedCleanupFacts,
) -> bool {
    let mut all_ok = true;
    if facts.ingress_admitted
        && let Some(ingress) = deps.docker_ingress.clone()
    {
        let name_c = name.to_owned();
        if !matches!(
            handle
                .run_blocking("sandbox-unwind-ingress", move || ingress.close(&name_c))
                .await,
            Ok(Ok(Some(admitted))) if admitted.is_empty()
        ) {
            all_ok = false;
        }
    }
    if facts.projection_prepared
        && let Some(sources) = deps.source_projection.clone()
    {
        let name_c = name.to_owned();
        if !matches!(
            handle
                .run_blocking("sandbox-unwind-projection", move || {
                    sources.withdraw(&name_c)?;
                    sources.require_absent(&name_c)
                })
                .await,
            Ok(Ok(()))
        ) {
            all_ok = false;
        }
    }
    if let Some(mut taken_carrier) = carrier.take() {
        let res = handle
            .run_blocking("sandbox-unwind-carrier", move || {
                let res = taken_carrier
                    .withdraw_sources()
                    .and_then(|()| taken_carrier.remove_after_absence());
                (res, taken_carrier)
            })
            .await;
        match res {
            Ok((Ok(()), _)) => {}
            Ok((Err(_), back)) => {
                *carrier = Some(back);
                all_ok = false;
            }
            Err(_) => {
                all_ok = false;
            }
        }
    }
    if facts.storage_attached {
        let mut volumes = deps.persistent_volumes.clone();
        let name_c = name.to_owned();
        let storage_c = storage.clone();
        if !matches!(
            handle
                .run_blocking("sandbox-unwind-storage", move || {
                    volumes.release_unsubmitted_writer(
                        &WriterAbsenceProof::for_sandbox(&name_c),
                        &storage_c,
                    )
                })
                .await,
            Ok(Ok(()))
        ) {
            all_ok = false;
        }
    }
    all_ok
}

enum PhysicalStopStep {
    Deleted {
        resource_summary: Option<Value>,
    },
    Pending {
        shared_host_dead: bool,
    },
}

#[allow(clippy::too_many_arguments)]
async fn execute_physical_stop_once(
    deps: &SandboxWorkerDeps,
    handle: &AttemptHandle,
    name: &str,
    native: Option<&str>,
    storage: &StorageAttachmentRequest,
    carrier: &mut Option<CredentialCarrier>,
    providers: &[StaticProviderBinding],
    rejected_create_absent: bool,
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
        let admitted = loop {
            ctx.check()
                .map_err(|_| "original Sandbox stop allowance ended")?;
            let ingress_c = ingress.clone();
            let name_c = name.to_owned();
            let joined = handle
                .run_blocking("sandbox-stop-close-ingress", move || ingress_c.close(&name_c))
                .await
                .map_err(|_| "sandbox stop ingress close panicked")??;
            if let Some(admitted) = joined {
                break admitted;
            }
            ctx.sleep_bounded(Duration::from_millis(20))
                .await
                .map_err(|_| "original Docker mutations remain unproved")?;
        };

        if native.is_none() && (!rejected_create_absent || !admitted.is_empty()) {
            return Err("original native Sandbox identity unavailable".into());
        }
        ctx.check()
            .map_err(|_| "original Sandbox stop allowance ended")?;

        // Step B: Observe private Docker containers + cgroup membership natively async.
        let containers = ctx
            .run_cancellable(StopContainers::observe(
                &deps.docker_socket,
                name,
                native,
                admitted,
                #[cfg(test)]
                deps.fixture_stop_cgroup_root.as_deref(),
            ))
            .await
            .map_err(|_| "original Sandbox stop allowance ended")??;
        ctx.check()
            .map_err(|_| "original Sandbox stop allowance ended")?;

        // Step C: Bounded pre-delete resource summary observation (at most 1s of remaining budget).
        let resource_summary = match native {
            Some(native_id) => {
                let cap = Duration::from_secs(1).min(ctx.remaining());
                if cap.is_zero() {
                    None
                } else {
                    let obs_deadline = crate::exec_ctx::ExecDeadline::from_std_deadline(
                        Instant::now() + cap,
                    );
                    ctx.run_cancellable(obs_deadline.run_cancellable(
                        crate::resource_summary::observe_before_delete(
                            &deps.docker_socket,
                            native_id,
                            name,
                        ),
                    ))
                    .await
                    .map_err(|_| "original Sandbox stop allowance ended")?
                    .ok()
                    .flatten()
                }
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
                .map_err(|_| "sandbox stop freeze panicked")??;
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
                .map_err(|_| "sandbox stop source withdraw panicked")??;
        }
        if let Some(taken_carrier) = carrier.take() {
            let res = handle
                .run_blocking("sandbox-stop-withdraw-carrier", move || {
                    let out = taken_carrier.withdraw_sources();
                    (out, taken_carrier)
                })
                .await
                .map_err(|_| "sandbox stop carrier withdraw panicked")?;
            *carrier = Some(res.1);
            res.0?;
        }
        ctx.check()
            .map_err(|_| "original Sandbox stop allowance ended")?;
        {
            let c = Arc::clone(&containers);
            let ctx_c = ctx.clone();
            handle
                .run_blocking("sandbox-stop-kill-join", move || c.kill_join_with_ctx(&ctx_c))
                .await
                .map_err(|_| "sandbox stop kill panicked")??;
        }
        ctx.check()
            .map_err(|_| "original Sandbox stop allowance ended")?;
        if let Some(mut taken_carrier) = carrier.take() {
            let res = handle
                .run_blocking("sandbox-stop-remove-carrier", move || {
                    let out = taken_carrier.remove_after_absence();
                    (out, taken_carrier)
                })
                .await
                .map_err(|_| "sandbox stop carrier removal panicked")?;
            if let Err(err) = res.0 {
                *carrier = Some(res.1);
                return Err(err.into());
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
                .map_err(|_| "sandbox stop source check panicked")??;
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
                .map_err(|_| "sandbox stop volume detach panicked")??;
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
            let shared_host_dead = deps
                .docker_ingress
                .as_ref()
                .is_none_or(|ingress| !ingress.is_live())
                || deps
                    .source_projection
                    .as_ref()
                    .is_none_or(|sources| sources.require_closed_gate().is_err());
            if !shared_host_dead
                && let Some(ingress) = deps.docker_ingress.clone()
            {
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
pub(crate) async fn run_sandbox_stop_attempt(
    deps: SandboxWorkerDeps,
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
    deps: &SandboxWorkerDeps,
    grant: &AttemptGrant,
    loans: &mut AttemptLoans,
    handle: &AttemptHandle,
) -> AttemptWorkResult {
    let spec = match parse_sandbox_spec(&grant.spec) {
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
        // H-P2: never fabricate Absent(EpochReplacement) locally on Stop; cross-Epoch
        // replacement requires Core qualification. Report Unknown so T21 keeps standing claims.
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
    let Some((_, locator)) = openshell_address::command_address(&addr_input) else {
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

    let stop_key = ReceiptKey::Stop {
        delete_request_id: spec.delete_request_id.clone(),
        sandbox_id: spec.sandbox_id.clone(),
        incarnation_id: spec.incarnation_id.clone(),
    };

    // AS-13 / O3 / W8 / T22: Check settled Stop receipt replay FIRST — even if Epoch is
    // invalidated (`abort_on_epoch = false`), an already-established durable ExactStop proof
    // must still report Absent. If the readback job is queued behind a saturated blocking pool
    // and T22 cancels before it starts, `run_blocking_cancellable` aborts immediately (Class E).
    let receipts_for_read = deps.receipts.clone();
    let stop_key_for_read = stop_key.clone();
    let initial_readback = match handle
        .run_blocking_cancellable(
            &grant.ctx,
            "sandbox-stop-readback",
            false,
            move || GuardedMutation::readback(&receipts_for_read, &stop_key_for_read),
        )
        .await
    {
        Ok(res) => Ok(res),
        Err(crate::attempt_runtime::BlockingError::Aborted(abort)) => {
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
        Err(crate::attempt_runtime::BlockingError::Failed(err)) => Err(err),
    };
    let initial_state = match initial_readback {
        Ok(Ok(ReadbackEvidence::Settled(SettledReceiptEvidence::StopDeleted {
            storage_ref,
            scope_digest,
            attachment_generation,
            outcome_digest,
        }))) if !outcome_digest.is_empty() => {
            match exact_stop_proof_from_settled(
                &spec,
                &deps.physical_epoch,
                &storage_ref,
                &scope_digest,
                attachment_generation,
            ) {
                Ok(proof) => {
                    return AttemptWorkResult {
                        outcome: ExecutorOutcome::Absent {
                            proof: proof.clone(),
                        },
                        returns: AttemptReturns {
                            sandbox_id: loans.sandbox_id.take(),
                            carrier: loans.carrier.take(),
                            bridge: loans.bridge.take(),
                            late_native_id: None,
                            cleanup_facts: None,
                        },
                        residue: AttemptResidue::None,
                        proof: Some(AttemptProof::PhysicalAbsence(proof)),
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
        Ok(Ok(state)) => state,
        Ok(Err(_)) | Err(_) => {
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

    // Step 1: Close lent Worker Shim bridge natively async if open.
    if let Some(bridge) = loans.bridge.take() {
        let close_req_id = spec
            .bridge_close_request_id
            .as_deref()
            .unwrap_or(&spec.delete_request_id)
            .to_owned();
        let request = LifecycleEffectRequest::new(
            &close_req_id,
            &spec.lease_id,
            &locator,
            LifecycleEffectKind::CloseBridge,
        );
        let _ = deps
            .client
            .execute_lifecycle_effect_with_ctx(&grant.ctx, &request, Some(bridge), None, None)
            .await;
    }

    // Step 2: Run guarded Stop admission / pending recovery + physical absence proof loop.
    // H-P2: always derive Stop storage targets from the admitted spec (never override from facts).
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
    let mut carrier = loans.carrier.take();
    let native_id = grant
        .sandbox_facts
        .as_ref()
        .and_then(|f| f.native_id.clone());

    let disposition = match initial_state {
        ReadbackEvidence::PendingAdmitted => {
            let carrier_ref = &mut carrier;
            let spec_ref = &spec;
            let locator_ref = &locator;
            let storage_ref_req = &storage_req;
            let native_ref = native_id.as_deref();
            GuardedMutation::recover_pending_async(
                &grant.ctx,
                &deps.receipts,
                stop_key,
                |ctx| {
                    let ctx = ctx.clone();
                    async move {
                        issue_sandbox_stop(
                            deps,
                            grant,
                            handle,
                            spec_ref,
                            locator_ref,
                            storage_ref_req,
                            native_ref,
                            carrier_ref,
                            &ctx,
                        )
                        .await
                    }
                },
            )
            .await
        }
        ReadbackEvidence::Absent | ReadbackEvidence::Settled(_) => {
            let carrier_ref = &mut carrier;
            let spec_ref = &spec;
            let locator_ref = &locator;
            let storage_ref_req = &storage_req;
            let native_ref = native_id.as_deref();
            GuardedMutation::guarded_async(
                &grant.ctx,
                Some(&deps.receipts),
                Some(stop_key),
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
                            grant,
                            handle,
                            spec_ref,
                            locator_ref,
                            storage_ref_req,
                            native_ref,
                            carrier_ref,
                            &ctx,
                        )
                        .await
                    }
                },
            )
            .await
        }
    };

    let returns = AttemptReturns {
        sandbox_id: loans.sandbox_id.take().or_else(|| Some(spec.sandbox_id.clone())),
        carrier,
        bridge: None,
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
                        storage_ref,
                        scope_digest,
                        attachment_generation,
                        ..
                    }),
                ) => match exact_stop_proof_from_settled(
                    &spec,
                    &deps.physical_epoch,
                    &storage_ref,
                    &scope_digest,
                    attachment_generation,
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
                },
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
                outcome: ExecutorOutcome::Absent {
                    proof: proof.clone(),
                },
                returns,
                residue: AttemptResidue::None,
                proof: Some(AttemptProof::PhysicalAbsence(proof)),
            }
        }
        DispositionKind::EpochFault { reason } => {
            deps.trigger_epoch_fence(crate::epoch_coordinator::EpochFault::DeleteOutcomeUncertain)
                .await;
            deps.owner.invalidate_epoch(reason.clone());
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
    deps: &SandboxWorkerDeps,
    grant: &AttemptGrant,
    handle: &AttemptHandle,
    spec: &HostSandboxObjectSpec,
    locator: &str,
    storage_req: &StorageAttachmentRequest,
    native_id: Option<&str>,
    carrier_slot: &mut Option<CredentialCarrier>,
    ctx: &ExecCtx,
) -> IssueResult<HostObjectAbsenceProof> {
    if grant.sandbox_facts.is_none() {
        let receipts_c = deps.receipts.clone();
        let create_id = spec.create_request_id.clone();
        let epoch = spec.origin_physical_epoch.clone();
        let lease_id = spec.lease_id.clone();
        let sbx_id = spec.sandbox_id.clone();
        let sref = spec.storage.storage_ref.clone();
        let sgen = spec.storage.attachment_generation;
        let settled_evidence = handle
            .run_blocking("sandbox-stop-check-unmaterialized", move || {
                receipts_c.settled_unmaterialized_create_evidence(
                    &create_id, &epoch, &lease_id, &sbx_id, &sref, sgen,
                )
            })
            .await
            .ok()
            .flatten();
        match settled_evidence {
            Some(StorageEvidence::NotTouched | StorageEvidence::PriorAvailable) => {
                return build_exact_stop_issue_result(
                    deps,
                    spec,
                    &spec.storage.storage_ref,
                    &spec.storage.scope_digest,
                    spec.storage.attachment_generation,
                    None,
                );
            }
            Some(StorageEvidence::DetachedAvailable) => {
                // R6: a rejected Create that touched storage/Gateway requires historical re-proof
                // (Docker ingress closed, Gateway absence scope, Docker census, detached writer).
                // Conflicting or unavailable re-proof fences the Epoch rather than proving absence.
                let reprove: Result<(), &'static str> = async {
                    ctx.check()
                        .map_err(|_| "original Sandbox stop re-proof allowance ended")?;
                    let ingress = deps
                        .docker_ingress
                        .as_ref()
                        .ok_or("Docker admission unavailable")?
                        .clone();
                    let name_c = locator.to_owned();
                    let admitted = handle
                        .run_blocking("sandbox-stop-reprove-ingress", move || {
                            ingress.closed_mutations(&name_c)
                        })
                        .await
                        .map_err(|_| "sandbox stop re-proof ingress panicked")??
                        .ok_or("original Docker mutations remain unproved")?;
                    if !admitted.is_empty() {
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
                            .map_err(|_| "sandbox stop re-proof source check panicked")??;
                    }
                    ctx.check()
                        .map_err(|_| "original Sandbox stop re-proof allowance ended")?;
                    let scope = ProviderScope {
                        gateway: deps.client.endpoint(),
                        workspace: openshell_address::GATEWAY_WORKSPACE,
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
                    if observed.is_some() {
                        return Err("rejected Create is present in Gateway inventory");
                    }
                    ctx.run_cancellable(async {
                        StopContainers::observe(
                            &deps.docker_socket,
                            locator,
                            None,
                            admitted,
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
                        .map_err(|_| "sandbox stop re-proof volume check panicked")??;
                    Ok(())
                }
                .await;
                return match reprove {
                    Ok(()) => build_exact_stop_issue_result(
                        deps,
                        spec,
                        &spec.storage.storage_ref,
                        &spec.storage.scope_digest,
                        spec.storage.attachment_generation,
                        None,
                    ),
                    Err(reason) => {
                        if let Err(abort) = ctx.check() {
                            return IssueResult::Uncertain {
                                what: match abort {
                                    ExecAbortReason::Cancelled => "sandbox_stop_cancelled",
                                    ExecAbortReason::DeadlineExceeded => {
                                        "sandbox_stop_pending_deadline"
                                    }
                                    ExecAbortReason::EpochFailed => "sandbox_stop_epoch_fault",
                                }
                                .to_owned(),
                                inspection: "epoch_replacement_required".to_owned(),
                            };
                        }
                        eprintln!("nanohost rejected Create stop re-proof fenced: {reason}");
                        IssueResult::EpochFault {
                            reason: "sandbox_stop_epoch_fault".to_owned(),
                        }
                    }
                };
            }
            _ => {}
        }
    }

    let providers = match deps
        .owner
        .static_provider_bindings(spec.sandbox_id.clone(), ctx)
        .await
    {
        Ok(providers) => providers,
        Err(abort) => {
            return IssueResult::Uncertain {
                what: match abort {
                    ExecAbortReason::Cancelled => "sandbox_stop_cancelled",
                    ExecAbortReason::DeadlineExceeded => "sandbox_stop_pending_deadline",
                    ExecAbortReason::EpochFailed => "sandbox_stop_epoch_fault",
                }
                .to_owned(),
                inspection: "epoch_replacement_required".to_owned(),
            };
        }
    };

    loop {
        if let Err(abort) = ctx.check() {
            return IssueResult::Uncertain {
                what: match abort {
                    ExecAbortReason::Cancelled => "sandbox_stop_cancelled",
                    ExecAbortReason::DeadlineExceeded => "sandbox_stop_pending_deadline",
                    ExecAbortReason::EpochFailed => "sandbox_stop_epoch_fault",
                }
                .to_owned(),
                inspection: "epoch_replacement_required".to_owned(),
            };
        }
        let step = execute_physical_stop_once(
            deps,
            handle,
            locator,
            native_id,
            storage_req,
            carrier_slot,
            &providers,
            false,
            ctx,
        )
        .await;
        match step {
            PhysicalStopStep::Deleted { resource_summary } => {
                if let Some(monitor) = deps
                    .owner
                    .take_standing_bootstrap(spec.sandbox_id.clone(), ctx)
                    .await
                {
                    monitor.discard_after_sandbox_deletion();
                }
                if !providers.is_empty() {
                    deps.owner
                        .clear_static_providers(spec.sandbox_id.clone(), ctx)
                        .await;
                }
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
                    return IssueResult::Uncertain {
                        what: match abort {
                            ExecAbortReason::Cancelled => "sandbox_stop_cancelled",
                            ExecAbortReason::DeadlineExceeded => "sandbox_stop_pending_deadline",
                            ExecAbortReason::EpochFailed => "sandbox_stop_epoch_fault",
                        }
                        .to_owned(),
                        inspection: "epoch_replacement_required".to_owned(),
                    };
                }
                return IssueResult::EpochFault {
                    reason: "sandbox_stop_epoch_fault".to_owned(),
                };
            }
            PhysicalStopStep::Pending {
                shared_host_dead: false,
            } => {
                if let Err(abort) = ctx.sleep_bounded(Duration::from_millis(250)).await {
                    return IssueResult::Uncertain {
                        what: match abort {
                            ExecAbortReason::Cancelled => "sandbox_stop_cancelled",
                            ExecAbortReason::DeadlineExceeded => "sandbox_stop_pending_deadline",
                            ExecAbortReason::EpochFailed => "sandbox_stop_epoch_fault",
                        }
                        .to_owned(),
                        inspection: "epoch_replacement_required".to_owned(),
                    };
                }
            }
        }
    }
}

fn build_exact_stop_issue_result(
    deps: &SandboxWorkerDeps,
    spec: &HostSandboxObjectSpec,
    storage_ref: &str,
    scope_digest: &str,
    attachment_generation: u64,
    resource_summary: Option<Value>,
) -> IssueResult<HostObjectAbsenceProof> {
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
    let Ok(digest) = stop_outcome_digest(&proof_json) else {
        return IssueResult::Uncertain {
            what: "sandbox_stop_receipt_settlement_unavailable".to_owned(),
            inspection: "epoch_replacement_required".to_owned(),
        };
    };
    let proof = HostObjectAbsenceProof::ExactStop {
        incarnation_id: spec.incarnation_id.clone(),
        sandbox_id: spec.sandbox_id.clone(),
        origin_physical_epoch: spec.origin_physical_epoch.clone(),
        observing_physical_epoch: deps.physical_epoch.clone(),
        writer_observation,
        resource_summary,
    };
    IssueResult::Proved {
        value: proof,
        settlement: Some(GuardedReceiptSettlement::StopDeleted {
            storage_ref: storage_ref.to_owned(),
            scope_digest: scope_digest.to_owned(),
            attachment_generation,
            outcome_digest: digest,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attempt_runtime::{AttemptRuntime, LaneConfig, SpawnOutcome};
    use crate::exec_ctx::{Clock, EpochCancelToken, ManualClock};
    use crate::credential_slots::CredentialSelectionContext;
    use crate::guarded_mutation::ReceiptStoreAccess;
    use crate::object_contract::{
        HostDesiredObject, HostDesiredSet, HostObjectKind, HostObjectWant, HostSessionRef,
        canonical_json_string,
    };
    use crate::receipt_store::ReceiptStore;
    use crate::staging::StagedTempDir;

    fn test_temp_dir(prefix: &str) -> StagedTempDir {
        StagedTempDir::create(&std::env::temp_dir(), prefix).expect("create test temp dir")
    }

    fn test_deps(
        dir: &Path,
        epoch: &str,
    ) -> (
        SandboxWorkerDeps,
        mpsc::UnboundedReceiver<OwnerControlMsg>,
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
            persistent_volumes: crate::persistent_volume::tests::test_store(&dir.join("volumes")),
            docker_socket: dir.join("docker.sock"),
            run_root: dir.join("run"),
            mount_namespace: None,
            docker_ingress: None,
            source_projection: None,
            route_projection: OuterRouteProjection::new(),
            receipts: SharedReceiptStore::new(store),
            owner,
            epoch_fence: None,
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
        let spec = valid_sandbox_spec(prior_epoch, "inc-prior-1");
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
        let canonical = canonical_json_string(&serde_json::to_value(&desired).unwrap());
        let actions = control.step(
            ControlEvent::DesiredReceived {
                desired,
                canonical_bytes: canonical,
                core_remaining_ms: Default::default(),
            },
            clock.now(),
        );
        let (grant, loans) = actions
            .into_iter()
            .find_map(|a| match a {
                ControlAction::SpawnAttempt { grant, loans } => Some((grant, loans)),
                _ => None,
            })
            .expect("spawn sandbox start");

        assert!(matches!(
            runtime.spawn(grant, loans, move |g, l, h| run_sandbox_start_attempt(
                deps, g, l, h
            )),
            SpawnOutcome::Registered { .. }
        ));
        let notice = done_rx.recv().await.expect("attempt exit");
        assert!(matches!(
            notice.outcome,
            ExecutorOutcome::Failed { ref cause, residue: FailureResidue::None, .. }
                if cause == "prior_epoch_receipt"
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
            .write_admitted(&stop_key)
            .expect("admit stop receipt");
        deps.receipts
            .write_settled(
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
        let grant = AttemptGrant {
            key: AttemptKey::new("sbx-1", crate::host_control::AttemptId::for_test(1)),
            kind: HostObjectKind::Sandbox,
            op: crate::host_control::AttemptOp::StopObject,
            spec: valid_sandbox_spec(epoch, inc),
            budget: crate::exec_ctx::OwnerBudget::new(90_000, None, None),
            admitted_at: clock.now(),
            deadline_at: clock.now() + Duration::from_secs(90),
            ctx: ExecCtx::bind_deadline(
                crate::host_control::AttemptId::for_test(1),
                clock.now() + Duration::from_secs(90),
                clock.clone() as Arc<dyn Clock>,
                crate::exec_ctx::AttemptCancelHandle::new(),
                epoch_cancel,
            ),
            sandbox_facts: None,
        };
        let (runtime, mut done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
        assert!(matches!(
            runtime.spawn(grant, AttemptLoans::default(), move |g, l, h| {
                run_sandbox_stop_attempt(deps, g, l, h)
            }),
            SpawnOutcome::Registered { .. }
        ));
        let notice = done_rx.recv().await.expect("stop replay exit");
        assert!(matches!(
            notice.outcome,
            ExecutorOutcome::Absent {
                proof: HostObjectAbsenceProof::ExactStop { .. }
            }
        ));
        assert!(matches!(
            notice.proof,
            Some(AttemptProof::PhysicalAbsence(
                HostObjectAbsenceProof::ExactStop { .. }
            ))
        ));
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
        let grant = AttemptGrant {
            key: AttemptKey::new("sbx-bad", crate::host_control::AttemptId::for_test(1)),
            kind: HostObjectKind::Sandbox,
            op: crate::host_control::AttemptOp::StartObject,
            spec,
            budget: crate::exec_ctx::OwnerBudget::new(90_000, None, None),
            admitted_at: clock.now(),
            deadline_at: clock.now() + Duration::from_secs(90),
            ctx: ExecCtx::bind_deadline(
                crate::host_control::AttemptId::for_test(1),
                clock.now() + Duration::from_secs(90),
                clock.clone() as Arc<dyn Clock>,
                crate::exec_ctx::AttemptCancelHandle::new(),
                EpochCancelToken::new(),
            ),
            sandbox_facts: None,
        };
        let (runtime, mut done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
        assert!(matches!(
            runtime.spawn(grant, AttemptLoans::default(), move |g, l, h| {
                run_sandbox_start_attempt(deps, g, l, h)
            }),
            SpawnOutcome::Registered { .. }
        ));
        let notice = done_rx.recv().await.expect("invalid spec exit");
        assert!(matches!(
            notice.outcome,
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
        let canonical = canonical_json_string(&serde_json::to_value(&desired).unwrap());
        let actions = control.step(
            ControlEvent::DesiredReceived {
                desired,
                canonical_bytes: canonical,
                core_remaining_ms: Default::default(),
            },
            clock.now(),
        );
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
            credential_view: None,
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
        let canonical_w = canonical_json_string(&serde_json::to_value(&withdraw).unwrap());
        let _ = control.step(
            ControlEvent::DesiredReceived {
                desired: withdraw,
                canonical_bytes: canonical_w,
                core_remaining_ms: Default::default(),
            },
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
