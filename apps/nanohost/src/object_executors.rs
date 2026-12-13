//! Off-loop executors driven by `HostKernel` actions.
//!
//! No executor ever runs blocking I/O or waits on the owner loop, and no executor ever locks
//! shared Host state (`EpochCoordinator` or `ReceiptStore`): every `StartObject`, `StopObject`,
//! and `RetireSandboxReceipts` action spawns an off-loop task that communicates with the sole
//! Host state owner over `HostStateHandle`, with the single-writer receipt actor over
//! `ReceiptWriterHandle`, and back to `HostKernel` over an unbounded channel (`KernelEvent`).

use crate::credential_carrier;
use crate::epoch_coordinator::{
    BridgeOpenDecision, CreateOffLockOutcome, ExecutionContext, ExportOffLockOutcome, GateAbort,
    HostApplyError, HostApplyOutcome, HostMutation, HostStateHandle, ImageAcquireError,
    ImageExecutorHandle, ImportOffLockOutcome, MemberFailureSignal,
    REFERENCE_IMPORT_CLEANUP_PROVED_FAILURE, StopOriginalOutcome, StopPlan, StopReproveOutcome,
    ZeroizingString, join_detached_worker,
};
use crate::file_transfer;
use crate::host_kernel::{ExecutorOutcome, KernelAction, KernelEvent};
use crate::image_acquisition::BuildDefinition;
use crate::nanocore_session;
use crate::object_contract::{
    FailureResidue, HostImageObjectSpec, HostObjectAbsenceProof, HostObjectKind,
    HostSandboxObjectSpec, HostStorageOperation, HostTransferCollectMode,
    HostTransferExportPresence, HostTransferExportPurpose, HostTransferObjectSpec,
    parse_image_spec, parse_sandbox_spec, parse_storage_spec, parse_transfer_spec,
    spec_operation_tag,
};
use crate::openshell_address;
use crate::openshell_client::{LifecycleEffectKind, LifecycleEffectRequest, WorkerBootstrapRequest};
use crate::openshell_policy::render_sandbox_policy;
use crate::persistent_volume::{
    PersistentVolumeStore, StorageAttachmentRequest, StorageTargetBinding,
};
use crate::receipt_store::{
    AdmitCreateError, CreateAdmission, CreateOutcome, ReceiptWriterHandle, StopAdmission,
    StorageEvidence, outcome_digest,
};
use crate::sandbox_bridge::{
    FILE_EFFECT_MAX_BYTES, FileEffectKind, FileEffectPresence, FileEffectRequest,
};
use crate::telemetry::Observation;
use crate::workspace_collect::{self, WorkspaceCollectDelivery};
use bytes::Bytes;
use openshell_sdk::SandboxSpec;
use openshell_sdk::raw::proto::SandboxPolicy;
use opentelemetry::trace::SpanContext;
use opentelemetry::{Context as OtelContext, KeyValue};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::{Notify, mpsc};

/// Maps a gate abort to `Failed(None)` (pre-contact or read-only per OQ-1) or `Unknown` (post-contact mutating or Stop, G3, C7).
fn abort_outcome(
    started: bool,
    mutating: bool,
    abort: GateAbort,
    is_release: bool,
) -> ExecutorOutcome {
    if is_release {
        let what = match abort {
            GateAbort::Cancelled => "sandbox_stop_cancelled",
            GateAbort::DeadlineExceeded => "sandbox_stop_pending_deadline",
            GateAbort::EpochFailed => "sandbox_stop_epoch_fault",
        };
        return ExecutorOutcome::Unknown {
            what: what.to_string(),
            inspection: "epoch_replacement_required".to_string(),
            detail: None,
        };
    }
    if started && mutating {
        let what = match abort {
            GateAbort::Cancelled => "cancelled_after_contact",
            GateAbort::DeadlineExceeded => "deadline_exceeded_after_contact",
            GateAbort::EpochFailed => "epoch_failed_after_contact",
        };
        return ExecutorOutcome::Unknown {
            what: what.to_string(),
            inspection: "inspect_host_state".to_string(),
            detail: None,
        };
    }
    let cause = match abort {
        GateAbort::Cancelled => "cancelled",
        GateAbort::DeadlineExceeded => "deadline_exceeded",
        GateAbort::EpochFailed => "epoch_failed",
    };
    ExecutorOutcome::Failed {
        cause: cause.to_string(),
        residue: FailureResidue::None,
        detail: None,
    }
}

/// Zeroizes all string bytes inside a staged JSON payload on drop (G1, A7).
struct ZeroizingJsonValue(Value);

impl ZeroizingJsonValue {
    fn as_value(&self) -> &Value {
        &self.0
    }
}

