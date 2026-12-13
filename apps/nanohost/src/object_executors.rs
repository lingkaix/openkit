//! Off-loop executors driven by `HostKernel` actions.
//!
//! No executor ever runs blocking I/O or waits on the owner loop: every `StartObject` spawns
//! an off-loop async/blocking task that communicates progress and outcomes back over an
//! unbounded channel (`KernelEvent`).

use crate::epoch_coordinator::ImageExecutorHandle;
use crate::host_kernel::{ExecutorOutcome, KernelAction, KernelEvent};
use crate::image_acquisition::BuildDefinition;
use crate::nanocore_session;
use crate::object_contract::{
    FailureResidue, HostImageObjectSpec, HostObjectKind, parse_image_spec,
};
use bytes::Bytes;
use serde_json::Value;
use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::sync::{Notify, mpsc};

/// Tracks active off-loop object tasks across outer-session reconnects.
pub struct ObjectExecutorRuntime {
    image_handle: ImageExecutorHandle,
    event_tx: mpsc::UnboundedSender<KernelEvent>,
    event_rx: mpsc::UnboundedReceiver<KernelEvent>,
    cancels: HashMap<String, (Arc<AtomicBool>, Arc<Notify>)>,
}

impl ObjectExecutorRuntime {
    /// Creates an executor runtime bound to the Epoch's lock-free handles.
    pub fn new(image_handle: ImageExecutorHandle) -> Self {
        let (event_tx, event_rx) = mpsc::unbounded_channel();
        Self {
            image_handle,
            event_tx,
            event_rx,
            cancels: HashMap::new(),
        }
    }

    /// Non-blockingly drains the next completed/progress event from any off-loop worker.
    pub fn try_recv(&mut self) -> Option<KernelEvent> {
        let event = self.event_rx.try_recv().ok()?;
        if let KernelEvent::ExecutorFinished { ref id, .. } = event {
            self.cancels.remove(id);
        }
        Some(event)
    }

    /// Waits asynchronously for the next event from any off-loop worker.
    pub async fn recv(&mut self) -> Option<KernelEvent> {
        let event = self.event_rx.recv().await?;
        if let KernelEvent::ExecutorFinished { ref id, .. } = event {
            self.cancels.remove(id);
        }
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
                ..
            } => {
                let cancelled = Arc::new(AtomicBool::new(false));
                let notify = Arc::new(Notify::new());
                self.cancels
                    .insert(id.clone(), (Arc::clone(&cancelled), Arc::clone(&notify)));
                match kind {
                    HostObjectKind::Image => {
                        self.spawn_image_object(
                            id,
                            spec,
                            attempt,
                            cancelled,
                            notify,
                            authority.map(str::to_string),
                            sender.cloned(),
                        );
                    }
                    HostObjectKind::Sandbox
                    | HostObjectKind::Storage
                    | HostObjectKind::Transfer => {
                        let tx = self.event_tx.clone();
                        let _ = tx.send(KernelEvent::ExecutorFinished {
                            id,
                            attempt,
                            outcome: ExecutorOutcome::Failed {
                                cause: "object kind not yet enabled in this sprint push"
                                    .to_string(),
                                residue: FailureResidue::None,
                                detail: None,
                            },
                        });
                    }
                }
            }
            KernelAction::CancelAttempt { id, .. } | KernelAction::StopObject { id, .. } => {
                if let Some((flag, notify)) = self.cancels.get(&id) {
                    flag.store(true, Ordering::SeqCst);
                    notify.notify_waiters();
                }
            }
            KernelAction::SendExchange | KernelAction::EndGeneration { .. } => {}
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_image_object(
        &self,
        id: String,
        raw_spec: Value,
        attempt: u64,
        cancelled: Arc<AtomicBool>,
        notify: Arc<Notify>,
        authority: Option<String>,
        sender: Option<h2::client::SendRequest<Bytes>>,
    ) {
        let handle = self.image_handle.clone();
        let tx = self.event_tx.clone();
        tokio::spawn(async move {
            let outcome = match parse_image_spec(&raw_spec) {
                Err(reason) => ExecutorOutcome::Failed {
                    cause: reason.to_string(),
                    residue: FailureResidue::None,
                    detail: None,
                },
                Ok(HostImageObjectSpec::Acquire { image_reference }) => {
                    run_image_acquire(handle, &id, &image_reference, cancelled, notify).await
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
                        cancelled,
                        notify,
                    )
                    .await
                }
                Ok(HostImageObjectSpec::Inspect { image_digest }) => {
                    run_image_inspect(handle, &image_digest, cancelled).await
                }
            };
            let _ = tx.send(KernelEvent::ExecutorFinished {
                id,
                attempt,
                outcome,
            });
        });
    }
}

