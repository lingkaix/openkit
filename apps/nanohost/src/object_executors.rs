//! Off-loop executors driven by `HostKernel` actions.
//!
//! No executor ever runs blocking I/O or waits on the owner loop: every `StartObject`,
//! `StopObject`, and `RetireSandboxReceipts` action spawns an off-loop async/blocking task
//! that communicates progress and outcomes back over an unbounded channel (`KernelEvent`).

use crate::credential_carrier;
use crate::epoch_coordinator::{
    BridgeOpenDecision, CreateOffLockOutcome, EpochCoordinator, ExportOffLockOutcome,
    ImageAcquireError, ImageExecutorHandle, ImportOffLockOutcome,
    REFERENCE_IMPORT_CLEANUP_PROVED_FAILURE, StopOriginalOutcome, StopPlan, StopReproveOutcome,
    join_detached_worker,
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
    self, CreateAdmission, CreateOutcome, ReceiptStore, StopAdmission, StorageEvidence,
    outcome_digest,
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
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::{Mutex, Notify, OwnedMutexGuard, mpsc};

/// Immutable per-execution cancellation and single end-to-end deadline context (G1, G4, G7).
#[derive(Clone)]
struct ExecCtx {
    exec_id: u64,
    deadline_at: Instant,
    cancelled: Arc<AtomicBool>,
    notify: Arc<Notify>,
}

/// Reason an execution aborted before or at an Effect-Start Gate (G1, G2).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum GateAbort {
    Cancelled,
    DeadlineExceeded,
}

/// Witness returned exclusively by `EffectGate::enter` after passing synchronous post-lock checks (G2).
#[derive(Clone)]
struct StartedPermit {
    deadline_at: Instant,
}

/// Single choke point enforcing post-lock gate entry and truthful contact/residue classification (G2, G3, OQ-1).
struct EffectGate {
    mutating: bool,
    started: bool,
}

impl ExecCtx {
    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    fn remaining(&self) -> Duration {
        self.deadline_at.saturating_duration_since(Instant::now())
    }

    fn check_gate(&self) -> Result<(), GateAbort> {
        if self.is_cancelled() {
            return Err(GateAbort::Cancelled);
        }
        if Instant::now() >= self.deadline_at {
            return Err(GateAbort::DeadlineExceeded);
        }
        Ok(())
    }

    /// Races any pre-gate async future against cancellation and `deadline_at` (G1, G4).
    async fn run_cancellable<F, T>(&self, fut: F) -> Result<T, GateAbort>
    where
        F: Future<Output = T>,
    {
        let notified = self.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        self.check_gate()?;
        let deadline_sleep =
            tokio::time::sleep_until(tokio::time::Instant::from_std(self.deadline_at));
        tokio::select! {
            biased;
            () = &mut notified => Err(self.check_gate().err().unwrap_or(GateAbort::Cancelled)),
            () = deadline_sleep => Err(GateAbort::DeadlineExceeded),
            value = fut => Ok(value),
        }
    }

    /// Interruptible acquisition of the shared `EpochCoordinator` lock before `spawn_blocking` (G1).
    async fn lock_coordinator(
        &self,
        coordinator: &Arc<Mutex<EpochCoordinator>>,
    ) -> Result<OwnedMutexGuard<EpochCoordinator>, GateAbort> {
        self.run_cancellable(Arc::clone(coordinator).lock_owned())
            .await
    }

    /// Interruptible acquisition of the shared `ReceiptStore` lock before `spawn_blocking` (G1).
    async fn lock_receipt_store(
        &self,
        receipt_store: &Arc<Mutex<ReceiptStore>>,
    ) -> Result<OwnedMutexGuard<ReceiptStore>, GateAbort> {
        self.run_cancellable(Arc::clone(receipt_store).lock_owned())
            .await
    }

    /// Sleeps for at most `backoff` clamped down to `deadline_at`, interruptibly via `notify` (G4, GS-16).
    async fn sleep_backoff(&self, backoff: Duration) -> Result<(), GateAbort> {
        self.check_gate()?;
        let rem = self.remaining();
        if rem.is_zero() {
            return Err(GateAbort::DeadlineExceeded);
        }
        let wait = backoff.min(rem);
        self.run_cancellable(tokio::time::sleep(wait)).await?;
        self.check_gate()
    }
}

impl EffectGate {
    const fn new(mutating: bool) -> Self {
        Self {
            mutating,
            started: false,
        }
    }

    /// Synchronously validates cancel and deadline inside the acquired lock right before physical contact (G2).
    fn enter(&mut self, ctx: &ExecCtx) -> Result<StartedPermit, GateAbort> {
        ctx.check_gate()?;
        self.started = true;
        Ok(StartedPermit {
            deadline_at: ctx.deadline_at,
        })
    }

    /// Maps a gate abort to `Failed(None)` (pre-contact or read-only per OQ-1) or `Unknown` (post-contact mutating or Stop, G3).
    fn abort_outcome(&self, abort: GateAbort, is_release: bool) -> ExecutorOutcome {
        if is_release {
            let what = match abort {
                GateAbort::Cancelled => "sandbox_stop_cancelled",
                GateAbort::DeadlineExceeded => "sandbox_stop_pending_deadline",
            };
            return ExecutorOutcome::Unknown {
                what: what.to_string(),
                inspection: "epoch_replacement_required".to_string(),
                detail: None,
            };
        }
        if self.started && self.mutating {
            let what = match abort {
                GateAbort::Cancelled => "cancelled_after_contact",
                GateAbort::DeadlineExceeded => "deadline_exceeded_after_contact",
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
        };
        ExecutorOutcome::Failed {
            cause: cause.to_string(),
            residue: FailureResidue::None,
            detail: None,
        }
    }
}

/// Zeroizes all string bytes inside a staged JSON payload on drop (G1).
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

/// Tracks active off-loop object tasks across outer-session reconnects.
pub struct ObjectExecutorRuntime {
    image_handle: ImageExecutorHandle,
    coordinator: Arc<Mutex<EpochCoordinator>>,
    receipt_store: Arc<Mutex<ReceiptStore>>,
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
    /// Creates an executor runtime bound to the Epoch's off-loop handles using the current instant as origin.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn new(
        image_handle: ImageExecutorHandle,
        coordinator: Arc<Mutex<EpochCoordinator>>,
        receipt_store: Arc<Mutex<ReceiptStore>>,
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