fn zeroize_json_value(value: &mut Value) {
    match value {
        Value::String(text) => {
            // SAFETY: filling a UTF-8 buffer with ASCII NUL (0x00) preserves valid UTF-8.
            unsafe {
                text.as_bytes_mut().fill(0);
            }
            text.clear();
        }
        Value::Array(items) => {
            for item in items {
                zeroize_json_value(item);
            }
        }
        Value::Object(map) => {
            for (_, entry) in map.iter_mut() {
                zeroize_json_value(entry);
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
}

impl Drop for ZeroizingJsonValue {
    fn drop(&mut self) {
        zeroize_json_value(&mut self.0);
    }
}

/// Tracks active off-loop object tasks across outer-session reconnects with zero shared Host mutexes (C7).
pub struct ObjectExecutorRuntime {
    image_handle: ImageExecutorHandle,
    state: HostStateHandle,
    receipts: ReceiptWriterHandle,
    epoch_failed: MemberFailureSignal,
    physical_epoch: String,
    startup_context: SpanContext,
    file_staging_root: PathBuf,
    origin: Instant,
    event_tx: mpsc::UnboundedSender<KernelEvent>,
    event_rx: mpsc::UnboundedReceiver<KernelEvent>,
    cancels: HashMap<(String, u64), (Arc<AtomicBool>, Arc<Notify>)>,
}

/// Starts one content-free local execution span linked to the Epoch's startup span (TRACE-R7).
fn start_effect_observation(operation: &'static str, startup_context: &SpanContext) -> Observation {
    Observation::start(
        "nanohost.effect",
        &OtelContext::new(),
        vec![KeyValue::new("openkit.operation", operation)],
        Some(startup_context),
    )
}

/// Finishes a local execution span before reporting status to the kernel (TRACE-R7).
fn finish_effect_observation(observation: &mut Observation, outcome: &ExecutorOutcome) {
    let returned = !matches!(outcome, ExecutorOutcome::Unknown { .. });
    observation.finish(returned);
}

impl ObjectExecutorRuntime {
    /// Production constructor bound exclusively to channel handles (zero `Mutex<EpochCoordinator>` or `Mutex<ReceiptStore>`, C7).
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn with_handles(
        image_handle: ImageExecutorHandle,
        state: HostStateHandle,
        receipts: ReceiptWriterHandle,
        epoch_failed: MemberFailureSignal,
        startup_context: SpanContext,
        physical_epoch: String,
        file_staging_root: PathBuf,
        origin: Instant,
    ) -> Self {
        let (event_tx, event_rx) = mpsc::unbounded_channel();
        Self {
            image_handle,
            state,
            receipts,
            epoch_failed,
            physical_epoch,
            startup_context,
            file_staging_root,
            origin,
            event_tx,
            event_rx,
            cancels: HashMap::new(),
        }
    }

    /// Test constructor preserving legacy witness fixture signatures via internal channel adapters.
    #[cfg(test)]
    pub fn new(
        image_handle: ImageExecutorHandle,
        coordinator: Arc<tokio::sync::Mutex<crate::epoch_coordinator::EpochCoordinator>>,
        receipt_store: Arc<tokio::sync::Mutex<crate::receipt_store::ReceiptStore>>,
        physical_epoch: String,
        file_staging_root: PathBuf,
    ) -> Self {
        Self::with_origin(
            image_handle,
            coordinator,
            receipt_store,
            physical_epoch,
            file_staging_root,
            Instant::now(),
        )
    }

    /// Test constructor sharing the reducer's single monotonic `origin` clock (G4).
    #[cfg(test)]
    pub fn with_origin(
        image_handle: ImageExecutorHandle,
        coordinator: Arc<tokio::sync::Mutex<crate::epoch_coordinator::EpochCoordinator>>,
        receipt_store: Arc<tokio::sync::Mutex<crate::receipt_store::ReceiptStore>>,
        physical_epoch: String,
        file_staging_root: PathBuf,
        origin: Instant,
    ) -> Self {
        let (state, startup_context, epoch_failed) =
            HostStateHandle::spawn_test_adapter_with_meta(coordinator);
        let receipts = ReceiptWriterHandle::spawn_test_adapter(receipt_store);
        Self::with_handles(
            image_handle,
            state,
            receipts,
            epoch_failed,
            startup_context,
            physical_epoch,
            file_staging_root,
            origin,
        )
    }

    /// Converts a reducer millisecond deadline into the shared monotonic `Instant` without extending it (G4).
    fn deadline_instant(&self, deadline_ms: u64) -> Instant {
        self.origin
            .checked_add(Duration::from_millis(deadline_ms))
            .unwrap_or_else(|| Instant::now() + Duration::from_secs(3600))
    }

    /// Single enforcement point for G7/I8/C7: registers a live `(AtomicBool, Notify)` cancel handle
    /// keyed by `(id, exec_id)` and constructs the immutable `ExecutionContext` with `MemberFailureSignal`.
    fn register_exec(&mut self, id: &str, exec_id: u64, deadline_ms: u64) -> ExecutionContext {
        let cancelled = Arc::new(AtomicBool::new(false));
        let notify = Arc::new(Notify::new());
        self.cancels.insert(
            (id.to_string(), exec_id),
            (Arc::clone(&cancelled), Arc::clone(&notify)),
        );
        ExecutionContext {
            exec_id,
            deadline_at: self.deadline_instant(deadline_ms),
            cancelled,
            notify,
            epoch_failed: self.epoch_failed.clone(),
        }
    }

    fn signal_cancels_for(&self, id: &str) {
        for ((obj_id, _), (flag, notify)) in &self.cancels {
            if obj_id == id {
                flag.store(true, Ordering::SeqCst);
                notify.notify_waiters();
            }
        }
    }

    fn remove_cancel_for_event(&mut self, event: &KernelEvent) {
        if let KernelEvent::ExecutorFinished { id, attempt, .. }
        | KernelEvent::ExecutorRunning { id, attempt, .. } = event
        {
            self.cancels.remove(&(id.clone(), *attempt));
        }
    }

    /// Non-blockingly drains the next completed/progress event from any off-loop worker.
    pub fn try_recv(&mut self) -> Option<KernelEvent> {
        let event = self.event_rx.try_recv().ok()?;
        self.remove_cancel_for_event(&event);
        Some(event)
    }

    /// Waits asynchronously for the next event from any off-loop worker.
    pub async fn recv(&mut self) -> Option<KernelEvent> {
        let event = self.event_rx.recv().await?;
        self.remove_cancel_for_event(&event);
        Some(event)
    }

    /// Executes a non-exchange `KernelAction` emitted by `HostKernel::decide`.
    pub fn dispatch_action(
        &mut self,
        action: KernelAction,
        authority: Option<&str>,
        sender: Option<&h2::client::SendRequest<Bytes>>,
    ) {
        match action {
            KernelAction::StartObject {
                id,
                kind,
                spec,
                attempt,
                deadline_ms,
            } => {
                let ctx = self.register_exec(&id, attempt, deadline_ms);
                match kind {
                    HostObjectKind::Image => {
                        self.spawn_image_object(
                            id,
                            spec,
                            ctx,
                            authority.map(str::to_string),
                            sender.cloned(),
                        );
                    }
                    HostObjectKind::Sandbox => {
                        self.spawn_sandbox_start(id, spec, ctx);
                    }
                    HostObjectKind::Storage => {
                        self.spawn_storage_object(id, spec, ctx);
                    }
                    HostObjectKind::Transfer => {
                        self.spawn_transfer_object(
                            id,
                            spec,
                            ctx,
                            authority.map(str::to_string),
                            sender.cloned(),
                        );
                    }
                }
            }
            KernelAction::CancelAttempt { id, .. } => {
                self.signal_cancels_for(&id);
            }
            KernelAction::StopObject {
                id,
                kind,
                spec,
                attempt,
                deadline_ms,
            } => {
                self.signal_cancels_for(&id);
                if kind == HostObjectKind::Sandbox {
                    let ctx = self.register_exec(&id, attempt, deadline_ms);
                    self.spawn_sandbox_stop(id, spec, ctx);
                }
            }
            KernelAction::RetireSandboxReceipts {
                create_request_id,
                delete_request_id,
                ..
            } => {
                self.receipts.ack(create_request_id, delete_request_id);
            }
            KernelAction::SendExchange | KernelAction::EndGeneration { .. } => {}
        }
    }

    fn spawn_image_object(
        &self,
        id: String,
        raw_spec: Value,
        ctx: ExecutionContext,
        authority: Option<String>,
        sender: Option<h2::client::SendRequest<Bytes>>,
    ) {
        let handle = self.image_handle.clone();
        let tx = self.event_tx.clone();
        let startup_context = self.startup_context.clone();
        let operation = spec_operation_tag(HostObjectKind::Image, &raw_spec);
        tokio::spawn(async move {
            let mut observation = start_effect_observation(operation, &startup_context);
            let outcome = match parse_image_spec(&raw_spec) {
                Err(reason) => ExecutorOutcome::Failed {
                    cause: reason.to_string(),
                    residue: FailureResidue::None,
                    detail: None,
                },
                Ok(HostImageObjectSpec::Acquire { image_reference }) => {
                    run_image_acquire(handle, &id, &image_reference, &ctx).await
                }
                Ok(HostImageObjectSpec::Build {
                    context_ref,
                    context_digest,
                    dockerfile_digest,
                    dockerfile_byte_length,
                    arguments,
                    arguments_digest,
                    egress,
                    layer_limit,
                    output_limit_bytes,
                    time_limit_seconds,
                }) => {
                    run_image_build(
                        handle,
                        &id,
                        authority,
                        sender,
                        context_ref,
                        context_digest,
                        dockerfile_digest,
                        dockerfile_byte_length,
                        arguments.into_iter().collect(),
                        arguments_digest,
                        egress
                            .into_iter()
                            .map(|g| format!("{}:{}", g.host, g.port))
                            .collect(),
                        layer_limit,
                        output_limit_bytes,
                        time_limit_seconds,
                        &ctx,
                    )
                    .await
                }
                Ok(HostImageObjectSpec::Inspect { image_digest }) => {
                    run_image_inspect(handle, &image_digest, &ctx).await
                }
            };
            finish_effect_observation(&mut observation, &outcome);
            let _ = tx.send(KernelEvent::ExecutorFinished {
                id,
                attempt: ctx.exec_id,
                outcome,
            });
        });
    }

    fn spawn_storage_object(&self, id: String, raw_spec: Value, ctx: ExecutionContext) {
        let tx = self.event_tx.clone();
        let state = self.state.clone();
        let startup_context = self.startup_context.clone();
        let operation = spec_operation_tag(HostObjectKind::Storage, &raw_spec);
        tokio::spawn(async move {
            let mut observation = start_effect_observation(operation, &startup_context);
            let outcome = match parse_storage_spec(&raw_spec) {
                Err(reason) => ExecutorOutcome::Failed {
                    cause: reason.to_string(),
                    residue: FailureResidue::None,
                    detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                },
                Ok(spec) => {
                    let mutating = matches!(spec.operation, HostStorageOperation::Purge);
                    let volumes = match state.persistent_volumes_handle(&ctx).await {
                        Ok(volumes) => Ok(volumes),
                        Err(abort) => Err(abort_outcome(false, mutating, abort, false)),
                    };
                    match volumes {
                        Err(outcome) => outcome,
                        Ok(mut volumes) => match spec.operation {
                            HostStorageOperation::Inspect => {
                                let storage_ref = spec.storage_ref.clone();
                                let attachment_generation = spec.attachment_generation;
                                let ctx_for_inspect = ctx.clone();
                                let inspected = tokio::task::spawn_blocking(move || {
                                    ctx_for_inspect.check_gate()?;
                                    Ok::<_, GateAbort>(
                                        volumes.inspect(&storage_ref, attachment_generation),
                                    )
                                })
                                .await;
                                match inspected {
                                    Ok(Err(abort)) => abort_outcome(false, false, abort, false),
                                    Ok(Ok(mut inspection)) => {
                                        if let Err(abort) = ctx.check_gate() {
                                            abort_outcome(false, false, abort, false)
                                        } else if let Some(name) =
                                            inspection["attachment"]["sandboxId"].as_str()
                                        {
                                            let incarnation_id = state
                                                .incarnation_id_for_name(name.to_owned())
                                                .await;
                                            match incarnation_id {
                                                Some(incarnation_id) => {
                                                    inspection["attachment"]["sandboxId"] =
                                                        serde_json::json!(incarnation_id);
                                                    ExecutorOutcome::Succeeded {
                                                        result: inspection,
                                                    }
                                                }
                                                None => ExecutorOutcome::Failed {
                                                    cause: "storage attachment identity unproved"
                                                        .to_string(),
                                                    residue: FailureResidue::None,
                                                    detail: Some(serde_json::json!({
                                                        "failureCode": "effect_failed"
                                                    })),
                                                },
                                            }
                                        } else {
                                            ExecutorOutcome::Succeeded { result: inspection }
                                        }
                                    }
                                    Err(_) => ExecutorOutcome::Failed {
                                        cause: "storage inspect worker task panicked".to_string(),
                                        residue: FailureResidue::None,
                                        detail: None,
                                    },
                                }
                            }
                            HostStorageOperation::Purge => {
                                // Contact-point permit inside worker immediately before rename/delete (C7, A3).
                                let storage_ref = spec.storage_ref.clone();
                                let attachment_generation = spec.attachment_generation;
                                let ctx_for_purge = ctx.clone();
                                let started = Arc::new(AtomicBool::new(false));
                                let started_for_purge = Arc::clone(&started);
                                let purged = tokio::task::spawn_blocking(move || {
                                    volumes.purge_with_permit(
                                        &storage_ref,
                                        attachment_generation,
                                        || {
                                            ctx_for_purge.check_gate()?;
                                            started_for_purge.store(true, Ordering::SeqCst);
                                            Ok(())
                                        },
                                    )
                                })
                                .await;
                                let did_start = started.load(Ordering::SeqCst);
                                match purged {
                                    Ok(Ok(result)) => ExecutorOutcome::Succeeded { result },
                                    Ok(Err((abort, mutated))) => {
                                        abort_outcome(did_start || mutated, true, abort, false)
                                    }
                                    Err(_) => ExecutorOutcome::Unknown {
                                        what: "storage worker task panicked".to_string(),
                                        inspection: "inspect_host_state".to_string(),
                                        detail: None,
                                    },
                                }
                            }
                        },
                    }
                }
            };
            finish_effect_observation(&mut observation, &outcome);
            let _ = tx.send(KernelEvent::ExecutorFinished {
                id,
                attempt: ctx.exec_id,
                outcome,
            });
        });
    }

    fn spawn_transfer_object(
        &self,
        id: String,
        raw_spec: Value,
        ctx: ExecutionContext,
        authority: Option<String>,
        sender: Option<h2::client::SendRequest<Bytes>>,
    ) {
        let tx = self.event_tx.clone();
        let state = self.state.clone();
        let staging_root = self.file_staging_root.clone();
        let startup_context = self.startup_context.clone();
        let operation = spec_operation_tag(HostObjectKind::Transfer, &raw_spec);
        tokio::spawn(async move {
            let mut observation = start_effect_observation(operation, &startup_context);
            let outcome = match parse_transfer_spec(&raw_spec) {
                Err(reason) => ExecutorOutcome::Failed {
                    cause: reason.to_string(),
                    residue: FailureResidue::None,
                    detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                },
                Ok(spec) => {
                    run_transfer_object(
                        &id,
                        spec,
                        state,
                        staging_root,
                        authority,
                        sender,
                        &ctx,
                    )
                    .await
                }
            };
            finish_effect_observation(&mut observation, &outcome);
            let _ = tx.send(KernelEvent::ExecutorFinished {
                id,
                attempt: ctx.exec_id,
                outcome,
            });
        });
    }

    fn spawn_sandbox_start(&self, id: String, raw_spec: Value, ctx: ExecutionContext) {
        let state = self.state.clone();
        let receipts = self.receipts.clone();
        let physical_epoch = self.physical_epoch.clone();
        let startup_context = self.startup_context.clone();
        let tx = self.event_tx.clone();
        tokio::spawn(async move {
            let mut observation = start_effect_observation("sandbox.run", &startup_context);
            let event = match parse_sandbox_spec(&raw_spec) {
                Err(reason) => KernelEvent::ExecutorFinished {
                    id,
                    attempt: ctx.exec_id,
                    outcome: ExecutorOutcome::Failed {
                        cause: reason.to_string(),
                        residue: FailureResidue::None,
                        detail: None,
                    },
                },
                Ok(spec) => {
                    run_sandbox_start(id, spec, physical_epoch, state, receipts, &ctx, &tx).await
                }
            };
            let returned = !matches!(
                event,
                KernelEvent::ExecutorFinished {
                    outcome: ExecutorOutcome::Unknown { .. },
                    ..
                }
            );
            observation.finish(returned);
            let _ = tx.send(event);
        });
    }

    fn spawn_sandbox_stop(&self, id: String, raw_spec: Value, ctx: ExecutionContext) {
        let state = self.state.clone();
        let receipts = self.receipts.clone();
        let physical_epoch = self.physical_epoch.clone();
        let startup_context = self.startup_context.clone();
        let tx = self.event_tx.clone();
        tokio::spawn(async move {
            let mut observation = start_effect_observation("sandbox.release", &startup_context);
            let outcome = match parse_sandbox_spec(&raw_spec) {
                Err(reason) => ExecutorOutcome::Unknown {
                    what: "sandbox_release_failed".to_string(),
                    inspection: "epoch_replacement_required".to_string(),
                    detail: Some(serde_json::json!({ "cause": reason })),
                },
                Ok(spec) => {
                    run_sandbox_stop(spec, physical_epoch, state, receipts, &ctx).await
                }
            };
            finish_effect_observation(&mut observation, &outcome);
            let _ = tx.send(KernelEvent::ExecutorFinished {
                id,
                attempt: ctx.exec_id,
                outcome,
            });
        });
    }
}

/// Canonical create command JSON reconstructed from `HostSandboxObjectSpec` for `ReceiptStore`.
fn canonical_create_input(spec: &HostSandboxObjectSpec) -> Value {
    if let Some(input) = &spec.create_input {
        return input.clone();
    }
    let mut obj = serde_json::json!({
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

#[allow(clippy::too_many_arguments)]
async fn run_sandbox_start(
    id: String,
    spec: HostSandboxObjectSpec,
    physical_epoch: String,
    state: HostStateHandle,
    receipts: ReceiptWriterHandle,
    ctx: &ExecutionContext,
    tx: &mpsc::UnboundedSender<KernelEvent>,
) -> KernelEvent {
    let attempt = ctx.exec_id;

    // R5: A new Epoch adopts no live Sandbox; inspect ReceiptStore for prior-Epoch Create recovery.
    if spec.origin_physical_epoch != physical_epoch {
        let (receipt_status, receipt_record) = match receipts
            .lookup_receipt(spec.create_request_id.clone(), ctx)
            .await
        {
            Ok(pair) => pair,
            Err(abort) => {
                return KernelEvent::ExecutorFinished {
                    id,
                    attempt,
                    outcome: abort_outcome(false, true, abort, false),
                };
            }
        };
        return KernelEvent::ExecutorFinished {
            id,
            attempt,
            outcome: ExecutorOutcome::Failed {
                cause: "prior_epoch_receipt".to_string(),
                residue: FailureResidue::None,
                detail: Some(serde_json::json!({
                    "receiptStatus": receipt_status,
                    "receiptRecord": receipt_record,
                    "receiptPhysicalEpoch": physical_epoch,
                    "originPhysicalEpoch": spec.origin_physical_epoch,
                    "createRequestId": spec.create_request_id,
                    "incarnationId": spec.incarnation_id,
                    "sandboxId": spec.sandbox_id,
                })),
            },
        };
    }

    let create_input = canonical_create_input(&spec);

    // Step 1a: Replay settled Create receipt OR check gate BEFORE writing new admission (C7, A3).
    let admission = receipts
        .admit_create(
            spec.create_request_id.clone(),
            spec.origin_physical_epoch.clone(),
            create_input.clone(),
            ctx,
        )
        .await;

    let outcome = match admission {
        Ok(CreateAdmission::Replay(outcome)) => outcome,
        Ok(CreateAdmission::First) => {
            let started = Arc::new(AtomicBool::new(false));
            // Step 1b: Reserve via owner loop, execute Create off-lock with contact-point permits (C7).
            let create_result = execute_sandbox_create_off_lock(
                &id,
                &state,
                &spec,
                &create_input,
                &physical_epoch,
                &started,
                ctx,
            )
            .await;
            let did_start = started.load(Ordering::SeqCst);
            let settled_outcome = match create_result {
                None => match create_failure(StorageEvidence::NotTouched, None) {
                    Ok(outcome) => outcome,
                    Err(reason) => {
                        return KernelEvent::ExecutorFinished {
                            id,
                            attempt,
                            outcome: ExecutorOutcome::Unknown {
                                what: reason.to_string(),
                                inspection: "required".to_string(),
                                detail: None,
                            },
                        };
                    }
                },
                Some(Ok(outcome)) => outcome,
                Some(Err(reason)) => {
                    return KernelEvent::ExecutorFinished {
                        id,
                        attempt,
                        outcome: ExecutorOutcome::Unknown {
                            what: reason.to_string(),
                            inspection: "required".to_string(),
                            detail: None,
                        },
                    };
                }
            };
            // Step 1c: Settle already-admitted Create receipt on the dedicated single-writer actor (C7).
            let settle_res = receipts
                .settle_create(spec.create_request_id.clone(), settled_outcome.clone())
                .await;
            if settle_res.is_err() && did_start {
                return KernelEvent::ExecutorFinished {
                    id,
                    attempt,
                    outcome: ExecutorOutcome::Unknown {
                        what: "sandbox Create receipt settlement unavailable".to_string(),
                        inspection: "required".to_string(),
                        detail: None,
                    },
                };
            }
            settled_outcome
        }
        Err(AdmitCreateError::Aborted(abort)) => {
            return KernelEvent::ExecutorFinished {
                id,
                attempt,
                outcome: abort_outcome(false, true, abort, false),
            };
        }
        Err(AdmitCreateError::Refused) => {
            return KernelEvent::ExecutorFinished {
                id,
                attempt,
                outcome: ExecutorOutcome::Unknown {
                    what: "sandbox Create admission refused".to_string(),
                    inspection: "required".to_string(),
                    detail: None,
                },
            };
        }
    };

    let outcome_digest = match outcome {
        CreateOutcome::EffectFailed {
            storage_evidence,
            outcome_digest,
        } => {
            let residue = match storage_evidence {
                StorageEvidence::Unusable => FailureResidue::Unknown,
                StorageEvidence::NotTouched
                | StorageEvidence::PriorAvailable
                | StorageEvidence::DetachedAvailable => FailureResidue::None,
            };
            return KernelEvent::ExecutorFinished {
                id,
                attempt,
                outcome: ExecutorOutcome::Failed {
                    cause: "effect_failed".to_string(),
                    residue,
                    detail: Some(serde_json::json!({
                        "failureCode": "effect_failed",
                        "storageEvidence": storage_evidence,
                        "outcomeDigest": outcome_digest,
                        "receiptPhysicalEpoch": physical_epoch,
                        "createRequestId": spec.create_request_id,
                        "incarnationId": spec.incarnation_id,
                        "sandboxId": spec.sandbox_id,
                    })),
                },
            };
        }
        CreateOutcome::Created { outcome_digest } => outcome_digest,
    };

    // Report settled Create immediately in Attempting.facts while opening the Worker Shim bridge.
    let _ = tx.send(KernelEvent::ExecutorProgress {
        id: id.clone(),
        attempt,
        step: Some("bridge_open".to_string()),
        progress: None,
        facts: Some(serde_json::json!({
            "state": "created",
            "outcomeDigest": outcome_digest,
            "receiptPhysicalEpoch": physical_epoch,
            "createRequestId": spec.create_request_id,
            "incarnationId": spec.incarnation_id,
            "sandboxId": spec.sandbox_id,
            "bridgeOpen": false,
        })),
    });

    // Step 2: Plan BridgeOpen on owner loop, then execute natively async under ExecutionContext (C7).
    let cancelled_after_create = || KernelEvent::ExecutorFinished {
        id: id.clone(),
        attempt,
        outcome: ExecutorOutcome::Failed {
            cause: "cancelled_after_create".to_string(),
            residue: FailureResidue::Present,
            detail: Some(serde_json::json!({
                "state": "created",
                "outcomeDigest": outcome_digest,
                "receiptPhysicalEpoch": physical_epoch,
                "createRequestId": spec.create_request_id,
                "incarnationId": spec.incarnation_id,
                "sandboxId": spec.sandbox_id,
                "bridgeOpen": false,
            })),
        },
    };
    let bridge_decision = match state
        .begin_bridge_open_plan(
            spec.incarnation_id.clone(),
            spec.storage.attachment_generation,
            ctx,
        )
        .await
    {
        Ok(decision) => decision,
        Err(_) => return cancelled_after_create(),
    };

    let bridge_res: Result<bool, &'static str> = match bridge_decision {
        Ok(BridgeOpenDecision::AlreadyOpen) => Ok(true),
        Ok(BridgeOpenDecision::NotReady) => Ok(false),
        Err(reason) => Err(reason),
        Ok(BridgeOpenDecision::Execute(plan)) => {
            let identity = plan.prove.identity.clone();
            let open_req_id = spec
                .bridge_open_request_id
                .clone()
                .unwrap_or_else(|| spec.create_request_id.clone());
            let sandbox_name = plan.prove.sandbox.name.clone();
            let request = LifecycleEffectRequest::new(
                &open_req_id,
                &spec.sandbox_integration_binding_ref,
                &sandbox_name,
                LifecycleEffectKind::OpenBridge,
            );
            let bootstrap = WorkerBootstrapRequest {
                sandbox_id: sandbox_name,
                request_id: open_req_id,
                sandbox_integration_binding_ref: spec.sandbox_integration_binding_ref.clone(),
                sandbox_binding_ref: spec.sandbox_binding_ref.clone(),
            };
            match plan
                .execute_incarnation_bridge(&request, bootstrap, ctx)
                .await
            {
                Ok(Some((bridge, exec_monitor))) => {
                    match state
                        .apply_host_mutation(
                            identity,
                            HostMutation::BridgeCommitOpened {
                                bridge,
                                exec_monitor,
                            },
                        )
                        .await
                    {
                        Ok(HostApplyOutcome::Unit) => Ok(true),
                        Err(HostApplyError::Mismatch(reason)) => Err(reason),
                        _ => Err("bridge open commit failed"),
                    }
                }
                Ok(None) => {
                    let _ = state
                        .apply_host_mutation(identity, HostMutation::ReleaseLifecycleClaim)
                        .await;
                    Ok(false)
                }
                Err(reason) => {
                    let _ = state
                        .apply_host_mutation(identity, HostMutation::ReleaseLifecycleClaim)
                        .await;
                    Err(reason)
                }
            }
        }
    };

    match bridge_res {
        Ok(true) => KernelEvent::ExecutorRunning {
            id,
            attempt,
            facts: serde_json::json!({
                "state": "open",
                "createState": "created",
                "outcomeDigest": outcome_digest,
                "receiptPhysicalEpoch": physical_epoch,
                "createRequestId": spec.create_request_id,
                "incarnationId": spec.incarnation_id,
                "sandboxId": spec.sandbox_id,
                "bridgeOpen": true,
                "accepted": true,
                "integrationReady": true,
            }),
        },
        _ => {
            // OQ-4: Sandbox was created even though bridge open failed; keep standing claims (residue=Present).
            KernelEvent::ExecutorFinished {
                id,
                attempt,
                outcome: ExecutorOutcome::Failed {
                    cause: "bridge_open_failed".to_string(),
                    residue: FailureResidue::Present,
                    detail: Some(serde_json::json!({
                        "state": "created",
                        "outcomeDigest": outcome_digest,
                        "receiptPhysicalEpoch": physical_epoch,
                        "createRequestId": spec.create_request_id,
                        "incarnationId": spec.incarnation_id,
                        "sandboxId": spec.sandbox_id,
                        "bridgeOpen": false,
                        "accepted": false,
                        "integrationReady": false,
                        "bridgeState": "binding-conflict",
                    })),
                },
            }
        }
    }
}

async fn run_sandbox_stop(
    spec: HostSandboxObjectSpec,
    physical_epoch: String,
    state: HostStateHandle,
    receipts: ReceiptWriterHandle,
    ctx: &ExecutionContext,
) -> ExecutorOutcome {
    if spec.origin_physical_epoch != physical_epoch {
        return ExecutorOutcome::Absent {
            proof: HostObjectAbsenceProof::EpochReplacement {
                origin_physical_epoch: spec.origin_physical_epoch,
                observing_physical_epoch: physical_epoch.clone(),
                fence_ref: physical_epoch,
            },
        };
    }

    let addr_input = serde_json::json!({
        "backendSessionId": spec.backend_session_id,
        "incarnationId": spec.incarnation_id,
        "packageSnapshotId": spec.package_snapshot_id,
        "sandboxId": spec.sandbox_id,
    });
    let Some((_, locator)) = openshell_address::command_address(&addr_input) else {
        return ExecutorOutcome::Unknown {
            what: "sandbox_release_failed".to_string(),
            inspection: "epoch_replacement_required".to_string(),
            detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
        };
    };

    // AS-13: Accept an already-settled Stop proof even at/after deadline or cancel,
    // while interrupting an unavailable lookup promptly on T22 cancellation or Epoch failure.
    match receipts
        .lookup_stop_replay(
            spec.delete_request_id.clone(),
            physical_epoch.clone(),
            spec.sandbox_id.clone(),
            spec.incarnation_id.clone(),
            ctx,
        )
        .await
    {
        Ok(Ok(Some(StopAdmission::Replay {
            storage_ref,
            scope_digest,
            attachment_generation,
            outcome_digest,
        }))) if !outcome_digest.is_empty() => {
            return ExecutorOutcome::Absent {
                proof: HostObjectAbsenceProof::ExactStop {
                    incarnation_id: spec.incarnation_id,
                    sandbox_id: spec.sandbox_id,
                    origin_physical_epoch: physical_epoch.clone(),
                    observing_physical_epoch: physical_epoch,
                    writer_observation: stopped_writer_projection(
                        &storage_ref,
                        &scope_digest,
                        attachment_generation,
                    ),
                    resource_summary: None,
                },
            };
        }
        Err(abort) => return abort_outcome(false, true, abort, true),
        Ok(_) => {}
    }

    // Step 1: Close Worker Shim bridge if open via single-writer plan + async RPC + gated TakeBridgeForClose (C7, A3).
    {
        let close_plan = match state
            .begin_bridge_close_plan(
                spec.incarnation_id.clone(),
                spec.storage.attachment_generation,
                ctx,
            )
            .await
        {
            Ok(plan) => plan,
            Err(abort) => return abort_outcome(false, true, abort, true),
        };
        if let Some(plan) = close_plan {
            let identity = plan.prove.identity.clone();
            let matched = plan
                .prove
                .prove_before_async(ctx)
                .await
                .is_ok_and(|sandbox| sandbox.name == locator);
            let mut aborted = None;
            if matched {
                match state.take_bridge_for_close(identity.clone(), ctx).await {
                    Ok(Ok(HostApplyOutcome::Bridge(bridge))) => {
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
                        plan.execute_close_off_lock(&request, bridge, ctx).await;
                    }
                    Err(abort) => aborted = Some(abort),
                    Ok(_) => {}
                }
            }
            let _ = state
                .apply_host_mutation(identity, HostMutation::ReleaseLifecycleClaim)
                .await;
            if let Some(abort) = aborted {
                return abort_outcome(false, true, abort, true);
            }
        }
    }

    // Step 2: Lookup stop storage via owner loop, then check replay / admit Stop via single-writer receipt actor (C7).
    let storage = match state
        .lookup_stop_storage(spec.incarnation_id.clone(), physical_epoch.clone(), ctx)
        .await
    {
        Ok(storage) => storage.map(|s| (s.storage_ref, s.scope_digest, s.attachment_generation)),
        Err(abort) => return abort_outcome(false, true, abort, true),
    };

    let stop_admission = match receipts
        .admit_stop(
            spec.delete_request_id.clone(),
            physical_epoch.clone(),
            spec.sandbox_id.clone(),
            spec.incarnation_id.clone(),
            storage,
            spec.create_request_id.clone(),
            spec.lease_id.clone(),
            (
                spec.storage.storage_ref.clone(),
                spec.storage.scope_digest.clone(),
                spec.storage.attachment_generation,
            ),
            ctx,
        )
        .await
    {
        Err(abort) => return abort_outcome(false, true, abort, true),
        Ok(Ok(Some(StopAdmission::Replay {
            storage_ref,
            scope_digest,
            attachment_generation,
            outcome_digest,
        }))) if !outcome_digest.is_empty() => {
            return ExecutorOutcome::Absent {
                proof: HostObjectAbsenceProof::ExactStop {
                    incarnation_id: spec.incarnation_id,
                    sandbox_id: spec.sandbox_id,
                    origin_physical_epoch: physical_epoch.clone(),
                    observing_physical_epoch: physical_epoch,
                    writer_observation: stopped_writer_projection(
                        &storage_ref,
                        &scope_digest,
                        attachment_generation,
                    ),
                    resource_summary: None,
                },
            };
        }
        Ok(Ok(admission)) => admission,
        Ok(Err(reason)) => {
            return ExecutorOutcome::Unknown {
                what: reason.to_string(),
                inspection: "epoch_replacement_required".to_string(),
                detail: None,
            };
        }
    };

    // Step 3: Plan physical Stop on owner loop, execute off-lock with contact permits, commit via apply_host_mutation (C7).
    loop {
        let plan = match state
            .begin_stop_plan(
                spec.incarnation_id.clone(),
                spec.origin_physical_epoch.clone(),
                locator.clone(),
                ctx.deadline_at,
                ctx,
            )
            .await
        {
            Ok(plan) => plan,
            Err(abort) => return abort_outcome(false, true, abort, true),
        };
        let settle_needed = matches!(
            stop_admission,
            Some(StopAdmission::First | StopAdmission::InFlight)
        );

        enum StopStep {
            Deleted {
                storage_tuple: (String, String, u64),
                resource_summary: Option<Value>,
            },
            Pending,
            Refused,
            EpochFault,
        }

        let step = match plan {
            StopPlan::EpochFault(worker) => {
                let _ = tokio::task::spawn_blocking(move || join_detached_worker(worker)).await;
                StopStep::EpochFault
            }
            StopPlan::Refused => StopStep::Refused,
            StopPlan::Unmaterialized => {
                let ok = receipts
                    .is_settled_unmaterialized_create(
                        spec.create_request_id.clone(),
                        spec.origin_physical_epoch.clone(),
                        spec.lease_id.clone(),
                        spec.sandbox_id.clone(),
                        spec.storage.storage_ref.clone(),
                        spec.storage.attachment_generation,
                    )
                    .await;
                if ok {
                    StopStep::Deleted {
                        storage_tuple: (
                            spec.storage.storage_ref.clone(),
                            spec.storage.scope_digest.clone(),
                            spec.storage.attachment_generation,
                        ),
                        resource_summary: None,
                    }
                } else {
                    StopStep::Refused
                }
            }
            StopPlan::Reprove(reprove_plan) => {
                let identity = reprove_plan.identity.clone();
                let ctx_for_stop = ctx.clone();
                let outcome =
                    tokio::task::spawn_blocking(move || reprove_plan.execute(&ctx_for_stop)).await;
                match outcome {
                    Ok(StopReproveOutcome::Deleted) => match state
                        .apply_host_mutation(identity, HostMutation::StopReproveDeleted)
                        .await
                    {
                        Ok(HostApplyOutcome::Storage(storage)) => StopStep::Deleted {
                            storage_tuple: (
                                storage.storage_ref,
                                storage.scope_digest,
                                storage.attachment_generation,
                            ),
                            resource_summary: None,
                        },
                        _ => StopStep::Refused,
                    },
                    Ok(StopReproveOutcome::Pending { shared_host_dead }) => match state
                        .apply_host_mutation(
                            identity,
                            HostMutation::StopReprovePending { shared_host_dead },
                        )
                        .await
                    {
                        Ok(HostApplyOutcome::Unit) => StopStep::Pending,
                        Err(HostApplyError::EpochFault(worker)) => {
                            let _ =
                                tokio::task::spawn_blocking(move || join_detached_worker(worker))
                                    .await;
                            StopStep::EpochFault
                        }
                        _ => StopStep::Refused,
                    },
                    Err(_) => {
                        let _ = state
                            .apply_host_mutation(identity, HostMutation::ReleaseLifecycleClaim)
                            .await;
                        StopStep::EpochFault
                    }
                }
            }
            StopPlan::Original(mut original_plan) => {
                let identity = original_plan.identity.clone();
                let ctx_for_stop = ctx.clone();
                let outcome = tokio::task::spawn_blocking(move || {
                    let out = original_plan.execute(false, &ctx_for_stop);
                    (out, original_plan.resources)
                })
                .await;
                match outcome {
                    Ok((StopOriginalOutcome::Deleted { resource_summary }, _resources)) => {
                        match state
                            .apply_host_mutation(
                                identity,
                                HostMutation::StopOriginalDeleted {
                                    name: locator.clone(),
                                },
                            )
                            .await
                        {
                            Ok(HostApplyOutcome::Storage(storage)) => StopStep::Deleted {
                                storage_tuple: (
                                    storage.storage_ref,
                                    storage.scope_digest,
                                    storage.attachment_generation,
                                ),
                                resource_summary,
                            },
                            _ => StopStep::Refused,
                        }
                    }
                    Ok((StopOriginalOutcome::Pending { shared_host_dead }, resources)) => {
                        match state
                            .apply_host_mutation(
                                identity,
                                HostMutation::StopOriginalPending {
                                    resources,
                                    shared_host_dead,
                                },
                            )
                            .await
                        {
                            Ok(HostApplyOutcome::Unit) => StopStep::Pending,
                            Err(HostApplyError::EpochFault(worker)) => {
                                let _ = tokio::task::spawn_blocking(move || {
                                    join_detached_worker(worker)
                                })
                                .await;
                                StopStep::EpochFault
                            }
                            _ => StopStep::Refused,
                        }
                    }
                    Err(_) => StopStep::EpochFault,
                }
            }
        };

        match step {
            StopStep::Deleted {
                storage_tuple: (storage_ref, scope_digest, attachment_generation),
                resource_summary,
            } => {
                let writer_observation =
                    stopped_writer_projection(&storage_ref, &scope_digest, attachment_generation);
                let proof_json = serde_json::json!({
                    "state": "deleted",
                    "proofKind": "exact",
                    "sandboxId": spec.sandbox_id,
                    "incarnationId": spec.incarnation_id,
                    "originPhysicalEpoch": spec.origin_physical_epoch,
                    "observingPhysicalEpoch": physical_epoch,
                    "writerObservation": writer_observation,
                });
                if settle_needed
                    && receipts
                        .settle_stop(spec.delete_request_id.clone(), proof_json)
                        .await
                        .is_err()
                {
                    return ExecutorOutcome::Unknown {
                        what: "sandbox_stop_receipt_settlement_unavailable".to_string(),
                        inspection: "epoch_replacement_required".to_string(),
                        detail: None,
                    };
                }
                return ExecutorOutcome::Absent {
                    proof: HostObjectAbsenceProof::ExactStop {
                        incarnation_id: spec.incarnation_id,
                        sandbox_id: spec.sandbox_id,
                        origin_physical_epoch: spec.origin_physical_epoch,
                        observing_physical_epoch: physical_epoch,
                        writer_observation,
                        resource_summary,
                    },
                };
            }
            StopStep::Pending => {
                if let Err(abort) = ctx.sleep_backoff(Duration::from_millis(250)).await {
                    return abort_outcome(true, true, abort, true);
                }
            }
            StopStep::Refused => {
                return ExecutorOutcome::Unknown {
                    what: "sandbox_release_failed".to_string(),
                    inspection: "epoch_replacement_required".to_string(),
                    detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                };
            }
            StopStep::EpochFault => {
                return ExecutorOutcome::Unknown {
                    what: "sandbox_stop_epoch_fault".to_string(),
                    inspection: "epoch_replacement_required".to_string(),
                    detail: None,
                };
            }
        }
    }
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
        environment.insert(name.clone(), value.to_string());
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
                    .to_string(),
                volume_ref: target
                    .get("volumeRef")
                    .and_then(Value::as_str)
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
fn stopped_writer_projection(storage_ref: &str, scope_digest: &str, generation: u64) -> Value {
    serde_json::json!({
        "state": "detached",
        "storageRef": storage_ref,
        "scopeDigest": scope_digest,
        "attachmentGeneration": generation,
    })
}

/// Canonicalizes all observed targets, including retained inactive targets.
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
    storage: Option<Value>,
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

/// Classifies a no-Sandbox outcome from exact physical Volume evidence off-lock (C6).
fn inspect_create_failure_off_lock(
    volumes: &PersistentVolumeStore,
    has_no_live: bool,
    storage: &StorageAttachmentRequest,
) -> Result<CreateOutcome, &'static str> {
    if !has_no_live {
        return create_failure(StorageEvidence::Unusable, None);
    }
    let generation = storage.attachment_generation;
    let inspection = volumes.inspect(&storage.storage_ref, generation);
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
        let prior = volumes.inspect(&storage.storage_ref, generation - 1);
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

/// Runs Sandbox Create via owner-loop reservation, contact-point permits, and `apply_host_mutation` (C7).
#[allow(clippy::too_many_arguments)]
async fn execute_sandbox_create_off_lock(
    object_id: &str,
    state: &HostStateHandle,
    spec: &HostSandboxObjectSpec,
    input: &Value,
    expected_epoch: &str,
    started: &Arc<AtomicBool>,
    ctx: &ExecutionContext,
) -> Option<Result<CreateOutcome, &'static str>> {
    let parsed = (|| {
        let (_, name) = openshell_address::command_address(input).ok_or("sandbox address invalid")?;
        if spec.origin_physical_epoch != expected_epoch {
            return Err("sandbox Create scope invalid");
        }
        let request = LifecycleEffectRequest::new(
            &spec.create_request_id,
            &spec.lease_id,
            &name,
            LifecycleEffectKind::CreateSandbox,
        );
        let sandbox_spec = SandboxSpec {
            image: Some(spec.image_digest.clone()),
            labels: HashMap::new(),
            environment: parse_sandbox_environment(input.get("environment"))?,
            providers: Vec::new(),
            gpu: false,
            ..Default::default()
        };
        let credentials = credential_carrier::parse_bindings(input.get("credentialBindings"))?;
        let policy = render_sandbox_policy(&spec.policy_intent)?;
        let storage = parse_storage_attachment(input.get("storage"))?;
        if !storage_targets_allowed(&policy, &storage) {
            return Err("sandbox storage targets not writable by policy");
        }
        Ok((name, request, sandbox_spec, credentials, policy, storage))
    })();
    let (name, request, sandbox_spec, credentials, policy, storage) = match parsed {
        Ok(parts) => parts,
        Err(_) => {
            // Still pass through the state channel interruptibly so cancelled pre-contact creates report NotTouched.
            let _ = state.persistent_volumes_handle(ctx).await.ok()?;
            return Some(create_failure(StorageEvidence::NotTouched, None));
        }
    };
    let mut plan = match state
        .begin_create_plan(
            object_id.to_owned(),
            spec.incarnation_id.clone(),
            expected_epoch.to_owned(),
            request.clone(),
            storage.clone(),
            ctx,
        )
        .await
        .ok()?
    {
        Ok(plan) => *plan,
        Err(_) => return Some(create_failure(StorageEvidence::NotTouched, None)),
    };
    let identity = plan.identity.clone();
    let volumes = plan.persistent_volumes.clone();
    let image_digest = spec.image_digest.clone();
    let ctx_for_create = ctx.clone();
    let started_for_create = Arc::clone(started);

    enum CreateWork {
        AbortedBeforeContact,
        StorageSeedUncertain,
        PrepareStorageFailed,
        PrepareCredsUnsubmittedFailed,
        PrepareCredsFailed,
        OffLock(
            CreateOffLockOutcome,
            Option<credential_carrier::CredentialCarrier>,
        ),
    }

    let work = tokio::task::spawn_blocking(move || {
        if ctx_for_create.check_gate().is_err() {
            return (CreateWork::AbortedBeforeContact, plan);
        }
        let mut mounts =
            match plan.prepare_storage(&image_digest, &ctx_for_create, &started_for_create) {
                Ok(mounts) => mounts,
                Err("persistent storage seed cleanup uncertain") => {
                    return (CreateWork::StorageSeedUncertain, plan);
                }
                Err(_) if !started_for_create.load(Ordering::SeqCst)
                    && ctx_for_create.check_gate().is_err() =>
                {
                    return (CreateWork::AbortedBeforeContact, plan);
                }
                Err(_) => return (CreateWork::PrepareStorageFailed, plan),
            };
        let mut carrier =
            match plan.prepare_credentials(&image_digest, credentials, &mut mounts, &ctx_for_create)
            {
                Ok(carrier) => carrier,
                Err(_) => {
                    if plan.release_unsubmitted_storage().is_err() {
                        return (CreateWork::PrepareCredsUnsubmittedFailed, plan);
                    }
                    return (CreateWork::PrepareCredsFailed, plan);
                }
            };
        let out = plan.execute_create_off_lock(
            sandbox_spec,
            policy,
            &mounts,
            &mut carrier,
            &ctx_for_create,
            &started_for_create,
        );
        (CreateWork::OffLock(out, carrier), plan)
    })
    .await;

    let (work, plan) = match work {
        Ok(pair) => pair,
        Err(_) => {
            let _ = state
                .apply_host_mutation(identity, HostMutation::ReleaseLifecycleClaim)
                .await;
            return Some(Err("sandbox create worker panicked"));
        }
    };

    match work {
        CreateWork::AbortedBeforeContact => {
            if state
                .apply_host_mutation(
                    identity.clone(),
                    HostMutation::CreateRetireUnmaterialized {
                        request: request.clone(),
                    },
                )
                .await
                .is_err()
            {
                let _ = state
                    .apply_host_mutation(identity, HostMutation::ReleaseLifecycleClaim)
                    .await;
            }
            None
        }
        CreateWork::StorageSeedUncertain => {
            let _ = state
                .apply_host_mutation(identity, HostMutation::ReleaseLifecycleClaim)
                .await;
            Some(Err("persistent storage seed cleanup uncertain"))
        }
        CreateWork::PrepareStorageFailed | CreateWork::PrepareCredsFailed => {
            if state
                .apply_host_mutation(
                    identity.clone(),
                    HostMutation::CreateRetireUnmaterialized {
                        request: request.clone(),
                    },
                )
                .await
                .is_err()
            {
                let _ = state
                    .apply_host_mutation(identity, HostMutation::ReleaseLifecycleClaim)
                    .await;
            }
            let has_no_live = state.has_no_live_sandbox(name).await;
            let storage_clone = storage.clone();
            let outcome = tokio::task::spawn_blocking(move || {
                inspect_create_failure_off_lock(&volumes, has_no_live, &storage_clone)
            })
            .await;
            Some(match outcome {
                Ok(res) => res,
                Err(_) => Err("sandbox create worker panicked"),
            })
        }
        CreateWork::PrepareCredsUnsubmittedFailed => {
            let _ = state
                .apply_host_mutation(identity, HostMutation::ReleaseLifecycleClaim)
                .await;
            Some(create_failure(StorageEvidence::Unusable, None))
        }
        CreateWork::OffLock(CreateOffLockOutcome::PreContactErr(reason), carrier) => {
            if carrier.is_none() {
                if state
                    .apply_host_mutation(
                        identity.clone(),
                        HostMutation::CreateRetireUnmaterialized {
                            request: request.clone(),
                        },
                    )
                    .await
                    .is_err()
                {
                    let _ = state
                        .apply_host_mutation(identity, HostMutation::ReleaseLifecycleClaim)
                        .await;
                }
            } else {
                let _ = state
                    .apply_host_mutation(identity, HostMutation::ReleaseLifecycleClaim)
                    .await;
            }
            Some(Err(reason))
        }
        CreateWork::OffLock(
            CreateOffLockOutcome::Uncertain {
                loss,
                reason,
                elapsed,
            },
            carrier,
        ) => {
            if let Ok(HostApplyOutcome::FenceWorker(worker)) = state
                .apply_host_mutation(
                    identity,
                    HostMutation::CreateUncertain {
                        request,
                        carrier,
                        loss,
                        elapsed,
                    },
                )
                .await
            {
                let _ = tokio::task::spawn_blocking(move || join_detached_worker(worker)).await;
            }
            Some(Err(reason))
        }
        CreateWork::OffLock(
            CreateOffLockOutcome::Rejected {
                resident_id,
                absent,
            },
            carrier,
        ) => {
            let mut stop_plan = match state
                .apply_host_mutation(
                    identity,
                    HostMutation::CreateRejectedBeginStop {
                        name: name.clone(),
                        resident_id,
                        carrier,
                        stop_deadline: ctx.deadline_at,
                    },
                )
                .await
            {
                Ok(HostApplyOutcome::StopPlan(stop_plan)) => *stop_plan,
                Err(HostApplyError::Mismatch(reason)) => return Some(Err(reason)),
                _ => return Some(Err("sandbox Create rejected stop plan failed")),
            };
            let stop_identity = stop_plan.identity.clone();
            let ctx_for_stop = ctx.clone();
            let stopped = tokio::task::spawn_blocking(move || {
                let out = stop_plan.execute(absent, &ctx_for_stop);
                (out, stop_plan.resources)
            })
            .await;
            match stopped {
                Ok((StopOriginalOutcome::Deleted { .. }, _resources)) => {
                    if state
                        .apply_host_mutation(
                            stop_identity,
                            HostMutation::StopOriginalDeleted { name: name.clone() },
                        )
                        .await
                        .is_err()
                    {
                        return Some(Err("sandbox Create rejected cleanup CAS mismatch"));
                    }
                    let has_no_live = state.has_no_live_sandbox(name).await;
                    let storage_clone = storage.clone();
                    let outcome = tokio::task::spawn_blocking(move || {
                        inspect_create_failure_off_lock(&volumes, has_no_live, &storage_clone)
                    })
                    .await;
                    Some(match outcome {
                        Ok(res) => res,
                        Err(_) => Err("sandbox create worker panicked"),
                    })
                }
                Ok((StopOriginalOutcome::Pending { shared_host_dead }, resources)) => {
                    if let Err(HostApplyError::EpochFault(worker)) = state
                        .apply_host_mutation(
                            stop_identity,
                            HostMutation::StopOriginalPending {
                                resources,
                                shared_host_dead,
                            },
                        )
                        .await
                    {
                        let _ =
                            tokio::task::spawn_blocking(move || join_detached_worker(worker)).await;
                    }
                    Some(Err("sandbox Create rejected cleanup unproved"))
                }
                Err(_) => Some(Err("sandbox create worker panicked")),
            }
        }
        CreateWork::OffLock(
            CreateOffLockOutcome::Ready {
                sandbox,
                credential_mismatch,
            },
            carrier,
        ) => {
            match state
                .apply_host_mutation(
                    identity,
                    HostMutation::CreateBindReady { sandbox, carrier },
                )
                .await
            {
                Ok(HostApplyOutcome::Unit) => {}
                Err(HostApplyError::Mismatch(reason)) => return Some(Err(reason)),
                _ => return Some(Err("sandbox Create CAS mismatch")),
            }
            if credential_mismatch {
                return Some(Err("sandbox Create credential mounts unproved"));
            }
            let inspected = tokio::task::spawn_blocking(move || plan.inspect_storage()).await;
            let Ok(inspection) = inspected else {
                return Some(Err("sandbox create worker panicked"));
            };
            if inspection["state"] != "attached"
                || inspection["attachment"]["sandboxId"] != name
                || inspection["scopeDigest"] != storage.scope_digest
                || inspection["layoutDigest"] != storage.layout_digest
            {
                return Some(Err("sandbox storage attachment proof unavailable"));
            }
            let result = serde_json::json!({
                "sandboxId": spec.sandbox_id,
                "state": "created",
                "storage": create_storage_outcome(&storage, storage.attachment_generation, &inspection),
            });
            Some(outcome_digest(&result).map(|digest| CreateOutcome::Created {
                outcome_digest: digest,
            }))
        }
    }
}

/// Applies the off-lock CAS-checked stop owner after a file-effect failure via `HostStateHandle` (C7).
async fn stop_after_file_failure_off_lock(
    state: &HostStateHandle,
    incarnation_id: &str,
    physical_epoch: &str,
    sandbox_name: &str,
    ctx: &ExecutionContext,
) -> bool {
    let Ok(plan) = state
        .begin_stop_plan(
            incarnation_id.to_owned(),
            physical_epoch.to_owned(),
            sandbox_name.to_owned(),
            ctx.deadline_at,
            ctx,
        )
        .await
    else {
        return false;
    };
    match plan {
        StopPlan::Original(mut original_plan) => {
            let identity = original_plan.identity.clone();
            let ctx_for_stop = ctx.clone();
            let stopped = tokio::task::spawn_blocking(move || {
                let out = original_plan.execute(false, &ctx_for_stop);
                (out, original_plan.resources)
            })
            .await;
            match stopped {
                Ok((StopOriginalOutcome::Deleted { .. }, _)) => state
                    .apply_host_mutation(
                        identity,
                        HostMutation::StopOriginalDeleted {
                            name: sandbox_name.to_owned(),
                        },
                    )
                    .await
                    .is_ok(),
                Ok((StopOriginalOutcome::Pending { shared_host_dead }, resources)) => {
                    if let Err(HostApplyError::EpochFault(worker)) = state
                        .apply_host_mutation(
                            identity,
                            HostMutation::StopOriginalPending {
                                resources,
                                shared_host_dead,
                            },
                        )
                        .await
                    {
                        let _ =
                            tokio::task::spawn_blocking(move || join_detached_worker(worker)).await;
                    }
                    false
                }
                Err(_) => false,
            }
        }
        StopPlan::Reprove(reprove_plan) => {
            let identity = reprove_plan.identity.clone();
            let ctx_for_stop = ctx.clone();
            let outcome =
                tokio::task::spawn_blocking(move || reprove_plan.execute(&ctx_for_stop)).await;
            match outcome {
                Ok(StopReproveOutcome::Deleted) => state
                    .apply_host_mutation(identity, HostMutation::StopReproveDeleted)
                    .await
                    .is_ok(),
                Ok(StopReproveOutcome::Pending { shared_host_dead }) => {
                    if let Err(HostApplyError::EpochFault(worker)) = state
                        .apply_host_mutation(
                            identity,
                            HostMutation::StopReprovePending { shared_host_dead },
                        )
                        .await
                    {
                        let _ =
                            tokio::task::spawn_blocking(move || join_detached_worker(worker)).await;
                    }
                    false
                }
                Err(_) => {
                    let _ = state
                        .apply_host_mutation(identity, HostMutation::ReleaseLifecycleClaim)
                        .await;
                    false
                }
            }
        }
        StopPlan::EpochFault(worker) => {
            let _ = tokio::task::spawn_blocking(move || join_detached_worker(worker)).await;
            false
        }
        StopPlan::Unmaterialized | StopPlan::Refused => false,
    }
}

async fn run_image_acquire(
    handle: ImageExecutorHandle,
    object_id: &str,
    image_reference: &str,
    ctx: &ExecutionContext,
) -> ExecutorOutcome {
    match handle
        .acquire_image_cancellable_before(object_id, image_reference, ctx)
        .await
    {
        Ok(digest) => ExecutorOutcome::Succeeded {
            result: serde_json::json!({ "digest": digest }),
        },
        Err(ImageAcquireError::Failed(reason)) => ExecutorOutcome::Failed {
            cause: reason.to_string(),
            residue: FailureResidue::None,
            detail: None,
        },
        Err(ImageAcquireError::Unknown(reason)) => ExecutorOutcome::Unknown {
            what: reason.to_string(),
            inspection: "inspect_local_image_store".to_string(),
            detail: None,
        },
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_image_build(
    handle: ImageExecutorHandle,
    object_id: &str,
    authority: Option<String>,
    sender: Option<h2::client::SendRequest<Bytes>>,
    context_ref: String,
    context_digest: String,
    dockerfile_digest: String,
    dockerfile_byte_length: u64,
    arguments: Vec<(String, String)>,
    arguments_digest: String,
    egress_grants: BTreeSet<String>,
    layer_limit: u32,
    output_limit_bytes: u64,
    time_limit_seconds: u64,
    ctx: &ExecutionContext,
) -> ExecutorOutcome {
    if let Err(abort) = ctx.check_gate() {
        return abort_outcome(false, true, abort, false);
    }
    let (Some(authority), Some(mut sender)) = (authority, sender) else {
        return ExecutorOutcome::Failed {
            cause: "image.build transport unavailable".to_string(),
            residue: FailureResidue::None,
            detail: None,
        };
    };
    let fetched = match ctx
        .run_cancellable(nanocore_session::fetch_object_build_input(
            &authority,
            &mut sender,
            object_id,
            &dockerfile_digest,
            dockerfile_byte_length,
        ))
        .await
    {
        Ok(fetched) => fetched,
        Err(abort) => return abort_outcome(false, true, abort, false),
    };
    let dockerfile = match fetched {
        Ok(content) => content,
        Err(reason) => {
            return ExecutorOutcome::Failed {
                cause: reason.to_string(),
                residue: FailureResidue::None,
                detail: None,
            };
        }
    };
    if let Err(abort) = ctx.check_gate() {
        return abort_outcome(false, true, abort, false);
    }
    let time_limit = Duration::from_secs(time_limit_seconds).min(ctx.remaining());
    let definition = BuildDefinition {
        context_ref,
        context_digest,
        dockerfile,
        arguments,
        egress_grants,
        time_limit,
        output_limit_bytes,
        layer_limit,
    };
    let obj_id = object_id.to_string();
    let ctx_for_build = ctx.clone();
    let mutated = Arc::new(AtomicBool::new(false));
    let mutated_for_build = Arc::clone(&mutated);
    let result = tokio::task::spawn_blocking(move || {
        handle.build_image_blocking(
            &obj_id,
            &dockerfile_digest,
            &arguments_digest,
            definition,
            &ctx_for_build,
            &mutated_for_build,
        )
    })
    .await;
    let did_mutate = mutated.load(Ordering::SeqCst);
    if let Err(abort) = ctx.check_gate() {
        return if did_mutate {
            ExecutorOutcome::Unknown {
                what: match abort {
                    GateAbort::Cancelled => "image.build cancelled during execution",
                    GateAbort::DeadlineExceeded => "image.build deadline exceeded during execution",
                    GateAbort::EpochFailed => "image.build epoch failed during execution",
                }
                .to_string(),
                inspection: "inspect_local_image_store".to_string(),
                detail: None,
            }
        } else {
            ExecutorOutcome::Failed {
                cause: match abort {
                    GateAbort::Cancelled => "image.build cancelled",
                    GateAbort::DeadlineExceeded => "image.build deadline exceeded",
                    GateAbort::EpochFailed => "image.build epoch failed",
                }
                .to_string(),
                residue: FailureResidue::None,
                detail: None,
            }
        };
    }
    match result {
        Ok(Ok(digest)) => ExecutorOutcome::Succeeded {
            result: serde_json::json!({ "digest": digest }),
        },
        Ok(Err(reason)) if did_mutate => ExecutorOutcome::Unknown {
            what: reason.to_string(),
            inspection: "inspect_local_image_store".to_string(),
            detail: None,
        },
        Ok(Err(reason)) => ExecutorOutcome::Failed {
            cause: reason.to_string(),
            residue: FailureResidue::None,
            detail: None,
        },
        Err(_) => ExecutorOutcome::Unknown {
            what: "image build worker task panicked".to_string(),
            inspection: "inspect_local_image_store".to_string(),
            detail: None,
        },
    }
}

async fn run_image_inspect(
    handle: ImageExecutorHandle,
    image_digest: &str,
    ctx: &ExecutionContext,
) -> ExecutorOutcome {
    // OQ-1: read-only inspect reports Failed(None) on cancel/deadline/epoch/error (never Unknown residue).
    if let Err(abort) = ctx.check_gate() {
        return abort_outcome(false, false, abort, false);
    }
    let digest = image_digest.to_string();
    let ctx_for_inspect = ctx.clone();
    let result = tokio::task::spawn_blocking(move || {
        handle.inspect_image_blocking(&digest, &ctx_for_inspect)
    })
    .await;
    if let Err(abort) = ctx.check_gate() {
        return abort_outcome(false, false, abort, false);
    }
    match result {
        Ok(Ok(inspection)) => ExecutorOutcome::Succeeded { result: inspection },
        Ok(Err(reason)) => ExecutorOutcome::Failed {
            cause: reason.to_string(),
            residue: FailureResidue::None,
            detail: None,
        },
        Err(_) => ExecutorOutcome::Failed {
            cause: "image inspect worker task panicked".to_string(),
            residue: FailureResidue::None,
            detail: None,
        },
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_transfer_object(
    object_id: &str,
    spec: HostTransferObjectSpec,
    state: HostStateHandle,
    staging_root: PathBuf,
    authority: Option<String>,
    sender: Option<h2::client::SendRequest<Bytes>>,
    ctx: &ExecutionContext,
) -> ExecutorOutcome {
    match spec {
        HostTransferObjectSpec::Import {
            incarnation_id,
            attachment_generation,
            slot,
            relative_path,
            ..
        } => {
            if let Err(abort) = ctx.check_gate() {
                return abort_outcome(false, true, abort, false);
            }
            let (Some(authority), Some(mut sender)) = (authority, sender) else {
                return ExecutorOutcome::Failed {
                    cause: "transfer.import session unavailable".to_string(),
                    residue: FailureResidue::None,
                    detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                };
            };
            // G1 (A7): Interruptible H2 receive with unsealed staging so pre-gate drop scrubs memfd bytes.
            let fetched = match ctx
                .run_cancellable(nanocore_session::fetch_transfer_import_bytes(
                    &authority,
                    &mut sender,
                    object_id,
                    &staging_root,
                    false,
                ))
                .await
            {
                Ok(fetched) => fetched,
                Err(abort) => return abort_outcome(false, true, abort, false),
            };
            let (mut file_data, raw_provider_binding) = match fetched {
                Ok(fetched) => fetched,
                Err(reason) => {
                    return ExecutorOutcome::Failed {
                        cause: reason.to_string(),
                        residue: FailureResidue::None,
                        detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                    };
                }
            };
            let provider_binding = raw_provider_binding.map(ZeroizingJsonValue);
            if file_data.incarnation_id != incarnation_id
                || file_data.attachment_generation != attachment_generation
                || file_data.slot != slot
                || file_data.relative_path != PathBuf::from(&relative_path)
            {
                return ExecutorOutcome::Failed {
                    cause: "transfer.import stream metadata disagrees with spec".to_string(),
                    residue: FailureResidue::None,
                    detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                };
            }
            // Plan import on owner loop (claims `transfer_exec_id`), then prove natively async (A7, no pool stall).
            let plan = match state
                .plan_transfer_import(
                    file_data.incarnation_id.clone(),
                    file_data.attachment_generation,
                    ctx,
                )
                .await
            {
                Ok(Ok(plan)) => *plan,
                Ok(Err(reason)) => {
                    return ExecutorOutcome::Failed {
                        cause: reason.to_string(),
                        residue: FailureResidue::None,
                        detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                    };
                }
                Err(abort) => return abort_outcome(false, true, abort, false),
            };
            let identity = plan.prove.identity.clone();
            let incarnation_id = plan.prove.incarnation.id.clone();
            let physical_epoch = plan.prove.physical_epoch.clone();
            let sandbox_name = plan.prove.sandbox.name.clone();
            let obj_id = object_id.to_string();

            // A7: Keep unsealed `file_data` and `provider_binding` on this async task while proving
            // so withdrawal interrupts the proof wait immediately and scrubs staged bytes without
            // waiting for any blocking worker!
            let ctx_for_prove = ctx.clone();
            let prove_handle = tokio::task::spawn_blocking(move || {
                let res = plan.prove.prove_before(&ctx_for_prove);
                (plan, res)
            });
            let proved = match ctx.run_cancellable(prove_handle).await {
                Ok(Ok((plan, Ok(_)))) => Ok(plan),
                Ok(Ok((_, Err(_)))) => Err(None),
                Ok(Err(_)) => Err(Some("transfer.import worker task panicked")),
                Err(abort) => {
                    drop(file_data);
                    drop(provider_binding);
                    let _ = state
                        .apply_host_mutation(identity, HostMutation::ReleaseTransferClaim)
                        .await;
                    return abort_outcome(false, true, abort, false);
                }
            };
            let plan = match proved {
                Ok(plan) => plan,
                Err(Some(reason)) => {
                    drop(file_data);
                    drop(provider_binding);
                    let _ = state
                        .apply_host_mutation(identity, HostMutation::ReleaseTransferClaim)
                        .await;
                    return ExecutorOutcome::Unknown {
                        what: reason.to_string(),
                        inspection: "inspect_sandbox_state".to_string(),
                        detail: None,
                    };
                }
                Err(None) => {
                    drop(file_data);
                    drop(provider_binding);
                    let _ = state
                        .apply_host_mutation(identity, HostMutation::ReleaseTransferClaim)
                        .await;
                    if let Err(abort) = ctx.check_gate() {
                        return abort_outcome(false, true, abort, false);
                    }
                    return ExecutorOutcome::Failed {
                        cause: "reference.import attachment binding refused".to_string(),
                        residue: FailureResidue::None,
                        detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                    };
                }
            };

            let started = Arc::new(AtomicBool::new(false));
            let import_outcome = if let Some(metadata) = provider_binding {
                // A7: Validate & read static-provider body into ZeroizingString BEFORE sealing or
                // committing any provider material to `providers`!
                let rel_path = file_data.relative_path.clone();
                let entry = file_data.entry;
                let ctx_for_prep = ctx.clone();
                let obj_id_clone = obj_id.clone();
                let prepared = tokio::task::spawn_blocking(move || {
                    let res = plan.prepare_static_provider_off_lock(
                        &obj_id_clone,
                        &rel_path,
                        &entry,
                        metadata.as_value(),
                        &ctx_for_prep,
                    );
                    drop(entry);
                    drop(metadata);
                    (plan, res)
                })
                .await;
                match prepared {
                    Ok((plan, Ok((binding, material, byte_length)))) => {
                        // Contact-point permit immediately before mutating `providers` (A3, A7).
                        if let Err(abort) = ctx.check_gate() {
                            drop(material);
                            let _ = state
                                .apply_host_mutation(identity, HostMutation::ReleaseTransferClaim)
                                .await;
                            return abort_outcome(false, true, abort, false);
                        }
                        let material_for_commit =
                            ZeroizingString::new(material.to_owned_secret());
                        match state
                            .apply_host_mutation(
                                identity.clone(),
                                HostMutation::CommitStaticProviderEvidence {
                                    binding,
                                    material: material_for_commit,
                                },
                            )
                            .await
                        {
                            Ok(HostApplyOutcome::StaticProviderCommitted { binding, prior }) => {
                                started.store(true, Ordering::SeqCst);
                                let rel_path = file_data.relative_path.clone();
                                let ctx_for_act = ctx.clone();
                                tokio::task::spawn_blocking(move || {
                                    plan.activate_static_provider_off_lock(
                                        &rel_path,
                                        byte_length,
                                        &prior,
                                        &binding,
                                        material,
                                        &ctx_for_act,
                                    )
                                })
                                .await
                            }
                            Err(HostApplyError::Mismatch(reason)) => {
                                drop(material);
                                Ok(ImportOffLockOutcome::Unproved(reason))
                            }
                            _ => {
                                drop(material);
                                Ok(ImportOffLockOutcome::Unproved(
                                    "reference.import Provider CAS mismatch",
                                ))
                            }
                        }
                    }
                    Ok((_, Err(reason))) => {
                        if let Err(abort) = ctx.check_gate() {
                            let _ = state
                                .apply_host_mutation(identity, HostMutation::ReleaseTransferClaim)
                                .await;
                            return abort_outcome(false, true, abort, false);
                        }
                        Ok(ImportOffLockOutcome::Unproved(reason))
                    }
                    Err(err) => Err(err),
                }
            } else if matches!(
                file_data.slot.as_str(),
                "runtime-credential" | "runtime-credential-replace"
            ) {
                if let Err(abort) = ctx.check_gate() {
                    drop(file_data);
                    let _ = state
                        .apply_host_mutation(identity, HostMutation::ReleaseTransferClaim)
                        .await;
                    return abort_outcome(false, true, abort, false);
                }
                if let crate::sandbox_bridge::ImportEntry::File { file, .. } = &mut file_data.entry
                    && file.seal_for_delivery().is_err()
                {
                    let _ = state
                        .apply_host_mutation(identity, HostMutation::ReleaseTransferClaim)
                        .await;
                    return ExecutorOutcome::Failed {
                        cause: "transfer.import staging seal failed".to_string(),
                        residue: FailureResidue::None,
                        detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                    };
                }
                let mut carrier = match state
                    .apply_host_mutation(identity.clone(), HostMutation::CredentialTakeForImport)
                    .await
                {
                    Ok(HostApplyOutcome::CredentialCarrier(carrier)) => carrier,
                    _ => {
                        let _ = state
                            .apply_host_mutation(identity, HostMutation::ReleaseTransferClaim)
                            .await;
                        return ExecutorOutcome::Failed {
                            cause: "credential binding unavailable".to_string(),
                            residue: FailureResidue::None,
                            detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                        };
                    }
                };
                let ctx_for_import = ctx.clone();
                let started_for_import = Arc::clone(&started);
                let result = tokio::task::spawn_blocking(move || {
                    let res = plan.import_credential_off_lock(
                        &mut carrier,
                        &obj_id,
                        &file_data.slot,
                        &file_data.relative_path,
                        &file_data.entry,
                        &ctx_for_import,
                        &started_for_import,
                    );
                    (carrier, res)
                })
                .await;
                match result {
                    Ok((carrier, res)) => {
                        let _ = state
                            .apply_host_mutation(
                                identity.clone(),
                                HostMutation::CredentialReturnAfterImport { carrier },
                            )
                            .await;
                        Ok(match res {
                            Ok(val) => ImportOffLockOutcome::Succeeded(val),
                            Err(err) => err,
                        })
                    }
                    Err(err) => Err(err),
                }
            } else {
                if let Err(abort) = ctx.check_gate() {
                    drop(file_data);
                    let _ = state
                        .apply_host_mutation(identity, HostMutation::ReleaseTransferClaim)
                        .await;
                    return abort_outcome(false, true, abort, false);
                }
                if let crate::sandbox_bridge::ImportEntry::File { file, .. } = &mut file_data.entry
                    && file.seal_for_delivery().is_err()
                {
                    let _ = state
                        .apply_host_mutation(identity, HostMutation::ReleaseTransferClaim)
                        .await;
                    return ExecutorOutcome::Failed {
                        cause: "transfer.import staging seal failed".to_string(),
                        residue: FailureResidue::None,
                        detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                    };
                }
                let ctx_for_import = ctx.clone();
                let started_for_import = Arc::clone(&started);
                tokio::task::spawn_blocking(move || {
                    plan.import_file_or_dir_off_lock(
                        &obj_id,
                        &file_data.slot,
                        &file_data.relative_path,
                        &file_data.entry,
                        &ctx_for_import,
                        &started_for_import,
                    )
                })
                .await
            };

            // Always release `transfer_exec_id` before returning or triggering cleanup Stop (A12).
            let _ = state
                .apply_host_mutation(identity, HostMutation::ReleaseTransferClaim)
                .await;

            let did_start = started.load(Ordering::SeqCst);
            match import_outcome {
                Ok(ImportOffLockOutcome::Succeeded(value)) => {
                    ExecutorOutcome::Succeeded { result: value }
                }
                Ok(ImportOffLockOutcome::Unproved(reason)) => {
                    if !did_start
                        && let Err(abort) = ctx.check_gate()
                    {
                        return abort_outcome(false, true, abort, false);
                    }
                    ExecutorOutcome::Unknown {
                        what: reason.to_string(),
                        inspection: "inspect_sandbox_state".to_string(),
                        detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                    }
                }
                Ok(ImportOffLockOutcome::FailedNeedsCleanup) => {
                    let cleaned = stop_after_file_failure_off_lock(
                        &state,
                        &incarnation_id,
                        &physical_epoch,
                        &sandbox_name,
                        ctx,
                    )
                    .await;
                    let reason = if cleaned {
                        REFERENCE_IMPORT_CLEANUP_PROVED_FAILURE
                    } else {
                        "reference.import failed or unknown"
                    };
                    ExecutorOutcome::Unknown {
                        what: reason.to_string(),
                        inspection: "inspect_sandbox_state".to_string(),
                        detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                    }
                }
                Err(_) => ExecutorOutcome::Unknown {
                    what: "transfer.import worker task panicked".to_string(),
                    inspection: "inspect_sandbox_state".to_string(),
                    detail: None,
                },
            }
        }
        HostTransferObjectSpec::Export {
            incarnation_id,
            sandbox_id,
            slot,
            relative_path,
            presence,
            purpose,
            max_byte_length,
            terminal_barrier_proved,
            final_status_accepted,
            submission_request_id,
            turn_id,
            launch_id,
            package_snapshot_id,
            lease_id,
            backend_session_id,
        } => {
            if let Err(abort) = ctx.check_gate() {
                return abort_outcome(false, false, abort, false);
            }
            let live = purpose == HostTransferExportPurpose::ArtifactSubmission;
            let presence = match presence {
                HostTransferExportPresence::Required => FileEffectPresence::Required,
                HostTransferExportPresence::Optional => FileEffectPresence::Optional,
            };
            if max_byte_length == 0 || max_byte_length > file_transfer::FILE_BYTES + 1 {
                return ExecutorOutcome::Failed {
                    cause: "file.export maximum invalid".to_string(),
                    residue: FailureResidue::None,
                    detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                };
            }
            if live
                && (presence != FileEffectPresence::Optional
                    || [
                        submission_request_id.as_deref(),
                        turn_id.as_deref(),
                        launch_id.as_deref(),
                        package_snapshot_id.as_deref(),
                        lease_id.as_deref(),
                        backend_session_id.as_deref(),
                    ]
                    .iter()
                    .any(|v| v.is_none_or(str::is_empty))
                    || terminal_barrier_proved.is_some()
                    || final_status_accepted.is_some())
            {
                return ExecutorOutcome::Failed {
                    cause: "file.export live admission invalid".to_string(),
                    residue: FailureResidue::None,
                    detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                };
            }
            if !live && max_byte_length != FILE_EFFECT_MAX_BYTES {
                return ExecutorOutcome::Failed {
                    cause: "file.export terminal maximum invalid".to_string(),
                    residue: FailureResidue::None,
                    detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                };
            }
            let native_name = match openshell_address::sandbox_name(&incarnation_id) {
                Ok(name) if sandbox_id == incarnation_id => name,
                _ => {
                    return ExecutorOutcome::Succeeded {
                        result: serde_json::json!({
                            "state": "refused",
                            "reasonCode": "binding_conflict"
                        }),
                    };
                }
            };
            let export_plan = match state
                .plan_transfer_export(incarnation_id.clone(), ctx)
                .await
            {
                Ok(Ok(plan)) => *plan,
                Ok(Err(reason_code)) => {
                    return ExecutorOutcome::Succeeded {
                        result: serde_json::json!({
                            "state": "refused",
                            "reasonCode": reason_code
                        }),
                    };
                }
                Err(abort) => return abort_outcome(false, false, abort, false),
            };
            // Prove natively async before entering blocking helper (C7, A7, A10).
            let proved = export_plan
                .prove
                .prove_before_async(ctx)
                .await
                .is_ok_and(|sandbox| sandbox.name == native_name);
            if let Err(abort) = ctx.check_gate() {
                return abort_outcome(false, false, abort, false);
            }
            if !proved {
                return ExecutorOutcome::Succeeded {
                    result: serde_json::json!({
                        "state": "refused",
                        "reasonCode": "binding_conflict"
                    }),
                };
            }
            let physical_epoch = export_plan.prove.physical_epoch.clone();
            let obj_id = object_id.to_string();
            let slot_clone = slot.clone();
            let rel_clone = relative_path.clone();
            let native_for_export = native_name.clone();
            let ctx_for_export = ctx.clone();
            enum LocalExportOutcome {
                Retained(crate::sandbox_bridge::RetainedExportResult),
                Absent,
                Refused(&'static str),
                NeedsCleanup(&'static str),
                Aborted,
            }
            let exported = tokio::task::spawn_blocking(move || {
                let coordinator = export_plan;
                let request = FileEffectRequest {
                    artifact_submission: live,
                    request_id: obj_id,
                    sandbox_id: native_for_export,
                    slot: slot_clone,
                    relative_path: PathBuf::from(&rel_clone),
                    sha256: String::new(),
                    byte_length: max_byte_length,
                    kind: FileEffectKind::ExportFile,
                    presence,
                };
                match coordinator.export_file(
                    &request,
                    terminal_barrier_proved.unwrap_or(false),
                    final_status_accepted.unwrap_or(false),
                    &ctx_for_export,
                ) {
                    Ok(ExportOffLockOutcome::Retained(retained)) => {
                        Ok(LocalExportOutcome::Retained(retained))
                    }
                    Ok(ExportOffLockOutcome::Absent) => Ok(LocalExportOutcome::Absent),
                    Ok(ExportOffLockOutcome::NotRegular) if live => {
                        Ok(LocalExportOutcome::Refused("artifact_file_not_regular"))
                    }
                    Ok(ExportOffLockOutcome::NotRegular) => {
                        Ok(LocalExportOutcome::NeedsCleanup("file.export failed or unknown"))
                    }
                    Ok(ExportOffLockOutcome::NeedsCleanup(error)) => {
                        Ok(LocalExportOutcome::NeedsCleanup(error))
                    }
                    Ok(ExportOffLockOutcome::Aborted) => Ok(LocalExportOutcome::Aborted),
                    Err(error) => Err(error),
                }
            })
            .await;
            match exported {
                Ok(Ok(LocalExportOutcome::Absent)) => ExecutorOutcome::Succeeded {
                    result: serde_json::json!({ "state": "absent" }),
                },
                Ok(Ok(LocalExportOutcome::Refused(reason_code))) => ExecutorOutcome::Succeeded {
                    result: serde_json::json!({ "state": "refused", "reasonCode": reason_code }),
                },
                Ok(Ok(LocalExportOutcome::Aborted)) => {
                    if let Err(abort) = ctx.check_gate() {
                        abort_outcome(false, false, abort, false)
                    } else {
                        ExecutorOutcome::Failed {
                            cause: "file.export failed or unknown".to_string(),
                            residue: FailureResidue::None,
                            detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                        }
                    }
                }
                Ok(Ok(LocalExportOutcome::NeedsCleanup(reason))) => {
                    let _ = stop_after_file_failure_off_lock(
                        &state,
                        &incarnation_id,
                        &physical_epoch,
                        &native_name,
                        ctx,
                    )
                    .await;
                    ExecutorOutcome::Failed {
                        cause: reason.to_string(),
                        residue: FailureResidue::None,
                        detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                    }
                }
                Ok(Ok(LocalExportOutcome::Retained(retained))) => {
                    if let Err(abort) = ctx.check_gate() {
                        return abort_outcome(false, false, abort, false);
                    }
                    let (Some(authority), Some(mut sender)) = (authority, sender) else {
                        return ExecutorOutcome::Failed {
                            cause: "transfer.export session unavailable".to_string(),
                            residue: FailureResidue::None,
                            detail: None,
                        };
                    };
                    let uploaded = match ctx
                        .run_cancellable(nanocore_session::upload_transfer_export_bytes(
                            &authority,
                            &mut sender,
                            object_id,
                            max_byte_length,
                            &retained,
                        ))
                        .await
                    {
                        Ok(uploaded) => uploaded,
                        Err(abort) => return abort_outcome(false, false, abort, false),
                    };
                    match uploaded {
                        Ok(()) => ExecutorOutcome::Succeeded {
                            result: serde_json::json!({
                                "state": "exported",
                                "byteLength": retained.byte_length(),
                                "sha256": retained.sha256(),
                                "relativePath": relative_path,
                                "slot": slot,
                            }),
                        },
                        Err(reason) => ExecutorOutcome::Failed {
                            cause: reason.to_string(),
                            residue: FailureResidue::None,
                            detail: None,
                        },
                    }
                }
                Ok(Err(reason)) => ExecutorOutcome::Failed {
                    cause: reason.to_string(),
                    residue: FailureResidue::None,
                    detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                },
                Err(_) => ExecutorOutcome::Unknown {
                    what: "transfer.export worker task panicked".to_string(),
                    inspection: "retry_export".to_string(),
                    detail: None,
                },
            }
        }
        HostTransferObjectSpec::Collect {
            incarnation_id: _,
            sandbox_id,
            mode,
            storage_ref,
            scope_digest,
            attachment_generation,
            work_slot,
            collection_id,
            accepted_base,
            last_captured,
            has_credential_checks,
            attempt_nonce: _,
            extra_command,
        } => {
            if let Err(abort) = ctx.check_gate() {
                return abort_outcome(false, false, abort, false);
            }
            let check_values = if has_credential_checks {
                let (Some(auth), Some(snd)) = (&authority, &sender) else {
                    return ExecutorOutcome::Failed {
                        cause: "transfer.collect checks session unavailable".to_string(),
                        residue: FailureResidue::None,
                        detail: None,
                    };
                };
                let mut snd_clone = snd.clone();
                let fetched_checks = match ctx
                    .run_cancellable(nanocore_session::fetch_transfer_collect_checks(
                        auth,
                        &mut snd_clone,
                        object_id,
                    ))
                    .await
                {
                    Ok(fetched) => fetched,
                    Err(abort) => return abort_outcome(false, false, abort, false),
                };
                match fetched_checks {
                    Ok(values) => values,
                    Err(reason) => {
                        return ExecutorOutcome::Failed {
                            cause: reason.to_string(),
                            residue: FailureResidue::None,
                            detail: None,
                        };
                    }
                }
            } else {
                serde_json::json!({ "runtimeEnv": [], "loopbackDigests": [] })
            };
            let mut collect_input = serde_json::json!({
                "requestId": object_id,
                "storageRef": storage_ref,
                "scopeDigest": scope_digest,
                "attachmentGeneration": attachment_generation,
                "sandboxId": sandbox_id,
                "workSlot": work_slot,
                "collectionId": collection_id,
                "mode": match mode {
                    HostTransferCollectMode::Baseline => "baseline",
                    HostTransferCollectMode::Capture => "capture",
                },
                "acceptedBase": accepted_base.unwrap_or(Value::Null),
                "previousHead": last_captured.unwrap_or(Value::Null),
                "checkValues": check_values,
            });
            if let Some(Value::Object(extra)) = extra_command
                && let Value::Object(map) = &mut collect_input
            {
                for (k, v) in extra {
                    map.entry(k).or_insert(v);
                }
            }
            let validated_input = match serde_json::to_vec(&collect_input)
                .map_err(|_| "workspace.collect command serialization failed")
                .and_then(|bytes| workspace_collect::validate_collect_command(&bytes))
            {
                Ok(command) => command.input(),
                Err(reason) => {
                    return ExecutorOutcome::Failed {
                        cause: reason.to_string(),
                        residue: FailureResidue::None,
                        detail: None,
                    };
                }
            };
            drop(collect_input);
            let native_name = match openshell_address::sandbox_name(&sandbox_id) {
                Ok(name) => name,
                Err(_) => {
                    return ExecutorOutcome::Succeeded {
                        result: serde_json::json!({
                            "requestId": object_id,
                            "outcome": "effect_failed"
                        }),
                    };
                }
            };
            let collect_plan = match state
                .plan_transfer_collect(
                    native_name.clone(),
                    storage_ref,
                    scope_digest,
                    attachment_generation,
                    ctx,
                )
                .await
            {
                Ok(Ok(plan)) => *plan,
                Ok(Err(_)) => {
                    return ExecutorOutcome::Succeeded {
                        result: serde_json::json!({
                            "requestId": object_id,
                            "outcome": "effect_failed"
                        }),
                    };
                }
                Err(abort) => return abort_outcome(false, false, abort, false),
            };
            // Prove natively async before entering blocking git capture (C7, A7, A10).
            let proved = collect_plan
                .prove
                .prove_before_async(ctx)
                .await
                .is_ok_and(|sandbox| sandbox.name == native_name);
            if let Err(abort) = ctx.check_gate() {
                return abort_outcome(false, false, abort, false);
            }
            if !proved {
                return ExecutorOutcome::Succeeded {
                    result: serde_json::json!({
                        "requestId": object_id,
                        "outcome": "effect_failed"
                    }),
                };
            }
            let obj_id = object_id.to_string();
            let ctx_for_collect = ctx.clone();
            let collected = tokio::task::spawn_blocking(move || {
                // Ephemeral checkValues drop immediately when validated_input exits scope (R6).
                workspace_collect::execute_collect_with_plan(
                    &collect_plan,
                    &obj_id,
                    &validated_input,
                    &ctx_for_collect,
                )
            })
            .await;
            if let Err(abort) = ctx.check_gate() {
                return abort_outcome(false, false, abort, false);
            }
            match collected {
                Ok(WorkspaceCollectDelivery::Json { body, .. }) => {
                    match serde_json::from_slice::<Value>(&body) {
                        Ok(result) => ExecutorOutcome::Succeeded { result },
                        Err(_) => ExecutorOutcome::Failed {
                            cause: "workspace.collect json outcome invalid".to_string(),
                            residue: FailureResidue::None,
                            detail: None,
                        },
                    }
                }
                Ok(delivery @ WorkspaceCollectDelivery::Candidate(_)) => {
                    if let Err(abort) = ctx.check_gate() {
                        return abort_outcome(false, false, abort, false);
                    }
                    let (Some(authority), Some(mut sender)) = (authority, sender) else {
                        return ExecutorOutcome::Failed {
                            cause: "transfer.collect candidate session unavailable".to_string(),
                            residue: FailureResidue::None,
                            detail: None,
                        };
                    };
                    let upload_deadline = tokio::time::Instant::now() + ctx.remaining();
                    let uploaded = match ctx
                        .run_cancellable(nanocore_session::upload_transfer_collect_candidate_before(
                            &authority,
                            &mut sender,
                            object_id,
                            &delivery,
                            upload_deadline,
                        ))
                        .await
                    {
                        Ok(uploaded) => uploaded,
                        Err(abort) => return abort_outcome(false, false, abort, false),
                    };
                    match uploaded {
                        Ok(()) => {
                            let WorkspaceCollectDelivery::Candidate(candidate) = delivery else {
                                unreachable!();
                            };
                            ExecutorOutcome::Succeeded {
                                result: serde_json::json!({
                                    "requestId": candidate.request_id,
                                    "outcome": "candidate",
                                    "head": {
                                        "tree": candidate.head.tree,
                                        "manifest": candidate.head.manifest,
                                    },
                                    "previousHead": {
                                        "tree": candidate.previous_head.tree,
                                        "manifest": candidate.previous_head.manifest,
                                    },
                                    "acceptedBase": {
                                        "tree": candidate.accepted_base.tree,
                                        "manifest": candidate.accepted_base.manifest,
                                    },
                                    "unstable": candidate.unstable,
                                    "byteLength": candidate.body.len(),
                                    "sha256": candidate.body.digest(),
                                }),
                            }
                        }
                        Err(reason) => ExecutorOutcome::Failed {
                            cause: reason.to_string(),
                            residue: FailureResidue::None,
                            detail: None,
                        },
                    }
                }
                Err(_) => ExecutorOutcome::Unknown {
                    what: "transfer.collect worker task panicked".to_string(),
                    inspection: "retry_collect".to_string(),
                    detail: None,
                },
            }
        }
    }
}