async fn run_image_acquire(
    handle: ImageExecutorHandle,
    object_id: &str,
    image_reference: &str,
    cancelled: Arc<AtomicBool>,
    notify: Arc<Notify>,
) -> ExecutorOutcome {
    if cancelled.load(Ordering::SeqCst) {
        return ExecutorOutcome::Failed {
            cause: "image.acquire cancelled".to_string(),
            residue: FailureResidue::None,
            detail: None,
        };
    }
    let result = tokio::select! {
        biased;
        () = notify.notified() => {
            return ExecutorOutcome::Failed {
                cause: "image.acquire cancelled".to_string(),
                residue: FailureResidue::None,
                detail: None,
            };
        }
        res = handle.acquire_image_async(object_id, image_reference) => res,
    };
    if cancelled.load(Ordering::SeqCst) {
        return ExecutorOutcome::Failed {
            cause: "image.acquire cancelled".to_string(),
            residue: FailureResidue::None,
            detail: None,
        };
    }
    match result {
        Ok(digest) => ExecutorOutcome::Succeeded {
            result: serde_json::json!({ "digest": digest }),
        },
        Err(reason) => ExecutorOutcome::Failed {
            cause: reason.to_string(),
            residue: FailureResidue::None,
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
    cancelled: Arc<AtomicBool>,
    notify: Arc<Notify>,
) -> ExecutorOutcome {
    if cancelled.load(Ordering::SeqCst) {
        return ExecutorOutcome::Failed {
            cause: "image.build cancelled".to_string(),
            residue: FailureResidue::None,
            detail: None,
        };
    }
    let (Some(authority), Some(mut sender)) = (authority, sender) else {
        return ExecutorOutcome::Failed {
            cause: "image.build transport unavailable".to_string(),
            residue: FailureResidue::None,
            detail: None,
        };
    };
    let dockerfile = tokio::select! {
        biased;
        () = notify.notified() => {
            return ExecutorOutcome::Failed {
                cause: "image.build cancelled".to_string(),
                residue: FailureResidue::None,
                detail: None,
            };
        }
        fetched = nanocore_session::fetch_object_build_input(
            &authority,
            &mut sender,
            object_id,
            &dockerfile_digest,
            dockerfile_byte_length,
        ) => fetched,
    };
    let dockerfile = match dockerfile {
        Ok(content) => content,
        Err(reason) => {
            return ExecutorOutcome::Failed {
                cause: reason.to_string(),
                residue: FailureResidue::None,
                detail: None,
            };
        }
    };
    if cancelled.load(Ordering::SeqCst) {
        return ExecutorOutcome::Failed {
            cause: "image.build cancelled".to_string(),
            residue: FailureResidue::None,
            detail: None,
        };
    }
    let definition = BuildDefinition {
        context_ref,
        context_digest,
        dockerfile,
        arguments,
        egress_grants,
        time_limit: Duration::from_secs(time_limit_seconds),
        output_limit_bytes,
        layer_limit,
    };
    let obj_id = object_id.to_string();
    let result = tokio::task::spawn_blocking(move || {
        handle.build_image_blocking(&obj_id, &dockerfile_digest, &arguments_digest, definition)
    })
    .await;
    if cancelled.load(Ordering::SeqCst) {
        return ExecutorOutcome::Unknown {
            what: "image.build cancelled during execution".to_string(),
            inspection: "inspect_local_image_store".to_string(),
            detail: None,
        };
    }
    match result {
        Ok(Ok(digest)) => ExecutorOutcome::Succeeded {
            result: serde_json::json!({ "digest": digest }),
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
    cancelled: Arc<AtomicBool>,
) -> ExecutorOutcome {
    if cancelled.load(Ordering::SeqCst) {
        return ExecutorOutcome::Failed {
            cause: "image.inspect cancelled".to_string(),
            residue: FailureResidue::None,
            detail: None,
        };
    }
    let digest = image_digest.to_string();
    let result =
        tokio::task::spawn_blocking(move || handle.inspect_image_blocking(&digest)).await;
    if cancelled.load(Ordering::SeqCst) {
        return ExecutorOutcome::Failed {
            cause: "image.inspect cancelled".to_string(),
            residue: FailureResidue::None,
            detail: None,
        };
    }
    match result {
        Ok(Ok(inspection)) => ExecutorOutcome::Succeeded { result: inspection },
        Ok(Err(reason)) => ExecutorOutcome::Failed {
            cause: reason.to_string(),
            residue: FailureResidue::None,
            detail: None,
        },
        Err(_) => ExecutorOutcome::Unknown {
            what: "image inspect worker task panicked".to_string(),
            inspection: "retry_inspect".to_string(),
            detail: None,
        },
    }
}