    /// Creates an executor runtime sharing the reducer's single monotonic `origin` clock (G4).
    pub fn with_origin(
        image_handle: ImageExecutorHandle,
        coordinator: Arc<Mutex<EpochCoordinator>>,
        receipt_store: Arc<Mutex<ReceiptStore>>,
        physical_epoch: String,
        file_staging_root: PathBuf,
        origin: Instant,
    ) -> Self {
        let startup_context = coordinator
            .try_lock()
            .map(|guard| guard.startup_context().clone())
            .unwrap_or_else(|_| SpanContext::empty_context());
        let (event_tx, event_rx) = mpsc::unbounded_channel();
        Self {
            image_handle,
            coordinator,
            receipt_store,
            physical_epoch,
            startup_context,
            file_staging_root,
            origin,
            event_tx,
            event_rx,
            cancels: HashMap::new(),
        }
    }

    /// Converts a reducer millisecond deadline into the shared monotonic `Instant` without extending it (G4).
    fn deadline_instant(&self, deadline_ms: u64) -> Instant {
        self.origin
            .checked_add(Duration::from_millis(deadline_ms))
            .unwrap_or_else(|| Instant::now() + Duration::from_secs(3600))
    }

    /// Single enforcement point for G7/I8: registers a live `(AtomicBool, Notify)` cancel handle
    /// keyed by `(id, exec_id)` and constructs the immutable `ExecCtx` for one execution.
    fn register_exec(&mut self, id: &str, exec_id: u64, deadline_ms: u64) -> ExecCtx {
        let cancelled = Arc::new(AtomicBool::new(false));
        let notify = Arc::new(Notify::new());
        self.cancels.insert(
            (id.to_string(), exec_id),
            (Arc::clone(&cancelled), Arc::clone(&notify)),
        );
        ExecCtx {
            exec_id,
            deadline_at: self.deadline_instant(deadline_ms),
            cancelled,
            notify,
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
                let receipt_store = Arc::clone(&self.receipt_store);
                tokio::spawn(async move {
                    let mut store = receipt_store.lock_owned().await;
                    let _ = tokio::task::spawn_blocking(move || {
                        let _ = store.ack(&create_request_id);
                        let _ = store.ack(&delete_request_id);
                    })
                    .await;
                });
            }
            KernelAction::SendExchange | KernelAction::EndGeneration { .. } => {}
        }
    }

    fn spawn_image_object(
        &self,
        id: String,
        raw_spec: Value,
        ctx: ExecCtx,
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

    fn spawn_storage_object(&self, id: String, raw_spec: Value, ctx: ExecCtx) {
        let tx = self.event_tx.clone();
        let coordinator = Arc::clone(&self.coordinator);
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
                    let mut gate =
                        EffectGate::new(matches!(spec.operation, HostStorageOperation::Purge));
                    let volumes = {
                        match ctx.lock_coordinator(&coordinator).await {
                            Err(abort) => Err(gate.abort_outcome(abort, false)),
                            Ok(coord_guard) => match gate.enter(&ctx) {
                                Err(abort) => Err(gate.abort_outcome(abort, false)),
                                Ok(_permit) => Ok(coord_guard.persistent_volumes_handle()),
                            },
                        }
                    };
                    match volumes {
                        Err(outcome) => outcome,
                        Ok(mut volumes) => match spec.operation {
                            HostStorageOperation::Inspect => {
                                let storage_ref = spec.storage_ref.clone();
                                let attachment_generation = spec.attachment_generation;
                                let inspected = tokio::task::spawn_blocking(move || {
                                    volumes.inspect(&storage_ref, attachment_generation)
                                })
                                .await;
                                match inspected {
                                    Ok(mut inspection) => {
                                        if let Some(name) =
                                            inspection["attachment"]["sandboxId"].as_str()
                                        {
                                            let incarnation_id = {
                                                let coord_guard = coordinator.lock().await;
                                                coord_guard
                                                    .incarnation_id_for_name(name)
                                                    .map(str::to_owned)
                                            };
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
                                let storage_ref = spec.storage_ref.clone();
                                let attachment_generation = spec.attachment_generation;
                                let purged = tokio::task::spawn_blocking(move || {
                                    volumes.purge(&storage_ref, attachment_generation)
                                })
                                .await;
                                match purged {
                                    Ok(result) => ExecutorOutcome::Succeeded { result },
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
        ctx: ExecCtx,
        authority: Option<String>,
        sender: Option<h2::client::SendRequest<Bytes>>,
    ) {
        let tx = self.event_tx.clone();
        let coordinator = Arc::clone(&self.coordinator);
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
                        coordinator,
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

    fn spawn_sandbox_start(&self, id: String, raw_spec: Value, ctx: ExecCtx) {
        let coordinator = Arc::clone(&self.coordinator);
        let receipt_store = Arc::clone(&self.receipt_store);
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
                    run_sandbox_start(
                        id,
                        spec,
                        physical_epoch,
                        coordinator,
                        receipt_store,
                        &ctx,
                        &tx,
                    )
                    .await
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

    fn spawn_sandbox_stop(&self, id: String, raw_spec: Value, ctx: ExecCtx) {
        let coordinator = Arc::clone(&self.coordinator);
        let receipt_store = Arc::clone(&self.receipt_store);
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
                    run_sandbox_stop(spec, physical_epoch, coordinator, receipt_store, &ctx).await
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
    coordinator: Arc<Mutex<EpochCoordinator>>,
    receipt_store: Arc<Mutex<ReceiptStore>>,
    ctx: &ExecCtx,
    tx: &mpsc::UnboundedSender<KernelEvent>,
) -> KernelEvent {
    let attempt = ctx.exec_id;
    let mut gate = EffectGate::new(true);

    // R5: A new Epoch adopts no live Sandbox; inspect ReceiptStore for prior-Epoch Create recovery.
    if spec.origin_physical_epoch != physical_epoch {
        let store_guard = match ctx.lock_receipt_store(&receipt_store).await {
            Ok(guard) => guard,
            Err(abort) => {
                return KernelEvent::ExecutorFinished {
                    id,
                    attempt,
                    outcome: gate.abort_outcome(abort, false),
                };
            }
        };
        if let Err(abort) = ctx.check_gate() {
            return KernelEvent::ExecutorFinished {
                id,
                attempt,
                outcome: gate.abort_outcome(abort, false),
            };
        }
        let create_req_id = spec.create_request_id.clone();
        let looked_up = tokio::task::spawn_blocking(move || {
            let (status, record) = store_guard.lookup_receipt(&create_req_id);
            (status, record.and_then(|r| serde_json::to_value(r).ok()))
        })
        .await;
        let (receipt_status, receipt_record) = match looked_up {
            Ok(pair) => pair,
            Err(_) => ("unknown", None),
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

    // Step 1a: Admit or replay Create receipt without holding `coordinator` (A6, G1).
    let admission = {
        let mut store_guard = match ctx.lock_receipt_store(&receipt_store).await {
            Ok(guard) => guard,
            Err(abort) => {
                return KernelEvent::ExecutorFinished {
                    id,
                    attempt,
                    outcome: gate.abort_outcome(abort, false),
                };
            }
        };
        let create_req_id = spec.create_request_id.clone();
        let origin_epoch = spec.origin_physical_epoch.clone();
        let input_for_admit = create_input.clone();
        let ctx_for_admit = ctx.clone();
        tokio::task::spawn_blocking(move || -> Result<CreateAdmission, &'static str> {
            let admitted = store_guard
                .admit(&create_req_id, &origin_epoch, &input_for_admit)
                .map_err(|_| "sandbox Create admission refused")?;
            if matches!(admitted, CreateAdmission::First) && ctx_for_admit.check_gate().is_err() {
                let outcome = create_failure(StorageEvidence::NotTouched, None)?;
                let _ = store_guard.settle(&create_req_id, outcome.clone());
                return Ok(CreateAdmission::Replay(outcome));
            }
            Ok(admitted)
        })
        .await
    };

    let outcome = match admission {
        Ok(Ok(CreateAdmission::Replay(outcome))) => outcome,
        Ok(Ok(CreateAdmission::First)) => {
            // Step 1b: Pure in-memory reservation + SandboxCreateGate, then execute Create off-lock (C6).
            let create_result = execute_sandbox_create_off_lock(
                &coordinator,
                &spec,
                &create_input,
                &physical_epoch,
                &mut gate,
                ctx,
            )
            .await;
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
            // Step 1c: Settle Create receipt without holding `coordinator` (A6, C6).
            let req_id_for_settle = spec.create_request_id.clone();
            let outcome_for_settle = settled_outcome.clone();
            let store_guard = Arc::clone(&receipt_store).lock_owned().await;
            let settle_res = tokio::task::spawn_blocking(move || {
                store_guard
                    .settle(&req_id_for_settle, outcome_for_settle)
                    .map_err(|_| "sandbox Create receipt settlement unavailable")
            })
            .await;
            if !matches!(settle_res, Ok(Ok(()))) && gate.started {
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
        Ok(Err(reason)) => {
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
        Err(_) => {
            return KernelEvent::ExecutorFinished {
                id,
                attempt,
                outcome: ExecutorOutcome::Unknown {
                    what: "sandbox create worker panicked".to_string(),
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

    // Step 2: Plan BridgeOpen inside short pure-memory critical section, then execute off-lock (G1, G2, OQ-4, C6).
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
    let (bridge_decision, bridge_permit) = {
        let mut coord_guard = match ctx.lock_coordinator(&coordinator).await {
            Ok(guard) => guard,
            Err(_) => return cancelled_after_create(),
        };
        let bridge_permit = match gate.enter(ctx) {
            Ok(permit) => permit,
            Err(_) => return cancelled_after_create(),
        };
        let decision = coord_guard.begin_bridge_open_plan(
            &spec.incarnation_id,
            spec.storage.attachment_generation,
            ctx.exec_id,
        );
        (decision, bridge_permit)
    };

    // Fold Worker Shim bridge open into the standing Sandbox object off-lock (C6, R10).
    let bridge_res: Result<Result<bool, &'static str>, tokio::task::JoinError> =
        match bridge_decision {
            Ok(BridgeOpenDecision::AlreadyOpen) => Ok(Ok(true)),
            Ok(BridgeOpenDecision::NotReady) => Ok(Ok(false)),
            Err(reason) => Ok(Err(reason)),
            Ok(BridgeOpenDecision::Execute(plan)) => {
                let cas = plan.prove.cas.clone();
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
                let ctx_for_bridge = ctx.clone();
                let opened = tokio::task::spawn_blocking(move || {
                    plan.execute_incarnation_bridge(
                        &request,
                        bootstrap,
                        bridge_permit.deadline_at,
                        Some((&ctx_for_bridge.cancelled, &ctx_for_bridge.notify)),
                    )
                })
                .await;
                match opened {
                    Ok(Ok(Some((bridge, exec_monitor)))) => {
                        let committed = {
                            let mut coord_guard = coordinator.lock().await;
                            coord_guard.commit_bridge_opened(&cas, bridge, exec_monitor)
                        };
                        match committed {
                            Ok(()) => Ok(Ok(true)),
                            Err(reason) => Ok(Err(reason)),
                        }
                    }
                    Ok(Ok(None)) => {
                        coordinator.lock().await.release_incarnation_exec_claim(&cas);
                        Ok(Ok(false))
                    }
                    Ok(Err(reason)) => {
                        coordinator.lock().await.release_incarnation_exec_claim(&cas);
                        Ok(Err(reason))
                    }
                    Err(err) => {
                        coordinator.lock().await.release_incarnation_exec_claim(&cas);
                        Err(err)
                    }
                }
            }
        };

    match bridge_res {
        Ok(Ok(true)) => KernelEvent::ExecutorRunning {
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
    coordinator: Arc<Mutex<EpochCoordinator>>,
    receipt_store: Arc<Mutex<ReceiptStore>>,
    ctx: &ExecCtx,
) -> ExecutorOutcome {
    let mut gate = EffectGate::new(true);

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

    // AS-13: Accept an already-settled Stop proof even at/after deadline or cancel.
    {
        let spec_clone = spec.clone();
        let epoch_clone = physical_epoch.clone();
        let store_guard = Arc::clone(&receipt_store).lock_owned().await;
        let settled = tokio::task::spawn_blocking(move || {
            store_guard.lookup_stop_replay(
                &spec_clone.delete_request_id,
                &epoch_clone,
                &spec_clone.sandbox_id,
                &spec_clone.incarnation_id,
            )
        })
        .await;
        if let Ok(Ok(Some(StopAdmission::Replay {
            storage_ref,
            scope_digest,
            attachment_generation,
            outcome_digest,
        }))) = settled
            && !outcome_digest.is_empty()
        {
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
    }

    // Step 1: Close Worker Shim bridge if open; short in-memory plan/CAS, Gateway RPC off-lock (C6).
    {
        let close_plan = {
            let mut coord_guard = match ctx.lock_coordinator(&coordinator).await {
                Ok(guard) => guard,
                Err(abort) => return gate.abort_outcome(abort, true),
            };
            if let Err(abort) = ctx.check_gate() {
                return gate.abort_outcome(abort, true);
            }
            if let Some(plan) = coord_guard.begin_bridge_close_plan(
                &spec.incarnation_id,
                spec.storage.attachment_generation,
                ctx.exec_id,
            ) {
                match gate.enter(ctx) {
                    Ok(permit) => Some((plan, permit)),
                    Err(abort) => {
                        coord_guard.release_incarnation_exec_claim(&plan.prove.cas);
                        return gate.abort_outcome(abort, true);
                    }
                }
            } else {
                None
            }
        };
        if let Some((plan, permit)) = close_plan {
            let cas = plan.prove.cas.clone();
            let loc = locator.clone();
            let ctx_for_close = ctx.clone();
            let proved_plan = tokio::task::spawn_blocking(move || {
                let matched = plan
                    .prove
                    .prove_before(
                        permit.deadline_at,
                        Some((&ctx_for_close.cancelled, &ctx_for_close.notify)),
                    )
                    .is_ok_and(|sandbox| sandbox.name == loc);
                (plan, matched)
            })
            .await;
            if let Ok((plan, true)) = proved_plan {
                let bridge = coordinator.lock().await.take_bridge_for_close(&cas);
                if let Some(bridge) = bridge {
                    let close_req_id = spec
                        .bridge_close_request_id
                        .as_deref()
                        .unwrap_or(&spec.delete_request_id)
                        .to_owned();
                    let lease_id = spec.lease_id.clone();
                    let loc = locator.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        let request = LifecycleEffectRequest::new(
                            &close_req_id,
                            &lease_id,
                            &loc,
                            LifecycleEffectKind::CloseBridge,
                        );
                        plan.execute_close_off_lock(&request, bridge);
                    })
                    .await;
                }
            }
            coordinator.lock().await.release_incarnation_exec_claim(&cas);
        }
    }

    // Step 2: Check durable Stop replay or admit Stop in ReceiptStore without overlapping locks (A6, G1, G2).
    let storage = {
        let coord_guard = match ctx.lock_coordinator(&coordinator).await {
            Ok(guard) => guard,
            Err(abort) => return gate.abort_outcome(abort, true),
        };
        if let Err(abort) = ctx.check_gate() {
            return gate.abort_outcome(abort, true);
        }
        coord_guard
            .stopped_storage(&spec.incarnation_id, &physical_epoch)
            .or_else(|| coord_guard.admitted_storage(&spec.incarnation_id, &physical_epoch))
            .cloned()
    };

    let replay_or_admit = {
        let mut store_guard = match ctx.lock_receipt_store(&receipt_store).await {
            Ok(guard) => guard,
            Err(abort) => return gate.abort_outcome(abort, true),
        };
        let spec_clone = spec.clone();
        let epoch_clone = physical_epoch.clone();
        let ctx_clone = ctx.clone();
        tokio::task::spawn_blocking(
            move || -> Result<Result<Option<StopAdmission>, &'static str>, GateAbort> {
                if let Some(existing) = store_guard
                    .lookup_stop_replay(
                        &spec_clone.delete_request_id,
                        &epoch_clone,
                        &spec_clone.sandbox_id,
                        &spec_clone.incarnation_id,
                    )
                    .map_err(|_| "sandbox Stop receipt lookup refused")
                    .transpose()
                {
                    return Ok(existing.map(Some));
                }
                ctx_clone.check_gate()?;
                if let Some(storage) = storage {
                    let admitted = store_guard
                        .admit_stop(
                            &spec_clone.delete_request_id,
                            &epoch_clone,
                            &spec_clone.sandbox_id,
                            &spec_clone.incarnation_id,
                            &storage.storage_ref,
                            &storage.scope_digest,
                            storage.attachment_generation,
                        )
                        .map_err(|_| "sandbox Stop admission refused");
                    return Ok(admitted.map(Some));
                }
                // I3: If Create settled pre-materialization (e.g. cancelled at NotTouched prior to
                // reserve_incarnation or retired unmaterialized), admit Stop from spec.storage.
                if store_guard.is_settled_unmaterialized_create(
                    &spec_clone.create_request_id,
                    &epoch_clone,
                    &spec_clone.lease_id,
                    &spec_clone.sandbox_id,
                    &spec_clone.storage.storage_ref,
                    spec_clone.storage.attachment_generation,
                ) {
                    let admitted = store_guard
                        .admit_stop(
                            &spec_clone.delete_request_id,
                            &epoch_clone,
                            &spec_clone.sandbox_id,
                            &spec_clone.incarnation_id,
                            &spec_clone.storage.storage_ref,
                            &spec_clone.storage.scope_digest,
                            spec_clone.storage.attachment_generation,
                        )
                        .map_err(|_| "sandbox Stop admission refused");
                    return Ok(admitted.map(Some));
                }
                Ok(Ok(None))
            },
        )
        .await
    };

    let stop_admission = match replay_or_admit {
        Ok(Err(abort)) => return gate.abort_outcome(abort, true),
        Ok(Ok(Ok(Some(StopAdmission::Replay {
            storage_ref,
            scope_digest,
            attachment_generation,
            outcome_digest,
        })))) if !outcome_digest.is_empty() => {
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
        Ok(Ok(Ok(admission))) => admission,
        Ok(Ok(Err(reason))) => {
            return ExecutorOutcome::Unknown {
                what: reason.to_string(),
                inspection: "epoch_replacement_required".to_string(),
                detail: None,
            };
        }
        Err(_) => {
            return ExecutorOutcome::Unknown {
                what: "sandbox stop admission panicked".to_string(),
                inspection: "epoch_replacement_required".to_string(),
                detail: None,
            };
        }
    };

    // Step 3: Plan physical Stop inside short pure-memory lock, execute off-lock, CAS-commit (G1, G2, G4, C6).
    loop {
        let (plan, permit) = {
            let mut coord_guard = match ctx.lock_coordinator(&coordinator).await {
                Ok(guard) => guard,
                Err(abort) => return gate.abort_outcome(abort, true),
            };
            let permit = match gate.enter(ctx) {
                Ok(permit) => permit,
                Err(abort) => return gate.abort_outcome(abort, true),
            };
            let plan = coord_guard.begin_stop_plan(
                &spec.incarnation_id,
                &spec.origin_physical_epoch,
                &locator,
                permit.deadline_at,
                ctx.exec_id,
            );
            (plan, permit)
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
                let spec_clone = spec.clone();
                let store_guard = Arc::clone(&receipt_store).lock_owned().await;
                let ok = tokio::task::spawn_blocking(move || {
                    store_guard.is_settled_unmaterialized_create(
                        &spec_clone.create_request_id,
                        &spec_clone.origin_physical_epoch,
                        &spec_clone.lease_id,
                        &spec_clone.sandbox_id,
                        &spec_clone.storage.storage_ref,
                        spec_clone.storage.attachment_generation,
                    )
                })
                .await
                .unwrap_or(false);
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
                let cas = reprove_plan.cas.clone();
                let ctx_for_stop = ctx.clone();
                let outcome = tokio::task::spawn_blocking(move || {
                    reprove_plan.execute(
                        permit.deadline_at,
                        Some((&ctx_for_stop.cancelled, &ctx_for_stop.notify)),
                    )
                })
                .await;
                match outcome {
                    Ok(StopReproveOutcome::Deleted) => {
                        let committed = {
                            let coord_guard = coordinator.lock().await;
                            coord_guard.commit_stop_reprove_deleted(&cas)
                        };
                        match committed {
                            Ok(storage) => StopStep::Deleted {
                                storage_tuple: (
                                    storage.storage_ref,
                                    storage.scope_digest,
                                    storage.attachment_generation,
                                ),
                                resource_summary: None,
                            },
                            Err(_) => StopStep::Refused,
                        }
                    }
                    Ok(StopReproveOutcome::Pending { shared_host_dead }) => {
                        let pending = {
                            let mut coord_guard = coordinator.lock().await;
                            coord_guard.commit_stop_reprove_pending(shared_host_dead)
                        };
                        match pending {
                            Ok(()) => StopStep::Pending,
                            Err(worker) => {
                                let _ =
                                    tokio::task::spawn_blocking(move || join_detached_worker(worker))
                                        .await;
                                StopStep::EpochFault
                            }
                        }
                    }
                    Err(_) => StopStep::EpochFault,
                }
            }
            StopPlan::Original(mut original_plan) => {
                let cas = original_plan.cas.clone();
                let ctx_for_stop = ctx.clone();
                let outcome = tokio::task::spawn_blocking(move || {
                    let out = original_plan.execute(
                        false,
                        Some((&ctx_for_stop.cancelled, &ctx_for_stop.notify)),
                    );
                    (out, original_plan.resources)
                })
                .await;
                match outcome {
                    Ok((StopOriginalOutcome::Deleted { resource_summary }, _resources)) => {
                        let committed = {
                            let mut coord_guard = coordinator.lock().await;
                            coord_guard.commit_stop_original_deleted(&cas, &locator)
                        };
                        match committed {
                            Ok(storage) => StopStep::Deleted {
                                storage_tuple: (
                                    storage.storage_ref,
                                    storage.scope_digest,
                                    storage.attachment_generation,
                                ),
                                resource_summary,
                            },
                            Err(_) => StopStep::Refused,
                        }
                    }
                    Ok((StopOriginalOutcome::Pending { shared_host_dead }, resources)) => {
                        let pending = {
                            let mut coord_guard = coordinator.lock().await;
                            coord_guard.commit_stop_original_pending(
                                &cas,
                                resources,
                                shared_host_dead,
                            )
                        };
                        match pending {
                            Ok(()) => StopStep::Pending,
                            Err(worker) => {
                                let _ =
                                    tokio::task::spawn_blocking(move || join_detached_worker(worker))
                                        .await;
                                StopStep::EpochFault
                            }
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
                if settle_needed {
                    let delete_req_id = spec.delete_request_id.clone();
                    let store_guard = Arc::clone(&receipt_store).lock_owned().await;
                    let settled = tokio::task::spawn_blocking(move || {
                        receipt_store::stop_outcome_digest(&proof_json)
                            .and_then(|digest| store_guard.settle_stop(&delete_req_id, &digest))
                    })
                    .await;
                    if !matches!(settled, Ok(Ok(()))) {
                        return ExecutorOutcome::Unknown {
                            what: "sandbox_stop_receipt_settlement_unavailable".to_string(),
                            inspection: "epoch_replacement_required".to_string(),
                            detail: None,
                        };
                    }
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
                    return gate.abort_outcome(abort, true);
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

/// Runs Sandbox Create with pure in-memory reservation/CAS commits and zero locks across I/O (C6).
async fn execute_sandbox_create_off_lock(
    coordinator: &Arc<Mutex<EpochCoordinator>>,
    spec: &HostSandboxObjectSpec,
    input: &Value,
    expected_epoch: &str,
    gate: &mut EffectGate,
    ctx: &ExecCtx,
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
            // Still pass the gate interruptibly so cancelled pre-contact creates report NotTouched.
            let _guard = ctx.lock_coordinator(coordinator).await.ok()?;
            let _permit = gate.enter(ctx).ok()?;
            return Some(create_failure(StorageEvidence::NotTouched, None));
        }
    };
    let (mut plan, permit) = {
        let mut coord_guard = ctx.lock_coordinator(coordinator).await.ok()?;
        let permit = gate.enter(ctx).ok()?;
        let plan = match coord_guard.begin_create_plan(
            &spec.incarnation_id,
            expected_epoch,
            &request,
            &storage,
            ctx.exec_id,
        ) {
            Ok(plan) => plan,
            Err(_) => return Some(create_failure(StorageEvidence::NotTouched, None)),
        };
        (plan, permit)
    };
    let cas = plan.cas.clone();
    let volumes = plan.persistent_volumes.clone();
    let image_digest = spec.image_digest.clone();
    let ctx_for_create = ctx.clone();

    enum CreateWork {
        StorageSeedUncertain,
        PrepareStorageFailed,
        PrepareCredsUnsubmittedFailed,
        PrepareCredsFailed,
        OffLock(
            CreateOffLockOutcome,
            Option<Arc<std::sync::Mutex<credential_carrier::CredentialCarrier>>>,
        ),
    }

    let work = tokio::task::spawn_blocking(move || {
        let mut mounts = match plan.prepare_storage(&image_digest) {
            Ok(mounts) => mounts,
            Err("persistent storage seed cleanup uncertain") => {
                return (CreateWork::StorageSeedUncertain, plan);
            }
            Err(_) => return (CreateWork::PrepareStorageFailed, plan),
        };
        let carrier = match plan.prepare_credentials(&image_digest, credentials, &mut mounts) {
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
            &carrier,
            permit.deadline_at,
            Some((&ctx_for_create.cancelled, &ctx_for_create.notify)),
        );
        (CreateWork::OffLock(out, carrier), plan)
    })
    .await;

    let (work, plan) = match work {
        Ok(pair) => pair,
        Err(_) => {
            coordinator
                .lock()
                .await
                .release_incarnation_exec_claim(&cas);
            return Some(Err("sandbox create worker panicked"));
        }
    };

    match work {
        CreateWork::StorageSeedUncertain => {
            coordinator
                .lock()
                .await
                .release_incarnation_exec_claim(&cas);
            Some(Err("persistent storage seed cleanup uncertain"))
        }
        CreateWork::PrepareStorageFailed | CreateWork::PrepareCredsFailed => {
            let has_no_live = {
                let mut coord_guard = coordinator.lock().await;
                let _ = coord_guard.commit_create_unmaterialized_retire(&cas, &request);
                coord_guard.has_no_live_sandbox(&name)
            };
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
            coordinator
                .lock()
                .await
                .release_incarnation_exec_claim(&cas);
            Some(create_failure(StorageEvidence::Unusable, None))
        }
        CreateWork::OffLock(CreateOffLockOutcome::PreContactErr(reason), carrier) => {
            if carrier.is_none() {
                let mut coord_guard = coordinator.lock().await;
                if !coord_guard.commit_create_unmaterialized_retire(&cas, &request) {
                    coord_guard.release_incarnation_exec_claim(&cas);
                }
            } else {
                coordinator
                    .lock()
                    .await
                    .release_incarnation_exec_claim(&cas);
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
            let worker = {
                let mut coord_guard = coordinator.lock().await;
                coord_guard.commit_create_uncertain(&cas, &request, carrier, loss, elapsed)
            };
            let _ = tokio::task::spawn_blocking(move || join_detached_worker(worker)).await;
            Some(Err(reason))
        }
        CreateWork::OffLock(
            CreateOffLockOutcome::Rejected {
                resident_id,
                absent,
            },
            carrier,
        ) => {
            let stop_plan = {
                let mut coord_guard = coordinator.lock().await;
                coord_guard.commit_create_rejected_begin_stop(
                    &cas,
                    &name,
                    resident_id,
                    carrier,
                    permit.deadline_at,
                )
            };
            let mut stop_plan = match stop_plan {
                Ok(stop_plan) => stop_plan,
                Err(reason) => return Some(Err(reason)),
            };
            let stop_cas = stop_plan.cas.clone();
            let ctx_for_stop = ctx.clone();
            let stopped = tokio::task::spawn_blocking(move || {
                let out = stop_plan.execute(
                    absent,
                    Some((&ctx_for_stop.cancelled, &ctx_for_stop.notify)),
                );
                (out, stop_plan.resources)
            })
            .await;
            match stopped {
                Ok((StopOriginalOutcome::Deleted { .. }, _resources)) => {
                    let committed = {
                        let mut coord_guard = coordinator.lock().await;
                        coord_guard
                            .commit_stop_original_deleted(&stop_cas, &name)
                            .map(|_| coord_guard.has_no_live_sandbox(&name))
                    };
                    let has_no_live = match committed {
                        Ok(has_no_live) => has_no_live,
                        Err(_) => return Some(Err("sandbox Create rejected cleanup CAS mismatch")),
                    };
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
                    let pending = {
                        let mut coord_guard = coordinator.lock().await;
                        coord_guard.commit_stop_original_pending(
                            &stop_cas,
                            resources,
                            shared_host_dead,
                        )
                    };
                    if let Err(worker) = pending {
                        let _ = tokio::task::spawn_blocking(move || join_detached_worker(worker))
                            .await;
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
            let committed = {
                let mut coord_guard = coordinator.lock().await;
                coord_guard.commit_create_ready(&cas, sandbox, carrier)
            };
            if let Err(reason) = committed {
                return Some(Err(reason));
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

/// Applies the off-lock CAS-checked stop owner after a file-effect failure without holding `coordinator` (C6).
async fn stop_after_file_failure_off_lock(
    coordinator: &Arc<Mutex<EpochCoordinator>>,
    incarnation_id: &str,
    physical_epoch: &str,
    sandbox_name: &str,
    deadline: Instant,
    ctx: &ExecCtx,
) -> bool {
    let plan = {
        let mut coord_guard = coordinator.lock().await;
        coord_guard.begin_stop_plan(
            incarnation_id,
            physical_epoch,
            sandbox_name,
            deadline,
            ctx.exec_id,
        )
    };
    match plan {
        StopPlan::Original(mut original_plan) => {
            let cas = original_plan.cas.clone();
            let ctx_for_stop = ctx.clone();
            let stopped = tokio::task::spawn_blocking(move || {
                let out = original_plan.execute(
                    false,
                    Some((&ctx_for_stop.cancelled, &ctx_for_stop.notify)),
                );
                (out, original_plan.resources)
            })
            .await;
            match stopped {
                Ok((StopOriginalOutcome::Deleted { .. }, _)) => coordinator
                    .lock()
                    .await
                    .commit_stop_original_deleted(&cas, sandbox_name)
                    .is_ok(),
                Ok((StopOriginalOutcome::Pending { shared_host_dead }, resources)) => {
                    let pending = coordinator.lock().await.commit_stop_original_pending(
                        &cas,
                        resources,
                        shared_host_dead,
                    );
                    if let Err(worker) = pending {
                        let _ = tokio::task::spawn_blocking(move || join_detached_worker(worker))
                            .await;
                    }
                    false
                }
                Err(_) => false,
            }
        }
        StopPlan::Reprove(reprove_plan) => {
            let cas = reprove_plan.cas.clone();
            let ctx_for_stop = ctx.clone();
            let outcome = tokio::task::spawn_blocking(move || {
                reprove_plan.execute(
                    deadline,
                    Some((&ctx_for_stop.cancelled, &ctx_for_stop.notify)),
                )
            })
            .await;
            match outcome {
                Ok(StopReproveOutcome::Deleted) => coordinator
                    .lock()
                    .await
                    .commit_stop_reprove_deleted(&cas)
                    .is_ok(),
                Ok(StopReproveOutcome::Pending { shared_host_dead }) => {
                    if let Err(worker) = coordinator
                        .lock()
                        .await
                        .commit_stop_reprove_pending(shared_host_dead)
                    {
                        let _ = tokio::task::spawn_blocking(move || join_detached_worker(worker))
                            .await;
                    }
                    false
                }
                Err(_) => false,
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
    ctx: &ExecCtx,
) -> ExecutorOutcome {
    match handle
        .acquire_image_cancellable_before(
            object_id,
            image_reference,
            &ctx.cancelled,
            &ctx.notify,
            ctx.deadline_at,
        )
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
    ctx: &ExecCtx,
) -> ExecutorOutcome {
    let mut gate = EffectGate::new(true);
    if let Err(abort) = ctx.check_gate() {
        return gate.abort_outcome(abort, false);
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
        Err(abort) => return gate.abort_outcome(abort, false),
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
    let permit = match gate.enter(ctx) {
        Ok(permit) => permit,
        Err(abort) => return gate.abort_outcome(abort, false),
    };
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
    let cancelled_for_build = Arc::clone(&ctx.cancelled);
    let mutated = Arc::new(AtomicBool::new(false));
    let mutated_for_build = Arc::clone(&mutated);
    let result = tokio::task::spawn_blocking(move || {
        handle.build_image_blocking(
            &obj_id,
            &dockerfile_digest,
            &arguments_digest,
            definition,
            permit.deadline_at,
            &cancelled_for_build,
            &mutated_for_build,
        )
    })
    .await;
    let did_mutate = mutated.load(Ordering::SeqCst);
    if ctx.is_cancelled() {
        return if did_mutate {
            ExecutorOutcome::Unknown {
                what: "image.build cancelled during execution".to_string(),
                inspection: "inspect_local_image_store".to_string(),
                detail: None,
            }
        } else {
            ExecutorOutcome::Failed {
                cause: "image.build cancelled".to_string(),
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
    ctx: &ExecCtx,
) -> ExecutorOutcome {
    // OQ-1: read-only inspect reports Failed(None) on cancel/deadline/error (never Unknown residue).
    let mut gate = EffectGate::new(false);
    if let Err(abort) = gate.enter(ctx) {
        return gate.abort_outcome(abort, false);
    }
    let digest = image_digest.to_string();
    let result =
        tokio::task::spawn_blocking(move || handle.inspect_image_blocking(&digest)).await;
    if let Err(abort) = ctx.check_gate() {
        return gate.abort_outcome(abort, false);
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
    coordinator: Arc<Mutex<EpochCoordinator>>,
    staging_root: PathBuf,
    authority: Option<String>,
    sender: Option<h2::client::SendRequest<Bytes>>,
    ctx: &ExecCtx,
) -> ExecutorOutcome {
    match spec {
        HostTransferObjectSpec::Import {
            incarnation_id,
            attachment_generation,
            slot,
            relative_path,
            ..
        } => {
            let mut gate = EffectGate::new(true);
            if let Err(abort) = ctx.check_gate() {
                return gate.abort_outcome(abort, false);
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
                Err(abort) => return gate.abort_outcome(abort, false),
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
            // G1/G2 (A7, GS-6, GS-7, C6): Snapshot ImportPlan in pure memory while unsealed
            // `file_data` and `provider_binding` live on this task; cancel drops & scrubs both
            // immediately before lock grant, and all Gateway/Docker I/O executes completely off-lock.
            let plan = {
                let coord_guard = match ctx.lock_coordinator(&coordinator).await {
                    Ok(guard) => guard,
                    Err(abort) => return gate.abort_outcome(abort, false),
                };
                if let Err(abort) = ctx.check_gate() {
                    return gate.abort_outcome(abort, false);
                }
                match coord_guard.plan_transfer_import(
                    &file_data.incarnation_id,
                    file_data.attachment_generation,
                    ctx.exec_id,
                ) {
                    Ok(plan) => plan,
                    Err(reason) => {
                        return ExecutorOutcome::Failed {
                            cause: reason.to_string(),
                            residue: FailureResidue::None,
                            detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                        };
                    }
                }
            };
            let incarnation_id = plan.prove.incarnation.id.clone();
            let physical_epoch = plan.prove.physical_epoch.clone();
            let sandbox_name = plan.prove.sandbox.name.clone();
            let obj_id = object_id.to_string();
            let ctx_for_prove = ctx.clone();
            let proved = tokio::task::spawn_blocking(move || {
                let res = plan.prove.prove_before(
                    ctx_for_prove.deadline_at,
                    Some((&ctx_for_prove.cancelled, &ctx_for_prove.notify)),
                );
                (plan, res)
            })
            .await;
            let plan = match proved {
                Ok((plan, Ok(_))) => plan,
                Ok((_, Err(_))) => {
                    if let Err(abort) = ctx.check_gate() {
                        return gate.abort_outcome(abort, false);
                    }
                    return ExecutorOutcome::Failed {
                        cause: "reference.import attachment binding refused".to_string(),
                        residue: FailureResidue::None,
                        detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                    };
                }
                Err(_) => {
                    return ExecutorOutcome::Unknown {
                        what: "transfer.import worker task panicked".to_string(),
                        inspection: "inspect_sandbox_state".to_string(),
                        detail: None,
                    };
                }
            };
            // Single TransferImportGate right before sealing & mutating Sandbox write (G2, G3).
            let permit = match gate.enter(ctx) {
                Ok(permit) => permit,
                Err(abort) => return gate.abort_outcome(abort, false),
            };
            if let crate::sandbox_bridge::ImportEntry::File { file, .. } = &mut file_data.entry
                && file.seal_for_delivery().is_err()
            {
                return ExecutorOutcome::Failed {
                    cause: "transfer.import staging seal failed".to_string(),
                    residue: FailureResidue::None,
                    detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                };
            }
            let import_outcome = if let Some(metadata) = provider_binding {
                let prepared = {
                    let obj_id = obj_id.clone();
                    let rel_path = file_data.relative_path.clone();
                    let entry = file_data.entry;
                    tokio::task::spawn_blocking(move || {
                        let res = plan.prepare_static_provider_off_lock(
                            &obj_id,
                            &rel_path,
                            &entry,
                            metadata.as_value(),
                        );
                        (plan, res)
                    })
                    .await
                };
                match prepared {
                    Ok((plan, Ok((mut binding, material, byte_length)))) => {
                        let cas = plan.prove.cas.clone();
                        let committed = {
                            let mut coord_guard = coordinator.lock().await;
                            coord_guard.commit_static_provider_evidence(
                                &cas,
                                &mut binding,
                                &material,
                            )
                        };
                        match committed {
                            Ok(prior) => {
                                let rel_path = file_data.relative_path.clone();
                                let ctx_for_import = ctx.clone();
                                tokio::task::spawn_blocking(move || {
                                    plan.activate_static_provider_off_lock(
                                        &rel_path,
                                        byte_length,
                                        &prior,
                                        &binding,
                                        material,
                                        permit.deadline_at,
                                        &ctx_for_import.cancelled,
                                        &ctx_for_import.notify,
                                    )
                                })
                                .await
                            }
                            Err(reason) => Ok(ImportOffLockOutcome::Unproved(reason)),
                        }
                    }
                    Ok((_, Err(reason))) => Ok(ImportOffLockOutcome::Unproved(reason)),
                    Err(err) => Err(err),
                }
            } else {
                let ctx_for_import = ctx.clone();
                tokio::task::spawn_blocking(move || {
                    plan.import_reference_off_lock(
                        &obj_id,
                        &file_data.slot,
                        &file_data.relative_path,
                        &file_data.entry,
                        permit.deadline_at,
                        &ctx_for_import.cancelled,
                        &ctx_for_import.notify,
                    )
                })
                .await
            };
            match import_outcome {
                Ok(ImportOffLockOutcome::Succeeded(value)) => {
                    ExecutorOutcome::Succeeded { result: value }
                }
                Ok(ImportOffLockOutcome::Unproved(reason)) => ExecutorOutcome::Unknown {
                    what: reason.to_string(),
                    inspection: "inspect_sandbox_state".to_string(),
                    detail: Some(serde_json::json!({ "failureCode": "effect_failed" })),
                },
                Ok(ImportOffLockOutcome::FailedNeedsCleanup) => {
                    let cleaned = stop_after_file_failure_off_lock(
                        &coordinator,
                        &incarnation_id,
                        &physical_epoch,
                        &sandbox_name,
                        permit.deadline_at,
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
            let mut gate = EffectGate::new(false);
            if let Err(abort) = ctx.check_gate() {
                return gate.abort_outcome(abort, false);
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
            // The wire names the Sandbox only by its Core-issued incarnation ID.
            // The native OpenShell name derives from that ID, as in `command_address`.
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
            let (export_plan, permit) = {
                let coord_guard = match ctx.lock_coordinator(&coordinator).await {
                    Ok(guard) => guard,
                    Err(abort) => return gate.abort_outcome(abort, false),
                };
                let permit = match gate.enter(ctx) {
                    Ok(permit) => permit,
                    Err(abort) => return gate.abort_outcome(abort, false),
                };
                match coord_guard.plan_transfer_export(&incarnation_id, ctx.exec_id) {
                    Ok(plan) => (plan, permit),
                    Err(reason_code) => {
                        return ExecutorOutcome::Succeeded {
                            result: serde_json::json!({
                                "state": "refused",
                                "reasonCode": reason_code
                            }),
                        };
                    }
                }
            };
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
                let proved = coordinator
                    .prove
                    .prove_before(
                        permit.deadline_at,
                        Some((&ctx_for_export.cancelled, &ctx_for_export.notify)),
                    )
                    .is_ok_and(|sandbox| sandbox.name == native_for_export);
                if !proved {
                    return Ok(LocalExportOutcome::Refused("binding_conflict"));
                }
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
                    permit.deadline_at,
                    Some((&ctx_for_export.cancelled, &ctx_for_export.notify)),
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
                        gate.abort_outcome(abort, false)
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
                        &coordinator,
                        &incarnation_id,
                        &physical_epoch,
                        &native_name,
                        permit.deadline_at,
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
                        return gate.abort_outcome(abort, false);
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
                        Err(abort) => return gate.abort_outcome(abort, false),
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
            let mut gate = EffectGate::new(false);
            if let Err(abort) = ctx.check_gate() {
                return gate.abort_outcome(abort, false);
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
                    Err(abort) => return gate.abort_outcome(abort, false),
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
            let collect_plan = {
                let coord_guard = match ctx.lock_coordinator(&coordinator).await {
                    Ok(guard) => guard,
                    Err(abort) => return gate.abort_outcome(abort, false),
                };
                let permit = match gate.enter(ctx) {
                    Ok(permit) => permit,
                    Err(abort) => return gate.abort_outcome(abort, false),
                };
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
                match coord_guard.plan_transfer_collect(
                    &native_name,
                    &storage_ref,
                    &scope_digest,
                    attachment_generation,
                    ctx.exec_id,
                ) {
                    Ok(plan) => (plan, permit),
                    Err(_) => {
                        return ExecutorOutcome::Succeeded {
                            result: serde_json::json!({
                                "requestId": object_id,
                                "outcome": "effect_failed"
                            }),
                        };
                    }
                }
            };
            let (collect_plan, permit) = collect_plan;
            let obj_id = object_id.to_string();
            let ctx_for_collect = ctx.clone();
            let collected = tokio::task::spawn_blocking(move || {
                // Ephemeral checkValues drop immediately when validated_input exits scope (R6).
                workspace_collect::execute_collect_with_plan(
                    &collect_plan,
                    &obj_id,
                    &validated_input,
                    permit.deadline_at,
                    Some((&ctx_for_collect.cancelled, &ctx_for_collect.notify)),
                )
            })
            .await;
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
                        return gate.abort_outcome(abort, false);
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
                        Err(abort) => return gate.abort_outcome(abort, false),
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
