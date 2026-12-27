//! NanoHost service binary entrypoint.
//!
//! This crate is the sole NanoHost Rust application. Internal role modules
//! mark responsibility boundaries inside one binary; they are not separate
//! crates or public interfaces.

#![deny(clippy::disallowed_methods, clippy::disallowed_types)]

mod contract;
mod durable_store;
mod epoch_runtime;
mod exec_core;
mod image_store_cli;
mod observe;
mod session;
mod workers;

#[cfg(test)]
#[allow(
    clippy::disallowed_methods,
    clippy::disallowed_types,
    clippy::needless_borrow,
    dead_code
)]
mod boundary_tests;
#[cfg(test)]
use contract::render_sandbox_policy;

use std::collections::BTreeMap;
use std::fs::read_to_string;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use contract::HostObjectKind;
#[cfg(test)]
use contract::RuntimeEffectKind;
use durable_store::ImageStore;
use durable_store::PersistentVolumeStore;
use epoch_runtime::NanoHostOpenShellClient;
#[cfg(test)]
use epoch_runtime::STARTUP_READINESS_HARD_LIMIT;
use epoch_runtime::{
    DockerImageBackend, EpochCoordinator, EpochFault, EpochPlan, MemberFailureSignal,
};
use exec_core::{
    AttemptExitNotice, AttemptOp, AttemptResidue, AttemptReturns, AttemptRuntime,
    AttemptWorkResult, Clock, ControlAction, ControlEvent, ExecutorOutcome, HostControl,
    LaneConfig, ReceiptStore, SharedReceiptStore, SpawnOutcome, SystemClock,
};
use exec_core::{CredentialSelectionContext, SlotPairPaths};
#[cfg(test)]
use session::PolledEffectCommand;
use session::{
    OuterSessionDisposition, OuterSessionFailure, OuterSessionOperation, OuterSessionStage,
    TlsTrustMaterial, VerifiedSessionTransport,
};
use tokio::sync::mpsc;
#[cfg(test)]
use workers::{parse_sandbox_environment, parse_storage_attachment, storage_targets_allowed};

/// The original attachment could not be selected. No resident received the body.
#[cfg(test)]
const REFERENCE_IMPORT_BINDING_REFUSED: &str = "reference.import attachment binding refused";

/// Identifies an import failure whose local owner permits typed settlement (legacy test seam only).
#[cfg(test)]
fn is_definite_import_failure(command: &PolledEffectCommand, error: &str) -> bool {
    command.kind == RuntimeEffectKind::ImportReference
        && (command.admission_failure.is_some()
            || error == REFERENCE_IMPORT_BINDING_REFUSED
            || error == epoch_runtime::REFERENCE_IMPORT_CLEANUP_PROVED_FAILURE)
}

/// Parsed and verified NanoHost outer-session deployment inputs.
struct NanoHostSessionInputs {
    rendezvous_url: String,
    selection_context: CredentialSelectionContext,
    slot_paths: SlotPairPaths,
    transport: VerifiedSessionTransport,
    /// Fixed marker owner; test fixtures bind it to their private root.
    rebuild_marker: PathBuf,
    #[cfg(test)]
    #[allow(clippy::type_complexity)]
    healthy_backoff_reset_hook: Option<(Duration, Arc<dyn Fn() -> bool + Send + Sync>)>,
}

/// Delay between failed successor connection attempts.
const OUTER_SESSION_RECONNECT_DELAY: Duration = contract::Contract::OUTER_SESSION_RECONNECT_DELAY;

/// Longest delay between connection attempts that NanoCore refuses one after another.
const REFUSED_RECONNECT_DELAY_MAX: Duration = Duration::from_secs(4);

/// Doubles the reconnect delay with each refusal in a row. The first one keeps the ordinary delay.
fn reconnect_delay(refusals_in_a_row: u32) -> Duration {
    OUTER_SESSION_RECONNECT_DELAY
        .saturating_mul(2_u32.saturating_pow(refusals_in_a_row.saturating_sub(1)))
        .min(REFUSED_RECONNECT_DELAY_MAX)
}

/// Periodic kernel owner-review tick interval (bounded well below the 5 s R7 review ceiling).
const OBJECT_EXCHANGE_TICK_INTERVAL: Duration = Duration::from_millis(250);

/// Maximum idle interval between full-snapshot Sync exchanges (well below the 5 s R2 ceiling).
const OBJECT_EXCHANGE_IDLE_INTERVAL: Duration = Duration::from_millis(500);

/// Continuous connected, ready session time after which NanoHost resets systemd's exponential
/// restart backoff so a later failure recovers promptly while early crash loops still climb to
/// `RestartMaxDelaySec=5min`.
const HEALTHY_RESTART_BACKOFF_RESET_DELAY: Duration = Duration::from_secs(60);

/// Bound for the single `systemctl reset-failed` call on `openkit-nanohost.service`.
#[cfg_attr(test, allow(dead_code))]
const SYSTEMCTL_RESTART_RESET_TIMEOUT: Duration = Duration::from_secs(5);

/// Resets systemd's restart backoff counter for `openkit-nanohost.service` using one bounded
/// `systemctl reset-failed` call (works on every systemd version that supports `RestartSteps=`).
#[cfg(not(test))]
async fn reset_systemd_restart_backoff_current_process() -> bool {
    if std::env::var_os("INVOCATION_ID").is_none() {
        return true;
    }
    AttemptRuntime::spawn_epoch_blocking("session.systemd_restart_reset", || {
        let deadline = SystemClock::std_now() + SYSTEMCTL_RESTART_RESET_TIMEOUT;
        exec_core::run_bounded_systemctl(
            &[
                "--no-pager",
                "reset-failed",
                "--",
                "openkit-nanohost.service",
            ],
            deadline,
            1024,
        )
        .is_some()
    })
    .await
    .unwrap_or(false)
}

/// Spawns one standing task that invokes `reset_fn` once after `delay` of continuous connected
/// health; dropping the returned guard before `delay` cancels the reset.
fn spawn_healthy_restart_reset_task<F, Fut>(
    delay: Duration,
    completed: Arc<std::sync::atomic::AtomicBool>,
    reset_fn: F,
) -> SessionTaskGuard
where
    F: FnOnce() -> Fut + Send + 'static,
    Fut: Future<Output = bool> + Send + 'static,
{
    let reset_deadline = exec_core::ExecDeadline::from_std_deadline(SystemClock::std_now() + delay);
    SessionTaskGuard::from_handle(AttemptRuntime::spawn_epoch_standing_task(
        "session.healthy_restart_reset",
        async move {
            let _ = reset_deadline.wait_until_aborted().await;
            if reset_fn().await {
                completed.store(true, std::sync::atomic::Ordering::Release);
            }
        },
    ))
}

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
    let transport = session::VerifiedSessionTransport::prepare(&rendezvous_url, &trust)
        .map_err(|_| "nanohost rendezvous or trust input invalid")?;
    Ok(NanoHostSessionInputs {
        rebuild_marker: PathBuf::from(EpochCoordinator::REBUILD_FENCE_STARTED_PATH),
        rendezvous_url,
        selection_context: CredentialSelectionContext {
            identity_id,
            deployment_id,
        },
        slot_paths,
        transport,
        #[cfg(test)]
        healthy_backoff_reset_hook: None,
    })
}

/// One effect execution observation; completed replies stay until acknowledged.
#[cfg(test)]
enum ExecutedEffectResult {
    /// Existing bounded JSON result, including the exact optional-export absence fact.
    Json(serde_json::Value),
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

/// Projects lifecycle state and admits resource observations only on Sandbox deletion.
#[cfg(test)]
fn sandbox_lifecycle_result(
    kind: RuntimeEffectKind,
    sandbox_id: &str,
    output: epoch_runtime::LifecycleEffectOutput,
) -> serde_json::Value {
    let mut result = serde_json::json!({"sandboxId": sandbox_id, "state": output.state});
    if kind == RuntimeEffectKind::DeleteSandbox
        && let Some(summary) = output.resource_summary
    {
        result["resourceSummary"] = summary;
    }
    result
}

#[cfg(test)]
type EffectExecution = Result<ExecutedEffectResult, &'static str>;

/// Prepares one fresh process attempt after the supervisor proves its predecessor absent.
///
/// A first start has no Host to rebuild, so it measures no interval and leaves no marker. What it
/// removes is from an earlier installation. A marker would forbid the first identity of this one.
///
/// # Errors
///
/// Returns a bounded error if recovery observation, evidence, timing, or root cleanup fails.
fn prepare_epoch_rebuild(
    state_root: &Path,
    run_root: &Path,
    marker: &Path,
    first_start: bool,
    now: SystemTime,
) -> Result<(Option<SystemTime>, tokio::time::Instant), &'static str> {
    EpochCoordinator::require_prior_mounts_absent(state_root)?;
    EpochCoordinator::require_prior_mounts_absent(run_root)?;
    let mut recovery = epoch_runtime::observe_recovery_at(state_root, run_root, marker)
        .map_err(|_| "nanohost recovery observation failed")?;
    let elapsed = recovery
        .fence_started
        .map(|started| now.duration_since(started))
        .transpose()
        .map_err(|_| "epoch rebuild hard bound exceeded")?;
    let expired = elapsed.is_some_and(|elapsed| elapsed > EpochCoordinator::REBUILD_HARD_LIMIT);
    if recovery.fence_time_lost {
        // The fence began, and nobody knows when. The interval starts again here, and the
        // prior roots go into custody as after an expired one.
        EpochCoordinator::record_fence_started_at(marker, now)
            .map_err(|_| "nanohost recovery measurement unavailable")?;
        recovery.fence_started = Some(now);
        eprintln!("nanohost rebuild fence marker damaged; the interval starts again");
    }
    let mut fence_started = recovery.fence_started;
    if expired || recovery.absent_prior_epochs.is_some() {
        if fence_started.is_none() && !first_start {
            EpochCoordinator::record_fence_started_at(marker, now)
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
    let mut startup_deadline =
        SystemClock::tokio_now() + EpochCoordinator::STARTUP_READINESS_HARD_LIMIT;
    if expired || recovery.fence_time_lost {
        recovery
            .custody_prior_epoch_roots(state_root, run_root)
            .map_err(|_| "nanohost prior-epoch custody failed")?;
        EpochCoordinator::clear_fence_started_at(marker)
            .and_then(|()| EpochCoordinator::record_fence_started_at(marker, now))
            .map_err(|_| "nanohost recovery measurement unavailable")?;
        fence_started = Some(now);
    } else {
        if let Some(elapsed) = elapsed {
            let remaining = EpochCoordinator::REBUILD_HARD_LIMIT
                .checked_sub(elapsed)
                .ok_or("epoch rebuild hard bound exceeded")?;
            startup_deadline = startup_deadline.min(SystemClock::tokio_now() + remaining);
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
    epoch_runtime::require_previous_failure_group_gone(
        Path::new("/sys/fs/cgroup"),
        Path::new("/proc/self/cgroup"),
        std::process::id(),
    )?;
    if EpochCoordinator::validate_backend("docker").is_err() {
        return Err("nanohost runtime backend rejected".into());
    }
    let resolver_source = read_to_string("/run/systemd/resolve/resolv.conf")
        .map_err(|_| "nanohost resolver source unavailable")?;
    let nameservers = EpochCoordinator::resolve_epoch_nameservers(&resolver_source)
        .map_err(|_| "nanohost resolver source invalid")?;
    let (fence_started, startup_deadline) = prepare_epoch_rebuild(
        Path::new("/var/lib/openkit/nanohost"),
        Path::new("/run/openkit/nanohost"),
        &session_inputs.rebuild_marker,
        !ReceiptStore::was_opened_before().map_err(|_| "nanohost receipt store unavailable")?,
        SystemClock::wall_now(),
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
        &EpochCoordinator::physical_epoch_for_plan(&plan),
    )
    .map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => "nanohost receipts are missing beside earlier Host state",
        _ => "nanohost receipt store unavailable",
    })?;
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
#[cfg(test)]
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
#[cfg(test)]
fn is_proved_stop_result(command: &PolledEffectCommand, result: &ExecutedEffectResult) -> bool {
    command.kind == RuntimeEffectKind::DeleteSandbox
        && matches!(result, ExecutedEffectResult::Json(body) if body["state"] == "deleted"
            && body["proofKind"] == "exact")
}

/// Stages a proved Stop in the existing result slot before checking member liveness.
#[cfg(test)]
fn stage_stop_or_check_liveness(
    command: PolledEffectCommand,
    executed: EffectExecution,
    pending_result: &mut Option<(PolledEffectCommand, ExecutedEffectResult)>,
    check_member_liveness: impl FnOnce() -> Result<(), EpochFault>,
) -> Result<Option<(PolledEffectCommand, EffectExecution)>, OuterSessionFailure> {
    let executed = match executed {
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
#[cfg(test)]
async fn submit_stop_before_fault(
    submit: impl Future<Output = Result<(), OuterSessionFailure>>,
    epoch_fault: impl Future<Output = EpochFault>,
) -> Result<(), OuterSessionFailure> {
    const STOP_RESULT_DRAIN_LIMIT: Duration = Duration::from_secs(5);
    tokio::pin!(submit);
    tokio::select! {
        biased;
        fault = epoch_fault => {
            match exec_core::ExecDeadline::from_std_deadline(
                SystemClock::std_now() + STOP_RESULT_DRAIN_LIMIT,
            )
            .run_cancellable(submit)
            .await
            {
                Ok(Ok(())) => {}
                Ok(Err(failure)) => eprintln!("nanohost Stop result before Epoch fault: {failure}"),
                Err(_) => eprintln!("nanohost Stop result not acknowledged before Epoch fault"),
            }
            Err(stop_epoch_result_failure(fault))
        }
        result = &mut submit => result,
    }
}

/// Admits one attempt to submit an unproved Stop only while the Epoch is live (legacy test seam only).
#[cfg(test)]
async fn submit_live_stop(
    submit: impl Future<Output = Result<(), OuterSessionFailure>>,
    signal: &epoch_runtime::MemberFailureSignal,
    epoch_fault: impl Future<Output = EpochFault>,
) -> Result<(), OuterSessionFailure> {
    let submit_if_admitted = async {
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
#[cfg(test)]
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
    let () = signal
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
    match signal.finish_consumption(|| {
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

/// Root-owned narrow worker ports assembled directly from `EpochCoordinator` getters (U10 Ruling 7).
/// Never exported from `epoch_runtime` as a cross-group facility bundle.
#[derive(Clone)]
pub(crate) struct RootWorkerPorts {
    pub(crate) physical_epoch: String,
    pub(crate) client: NanoHostOpenShellClient,
    pub(crate) image_store: ImageStore,
    pub(crate) image_backend: Arc<DockerImageBackend>,
    pub(crate) persistent_volumes: PersistentVolumeStore,
    pub(crate) docker_socket: PathBuf,
    pub(crate) epoch_root: PathBuf,
    pub(crate) run_root: PathBuf,
    pub(crate) file_staging_root: PathBuf,
    pub(crate) collection_scan_root: PathBuf,
    pub(crate) startup_context: opentelemetry::trace::SpanContext,
    pub(crate) epoch_cancel: exec_core::EpochCancelToken,
    #[cfg(test)]
    pub(crate) fixture_incarnation_names: BTreeMap<String, String>,
}

impl RootWorkerPorts {
    pub(crate) fn from_coordinator(coordinator: &EpochCoordinator) -> Self {
        Self {
            physical_epoch: coordinator.physical_epoch().to_owned(),
            client: coordinator.openshell_client_handle(),
            image_store: coordinator.image_store_handle(),
            image_backend: coordinator.image_backend_handle(),
            persistent_volumes: coordinator.persistent_volumes_handle(),
            docker_socket: coordinator.docker_socket_path().to_path_buf(),
            epoch_root: coordinator.epoch_root().to_path_buf(),
            run_root: coordinator.run_root().to_path_buf(),
            file_staging_root: coordinator.file_staging_root().to_path_buf(),
            collection_scan_root: coordinator.collection_scan_root().to_path_buf(),
            startup_context: coordinator.startup_context().clone(),
            epoch_cancel: coordinator.epoch_cancel_token(),
            #[cfg(test)]
            fixture_incarnation_names: coordinator.fixture_incarnation_names(),
        }
    }
}

/// Owner-loop state uniting the pure `HostControl` owner, `AttemptRuntime`, and the persistent
/// O1 review tick timer so connect, readiness, exchange, and reconnect waits never suspend ticks or exits.
struct SessionControlLoop {
    clock: Arc<SystemClock>,
    control: HostControl,
    attempt_runtime: AttemptRuntime,
    attempt_done_rx: mpsc::UnboundedReceiver<AttemptExitNotice>,
    owner_rx: mpsc::UnboundedReceiver<workers::ControlPublicationMsg>,
    /// Exits received while `owner_rx` already held unread messages; drained strictly after their owner prefix.
    deferred_exits: std::collections::VecDeque<AttemptExitNotice>,
    /// Remaining `owner_rx` messages in the current captured batch that must run before `pending_exit_batch` exits.
    pending_owner_prefix: usize,
    /// Snapshot of exits captured before `pending_owner_prefix`; newer exits wait for the next batch.
    pending_exit_batch: usize,
    owner_bridge: workers::OwnerControlBridge,
    sandbox_deps: workers::SandboxWorkerDeps,
    worker_env: RootWorkerPorts,
    shared_receipts: SharedReceiptStore,
    review_tick: tokio::time::Interval,
    cleanup_tasks: tokio::task::JoinSet<()>,
    gateway_health: epoch_runtime::GatewayHealthSignals,
    resource_pressure: epoch_runtime::HostResourcePressureSignals,
    #[cfg(test)]
    test_transfer_client: Option<Arc<dyn workers::SandboxTransferClient>>,
}

impl SessionControlLoop {
    #[allow(clippy::too_many_arguments)]
    fn new(
        configured_slots: usize,
        max_lane_slots: usize,
        owner_bridge: workers::OwnerControlBridge,
        owner_rx: mpsc::UnboundedReceiver<workers::ControlPublicationMsg>,
        sandbox_deps: workers::SandboxWorkerDeps,
        worker_env: RootWorkerPorts,
        shared_receipts: SharedReceiptStore,
        clock: Arc<SystemClock>,
        gateway_health: epoch_runtime::GatewayHealthSignals,
        resource_pressure: epoch_runtime::HostResourcePressureSignals,
    ) -> Self {
        // U6 / U8 / R2-2: share the single Epoch permit and read-only ArcSwap receipt root.
        let epoch_cancel = worker_env.epoch_cancel.clone();
        let initial_index = shared_receipts.snapshot();
        let mut control = HostControl::with_receipt_index(
            configured_slots,
            Arc::clone(&clock) as Arc<dyn Clock>,
            epoch_cancel,
            initial_index,
        );
        if let Some(mint_key) = control.take_stop_verifier_key() {
            epoch_runtime::StopContainers::install_mint_key(mint_key);
        }
        let lane_slots = max_lane_slots.max(configured_slots).max(1);
        let (attempt_runtime, attempt_done_rx, reaper_rx) =
            AttemptRuntime::new(LaneConfig::new(lane_slots, 1));
        attempt_runtime.spawn_reaper(reaper_rx);
        let mut review_tick = tokio::time::interval(OBJECT_EXCHANGE_TICK_INTERVAL);
        review_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        Self {
            clock,
            control,
            attempt_runtime,
            attempt_done_rx,
            owner_rx,
            deferred_exits: std::collections::VecDeque::new(),
            pending_owner_prefix: 0,
            pending_exit_batch: 0,
            owner_bridge,
            sandbox_deps,
            worker_env,
            shared_receipts,
            review_tick,
            cleanup_tasks: tokio::task::JoinSet::new(),
            gateway_health,
            resource_pressure,
            #[cfg(test)]
            test_transfer_client: None,
        }
    }

    fn set_max_sandbox_slots(&mut self, slots: usize) {
        let actions = self.control.set_max_sandbox_slots(slots, self.clock.now());
        if !actions.is_empty() {
            let _ = self.apply_control_actions(actions, None, None);
        }
    }

    fn sync_gateway_health(
        &mut self,
        authority: Option<&str>,
        sender: Option<&session::SessionSender>,
    ) -> Result<bool, OuterSessionFailure> {
        self.gateway_health
            .set_active_work(self.control.has_active_gateway_work());
        let mut actions = self
            .control
            .set_gateway_health_suspected(self.gateway_health.is_suspected(), self.clock.now());
        actions.extend(
            self.control
                .set_host_resource_pressure(self.resource_pressure.pressure(), self.clock.now()),
        );
        if actions.is_empty() {
            Ok(false)
        } else {
            self.apply_control_actions(actions, authority, sender)
        }
    }

    #[cfg(test)]
    #[allow(dead_code)]
    fn set_test_transfer_client(&mut self, client: Arc<dyn workers::SandboxTransferClient>) {
        self.test_transfer_client = Some(client);
    }

    #[cfg(test)]
    #[allow(dead_code)]
    fn drain_receipt_index_updates(&mut self) {
        // Shared ArcSwap receipt root is always live with zero channel lag (R2-2 Part A).
    }

    fn apply_control_actions(
        &mut self,
        actions: Vec<ControlAction>,
        authority: Option<&str>,
        sender: Option<&session::SessionSender>,
    ) -> Result<bool, OuterSessionFailure> {
        let mut should_exchange = false;
        let mut queue = std::collections::VecDeque::from(actions);
        while let Some(action) = queue.pop_front() {
            match action {
                ControlAction::SendExchange => should_exchange = true,
                ControlAction::SpawnAttempt { grant, loans } => {
                    let kind = grant.kind;
                    let op = grant.op;
                    let operation_tag = contract::Contract::spec_operation_tag(kind, &grant.spec);
                    let startup_context = self.worker_env.startup_context.clone();
                    let outcome = match kind {
                        HostObjectKind::Sandbox => match op {
                            AttemptOp::StartObject => {
                                let deps = self.sandbox_deps.clone();
                                self.attempt_runtime.spawn_sandbox_create(
                                    grant,
                                    loans,
                                    move |g, l, h| async move {
                                        deps.run_start_attempt(g, l, h).await
                                    },
                                )
                            }
                            AttemptOp::StopObject => {
                                let deps = workers::SandboxStopWorkerDeps {
                                    physical_epoch: self.sandbox_deps.physical_epoch.clone(),
                                    client: self.sandbox_deps.client.clone(),
                                    persistent_volumes: self
                                        .sandbox_deps
                                        .persistent_volumes
                                        .clone(),
                                    docker_socket: self.sandbox_deps.docker_socket.clone(),
                                    run_root: self.sandbox_deps.run_root.clone(),
                                    docker_ingress: self.sandbox_deps.docker_ingress.clone(),
                                    source_projection: self.sandbox_deps.source_projection.clone(),
                                    receipts: self.sandbox_deps.receipts.clone(),
                                    owner: self.sandbox_deps.owner.clone(),
                                    vault: self.sandbox_deps.vault.clone(),
                                    startup_context: self.sandbox_deps.startup_context.clone(),
                                    #[cfg(test)]
                                    fixture_stop_cgroup_root: self
                                        .sandbox_deps
                                        .fixture_stop_cgroup_root
                                        .clone(),
                                };
                                self.attempt_runtime.spawn(
                                    grant,
                                    loans,
                                    move |g, l, h| async move {
                                        deps.run_stop_attempt(g, l, h).await
                                    },
                                )
                            }
                        },
                        HostObjectKind::Image => {
                            let deps = workers::ImageWorkerDeps::for_session(
                                self.worker_env.image_store.clone(),
                                Arc::clone(&self.worker_env.image_backend)
                                    as Arc<dyn durable_store::ImageBackendOps>,
                                self.worker_env.persistent_volumes.clone(),
                                self.worker_env.epoch_root.clone(),
                                self.worker_env.run_root.clone(),
                                authority.zip(sender),
                            );
                            self.attempt_runtime
                                .spawn(grant, loans, move |g, l, h| async move {
                                    let mut obs =
                                        workers::SandboxWorkerDeps::start_effect_observation(
                                            operation_tag,
                                            &startup_context,
                                        );
                                    let res = deps.run_attempt(g, l, h).await;
                                    workers::SandboxWorkerDeps::finish_effect_observation(
                                        &mut obs,
                                        &res.outcome,
                                    );
                                    res
                                })
                        }
                        HostObjectKind::Storage => {
                            #[cfg_attr(not(test), allow(unused_mut))]
                            let mut incarnation_by_sandbox_name =
                                self.control.incarnation_by_sandbox_name();
                            #[cfg(test)]
                            for (name, inc_id) in &self.worker_env.fixture_incarnation_names {
                                incarnation_by_sandbox_name
                                    .entry(name.clone())
                                    .or_insert_with(|| inc_id.clone());
                            }
                            let deps = durable_store::StorageWorkerDeps {
                                store: self.worker_env.persistent_volumes.clone(),
                                incarnation_by_sandbox_name,
                            };
                            self.attempt_runtime
                                .spawn(grant, loans, move |g, l, h| async move {
                                    let mut obs =
                                        workers::SandboxWorkerDeps::start_effect_observation(
                                            operation_tag,
                                            &startup_context,
                                        );
                                    let res = deps.run_attempt(g, l, h).await;
                                    workers::SandboxWorkerDeps::finish_effect_observation(
                                        &mut obs,
                                        &res.outcome,
                                    );
                                    res
                                })
                        }
                        HostObjectKind::Transfer => {
                            let transfer_op = grant
                                .spec
                                .get("operation")
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or_default()
                                .to_owned();
                            match transfer_op.as_str() {
                                "import" => {
                                    #[cfg_attr(not(test), allow(unused_mut))]
                                    let mut deps = workers::TransferImportWorkerDeps::for_session(
                                        self.worker_env.client.clone(),
                                        self.worker_env.physical_epoch.clone(),
                                        self.worker_env.docker_socket.clone(),
                                        self.owner_bridge.clone(),
                                        self.worker_env.file_staging_root.clone(),
                                        self.sandbox_deps.vault.clone(),
                                        authority.zip(sender),
                                    );
                                    #[cfg(test)]
                                    if let Some(client) = &self.test_transfer_client {
                                        deps.sandbox_client = Arc::clone(client);
                                    }
                                    self.attempt_runtime.spawn(
                                        grant,
                                        loans,
                                        move |g, l, h| async move {
                                            let mut obs = workers::SandboxWorkerDeps::start_effect_observation(
                                                operation_tag,
                                                &startup_context,
                                            );
                                            let res = deps.run_attempt(g, l, h).await;
                                            workers::SandboxWorkerDeps::finish_effect_observation(
                                                &mut obs,
                                                &res.outcome,
                                            );
                                            res
                                        },
                                    )
                                }
                                "export" => {
                                    #[cfg_attr(not(test), allow(unused_mut))]
                                    let mut deps = workers::TransferExportWorkerDeps::for_session(
                                        self.worker_env.client.clone(),
                                        self.worker_env.physical_epoch.clone(),
                                        self.worker_env.docker_socket.clone(),
                                        self.worker_env.file_staging_root.clone(),
                                        authority.zip(sender),
                                    );
                                    #[cfg(test)]
                                    if let Some(client) = &self.test_transfer_client {
                                        deps.sandbox_client = Arc::clone(client);
                                    }
                                    self.attempt_runtime.spawn(
                                        grant,
                                        loans,
                                        move |g, l, h| async move {
                                            let mut obs = workers::SandboxWorkerDeps::start_effect_observation(
                                                operation_tag,
                                                &startup_context,
                                            );
                                            let res = deps.run_attempt(g, l, h).await;
                                            workers::SandboxWorkerDeps::finish_effect_observation(
                                                &mut obs,
                                                &res.outcome,
                                            );
                                            res
                                        },
                                    )
                                }
                                "collect" => {
                                    #[cfg_attr(not(test), allow(unused_mut))]
                                    let mut deps = workers::TransferCollectWorkerDeps::for_session(
                                        self.worker_env.client.clone(),
                                        self.worker_env.physical_epoch.clone(),
                                        self.worker_env.docker_socket.clone(),
                                        self.worker_env.persistent_volumes.clone(),
                                        self.worker_env.collection_scan_root.clone(),
                                        authority.zip(sender),
                                    );
                                    #[cfg(test)]
                                    if let Some(client) = &self.test_transfer_client {
                                        deps.sandbox_client = Arc::clone(client);
                                    }
                                    self.attempt_runtime.spawn(
                                        grant,
                                        loans,
                                        move |g, l, h| async move {
                                            let mut obs = workers::SandboxWorkerDeps::start_effect_observation(
                                                operation_tag,
                                                &startup_context,
                                            );
                                            let res = deps.run_attempt(g, l, h).await;
                                            workers::SandboxWorkerDeps::finish_effect_observation(
                                                &mut obs,
                                                &res.outcome,
                                            );
                                            res
                                        },
                                    )
                                }
                                _ => self.attempt_runtime.spawn(
                                    grant,
                                    loans,
                                    move |_g, l, _h| async move {
                                        AttemptWorkResult {
                                            outcome: ExecutorOutcome::Failed {
                                                cause: "transfer operation invalid".to_owned(),
                                                residue: contract::FailureResidue::None,
                                                detail: Some(serde_json::json!({
                                                    "failureCode": "effect_failed"
                                                })),
                                            },
                                            returns: AttemptReturns {
                                                sandbox_id: l.sandbox_id,
                                                carrier: l.carrier,
                                                bridge: l.bridge,
                                                late_native_id: None,
                                                cleanup_facts: None,
                                            },
                                            residue: AttemptResidue::None,
                                            proof: None,
                                        }
                                    },
                                ),
                            }
                        }
                    };
                    if let SpawnOutcome::Failed {
                        grant,
                        loans,
                        reason,
                    } = outcome
                    {
                        let failed_actions = self.control.handle_spawn_failure(
                            grant,
                            loans,
                            reason,
                            self.clock.now(),
                        );
                        queue.extend(failed_actions);
                    }
                }
                ControlAction::RetireSandboxReceipts {
                    object_id: _,
                    permits,
                } => {
                    for permit in permits {
                        self.shared_receipts.enqueue_retire(permit);
                    }
                }
                action @ (ControlAction::RetireStandingCustody { .. }
                | ControlAction::CloseSandboxIngress { .. }
                | ControlAction::ScrubProviderMaterial { .. }
                | ControlAction::CompleteReleaseCleanup { .. }) => {
                    self.spawn_cleanup_action(action);
                }
                ControlAction::VerifySettledStop {
                    object_id,
                    spec,
                    observing_physical_epoch,
                    storage_ref,
                    scope_digest,
                    attachment_generation,
                } => {
                    let proof = match contract::Contract::parse_sandbox_spec(&spec) {
                        Ok(parsed) => epoch_runtime::StopContainers::mint_exact_stop_proof(
                            &parsed,
                            &observing_physical_epoch,
                            serde_json::json!({
                                "state": "detached",
                                "storageRef": storage_ref,
                                "scopeDigest": scope_digest,
                                "attachmentGeneration": attachment_generation,
                            }),
                            None,
                        )
                        .map_err(str::to_owned),
                        Err(err) => Err(err.to_owned()),
                    };
                    let follow_up = self.control.step(
                        ControlEvent::SettledStopVerified { object_id, proof },
                        self.clock.now(),
                    );
                    queue.extend(follow_up);
                }
                ControlAction::EpochInvalidated { reason: _ } => {
                    self.dispatch_cleanup_actions(queue.into_iter().collect());
                    return Err(OuterSessionFailure::terminal(
                        OuterSessionStage::Execute,
                        OuterSessionOperation::None,
                        None,
                        "nanohost epoch member failed",
                    ));
                }
            }
        }
        Ok(should_exchange)
    }

    /// Reaps any already-completed off-loop cleanup tasks non-blockingly (R2-5 P4).
    fn reap_finished_cleanup_tasks(&mut self) {
        while self.cleanup_tasks.try_join_next().is_some() {}
    }

    /// Spawns one off-loop cleanup action inside `self.cleanup_tasks` so zero cleanup tasks are
    /// detached (R2-5 P3/P4).
    fn spawn_cleanup_action(&mut self, action: ControlAction) {
        self.reap_finished_cleanup_tasks();
        match action {
            ControlAction::RetireStandingCustody { custody_ids } => {
                let vault = self.sandbox_deps.vault.clone();
                let deadline = self.clock.now()
                    + Duration::from_millis(crate::contract::Contract::CANCEL_JOIN_GRACE_MS);
                self.cleanup_tasks.spawn(async move {
                    let _ = vault
                        .retire_and_join_custody_ids(&custody_ids, deadline)
                        .await;
                });
            }
            ControlAction::CloseSandboxIngress { sandbox_name } => {
                let Some(ingress) = self.sandbox_deps.docker_ingress.clone() else {
                    return;
                };
                // A dead listener lets nothing in either. The Stop finds that later and ends the Epoch.
                self.cleanup_tasks.spawn(async move {
                    let _ = crate::exec_core::AttemptRuntime::spawn_epoch_blocking(
                        "sandbox-stop-close-ingress",
                        move || ingress.close(&sandbox_name).map(drop),
                    )
                    .await;
                });
            }
            ControlAction::ScrubProviderMaterial { buffers } => {
                self.cleanup_tasks.spawn(async move {
                    let _ = crate::exec_core::AttemptRuntime::spawn_epoch_blocking(
                        "scrub.provider.material.wipe",
                        move || {
                            for buf in buffers {
                                buf.scrub_now();
                            }
                        },
                    )
                    .await;
                });
            }
            ControlAction::CompleteReleaseCleanup {
                object_id,
                token,
                custody_ids,
                buffers,
                deadline_at,
            } => {
                let vault = self.sandbox_deps.vault.clone();
                let owner = self.sandbox_deps.owner.clone();
                self.cleanup_tasks.spawn(async move {
                    let mut outcome: Result<(), String> = Ok(());
                    if !custody_ids.is_empty()
                        && let Err(err) = vault
                            .retire_and_join_custody_ids(&custody_ids, deadline_at)
                            .await
                    {
                        outcome = Err(err);
                    }
                    if !buffers.is_empty() {
                        match crate::exec_core::AttemptRuntime::spawn_epoch_blocking(
                            "release.cleanup.wipe",
                            move || {
                                for buf in buffers {
                                    buf.scrub_now();
                                }
                            },
                        )
                        .await
                        {
                            Ok(()) => {}
                            Err(err) if outcome.is_ok() => {
                                outcome = Err(format!("release cleanup scrub failed: {err}"));
                            }
                            Err(_) => {}
                        }
                    }
                    owner.notify_release_cleanup_completed(object_id, token, outcome);
                });
            }
            _ => {}
        }
    }

    /// Dispatches all off-loop custody retirements, provider-material scrubs, and receipt acks
    /// from `actions` so no secret-bearing action is ever dropped on the control loop (U7 / U8 / R2-5).
    fn dispatch_cleanup_actions(&mut self, actions: Vec<ControlAction>) {
        for action in actions {
            match action {
                ControlAction::RetireSandboxReceipts {
                    object_id: _,
                    permits,
                } => {
                    for permit in permits {
                        self.shared_receipts.enqueue_retire(permit);
                    }
                }
                action @ (ControlAction::RetireStandingCustody { .. }
                | ControlAction::CloseSandboxIngress { .. }
                | ControlAction::ScrubProviderMaterial { .. }
                | ControlAction::CompleteReleaseCleanup { .. }) => {
                    self.spawn_cleanup_action(action);
                }
                ControlAction::SendExchange
                | ControlAction::SpawnAttempt { .. }
                | ControlAction::VerifySettledStop { .. }
                | ControlAction::EpochInvalidated { .. } => {}
            }
        }
    }

    fn close_epoch_off_loop(&mut self, reason: &str) {
        // R2-5 P4: close owner_rx FIRST so no late publication or cleanup completion can enter the
        // queue after shutdown begins (a refused send returns DeferredSecret to its sender, which
        // immediately zeroes it lock-free on drop).
        self.owner_rx.close();
        let actions = self.control.close_epoch(reason);
        self.dispatch_cleanup_actions(actions);
        // Drain every message already buffered before close() without locking so every queued
        // secret buffer is refused and wiped before session exit.
        let now = self.clock.now();
        while let Ok(msg) = self.owner_rx.try_recv() {
            let msg_actions =
                workers::OwnerControlBridge::handle_message(&mut self.control, msg, now);
            self.dispatch_cleanup_actions(msg_actions);
        }
    }

    /// Single terminal session exit barrier (R2-5 P4): closes `owner_rx` first, drains every
    /// pre-close buffered message (refusing/wiping each), closes the Epoch off-loop, and awaits
    /// every tracked cleanup task bounded by cancel join grace.
    async fn shutdown_and_drain(&mut self, reason: &str) {
        self.close_epoch_off_loop(reason);
        let deadline = exec_core::ExecDeadline::from_std_deadline(
            self.clock.now()
                + Duration::from_millis(crate::contract::Contract::CANCEL_JOIN_GRACE_MS),
        );
        let _ = deadline
            .run_cancellable(async { while self.cleanup_tasks.join_next().await.is_some() {} })
            .await;
    }

    fn step_and_dispatch_cleanup(&mut self, event: ControlEvent) {
        let actions = self.control.step(event, self.clock.now());
        self.dispatch_cleanup_actions(actions);
    }

    fn handle_owner_msg(
        &mut self,
        msg: workers::ControlPublicationMsg,
        authority: Option<&str>,
        sender: Option<&session::SessionSender>,
    ) -> Result<bool, OuterSessionFailure> {
        let actions =
            workers::OwnerControlBridge::handle_message(&mut self.control, msg, self.clock.now());
        let mut should_exchange = self.apply_control_actions(actions, authority, sender)?;
        should_exchange |= self.sync_gateway_health(authority, sender)?;
        Ok(should_exchange)
    }

    fn handle_attempt_exit(
        &mut self,
        notice: AttemptExitNotice,
        authority: Option<&str>,
        sender: Option<&session::SessionSender>,
    ) -> Result<bool, OuterSessionFailure> {
        let actions = self
            .control
            .step(ControlEvent::AttemptExited(notice), self.clock.now());
        let mut should_exchange = self.apply_control_actions(actions, authority, sender)?;
        should_exchange |= self.sync_gateway_health(authority, sender)?;
        Ok(should_exchange)
    }

    fn handle_tick(
        &mut self,
        authority: Option<&str>,
        sender: Option<&session::SessionSender>,
    ) -> Result<bool, OuterSessionFailure> {
        self.reap_finished_cleanup_tasks();
        let mut should_exchange = self.sync_gateway_health(authority, sender)?;
        let standing_losses = self.control.poll_standing_health_losses();
        for (object_id, incarnation_id) in standing_losses {
            if let Some(key) = self.control.running_attempt_key(&object_id) {
                let actions = self.control.step(
                    ControlEvent::StandingHealthLost {
                        key,
                        what: "standing_bridge_lost".to_owned(),
                        inspection: "inspect_sandbox_health".to_owned(),
                        detail: Some(serde_json::json!({ "incarnationId": incarnation_id })),
                    },
                    self.clock.now(),
                );
                if self.apply_control_actions(actions, authority, sender)? {
                    should_exchange = true;
                }
            }
        }
        let tick_actions = self.control.step(ControlEvent::Tick, self.clock.now());
        if self.apply_control_actions(tick_actions, authority, sender)? {
            should_exchange = true;
        }
        #[cfg(test)]
        exec_core::test_points::record_completed_tick();
        Ok(should_exchange)
    }
}

/// Aborts a spawned session I/O task when its connection or wait ends so no detached session
/// task survives a reconnect (U8 / R2).
struct SessionTaskGuard(tokio::task::AbortHandle);

impl SessionTaskGuard {
    fn from_handle<T>(handle: tokio::task::JoinHandle<T>) -> Self {
        Self(handle.abort_handle())
    }
}

impl Drop for SessionTaskGuard {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Outer-drop guard for `run_sessions` (R2-4 CR2 Rule 1): declared after `coordinator` so
/// dropping the `run_sessions` future synchronously trips the active attempt latch and aborts
/// pre-admission handshake/H2 driver handles before `coordinator` drops, without taking any lock.
struct RunSessionsGuard {
    active_end: tokio::sync::watch::Sender<Option<Arc<dyn Fn() + Send + Sync>>>,
    epoch_cancel: crate::exec_core::EpochCancelToken,
}

impl RunSessionsGuard {
    fn new(epoch_cancel: crate::exec_core::EpochCancelToken) -> Self {
        let (active_end, _rx) = tokio::sync::watch::channel(None);
        Self {
            active_end,
            epoch_cancel,
        }
    }

    fn set_active(&self, end: Arc<dyn Fn() + Send + Sync>) {
        self.active_end.send_replace(Some(end));
    }

    fn clear_active(&self) {
        self.active_end.send_replace(None);
    }
}

impl Drop for RunSessionsGuard {
    fn drop(&mut self) {
        if let Some(end) = self.active_end.borrow().clone() {
            end();
        }
        self.epoch_cancel.invalidate("outer session driver dropped");
    }
}

/// Attempt-body exit classification (R2-4 CR2 Rule 3): the attempt body never awaits
/// `coordinator.wait()` or local-writer joins inline; `run_sessions` resolves cleanup only
/// after `SessionAttempt` drops.
enum AttemptExit {
    MemberFailed(OuterSessionFailure),
    Failure(OuterSessionFailure),
}

/// Aborts a read-only session task and flips its inter-stage cancel flag on drop (R2-4 C4).
struct CancellableSessionTaskGuard {
    abort: tokio::task::AbortHandle,
    cancel: Arc<std::sync::atomic::AtomicBool>,
}

impl CancellableSessionTaskGuard {
    fn new<T>(
        handle: tokio::task::JoinHandle<T>,
        cancel: Arc<std::sync::atomic::AtomicBool>,
    ) -> Self {
        Self {
            abort: handle.abort_handle(),
            cancel,
        }
    }
}

impl Drop for CancellableSessionTaskGuard {
    fn drop(&mut self) {
        self.cancel
            .store(true, std::sync::atomic::Ordering::Release);
        self.abort.abort();
    }
}

/// Interruption returned when `SessionControlLoop::await_unconnected_io` or
/// `SessionControlLoop::await_established_io` observes an Epoch, connection-close,
/// dropped-task, or control fault (U8 / R2-4).
enum DriveInterrupt {
    MemberFailed,
    ConnectionClosed(OuterSessionFailure),
    ControlFailure(OuterSessionFailure),
    TaskDropped,
}

impl SessionControlLoop {
    fn has_object_events(&self) -> bool {
        self.pending_owner_prefix > 0
            || self.pending_exit_batch > 0
            || !self.deferred_exits.is_empty()
            || !self.owner_rx.is_empty()
            || !self.attempt_done_rx.is_empty()
    }

    /// After a slice, let the caller poll liveness and I/O before the next bounded drain.
    /// Only an idle loop can receive directly, never a loop with a captured batch.
    async fn wait_object_event(
        &mut self,
        authority: Option<&str>,
        sender: Option<&session::SessionSender>,
    ) -> Result<bool, OuterSessionFailure> {
        let busy = self.has_object_events();
        tokio::select! {
            biased;
            _ = self.review_tick.tick() => self.handle_tick(authority, sender),
            () = tokio::task::yield_now(), if busy => Ok(false),
            Some(msg) = self.owner_rx.recv(), if !busy => self.handle_owner_msg(msg, authority, sender),
            Some(notice) = self.attempt_done_rx.recv(), if !busy => {
                // Progress may have arrived after the owner arm was polled.
                let owners = self.owner_rx.len();
                if owners == 0 {
                    self.handle_attempt_exit(notice, authority, sender)
                } else {
                    self.deferred_exits.push_back(notice);
                    self.pending_exit_batch = self.deferred_exits.len();
                    self.pending_owner_prefix = owners;
                    Ok(false)
                }
            }
        }
    }

    /// Poll only after the failure and close latches. Keep any dirty bit from the slice
    /// even when the I/O result wins the select while we wait for the next event.
    async fn drive_io_events(
        &mut self,
        authority: Option<&str>,
        sender: Option<&session::SessionSender>,
        should_exchange: &mut bool,
    ) -> Result<(), OuterSessionFailure> {
        let slice =
            drain_object_events_bounded(self, authority, sender, LIVE_OBJECT_EVENT_DRAIN_QUANTUM)?;
        *should_exchange |= slice.should_exchange;
        *should_exchange |= self.wait_object_event(authority, sender).await?;
        Ok(())
    }

    /// Receives one bounded off-driver task result (`&mut oneshot::Receiver<T>`) while no
    /// established outer session is active (pre-handshake, reconnect drain, and backoff only;
    /// R2-4 P3). Continuously services receipt index updates, owner publications, attempt exits,
    /// and review ticks with `(None, None)` sender so no worker gets a pre-connect sender.
    async fn await_unconnected_io<T>(
        &mut self,
        member_failure: &MemberFailureSignal,
        rx: &mut tokio::sync::oneshot::Receiver<T>,
    ) -> Result<(T, bool), DriveInterrupt> {
        let mut should_exchange = false;
        loop {
            tokio::select! {
                biased;
                () = member_failure.cancelled() => return Err(DriveInterrupt::MemberFailed),
                event = self.drive_io_events(None, None, &mut should_exchange) => {
                    event.map_err(DriveInterrupt::ControlFailure)?;
                }
                res = &mut *rx => match res {
                    Ok(value) => return Ok((value, should_exchange)),
                    Err(_) => return Err(DriveInterrupt::TaskDropped),
                },
            }
        }
    }

    /// Receives one bounded off-driver task result while an `EstablishedOuterSession` is active
    /// (R2-4 P3). ALWAYS selects `biased` on the lock-free `SessionLiveness` latch so peer/H2
    /// closure interrupts every post-handshake wait without optional channels or `try_recv`.
    async fn await_established_io<T>(
        &mut self,
        member_failure: &MemberFailureSignal,
        established: &session::EstablishedOuterSession,
        connected: Option<(&str, &session::SessionSender)>,
        rx: &mut tokio::sync::oneshot::Receiver<T>,
    ) -> Result<(T, bool), DriveInterrupt> {
        let authority = connected.map(|(auth, _)| auth);
        let sender = connected.map(|(_, s)| s);
        let mut should_exchange = false;
        loop {
            tokio::select! {
                biased;
                () = member_failure.cancelled() => {
                    return Err(DriveInterrupt::MemberFailed);
                }
                closed = established.wait_closed() => {
                    return Err(DriveInterrupt::ConnectionClosed(closed));
                }
                event = self.drive_io_events(authority, sender, &mut should_exchange) => {
                    event.map_err(DriveInterrupt::ControlFailure)?;
                }
                res = &mut *rx => match res {
                    Ok(value) => return Ok((value, should_exchange)),
                    Err(_) => return Err(DriveInterrupt::TaskDropped),
                },
            }
        }
    }
}

/// Maximum number of queued off-loop messages drained across `owner_rx` and `attempt_done_rx`
/// in one live session-loop iteration before yielding to service due ticks, connection loss, or
/// member failure.
const LIVE_OBJECT_EVENT_DRAIN_QUANTUM: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ObjectEventDrainOutcome {
    should_exchange: bool,
    has_more: bool,
}

/// Non-blockingly drains up to `quantum` object events across `owner_rx` and `attempt_done_rx`
/// while preserving prerequisite ordering: captures ready exits BEFORE `owner_rx` depth, finishes
/// that finite owner prefix across bounded slices before consuming those captured exits, and keeps
/// newer exits out of the current batch so ticks, failure, and close checks run between slices.
fn drain_object_events_bounded(
    session_loop: &mut SessionControlLoop,
    authority: Option<&str>,
    sender: Option<&session::SessionSender>,
    quantum: usize,
) -> Result<ObjectEventDrainOutcome, OuterSessionFailure> {
    if session_loop.pending_owner_prefix == 0 && session_loop.pending_exit_batch == 0 {
        let ready_exits = session_loop.deferred_exits.len() + session_loop.attempt_done_rx.len();
        let ready_owners = session_loop.owner_rx.len();
        session_loop.pending_exit_batch = ready_exits;
        session_loop.pending_owner_prefix = ready_owners;
    }

    let mut should_exchange = false;
    let mut remaining_budget = quantum;

    while remaining_budget > 0 && session_loop.pending_owner_prefix > 0 {
        match session_loop.owner_rx.try_recv() {
            Ok(msg) => {
                session_loop.pending_owner_prefix -= 1;
                remaining_budget -= 1;
                if session_loop.handle_owner_msg(msg, authority, sender)? {
                    should_exchange = true;
                }
            }
            Err(_) => {
                session_loop.pending_owner_prefix = 0;
                break;
            }
        }
    }

    if session_loop.pending_owner_prefix == 0 {
        while remaining_budget > 0 && session_loop.pending_exit_batch > 0 {
            let next_notice = session_loop
                .deferred_exits
                .pop_front()
                .or_else(|| session_loop.attempt_done_rx.try_recv().ok());
            match next_notice {
                Some(notice) => {
                    session_loop.pending_exit_batch -= 1;
                    remaining_budget -= 1;
                    if session_loop.handle_attempt_exit(notice, authority, sender)? {
                        should_exchange = true;
                    }
                }
                None => {
                    session_loop.pending_exit_batch = 0;
                    break;
                }
            }
        }
    }

    Ok(ObjectEventDrainOutcome {
        should_exchange,
        has_more: session_loop.has_object_events(),
    })
}

/// Non-blockingly drains completed/progress/owner events from off-loop workers into `HostControl`.
fn drain_object_events(
    session_loop: &mut SessionControlLoop,
    authority: Option<&str>,
    sender: Option<&session::SessionSender>,
) -> Result<bool, OuterSessionFailure> {
    let mut should_exchange = false;
    loop {
        let outcome = drain_object_events_bounded(
            session_loop,
            authority,
            sender,
            LIVE_OBJECT_EVENT_DRAIN_QUANTUM,
        )?;
        should_exchange |= outcome.should_exchange;
        if !outcome.has_more {
            return Ok(should_exchange);
        }
    }
}

/// Sealed session admission handle (R2-4 P3 / C1 / C2): `SessionControlLoop::admit_connected_session`
/// is the SOLE constructor of `ConnectedSession`, delegating `ControlEvent::SessionConnected` and
/// private `SessionSender::new` construction to `EstablishedOuterSession::admit_connected_session`.
mod connected_session {
    use crate::epoch_runtime::{MemberFailureSignal, OuterRouteProjection};
    use crate::exec_core::Clock;
    use crate::session::{
        EstablishedOuterSession, OuterSessionFailure, OuterSessionOperation, OuterSessionStage,
        SessionSender,
    };
    use crate::{SessionControlLoop, drain_object_events};

    pub(super) struct ConnectedSession<'a> {
        established: &'a EstablishedOuterSession,
        sender: SessionSender,
        authority: &'a str,
    }

    impl<'a> ConnectedSession<'a> {
        pub(super) fn generation(&self) -> u64 {
            self.established.generation
        }

        pub(super) fn authority(&self) -> &'a str {
            self.authority
        }

        pub(super) fn sender(&self) -> &SessionSender {
            &self.sender
        }

        pub(super) fn established(&self) -> &'a EstablishedOuterSession {
            self.established
        }

        /// Binds `route_projection` ONLY while the session's monotonic liveness latch is open.
        pub(super) fn bind_route(&self, route_projection: &OuterRouteProjection) -> bool {
            if self.established.is_closed() {
                return false;
            }
            self.sender
                .bind_route(self.generation(), self.authority, route_projection)
        }
    }

    impl SessionControlLoop {
        /// Runs pre-connect drain and tick with `(None, None)` sender, verifies member/session
        /// liveness, delegates to `EstablishedOuterSession::admit_connected_session` (the SOLE
        /// `ControlEvent::SessionConnected` emitter and `SessionSender` constructor), and applies
        /// connect actions (R2-4 P3 / C1 / C2).
        pub(super) fn admit_connected_session<'a>(
            &mut self,
            established: &'a EstablishedOuterSession,
            member_failure: &MemberFailureSignal,
            authority: &'a str,
            physical_epoch: String,
            receipt_store_id: String,
        ) -> Result<(ConnectedSession<'a>, bool), OuterSessionFailure> {
            let generation = established.generation;
            #[cfg(test)]
            crate::exec_core::test_points::hit_pre_connect_drain_blocking();
            let _ = drain_object_events(self, None, None)
                .map_err(|failure| failure.with_reconnect_after(Some(generation)))?;
            let _ = self
                .handle_tick(None, None)
                .map_err(|failure| failure.with_reconnect_after(Some(generation)))?;
            if member_failure.is_failed() {
                return Err(OuterSessionFailure::terminal(
                    OuterSessionStage::Connect,
                    OuterSessionOperation::None,
                    None,
                    "nanohost epoch member failed",
                )
                .with_reconnect_after(Some(generation)));
            }
            let (sender, connect_actions) = established.admit_connected_session(
                &mut self.control,
                member_failure,
                physical_epoch,
                receipt_store_id,
                self.clock.now(),
            )?;
            let connected = ConnectedSession {
                established,
                sender,
                authority,
            };
            let exchange_due = self
                .apply_control_actions(connect_actions, Some(authority), Some(connected.sender()))
                .map_err(|failure| failure.with_reconnect_after(Some(generation)))?;
            Ok((connected, exchange_due))
        }
    }
}

use connected_session::ConnectedSession;

/// Sealed join barrier for session-scoped local writers (`RecordReadiness` and `commit-readiness`)
/// (R2-4 P2 / C4 / C5 / C6). The next session generation requires `QuiescentSessionToken`, which
/// is minted ONLY after every tracked local writer has joined and settled `EpochEnableState`.
mod local_work {
    use std::path::PathBuf;
    use std::time::{Duration, SystemTime};

    use crate::epoch_runtime::{EpochCoordinator, MemberFailureSignal};
    use crate::exec_core::{Clock, WriterAbsenceProof};
    use crate::session::{
        EstablishedOuterSession, OuterSessionDisposition, OuterSessionFailure,
        OuterSessionOperation, OuterSessionStage,
    };
    use crate::{
        AttemptExit, DriveInterrupt, SessionControlLoop, attach_member_failure,
        note_readiness_commit_boundary, readiness_member_failure,
    };

    type ReadinessCommitResult =
        Result<(), (OuterSessionFailure, Option<WriterAbsenceProof<'static>>)>;

    type ReadinessWriteSlot = (
        tokio::sync::oneshot::Receiver<std::io::Result<()>>,
        tokio::task::JoinHandle<()>,
    );

    const READINESS_WRITE_UNAVAILABLE: &str = "receipt readiness commit unavailable";

    fn readiness_write_unavailable(generation: Option<u64>) -> OuterSessionFailure {
        OuterSessionFailure::terminal(
            OuterSessionStage::Readiness,
            OuterSessionOperation::CreateSandbox,
            None,
            READINESS_WRITE_UNAVAILABLE,
        )
        .with_reconnect_after(generation)
    }

    fn readiness_write_dropped(generation: Option<u64>) -> OuterSessionFailure {
        OuterSessionFailure::terminal(
            OuterSessionStage::Readiness,
            OuterSessionOperation::CreateSandbox,
            None,
            "receipt readiness commit task dropped",
        )
        .with_reconnect_after(generation)
    }

    /// Proof that no local-writing job from the prior session generation remains in flight.
    #[must_use]
    pub(super) struct QuiescentSessionToken(());

    impl QuiescentSessionToken {
        pub(super) fn initial() -> Self {
            Self(())
        }
    }

    #[must_use]
    pub(super) struct PendingSessionLocalWork {
        readiness_write_reg: Option<tokio::sync::mpsc::UnboundedReceiver<ReadinessWriteSlot>>,
        readiness_write: Option<tokio::sync::oneshot::Receiver<std::io::Result<()>>>,
        readiness_write_task: Option<tokio::task::JoinHandle<()>>,
        readiness_commit: Option<tokio::sync::oneshot::Receiver<ReadinessCommitResult>>,
        readiness_commit_generation: Option<u64>,
    }

    impl PendingSessionLocalWork {
        pub(super) fn begin(_token: QuiescentSessionToken) -> Self {
            Self {
                readiness_write_reg: None,
                readiness_write: None,
                readiness_write_task: None,
                readiness_commit: None,
                readiness_commit_generation: None,
            }
        }

        /// Returns a lock-free registration sink passed into `SessionAttempt` so
        /// `ReadinessAckRecorder::record` registers its Rule 2 guarded readiness-write task here
        /// synchronously after `204 No Content` + empty body EOF (R2-4 CR2 Rule 5).
        pub(super) fn readiness_sink(
            &mut self,
        ) -> impl FnOnce(ReadinessWriteSlot) + Send + 'static {
            let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
            self.readiness_write_reg = Some(rx);
            move |slot| {
                let _ = tx.send(slot);
            }
        }

        fn take_registered_readiness_write(&mut self) {
            if let Some(mut reg) = self.readiness_write_reg.take() {
                match reg.try_recv() {
                    Ok((rw_rx, handle)) => {
                        self.readiness_write = Some(rw_rx);
                        self.readiness_write_task = Some(handle);
                    }
                    Err(tokio::sync::mpsc::error::TryRecvError::Empty) => {
                        self.readiness_write_reg = Some(reg);
                    }
                    Err(tokio::sync::mpsc::error::TryRecvError::Disconnected) => {}
                }
            }
        }

        /// Awaits the faithful `record_readiness_async` result registered by
        /// `ReadinessAckRecorder::record` (R2-4 CR2 Rules 3 & 5). Never awaits `JoinHandle` or
        /// `coordinator.wait()` inline; `readiness_write_task` is joined only after attempt drop.
        pub(super) async fn run_readiness_write(
            &mut self,
            session_loop: &mut SessionControlLoop,
            member_failure: &MemberFailureSignal,
            established: &EstablishedOuterSession,
        ) -> Result<(), AttemptExit> {
            let generation = established.generation;
            self.take_registered_readiness_write();
            #[cfg(test)]
            crate::exec_core::test_points::hit_readiness_write_before_wait_async().await;
            let rx = self
                .readiness_write
                .as_mut()
                .expect("readiness_write registered atomically at 204 EOF");
            match session_loop
                .await_established_io(member_failure, established, None, rx)
                .await
            {
                Ok((Ok(()), _)) => {
                    self.readiness_write = None;
                    Ok(())
                }
                Ok((Err(_), _)) => {
                    #[cfg(test)]
                    crate::exec_core::test_points::record_readiness_error_received();
                    self.readiness_write = None;
                    Err(AttemptExit::Failure(readiness_write_unavailable(Some(
                        generation,
                    ))))
                }
                Err(DriveInterrupt::TaskDropped) => {
                    self.readiness_write = None;
                    Err(AttemptExit::Failure(readiness_write_dropped(Some(
                        generation,
                    ))))
                }
                Err(DriveInterrupt::MemberFailed) => {
                    let rx_failed = if let Some(r) = self.readiness_write.as_mut() {
                        match r.try_recv() {
                            Ok(Ok(())) => {
                                self.readiness_write = None;
                                false
                            }
                            Ok(Err(_)) => {
                                self.readiness_write = None;
                                true
                            }
                            Err(tokio::sync::oneshot::error::TryRecvError::Closed) => {
                                self.readiness_write = None;
                                false
                            }
                            Err(tokio::sync::oneshot::error::TryRecvError::Empty) => false,
                        }
                    } else {
                        false
                    };
                    if rx_failed
                        || member_failure.epoch_cancel_token().reason().as_deref()
                            == Some(READINESS_WRITE_UNAVAILABLE)
                    {
                        #[cfg(test)]
                        crate::exec_core::test_points::record_readiness_error_received();
                        return Err(AttemptExit::Failure(readiness_write_unavailable(Some(
                            generation,
                        ))));
                    }
                    Err(AttemptExit::MemberFailed(
                        readiness_member_failure().with_reconnect_after(Some(generation)),
                    ))
                }
                Err(DriveInterrupt::ConnectionClosed(failure))
                | Err(DriveInterrupt::ControlFailure(failure)) => {
                    let rx_failed = if let Some(r) = self.readiness_write.as_mut() {
                        match r.try_recv() {
                            Ok(Ok(())) => {
                                self.readiness_write = None;
                                false
                            }
                            Ok(Err(_)) => {
                                self.readiness_write = None;
                                true
                            }
                            Err(tokio::sync::oneshot::error::TryRecvError::Closed) => {
                                self.readiness_write = None;
                                false
                            }
                            Err(tokio::sync::oneshot::error::TryRecvError::Empty) => false,
                        }
                    } else {
                        false
                    };
                    if rx_failed
                        || failure.reason() == READINESS_WRITE_UNAVAILABLE
                        || member_failure.epoch_cancel_token().reason().as_deref()
                            == Some(READINESS_WRITE_UNAVAILABLE)
                    {
                        #[cfg(test)]
                        crate::exec_core::test_points::record_readiness_error_received();
                        return Err(AttemptExit::Failure(readiness_write_unavailable(Some(
                            generation,
                        ))));
                    }
                    Err(AttemptExit::Failure(
                        failure.with_reconnect_after(Some(generation)),
                    ))
                }
            }
        }

        /// Runs `commit-readiness` under `EpochEnableState` (`Pending(proof) -> InFlight -> Done`,
        /// R2-4 C5/C6/CR2 Rules 2 & 3) via the Rule 2 guarded helper on `EstablishedOuterSession`.
        /// Never awaits `coordinator.wait()` inline; returns `AttemptExit` so `SessionAttempt`
        /// drops before cleanup.
        #[allow(clippy::too_many_arguments)]
        pub(super) async fn run_readiness_commit(
            &mut self,
            session_loop: &mut SessionControlLoop,
            coordinator: &mut EpochCoordinator,
            member_failure: &MemberFailureSignal,
            established: &EstablishedOuterSession,
            fence_started: &mut Option<SystemTime>,
            initial_startup_deadline: &mut Option<tokio::time::Instant>,
            rebuild_marker: PathBuf,
        ) -> Result<(), AttemptExit> {
            let generation = established.generation;
            let (renewed_proof, mut persistent_volumes, liveness_probe) =
                match coordinator.begin_readiness_enable() {
                    Ok(ports) => ports,
                    Err(Some(fault)) => {
                        return Err(AttemptExit::Failure(attach_member_failure(
                            readiness_member_failure().with_reconnect_after(Some(generation)),
                            fault,
                        )));
                    }
                    Err(None) => {
                        return Err(AttemptExit::MemberFailed(
                            readiness_member_failure().with_reconnect_after(Some(generation)),
                        ));
                    }
                };
            let signal_for_commit = member_failure.clone();
            let fence_snapshot = *fence_started;
            let liveness = established.liveness();
            let commit_rx = established.spawn_commit_readiness(move || {
                #[cfg(test)]
                let _commit_return_guard =
                    crate::exec_core::test_points::ReadinessCommitReturnGuard::new();
                if let Err(fault) = liveness_probe.check_watched_tasks() {
                    return Err((
                        attach_member_failure(readiness_member_failure(), fault),
                        renewed_proof,
                    ));
                }
                note_readiness_commit_boundary();
                // R2-4 C5: check the session liveness latch once before the first local
                // mutation; once past this boundary, commit runs to completion.
                if liveness.is_closed() {
                    let err = liveness.closed_failure(generation).unwrap_or_else(|| {
                        OuterSessionFailure::reconnect(
                            OuterSessionStage::Readiness,
                            OuterSessionOperation::None,
                            None,
                            "outer-session physical connection closed",
                            Some(generation),
                        )
                    });
                    return Err((err, renewed_proof));
                }
                if signal_for_commit.begin_consumption().is_err() {
                    return Err((readiness_member_failure(), renewed_proof));
                }
                let removed = if let Some(started) = fence_snapshot {
                    match EpochCoordinator::clear_fence_started_at(&rebuild_marker) {
                        Ok(()) => Some(started),
                        Err(_) => {
                            let err = if signal_for_commit.observed_failed() {
                                readiness_member_failure()
                            } else {
                                OuterSessionFailure::terminal(
                                    OuterSessionStage::Readiness,
                                    OuterSessionOperation::None,
                                    None,
                                    "epoch rebuild marker could not be consumed",
                                )
                            };
                            return Err((err, renewed_proof));
                        }
                    }
                } else {
                    None
                };
                match signal_for_commit.finish_consumption(|| {}) {
                    Ok(()) => {
                        if let Some(proof) = renewed_proof {
                            if signal_for_commit.is_failed() {
                                return Err((
                                    OuterSessionFailure::terminal(
                                        OuterSessionStage::Readiness,
                                        OuterSessionOperation::None,
                                        None,
                                        "epoch writer renewal readiness unproved",
                                    ),
                                    Some(proof),
                                ));
                            }
                            #[cfg(test)]
                            crate::exec_core::test_points::record_readiness_enable_attempt();
                            #[cfg(test)]
                            let release_result = if crate::exec_core::test_points::consume_fail_readiness_writer_release_once() {
                                Err("injected readiness writer release failure")
                            } else {
                                persistent_volumes.release_writer(&proof)
                            };
                            #[cfg(not(test))]
                            let release_result = persistent_volumes.release_writer(&proof);
                            if let Err(reason) = release_result {
                                // R2-4 C6: returned error with proof restores `Pending(proof)`
                                // and reconnects so the successor can safely retry once.
                                return Err((
                                    OuterSessionFailure::reconnect(
                                        OuterSessionStage::Readiness,
                                        OuterSessionOperation::None,
                                        None,
                                        reason,
                                        Some(generation),
                                    ),
                                    Some(proof),
                                ));
                            }
                        }
                        Ok(())
                    }
                    Err(()) => {
                        if let Some(started) = removed
                            && let Err(error) = EpochCoordinator::record_fence_started_at(
                                &rebuild_marker,
                                started,
                            )
                        {
                            eprintln!(
                                "nanohost rebuild fence marker not written again after a member failure; the next start counts from its own time: {}",
                                error.kind()
                            );
                        }
                        Err((readiness_member_failure(), renewed_proof))
                    }
                }
            });
            self.readiness_commit = Some(commit_rx);
            self.readiness_commit_generation = Some(generation);
            let rx = self
                .readiness_commit
                .as_mut()
                .expect("readiness_commit set");
            match session_loop
                .await_established_io(member_failure, established, None, rx)
                .await
            {
                Ok((res, _)) => {
                    self.readiness_commit = None;
                    self.readiness_commit_generation = None;
                    Self::settle_commit_outcome(
                        coordinator,
                        fence_started,
                        initial_startup_deadline,
                        generation,
                        res,
                    )
                    .map_err(AttemptExit::Failure)
                }
                Err(DriveInterrupt::TaskDropped) => {
                    self.readiness_commit = None;
                    self.readiness_commit_generation = None;
                    if coordinator.is_readiness_enable_in_flight() {
                        let fault = coordinator.fault_lost_readiness_enable();
                        Err(AttemptExit::Failure(attach_member_failure(
                            readiness_member_failure().with_reconnect_after(Some(generation)),
                            fault,
                        )))
                    } else {
                        Err(AttemptExit::Failure(
                            OuterSessionFailure::terminal(
                                OuterSessionStage::Readiness,
                                OuterSessionOperation::None,
                                None,
                                "readiness commit task dropped",
                            )
                            .with_reconnect_after(Some(generation)),
                        ))
                    }
                }
                Err(DriveInterrupt::MemberFailed) => Err(AttemptExit::MemberFailed(
                    readiness_member_failure().with_reconnect_after(Some(generation)),
                )),
                Err(DriveInterrupt::ConnectionClosed(failure))
                | Err(DriveInterrupt::ControlFailure(failure)) => Err(AttemptExit::Failure(
                    failure.with_reconnect_after(Some(generation)),
                )),
            }
        }

        fn settle_commit_outcome(
            coordinator: &mut EpochCoordinator,
            fence_started: &mut Option<SystemTime>,
            initial_startup_deadline: &mut Option<tokio::time::Instant>,
            generation: u64,
            res: ReadinessCommitResult,
        ) -> Result<(), OuterSessionFailure> {
            match res {
                Ok(()) => {
                    coordinator.finish_readiness_enable_succeeded();
                    *fence_started = None;
                    *initial_startup_deadline = None;
                    Ok(())
                }
                Err((err, Some(proof))) => {
                    coordinator.finish_readiness_enable_failed_with_proof(proof);
                    Err(err.with_reconnect_after(Some(generation)))
                }
                Err((err, None)) => {
                    if coordinator.is_readiness_enable_in_flight() {
                        let fault = coordinator.fault_lost_readiness_enable();
                        Err(attach_member_failure(
                            readiness_member_failure().with_reconnect_after(Some(generation)),
                            fault,
                        ))
                    } else {
                        Err(err.with_reconnect_after(Some(generation)))
                    }
                }
            }
        }

        /// Joins every in-flight local writer while keeping `SessionControlLoop` ticks (T24),
        /// attempt exits, and owner messages live, settles `EpochEnableState` losslessly, and
        /// mints `QuiescentSessionToken` ONLY when every local write settled cleanly and the
        /// Epoch remains un-faulted (R2-4 CR2 Rules 4 & 6).
        pub(super) async fn drain_and_mint_token(
            mut self,
            session_loop: &mut SessionControlLoop,
            coordinator: &mut EpochCoordinator,
            member_failure: &MemberFailureSignal,
            fence_started: &mut Option<SystemTime>,
            initial_startup_deadline: &mut Option<tokio::time::Instant>,
        ) -> Result<QuiescentSessionToken, OuterSessionFailure> {
            self.take_registered_readiness_write();
            if let Some(mut reg) = self.readiness_write_reg.take()
                && let Some((rw_rx, handle)) = reg.recv().await
            {
                self.readiness_write = Some(rw_rx);
                self.readiness_write_task = Some(handle);
            }
            if let Some(mut rx) = self.readiness_write.take() {
                match session_loop
                    .await_unconnected_io(member_failure, &mut rx)
                    .await
                {
                    Ok((Ok(()), _)) => {}
                    Ok((Err(_), _)) => {
                        session_loop.close_epoch_off_loop(READINESS_WRITE_UNAVAILABLE);
                        self.drain_for_terminal(session_loop).await;
                        return Err(readiness_write_unavailable(None));
                    }
                    Err(DriveInterrupt::TaskDropped) => {
                        session_loop.close_epoch_off_loop("receipt readiness commit task dropped");
                        self.drain_for_terminal(session_loop).await;
                        return Err(readiness_write_dropped(None));
                    }
                    Err(DriveInterrupt::MemberFailed) => {
                        if member_failure.epoch_cancel_token().reason().as_deref()
                            == Some(READINESS_WRITE_UNAVAILABLE)
                        {
                            session_loop.close_epoch_off_loop(READINESS_WRITE_UNAVAILABLE);
                            self.drain_for_terminal(session_loop).await;
                            return Err(readiness_write_unavailable(None));
                        }
                        #[cfg(test)]
                        crate::exec_core::test_points::record_member_failure_coordinator_wait_entry(
                        );
                        let fault = coordinator.wait().await;
                        session_loop.close_epoch_off_loop("nanohost epoch member failed");
                        self.drain_for_terminal(session_loop).await;
                        return Err(attach_member_failure(readiness_member_failure(), fault));
                    }
                    Err(DriveInterrupt::ConnectionClosed(failure))
                    | Err(DriveInterrupt::ControlFailure(failure)) => {
                        self.drain_for_terminal(session_loop).await;
                        return Err(failure);
                    }
                }
            }
            if let Some(task) = self.readiness_write_task.take()
                && task.await.is_err()
            {
                session_loop.close_epoch_off_loop("receipt readiness commit task failed");
                self.drain_for_terminal(session_loop).await;
                return Err(readiness_write_dropped(None));
            }
            if let Some(mut rx) = self.readiness_commit.take() {
                let commit_gen = self.readiness_commit_generation.take().unwrap_or(0);
                match session_loop
                    .await_unconnected_io(member_failure, &mut rx)
                    .await
                {
                    Ok((Ok(()), _)) => {
                        coordinator.finish_readiness_enable_succeeded();
                        *fence_started = None;
                        *initial_startup_deadline = None;
                    }
                    Ok((Err((_err, Some(proof))), _)) => {
                        coordinator.finish_readiness_enable_failed_with_proof(proof);
                    }
                    Ok((Err((err, None)), _)) => {
                        if coordinator.is_readiness_enable_in_flight() {
                            let fault = coordinator.fault_lost_readiness_enable();
                            return Err(attach_member_failure(
                                readiness_member_failure()
                                    .with_reconnect_after((commit_gen != 0).then_some(commit_gen)),
                                fault,
                            ));
                        }
                        if err.disposition() == OuterSessionDisposition::Terminal {
                            return Err(err);
                        }
                    }
                    Err(DriveInterrupt::TaskDropped) => {
                        if coordinator.is_readiness_enable_in_flight() {
                            let fault = coordinator.fault_lost_readiness_enable();
                            return Err(attach_member_failure(
                                readiness_member_failure()
                                    .with_reconnect_after((commit_gen != 0).then_some(commit_gen)),
                                fault,
                            ));
                        }
                        return Err(OuterSessionFailure::terminal(
                            OuterSessionStage::Readiness,
                            OuterSessionOperation::None,
                            None,
                            "readiness commit task dropped",
                        )
                        .with_reconnect_after((commit_gen != 0).then_some(commit_gen)));
                    }
                    Err(DriveInterrupt::MemberFailed) => {
                        #[cfg(test)]
                        crate::exec_core::test_points::record_member_failure_coordinator_wait_entry(
                        );
                        let fault = coordinator.wait().await;
                        session_loop.close_epoch_off_loop("nanohost epoch member failed");
                        return Err(attach_member_failure(readiness_member_failure(), fault));
                    }
                    Err(DriveInterrupt::ConnectionClosed(failure))
                    | Err(DriveInterrupt::ControlFailure(failure)) => return Err(failure),
                }
            }
            // R2-4 CR2 Rule 4: an Epoch fault that arrived after a reconnectable end blocks the
            // next attempt and never mints `QuiescentSessionToken`.
            if member_failure.is_failed() {
                if member_failure.epoch_cancel_token().reason().as_deref()
                    == Some(READINESS_WRITE_UNAVAILABLE)
                {
                    session_loop.close_epoch_off_loop(READINESS_WRITE_UNAVAILABLE);
                    return Err(readiness_write_unavailable(None));
                }
                #[cfg(test)]
                crate::exec_core::test_points::record_member_failure_coordinator_wait_entry();
                let fault = coordinator.wait().await;
                session_loop.close_epoch_off_loop("nanohost epoch member failed");
                return Err(attach_member_failure(readiness_member_failure(), fault));
            }
            Ok(QuiescentSessionToken(()))
        }

        /// Bounded join used on terminal/member-failed exit before `shutdown_and_drain`.
        pub(super) async fn drain_for_terminal(mut self, session_loop: &mut SessionControlLoop) {
            self.take_registered_readiness_write();
            let deadline = crate::exec_core::ExecDeadline::from_std_deadline(
                session_loop.clock.now()
                    + Duration::from_millis(crate::contract::Contract::CANCEL_JOIN_GRACE_MS),
            );
            let _ = deadline
                .run_cancellable(async {
                    if let Some(mut reg) = self.readiness_write_reg.take()
                        && let Some((rx, task)) = reg.recv().await
                    {
                        self.readiness_write = Some(rx);
                        self.readiness_write_task = Some(task);
                    }
                    if let Some(rx) = self.readiness_write.take() {
                        let _ = rx.await;
                    }
                    if let Some(task) = self.readiness_write_task.take() {
                        let _ = task.await;
                    }
                    if let Some(rx) = self.readiness_commit.take() {
                        let _ = rx.await;
                    }
                })
                .await;
        }
    }
}

use local_work::{PendingSessionLocalWork, QuiescentSessionToken};

/// Runs one `POST /api/nanohost/transport/objects/exchange` round-trip while the resident driver
/// continues to service ticks, attempt exits, owner messages, and physical connection closure
/// (H-P6 / R2-4 CR2 Rules 2 & 3). Spawns through `EstablishedOuterSession::spawn_exchange` and
/// never awaits `coordinator.wait()` inline.
async fn run_object_exchange(
    session_loop: &mut SessionControlLoop,
    member_failure: &MemberFailureSignal,
    connected: &ConnectedSession<'_>,
) -> Result<bool, AttemptExit> {
    let generation = connected.generation();
    let authority = connected.authority();
    let now_ms = session_loop.clock.now_ms();
    let Some(inventory) = session_loop.control.snapshot_inventory(now_ms) else {
        return Ok(false);
    };
    session_loop.control.note_exchange_sent(now_ms);
    let (mut ex_rx, exchange_abort) = connected.established().spawn_exchange(
        member_failure.clone(),
        authority.to_owned(),
        connected.sender().clone(),
        inventory,
    );
    let _exchange_task = SessionTaskGuard(exchange_abort);
    let ((result_gen, exchanged), mut should_exchange) = match session_loop
        .await_established_io(
            member_failure,
            connected.established(),
            Some((authority, connected.sender())),
            &mut ex_rx,
        )
        .await
    {
        Ok(pair) => pair,
        Err(DriveInterrupt::MemberFailed) => {
            return Err(AttemptExit::MemberFailed(OuterSessionFailure::terminal(
                OuterSessionStage::Poll,
                OuterSessionOperation::None,
                None,
                "nanohost epoch member failed",
            )));
        }
        Err(DriveInterrupt::ConnectionClosed(closed)) => {
            return Err(AttemptExit::Failure(
                closed.with_reconnect_after(Some(generation)),
            ));
        }
        Err(DriveInterrupt::ControlFailure(failure)) => {
            return Err(AttemptExit::Failure(
                failure.with_reconnect_after(Some(generation)),
            ));
        }
        Err(DriveInterrupt::TaskDropped) => {
            return Err(AttemptExit::Failure(OuterSessionFailure::reconnect(
                OuterSessionStage::Poll,
                OuterSessionOperation::None,
                None,
                "outer-session exchange task closed without result",
                Some(generation),
            )));
        }
    };
    match exchanged {
        Ok(session::ExchangeAnswer::Desired(desired, canonical_bytes)) => {
            should_exchange |= session_loop
                .sync_gateway_health(Some(authority), Some(connected.sender()))
                .map_err(|failure| {
                    AttemptExit::Failure(failure.with_reconnect_after(Some(generation)))
                })?;
            let actions = session_loop.control.step(
                ControlEvent::ExchangeCompleted {
                    generation: result_gen,
                    event: Box::new(ControlEvent::DesiredReceived {
                        desired: *desired,
                        canonical_bytes,
                        core_remaining_ms: BTreeMap::new(),
                    }),
                },
                session_loop.clock.now(),
            );
            should_exchange |= session_loop
                .apply_control_actions(actions, Some(authority), Some(connected.sender()))
                .map_err(|failure| {
                    AttemptExit::Failure(failure.with_reconnect_after(Some(generation)))
                })?;
            should_exchange |= session_loop
                .sync_gateway_health(Some(authority), Some(connected.sender()))
                .map_err(|failure| {
                    AttemptExit::Failure(failure.with_reconnect_after(Some(generation)))
                })?;
            Ok(should_exchange)
        }
        // Requests of Workers stay open on this connection, and the next exchange follows as usual.
        Ok(session::ExchangeAnswer::NotStored) => {
            session_loop.step_and_dispatch_cleanup(ControlEvent::ExchangeCompleted {
                generation: result_gen,
                event: Box::new(ControlEvent::ExchangeFailed),
            });
            Ok(false)
        }
        Err(failure) => {
            let failure = failure.with_reconnect_after(Some(generation));
            session_loop.step_and_dispatch_cleanup(ControlEvent::ExchangeCompleted {
                generation: result_gen,
                event: Box::new(ControlEvent::ExchangeFailed),
            });
            Err(AttemptExit::Failure(failure))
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
    receipt_store: ReceiptStore,
    mut fence_started: Option<SystemTime>,
    initial_startup_deadline: tokio::time::Instant,
) -> Result<(), NanoHostRunFailure> {
    #[cfg(test)]
    exec_core::test_points::record_driver_task_id();
    let capacity_paths = coordinator.storage_capacity_paths();
    let probe_paths = capacity_paths.clone();
    let machine_capacity =
        AttemptRuntime::spawn_epoch_blocking("probe-machine-capacity", move || {
            epoch_runtime::probe_machine_sandbox_capacity(&probe_paths)
        })
        .await
        .unwrap_or_else(|_| epoch_runtime::probe_machine_sandbox_capacity(&capacity_paths));
    coordinator.set_slot_capacity(machine_capacity.default_slots, machine_capacity.max_slots);
    let resource_pressure = epoch_runtime::HostResourcePressureSignals::new();
    let _resource_monitor_task = epoch_runtime::spawn_host_resource_monitor(
        coordinator.epoch_cancel_token(),
        capacity_paths,
        resource_pressure.clone(),
    );
    let physical_epoch = coordinator.physical_epoch().to_string();
    let receipt_store_id = receipt_store.instance_id().to_owned();
    let route_projection = coordinator.outer_route_projection();
    let member_failure = coordinator.member_failure_signal();
    let run_guard = RunSessionsGuard::new(member_failure.epoch_cancel_token());
    let inspection_state = coordinator.inspection_state();
    let worker_env = RootWorkerPorts::from_coordinator(&coordinator);
    #[cfg(test)]
    let reconnect_gate = receipt_store.reconnect_gate.clone();
    // H-P6 / R10 (B11): in-memory receipt index + single dedicated writer thread; refuse start
    // if the initial receipt directory index scan fails.
    let shared_receipts = match SharedReceiptStore::try_new(receipt_store) {
        Ok(store) => store,
        Err(_) => {
            coordinator.invalidate_startup();
            return Err(OuterSessionFailure::terminal(
                OuterSessionStage::Readiness,
                OuterSessionOperation::None,
                None,
                "receipt store index scan unavailable",
            )
            .into());
        }
    };
    let (owner_bridge, owner_rx) = workers::OwnerControlBridge::channel();
    let vault = epoch_runtime::StandingResourceVault::new();
    // U10 Ruling 7 / H10: root attaches the Epoch fence and selects ONLY the narrow bound ports
    // for Sandbox workers — no `&EpochCoordinator` reference crosses into `workers`.
    vault.attach_epoch_fence(&coordinator);
    let sandbox_deps = workers::SandboxWorkerDeps {
        physical_epoch: worker_env.physical_epoch.clone(),
        client: worker_env.client.clone(),
        persistent_volumes: worker_env.persistent_volumes.clone(),
        docker_socket: worker_env.docker_socket.clone(),
        run_root: worker_env.run_root.clone(),
        mount_namespace: coordinator.mount_namespace(),
        docker_ingress: coordinator.docker_ingress_handle(),
        source_projection: coordinator.source_projection(),
        route_projection: route_projection.clone(),
        receipts: shared_receipts.clone(),
        owner: owner_bridge.clone(),
        vault,
        startup_context: worker_env.startup_context.clone(),
        #[cfg(test)]
        fixture_stop_cgroup_root: coordinator.fixture_stop_cgroup_root(),
        #[cfg(test)]
        fixture_storage_layout: coordinator.fixture_storage_layout(),
        #[cfg(test)]
        fixture_storage_failure: coordinator.fixture_storage_failure(),
        #[cfg(test)]
        has_s0_docker: coordinator.has_s0_docker(),
    };
    let clock = Arc::new(SystemClock::new());
    let mut session_loop = SessionControlLoop::new(
        machine_capacity.default_slots,
        machine_capacity.max_slots,
        owner_bridge,
        owner_rx,
        sandbox_deps,
        worker_env,
        shared_receipts.clone(),
        Arc::clone(&clock),
        coordinator.gateway_health_signals(),
        resource_pressure,
    );
    let selection_context = session_inputs.selection_context.clone();
    let mut reconnect_after = None;
    let mut refusals_in_a_row = 0_u32;
    let mut initial_startup_deadline = Some(initial_startup_deadline);
    let mut restart_backoff_reset_done = false;
    let mut quiescent_token = QuiescentSessionToken::initial();
    let run_result: Result<(), NanoHostRunFailure> = async {
    loop {
        let mut pending_local = PendingSessionLocalWork::begin(quiescent_token);
        let terminal_connect = |reason| {
            OuterSessionFailure::terminal(
                OuterSessionStage::Connect,
                OuterSessionOperation::None,
                None,
                reason,
            )
            .with_reconnect_after(reconnect_after)
        };
        // R10 / B7 / R2-4 C4: read-only credential selection runs off the resident driver thread.
        let mut cred_rx = session::VerifiedSessionTransport::spawn_select_and_present_credential(
            session_inputs.slot_paths.clone(),
            selection_context.clone(),
        );
        let presentation = match session_loop
            .await_unconnected_io(&member_failure, &mut cred_rx)
            .await
        {
            Ok((pres, _)) => pres,
            Err(DriveInterrupt::MemberFailed) => {
                #[cfg(test)]
                crate::exec_core::test_points::record_member_failure_coordinator_wait_entry();
                let fault = coordinator.wait().await;
                session_loop.close_epoch_off_loop("nanohost epoch member failed");
                pending_local.drain_for_terminal(&mut session_loop).await;
                return Err(attach_member_failure(
                    terminal_connect("nanohost epoch member failed"),
                    fault,
                )
                .into());
            }
            Err(DriveInterrupt::ConnectionClosed(failure))
            | Err(DriveInterrupt::ControlFailure(failure)) => {
                if initial_startup_deadline.is_some() {
                    coordinator.invalidate_startup();
                } else {
                    coordinator.invalidate_terminal_session();
                }
                pending_local.drain_for_terminal(&mut session_loop).await;
                return Err(failure.with_reconnect_after(reconnect_after).into());
            }
            Err(DriveInterrupt::TaskDropped) => {
                if initial_startup_deadline.is_some() {
                    coordinator.invalidate_startup();
                } else {
                    coordinator.invalidate_terminal_session();
                }
                pending_local.drain_for_terminal(&mut session_loop).await;
                return Err(terminal_connect("credential selection task dropped").into());
            }
        };
        // The first start has one limit for all its steps. Later, a healthy Epoch waits through an outage,
        // and each step has to end while Core still waits for this Host, also over a network that is silent.
        let step_deadline = move |startup: Option<tokio::time::Instant>| {
            startup.unwrap_or_else(|| SystemClock::tokio_now() + session::CORE_ANSWER_LIMIT)
        };
        let io = loop {
            let connect_deadline = step_deadline(initial_startup_deadline);
            if initial_startup_deadline.is_some() && SystemClock::tokio_now() >= connect_deadline
            {
                coordinator.invalidate_startup();
                pending_local.drain_for_terminal(&mut session_loop).await;
                return Err(terminal_connect("outer-session startup hard bound exceeded").into());
            }
            let connect_url = session_inputs.rendezvous_url.clone();
            let connect_transport = session_inputs.transport.clone();
            let (conn_tx, mut conn_rx) = tokio::sync::oneshot::channel();
            let _connect_task = SessionTaskGuard::from_handle(
                crate::exec_core::AttemptRuntime::spawn_epoch_standing_task("session.connect", async move {
                    #[cfg(test)]
                    exec_core::test_points::record_connect_task_id();
                    let res = connect_transport.connect(
                        &connect_url,
                        connect_deadline,
                    )
                    .await;
                    let _ = conn_tx.send(res);
                }),
            );
            let (connected, _) = match session_loop
                .await_unconnected_io(&member_failure, &mut conn_rx)
                .await
            {
                Ok(pair) => pair,
                Err(DriveInterrupt::MemberFailed) => {
                    #[cfg(test)]
                    crate::exec_core::test_points::record_member_failure_coordinator_wait_entry();
                    let fault = coordinator.wait().await;
                    session_loop.close_epoch_off_loop("nanohost epoch member failed");
                    pending_local.drain_for_terminal(&mut session_loop).await;
                    return Err(attach_member_failure(
                        terminal_connect("nanohost epoch member failed"),
                        fault,
                    )
                    .into());
                }
                Err(DriveInterrupt::ConnectionClosed(failure))
                | Err(DriveInterrupt::ControlFailure(failure)) => {
                    if initial_startup_deadline.is_some() {
                        coordinator.invalidate_startup();
                    } else {
                        coordinator.invalidate_terminal_session();
                    }
                    pending_local.drain_for_terminal(&mut session_loop).await;
                    return Err(failure.with_reconnect_after(reconnect_after).into());
                }
                Err(DriveInterrupt::TaskDropped) => {
                    if initial_startup_deadline.is_some() {
                        coordinator.invalidate_startup();
                    } else {
                        coordinator.invalidate_terminal_session();
                    }
                    pending_local.drain_for_terminal(&mut session_loop).await;
                    return Err(terminal_connect("outer-session connect task dropped").into());
                }
            };
            match connected {
                Ok(io) => break io,
                Err("nanohost NanoCore rendezvous timed out")
                    if initial_startup_deadline.is_some() =>
                {
                    coordinator.invalidate_startup();
                    pending_local.drain_for_terminal(&mut session_loop).await;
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
                        SystemClock::tokio_now() + OUTER_SESSION_RECONNECT_DELAY;
                    let retry_deadline = if initial_startup_deadline.is_some() {
                        retry_deadline.min(connect_deadline)
                    } else {
                        retry_deadline
                    };
                    let retry_bound =
                        exec_core::ExecDeadline::from_std_deadline(retry_deadline.into_std());
                    let (backoff_tx, mut backoff_rx) = tokio::sync::oneshot::channel();
                    let _backoff_task = SessionTaskGuard::from_handle(
                        crate::exec_core::AttemptRuntime::spawn_epoch_standing_task("session.retry_backoff", async move {
                            let _ = retry_bound.wait_until_aborted().await;
                            let _ = backoff_tx.send(());
                        }),
                    );
                    match session_loop
                        .await_unconnected_io(&member_failure, &mut backoff_rx)
                        .await
                    {
                        Ok(_) => {}
                        Err(DriveInterrupt::MemberFailed) => {
                            #[cfg(test)]
                    crate::exec_core::test_points::record_member_failure_coordinator_wait_entry();
                    let fault = coordinator.wait().await;
                            session_loop.close_epoch_off_loop("nanohost epoch member failed");
                            pending_local.drain_for_terminal(&mut session_loop).await;
                            return Err(attach_member_failure(
                                terminal_connect("nanohost epoch member failed"),
                                fault,
                            )
                            .into());
                        }
                        Err(DriveInterrupt::ConnectionClosed(failure))
                        | Err(DriveInterrupt::ControlFailure(failure)) => {
                            if initial_startup_deadline.is_some() {
                                coordinator.invalidate_startup();
                            } else {
                                coordinator.invalidate_terminal_session();
                            }
                            pending_local.drain_for_terminal(&mut session_loop).await;
                            return Err(failure.with_reconnect_after(reconnect_after).into());
                        }
                        Err(DriveInterrupt::TaskDropped) => {
                            if initial_startup_deadline.is_some() {
                                coordinator.invalidate_startup();
                            } else {
                                coordinator.invalidate_terminal_session();
                            }
                            pending_local.drain_for_terminal(&mut session_loop).await;
                            return Err(terminal_connect("retry backoff task dropped").into());
                        }
                    }
                }
                Err(reason) => {
                    coordinator.invalidate_startup();
                    pending_local.drain_for_terminal(&mut session_loop).await;
                    return Err(terminal_connect(reason).into());
                }
            }
        };
        let readiness_fence = fence_started;
        let session_result: Result<u64, OuterSessionFailure> = session::scope_member_failure(
            member_failure.clone(),
            Box::pin(async {
                #[cfg(test)]
                if reconnect_after.is_some()
                    && let Some(gate) = &reconnect_gate
                {
                    gate.successor();
                }
                // H-P6 / H10 / R2-4 C4: read-only readiness census runs off-loop with stage-boundary
                // cancellation and is NOT joined across reconnect.
                let readiness_input = coordinator
                    .prepare_readiness_check_with_control(&session_loop.control, &session_loop.sandbox_deps.vault);
                let readiness_had_census = matches!(readiness_input, Ok(Some(_)));
                let readiness_result: Result<(), &'static str> = match readiness_input {
                    Err(reason) => Err(reason),
                    Ok(None) => Ok(()),
                    Ok(Some(input)) => {
                        let receipts_for_check = shared_receipts.clone();
                        let cancel_census = Arc::new(std::sync::atomic::AtomicBool::new(false));
                        let cancel_census_task = Arc::clone(&cancel_census);
                        let (rc_tx, mut rc_rx) = tokio::sync::oneshot::channel();
                        let _readiness_task = CancellableSessionTaskGuard::new(
                            crate::exec_core::AttemptRuntime::spawn_epoch_standing_task(
                                "session.readiness_census",
                                async move {
                                    let res = EpochCoordinator::execute_readiness_check_cancellable(
                                        input,
                                        receipts_for_check,
                                        cancel_census_task,
                                    )
                                    .await;
                                    let _ = rc_tx.send(res);
                                },
                            ),
                            cancel_census,
                        );
                        let checked = match session_loop
                            .await_unconnected_io(&member_failure, &mut rc_rx)
                            .await
                        {
                            Ok((res, _)) => res,
                            Err(DriveInterrupt::MemberFailed) => {
                                #[cfg(test)]
                    crate::exec_core::test_points::record_member_failure_coordinator_wait_entry();
                    let fault = coordinator.wait().await;
                                session_loop.close_epoch_off_loop("nanohost epoch member failed");
                                return Err(attach_member_failure(readiness_member_failure(), fault));
                            }
                            Err(DriveInterrupt::ConnectionClosed(failure))
                            | Err(DriveInterrupt::ControlFailure(failure)) => {
                                return Err(failure.with_reconnect_after(reconnect_after));
                            }
                            Err(DriveInterrupt::TaskDropped) => {
                                return Err(OuterSessionFailure::reconnect(
                                    OuterSessionStage::Readiness,
                                    OuterSessionOperation::None,
                                    None,
                                    "readiness census task dropped",
                                    reconnect_after,
                                ));
                            }
                        };
                        match checked {
                            Ok(output) => match coordinator.prepare_readiness_inventory_commit(output) {
                                Ok((inspection, inventory)) => {
                                    inspection.record_readiness_inventory(inventory)
                                }
                                Err(reason) => Err(reason),
                            },
                            Err((reason, untracked)) => {
                                // D11 T25: surface untracked labeled physical containers via HostControl.
                                for (name, native_id) in untracked {
                                    session_loop.step_and_dispatch_cleanup(
                                        ControlEvent::CensusUntracked {
                                            object_id: name,
                                            kind: HostObjectKind::Sandbox,
                                            detail: serde_json::json!({ "nativeId": native_id }),
                                        },
                                    );
                                }
                                Err(reason)
                            }
                        }
                    }
                };
                if let Err(reason) = readiness_result {
                    session_loop.step_and_dispatch_cleanup(
                        ControlEvent::ReadinessUpdated { ready: false },
                    );
                    // Do not advertise placement for an unreadable or unassigned footprint.
                    // On a live Epoch the existing reconnect wait preserves its original claims.
                    return Err(if initial_startup_deadline.is_some() {
                        OuterSessionFailure::terminal(
                            OuterSessionStage::Readiness,
                            OuterSessionOperation::None,
                            None,
                            reason,
                        )
                        .with_reconnect_after(reconnect_after)
                    } else {
                        OuterSessionFailure::reconnect(
                            OuterSessionStage::Readiness,
                            OuterSessionOperation::None,
                            None,
                            reason,
                            reconnect_after,
                        )
                    });
                }
                session_loop.step_and_dispatch_cleanup(
                    ControlEvent::ReadinessUpdated { ready: true },
                );

                // U8 / R2-4 CR2 Rules 1–3: `SessionAttempt` is created on the stack BEFORE
                // spawning handshake or H2 driver; its Drop synchronously trips `SessionLiveness`
                // and aborts pre-admission handles before any cleanup await runs.
                let hs_url = session_inputs.rendezvous_url.clone();
                let hs_sel = selection_context.clone();
                let hs_pres = presentation.clone();
                let hs_epoch = physical_epoch.clone();
                let hs_store_id = receipt_store_id.clone();
                let hs_insp = inspection_state.clone();
                let hs_mf = member_failure.clone();
                let attempt_outcome: Result<u64, AttemptExit> = 'attempt: {
                    let mut attempt = session::EstablishedOuterSession::begin_attempt(
                        &member_failure,
                        &shared_receipts,
                        reconnect_after,
                        pending_local.readiness_sink(),
                    );
                    let outer_handle = attempt.outer_handle();
                    run_guard.set_active(Arc::new(move || outer_handle.end_and_abort_all()));
                    let answer_deadline = step_deadline(initial_startup_deadline);
                    let mut hs_rx = attempt.spawn_handshake(hs_mf, move |attempt_ctx| {
                        Box::pin(async move {
                            session::EstablishedOuterSession::establish(
                                io,
                                &hs_url,
                                &hs_sel,
                                &hs_pres,
                                reconnect_after,
                                (
                                    attempt_ctx,
                                    hs_epoch.as_str(),
                                    hs_store_id.as_str(),
                                    answer_deadline,
                                    hs_insp,
                                    move || {
                                        let Some(started) = readiness_fence else {
                                            return Ok(None);
                                        };
                                        SystemClock::wall_now()
                                            .duration_since(started)
                                            .ok()
                                            .filter(|elapsed| {
                                                EpochCoordinator::fence_to_ready_within_limit(
                                                    *elapsed, true,
                                                )
                                            })
                                            .and_then(|elapsed| {
                                                EpochCoordinator::REBUILD_HARD_LIMIT
                                                    .checked_sub(elapsed)
                                            })
                                            .and_then(|remaining| {
                                                SystemClock::tokio_now().checked_add(remaining)
                                            })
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
                            )
                            .await
                        })
                    });
                    #[cfg(test)]
                    crate::exec_core::test_points::hit_handshake_before_recv_async().await;
                    let established = match session_loop
                        .await_unconnected_io(&member_failure, &mut hs_rx)
                        .await
                    {
                        Ok((Ok(established), _)) => established,
                        Ok((Err(err), _)) => break 'attempt Err(AttemptExit::Failure(err)),
                        Err(DriveInterrupt::MemberFailed) => {
                            break 'attempt Err(AttemptExit::MemberFailed(
                                readiness_member_failure().with_reconnect_after(reconnect_after),
                            ));
                        }
                        Err(DriveInterrupt::ConnectionClosed(failure))
                        | Err(DriveInterrupt::ControlFailure(failure)) => {
                            break 'attempt Err(AttemptExit::Failure(
                                failure.with_reconnect_after(reconnect_after),
                            ));
                        }
                        Err(DriveInterrupt::TaskDropped) => {
                            break 'attempt Err(AttemptExit::Failure(
                                OuterSessionFailure::reconnect(
                                    OuterSessionStage::Readiness,
                                    OuterSessionOperation::None,
                                    None,
                                    "handshake task dropped",
                                    reconnect_after,
                                ),
                            ));
                        }
                    };
                    #[cfg(test)]
                    crate::exec_core::test_points::hit_handshake_after_recv_async().await;
                    if readiness_had_census {
                        coordinator.set_max_slots(established.effective_slot_count);
                        session_loop.set_max_sandbox_slots(established.effective_slot_count);
                    }
                    let generation = established.generation;
                    let authority = session_inputs.rendezvous_url.as_str();

                    // R2-4 CR2 Rules 3 & 5: await the faithful `record_readiness_async` result
                    // registered atomically upon `204 No Content` + empty body EOF.
                    if let Err(exit) = pending_local
                        .run_readiness_write(&mut session_loop, &member_failure, &established)
                        .await
                    {
                        break 'attempt Err(exit);
                    }

                    // R2-4 CR2 Rules 2, 3, 6: commit-readiness runs via the Rule 2 guarded helper
                    // under `EpochEnableState`, tracked in `pending_local`.
                    if let Err(exit) = pending_local
                        .run_readiness_commit(
                            &mut session_loop,
                            &mut coordinator,
                            &member_failure,
                            &established,
                            &mut fence_started,
                            &mut initial_startup_deadline,
                            session_inputs.rebuild_marker.clone(),
                        )
                        .await
                    {
                        break 'attempt Err(exit);
                    }

                    // R2-4 CR2 Rule 7: single admission gate — runs pre-connect drain/tick with
                    // `(None, None)`, executes atomic `try_publish` on `SessionLiveness`, emits
                    // `SessionConnected`, and mints `ConnectedSession`.
                    let (connected, mut exchange_due) = match session_loop.admit_connected_session(
                        &established,
                        &member_failure,
                        authority,
                        physical_epoch.clone(),
                        receipt_store_id.clone(),
                    ) {
                        Ok(pair) => pair,
                        Err(err) => {
                            if member_failure.is_failed() {
                                break 'attempt Err(AttemptExit::MemberFailed(err));
                            }
                            break 'attempt Err(AttemptExit::Failure(err));
                        }
                    };
                    let mut last_exchange_at = SystemClock::tokio_now();
                    if exchange_due {
                        exchange_due = match run_object_exchange(
                            &mut session_loop,
                            &member_failure,
                            &connected,
                        )
                        .await
                        {
                            Ok(due) => due,
                            Err(exit) => break 'attempt Err(exit),
                        };
                        last_exchange_at = SystemClock::tokio_now();
                    }
                    // Bind resident Harness and capability route projection directly on the session
                    // loop under the current connection generation after initial reconcile (R2 / U8 / R2-4 P3).
                    if session_loop.control.active_generation() == Some(generation) {
                        let _ = connected.bind_route(&route_projection);
                    }
                    let backoff_reset_completed =
                        Arc::new(std::sync::atomic::AtomicBool::new(false));
                    #[cfg(not(test))]
                    let _healthy_backoff_reset = if !restart_backoff_reset_done
                        && initial_startup_deadline.is_none()
                    {
                        Some(spawn_healthy_restart_reset_task(
                            HEALTHY_RESTART_BACKOFF_RESET_DELAY,
                            Arc::clone(&backoff_reset_completed),
                            reset_systemd_restart_backoff_current_process,
                        ))
                    } else {
                        None
                    };
                    #[cfg(test)]
                    let _healthy_backoff_reset = if !restart_backoff_reset_done
                        && initial_startup_deadline.is_none()
                        && let Some((delay, hook)) =
                            session_inputs.healthy_backoff_reset_hook.as_ref()
                    {
                        let hook = Arc::clone(hook);
                        Some(spawn_healthy_restart_reset_task(
                            *delay,
                            Arc::clone(&backoff_reset_completed),
                            move || async move { hook() },
                        ))
                    } else {
                        None
                    };
                    loop {
                        match drain_object_events_bounded(
                            &mut session_loop,
                            Some(connected.authority()),
                            Some(connected.sender()),
                            LIVE_OBJECT_EVENT_DRAIN_QUANTUM,
                        ) {
                            Ok(outcome) => exchange_due |= outcome.should_exchange,
                            Err(failure) => {
                                break 'attempt Err(AttemptExit::Failure(
                                    failure.with_reconnect_after(Some(generation)),
                                ));
                            }
                        };
                        if exchange_due
                            || session_loop.control.is_dirty()
                            || last_exchange_at.elapsed() >= OBJECT_EXCHANGE_IDLE_INTERVAL
                        {
                            exchange_due = match run_object_exchange(
                                &mut session_loop,
                                &member_failure,
                                &connected,
                            )
                            .await
                            {
                                Ok(due) => due,
                                Err(exit) => break 'attempt Err(exit),
                            };
                            last_exchange_at = SystemClock::tokio_now();
                            if exchange_due || session_loop.control.is_dirty() {
                                exchange_due = match run_object_exchange(
                                    &mut session_loop,
                                    &member_failure,
                                    &connected,
                                )
                                .await
                                {
                                    Ok(due) => due,
                                    Err(exit) => break 'attempt Err(exit),
                                };
                                last_exchange_at = SystemClock::tokio_now();
                            }
                        }
                        if !restart_backoff_reset_done
                            && backoff_reset_completed.load(std::sync::atomic::Ordering::Acquire)
                        {
                            restart_backoff_reset_done = true;
                        }
                        tokio::select! {
                            biased;
                            () = member_failure.cancelled() => {
                                break 'attempt Err(AttemptExit::MemberFailed(
                                    OuterSessionFailure::terminal(
                                        OuterSessionStage::Poll,
                                        OuterSessionOperation::None,
                                        None,
                                        "nanohost epoch member failed",
                                    ),
                                ));
                            }
                            closed = connected.established().wait_closed() => {
                                break 'attempt Err(AttemptExit::Failure(closed));
                            }
                            event = session_loop.wait_object_event(
                                Some(connected.authority()),
                                Some(connected.sender()),
                            ) => {
                                match event {
                                    Ok(dirty) => exchange_due |= dirty,
                                    Err(failure) => {
                                        break 'attempt Err(AttemptExit::Failure(
                                            failure.with_reconnect_after(Some(generation)),
                                        ));
                                    }
                                }
                            }
                        }
                    }
                };
                // `attempt` has now dropped synchronously (latch tripped + pre-admission handles
                // aborted); cleanup awaits run strictly after attempt drop (R2-4 CR2 Rule 3).
                run_guard.clear_active();
                match attempt_outcome {
                    Ok(generation) => Ok(generation),
                    Err(AttemptExit::MemberFailed(base)) => {
                        #[cfg(test)]
                        crate::exec_core::test_points::record_member_failure_coordinator_wait_entry();
                        let fault = coordinator.wait().await;
                        session_loop.close_epoch_off_loop("nanohost epoch member failed");
                        Err(attach_member_failure(base, fault))
                    }
                    Err(AttemptExit::Failure(err)) => Err(err),
                }
            }),
        )
        .await;
        match session_result {
            Ok(generation) => {
                // Delegates to KernelEvent::SessionDisconnected inside HostControl::step.
                session_loop.step_and_dispatch_cleanup(ControlEvent::SessionDisconnected);
                reconnect_after = Some(generation);
                quiescent_token = match pending_local
                    .drain_and_mint_token(
                        &mut session_loop,
                        &mut coordinator,
                        &member_failure,
                        &mut fence_started,
                        &mut initial_startup_deadline,
                    )
                    .await
                {
                    Ok(token) => token,
                    Err(failure) => {
                        session_loop.close_epoch_off_loop("outer_session_terminal");
                        if initial_startup_deadline.is_some() {
                            coordinator.invalidate_startup();
                        } else {
                            coordinator.invalidate_terminal_session();
                        }
                        return Err(failure.into());
                    }
                };
            }
            Err(failure) => match failure.disposition() {
                OuterSessionDisposition::Reconnect => {
                    // R2-4 P2: emit SessionDisconnected and reconnect decision IMMEDIATELY before
                    // draining local writers, keeping ticks (T24), exits, and publications live.
                    session_loop.step_and_dispatch_cleanup(ControlEvent::SessionDisconnected);
                    let _ = drain_object_events(&mut session_loop, None, None);
                    failure.emit_reconnect_diagnostic_off_loop();
                    reconnect_after = failure.reconnect_after();
                    note_outer_session_reconnect_delay();
                    refusals_in_a_row = if failure.is_admission_refusal() {
                        refusals_in_a_row.saturating_add(1)
                    } else {
                        0
                    };
                    let reconnect_deadline =
                        SystemClock::tokio_now() + reconnect_delay(refusals_in_a_row);
                    quiescent_token = match pending_local
                        .drain_and_mint_token(
                            &mut session_loop,
                            &mut coordinator,
                            &member_failure,
                            &mut fence_started,
                            &mut initial_startup_deadline,
                        )
                        .await
                    {
                        Ok(token) => token,
                        Err(terminal) => {
                            session_loop.close_epoch_off_loop("outer_session_terminal");
                            if initial_startup_deadline.is_some() {
                                coordinator.invalidate_startup();
                            } else {
                                coordinator.invalidate_terminal_session();
                            }
                            return Err(terminal.into());
                        }
                    };
                    // H-P6 / SC3: bound remaining reconnect backoff via ExecDeadline while resident
                    // driver continues servicing ticks, exits, and owner messages.
                    if SystemClock::tokio_now() < reconnect_deadline {
                        let reconnect_bound = exec_core::ExecDeadline::from_std_deadline(
                            reconnect_deadline.into_std(),
                        );
                        let (rb_tx, mut rb_rx) = tokio::sync::oneshot::channel();
                        let _rb_task = SessionTaskGuard::from_handle(
                            crate::exec_core::AttemptRuntime::spawn_epoch_standing_task(
                                "session.reconnect_backoff",
                                async move {
                                    let _ = reconnect_bound.wait_until_aborted().await;
                                    let _ = rb_tx.send(());
                                },
                            ),
                        );
                        match session_loop
                            .await_unconnected_io(&member_failure, &mut rb_rx)
                            .await
                        {
                            Ok(_) => {}
                            Err(DriveInterrupt::MemberFailed) => {
                                session_loop.close_epoch_off_loop("nanohost epoch member failed");
                                return Err(OuterSessionFailure::terminal(
                                    OuterSessionStage::Connect,
                                    OuterSessionOperation::None,
                                    None,
                                    "nanohost epoch member failed",
                                )
                                .with_reconnect_after(reconnect_after)
                                .into());
                            }
                            Err(DriveInterrupt::ConnectionClosed(failure))
                            | Err(DriveInterrupt::ControlFailure(failure)) => {
                                if initial_startup_deadline.is_some() {
                                    coordinator.invalidate_startup();
                                } else {
                                    coordinator.invalidate_terminal_session();
                                }
                                return Err(failure.with_reconnect_after(reconnect_after).into());
                            }
                            Err(DriveInterrupt::TaskDropped) => {
                                if initial_startup_deadline.is_some() {
                                    coordinator.invalidate_startup();
                                } else {
                                    coordinator.invalidate_terminal_session();
                                }
                                return Err(OuterSessionFailure::terminal(
                                    OuterSessionStage::Connect,
                                    OuterSessionOperation::None,
                                    None,
                                    "reconnect backoff task dropped",
                                )
                                .with_reconnect_after(reconnect_after)
                                .into());
                            }
                        }
                    }
                }
                OuterSessionDisposition::Terminal => {
                    session_loop.close_epoch_off_loop("outer_session_terminal");
                    pending_local.drain_for_terminal(&mut session_loop).await;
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
    .await;
    let run_result = match run_result {
        Ok(()) => Ok(()),
        Err(NanoHostRunFailure::OuterSession(failure)) => {
            let failure = if failure.member_failure().is_none()
                && (member_failure.is_failed()
                    || failure.reason() == "nanohost epoch member failed")
            {
                let fault = coordinator.wait_for_observed_fault().await;
                attach_member_failure(failure, fault)
            } else {
                failure
            };
            Err(NanoHostRunFailure::OuterSession(failure))
        }
        Err(other) => Err(other),
    };
    if run_result.is_err() {
        session_loop
            .shutdown_and_drain("nanohost session ended")
            .await;
    }
    run_result
}

/// Maps one closed local image administration failure to bounded stderr text.
fn image_store_cli_error_message(error: image_store_cli::ImageStoreCliError) -> &'static str {
    match error {
        image_store_cli::ImageStoreCliError::Store(durable_store::StoreError::Busy) => {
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
        match observe::InspectionServer::cli() {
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
    if let Err(message) = workers::TransferCollectWorkerDeps::verify_host_git() {
        eprintln!("{message}");
        std::process::exit(1);
    }
    rustls::crypto::ring::default_provider()
        .install_default()
        .expect("nanohost TLS provider installation failed");
    let telemetry = observe::Observation::initialize();
    let runtime =
        tokio::runtime::Runtime::new().expect("nanohost Tokio runtime construction failed");
    let result = runtime.block_on(run());
    observe::shutdown(telemetry);
    if let Err(message) = result {
        eprintln!("{message}");
        std::process::exit(message.process_exit_status());
    }
}

fn note_outer_session_reconnect_delay() {
    #[cfg(test)]
    {
        exec_core::test_points::record_outer_session_reconnect_decision();
        tests::note_outer_session_reconnect_delay();
    }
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
mod tests {
    #![allow(clippy::disallowed_methods, clippy::disallowed_types)]
    use std::collections::BTreeMap;
    use std::sync::Mutex;
    use std::time::Duration;

    thread_local! {
        static OUTER_SESSION_RECONNECT_DELAYS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    }
    /// Stands for an exchange whose answer is lost, so the Host connects again.
    const LOST_ANSWER: u16 = 0;
    static READINESS_COMMIT_HOOK: Mutex<Option<Box<dyn FnOnce() + Send>>> = Mutex::new(None);

    pub(super) fn note_outer_session_reconnect_delay() {
        OUTER_SESSION_RECONNECT_DELAYS.with(|c| c.set(c.get().saturating_add(1)));
    }

    fn outer_session_reconnect_delays() -> u64 {
        OUTER_SESSION_RECONNECT_DELAYS.with(|c| c.get())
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

    pub(super) fn install_readiness_commit_hook(hook: impl FnOnce() + Send + 'static) {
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
    use crate::epoch_runtime::{RuntimeBackend, configured_backend};
    use crate::session::{OuterSessionFailure, OuterSessionOperation, OuterSessionStage};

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
            std::future::ready(crate::epoch_runtime::EpochFault::DeleteOutcomeUncertain),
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
        use crate::contract::RuntimeEffectKind;
        use crate::epoch_runtime::EpochFault;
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
            .expect("completed Stop staged in result slot");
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
        use crate::contract::RuntimeEffectKind;
        use crate::epoch_runtime::REFERENCE_IMPORT_CLEANUP_PROVED_FAILURE;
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
        use crate::exec_core::{
            CredentialSlot, SlotPairPaths, SlotWriteMaterial, write_credential_slot,
        };
        use crate::session::{TlsTrustMaterial, prepare_verified_session_transport};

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
            healthy_backoff_reset_hook: None,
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
        let request_id = crate::exec_core::ReceiptStore::create_request_id(command).unwrap();
        command["requestId"] = serde_json::json!(request_id);
        request_id
    }

    // R2/R6: require the Host to report the same attempt after the next
    // accepted snapshot. A lost ACK cannot turn uncertainty into failure.
    async fn create_peer(
        mut input: serde_json::Value,
        epoch: &str,
    ) -> (
        crate::boundary_tests::test_support::session_fixture::CorePeer,
        tokio::sync::oneshot::Receiver<serde_json::Value>,
    ) {
        use crate::boundary_tests::test_support::session_fixture::{
            CorePeer, exchange, sandbox_object, status,
        };
        let q = stamp_fixture_create(&mut input);
        let object = sandbox_object(input, epoch);
        let (tx, rx) = tokio::sync::oneshot::channel();
        let mut notify = Some(tx);
        let mut previous = None;
        let peer = CorePeer::start(move |seen, _| {
            if let Some(entry) = status(seen, object["id"].as_str().unwrap())
                && matches!(entry["phase"].as_str(), Some("failed" | "unknown"))
            {
                assert_eq!(entry["attempt"], 1);
                if entry["phase"] == "failed" {
                    assert_eq!(entry["detail"]["createRequestId"], q);
                    assert_eq!(entry["detail"]["failureCode"], "effect_failed");
                    assert!(
                        entry["detail"]["outcomeDigest"]
                            .as_str()
                            .unwrap()
                            .starts_with("sha256:")
                    );
                }
                if let Some(first) = previous.as_ref() {
                    assert_eq!(entry, first);
                    if let Some(tx) = notify.take() {
                        tx.send(entry.clone()).unwrap();
                    }
                }
                previous = Some(entry.clone());
            }
            exchange(seen, 1, std::slice::from_ref(&object))
        })
        .await;
        (peer, rx)
    }

    #[test]
    fn a_create_without_a_live_sandbox_keeps_the_session() {
        crate::epoch_runtime::tests::on_create_fixture_stack(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    use crate::epoch_runtime::{EpochCoordinator, EpochFault};
                    use crate::epoch_runtime::tests::create_gateway_fixture_for;

                    const INCARNATION: &str = "sbxi_00000000-0000-7000-8000-000000000001";
                    const SANDBOX: &str = INCARNATION;
                    const LOCATOR: &str = "nh-asjzlhxwhcrey2dr";
                    const EPOCH: &str = "hepoch_019af584-0000-7abc-8123-456789abcdef";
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
                let (client, gateway) =
                            create_gateway_fixture_for(case, LOCATOR, Some((INCARNATION, EPOCH))).await;
                        let (mut coordinator, worktree) =
                            EpochCoordinator::collection_fixture_for(&root, LOCATOR);
                        let docker_reads = coordinator.fixture_empty_stop_daemon(&root);
                        let layout = crate::durable_store::tests::stored_layout();
                        let storage = coordinator.inspect_storage("storage-one", 1);
                        coordinator.fixture_storage_layout = Some(layout.clone());
                        coordinator.fixture_gateway(client);
                        coordinator.fixture_image_probe("/usr/bin/true".into());
                        coordinator.fixture_invalidation_reports(&root);
                        let members = coordinator.fixture_invalidation_requester();
                        std::fs::write(worktree.join("retained"), b"retained Worker bytes").unwrap();
                let mut command = crate::boundary_tests::test_support::session_fixture::create_command();
                assert_eq!(command["sandboxId"], SANDBOX);
                assert_eq!(command["incarnationId"], INCARNATION);
                command["storage"] = serde_json::json!({
                    "storageRef": "storage-one", "scopeDigest": storage["scopeDigest"],
                    "attachmentGeneration": 1, "layoutDigest": layout.layout_digest(),
                    "targets": [{"target": "/workspace", "volumeRef": "storage-one-volume"}]
                });
                let (peer, continued_rx) = create_peer(command, EPOCH).await;
                let inputs = loopback_session_inputs(&root, &peer.url);
                        let host = super::run_sessions_fixture(
                            inputs,
                            coordinator,
                            None,
                            tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
                        );
                        tokio::pin!(host);
                        // An open Create holds its Sandbox and its volume. It never ends the Epoch.
                        let (phase, volume) = if clean {
                            ("failed", "available")
                        } else {
                            ("unknown", "attached")
                        };
                        tokio::select! {
                            biased;
                            result = &mut host => panic!("one Create ended the Host for {case}: {}", result.unwrap_err()),
                            continued = tokio::time::timeout(Duration::from_secs(5), continued_rx) => {
                                assert_eq!(continued.expect("continued inventory").unwrap()["phase"], phase, "{case}");
                            }
                        }
                        assert!(!root.join("fence-started").exists());
                        // This is the real retained store, not the create return value.
                        let store = crate::durable_store::tests::test_store(&root.join("volumes"));
                        let inspection = store.inspect("storage-one", 1);
                        assert_eq!(inspection["state"], volume, "{case}");
                        assert_eq!(inspection["attachment"].is_null(), clean, "{case}");
                        members.send(Some(EpochFault::MemberExited(None))).unwrap();
                        let outcome = tokio::time::timeout(Duration::from_secs(5), &mut host)
                            .await
                            .unwrap()
                            .unwrap_err();
                if !clean {
                    assert!(peer.seen().iter().all(|s| {
                        crate::boundary_tests::test_support::session_fixture::status(s, INCARNATION)
                            .is_none_or(|entry| entry["phase"] != "failed")
                    }), "{case}: uncertain Create cannot report definite failure");
                }
                drop(peer);
                        gateway.peer.abort();
                        if let Err(error) = gateway.peer.await {
                            assert!(error.is_cancelled(), "Gateway peer assertions: {error}");
                        }
                        let super::NanoHostRunFailure::OuterSession(failure) = outcome else {
                            panic!("outer failure expected")
                        };
                        assert_eq!(
                            failure.disposition(),
                            crate::session::OuterSessionDisposition::Terminal
                        );
                        assert!(
                            root.join("fence-started").exists(),
                            "a lost member must fence"
                        );
                        assert_eq!(
                            std::fs::read(worktree.join("retained")).unwrap(),
                            b"retained Worker bytes"
                        );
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

    /// R6: only proved cleanup permits failure settlement. Uncertainty
    /// retains an admitted, unsettled receipt and cannot start again.
    #[tokio::test]
    async fn seed_refusal_keeps_the_session_only_after_proved_cleanup() {
        for (clean, storage_error) in [
            (true, crate::durable_store::IMAGE_SEED_REJECTED),
            (true, "private Docker seed copy failed"),
            (true, "private Docker seed extraction failed"),
            (false, "persistent storage seed cleanup uncertain"),
        ] {
            let root = std::env::temp_dir().join(format!(
                "nanohost-seed-session-{}-{clean}",
                std::process::id()
            ));
            std::fs::create_dir_all(&root).unwrap();
            let (mut coordinator, _) =
                crate::epoch_runtime::EpochCoordinator::collection_fixture(&root);
            coordinator.fixture_storage_failure = Some(storage_error);
            coordinator.fixture_invalidation_reports(&root);
            let members = coordinator.fixture_invalidation_requester();
            let mut input = crate::boundary_tests::test_support::session_fixture::create_command();
            let q = stamp_fixture_create(&mut input);
            let (peer, continued_rx) = create_peer(input, coordinator.physical_epoch()).await;
            let inputs = loopback_session_inputs(&root, &peer.url);
            let host = super::run_sessions_fixture(
                inputs,
                coordinator,
                None,
                tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
            );
            tokio::pin!(host);
            if clean {
                let observed = tokio::select! {
                    result = &mut host => panic!("seed Create unexpectedly ended the Host: {}", result.unwrap_err()),
                    continued = tokio::time::timeout(Duration::from_secs(5), continued_rx) =>
                        continued.expect("continued inventory").unwrap(),
                };
                assert_eq!(observed["phase"], "failed");
                assert!(!root.join("fence-started").exists());
                members
                    .send(Some(crate::epoch_runtime::EpochFault::MemberExited(None)))
                    .unwrap();
                let outcome = tokio::time::timeout(Duration::from_secs(5), &mut host).await;
                drop(peer);
                let failure = outcome.unwrap().unwrap_err();
                let super::NanoHostRunFailure::OuterSession(failure) = failure else {
                    panic!("outer failure expected")
                };
                assert_eq!(
                    failure.disposition(),
                    crate::session::OuterSessionDisposition::Terminal
                );
                assert_eq!(failure.reason(), "nanohost epoch member failed");
                assert!(root.join("fence-started").exists());
            } else {
                // O2 / H-P4: unproved seed cleanup fences and terminates the physical Epoch,
                // retaining the unsettled receipt so recovery is required.
                let outcome = tokio::time::timeout(Duration::from_secs(5), &mut host).await;
                drop(peer);
                let failure = outcome.unwrap().unwrap_err();
                let super::NanoHostRunFailure::OuterSession(failure) = failure else {
                    panic!("outer failure expected")
                };
                assert_eq!(
                    failure.disposition(),
                    crate::session::OuterSessionDisposition::Terminal
                );
                assert_eq!(failure.reason(), "nanohost epoch member failed");
                assert!(root.join("fence-started").exists());
                let receipt = root.join("nanohost-receipts").join(format!("{q}.json"));
                let record: serde_json::Value =
                    serde_json::from_slice(&std::fs::read(receipt).unwrap()).unwrap();
                assert!(record["outcome"].is_null());
            }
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
        use crate::exec_core::SlotPairPaths;
        use crate::session::{TlsTrustMaterial, prepare_verified_session_transport};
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
            healthy_backoff_reset_hook: None,
        };
        let (mut coordinator, _) =
            crate::epoch_runtime::EpochCoordinator::collection_fixture(&root.0);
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
        use crate::epoch_runtime::{EpochCoordinator, EpochFault};
        use crate::exec_core::{
            CredentialSlot, SlotPairPaths, SlotWriteMaterial, write_credential_slot,
        };
        use crate::session::{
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
            healthy_backoff_reset_hook: None,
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
                let trailing = ready_reported && path == "/api/nanohost/transport/objects/exchange";
                let Some(bytes) =
                    crate::boundary_tests::test_support::session_fixture::read_session_fixture_body(
                        &mut connection,
                        &mut body,
                        trailing,
                    )
                    .await
                    .unwrap()
                else {
                    assert!(trailing);
                    return;
                };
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
                                    crate::contract::Contract::NANOHOST_TRANSPORT_REVISION_HEADER,
                                    crate::contract::Contract::NANOHOST_TRANSPORT_REVISION.trim(),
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
                        let slot_count = body["slotCount"].as_u64().unwrap();
                        let machine_max = body["machineMaxSandboxes"].as_u64().unwrap();
                        assert!(crate::contract::Contract::hex_id(receipt_store));
                        assert!(host_sequence > 0);
                        assert!(slot_count >= 1 && slot_count <= machine_max);
                        assert!(machine_max <= crate::contract::Contract::MAX_SANDBOX_SLOTS as u64);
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
                                "slotCount": slot_count,
                                "machineMaxSandboxes": machine_max,
                                "liveSandboxes": [],
                                "liveMounts": [],
                            })
                        );
                        epoch = Some(physical_epoch.to_string());
                    } else {
                        assert_eq!(path, "/api/nanohost/transport/objects/exchange");
                        let inventory: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                        let physical = epoch.as_ref().expect("readiness before work");
                        assert_eq!(inventory["session"]["physicalEpoch"], *physical);
                        assert_eq!(inventory["session"]["connectionGeneration"], generation);
                        assert_eq!(inventory["objects"], serde_json::json!([]));
                        let desired = serde_json::json!({
                            "schemaVersion": 1, "revision": 1, "objects": [],
                            "session": {"physicalEpoch": physical, "connectionGeneration": generation}
                        });
                        let mut stream = respond
                            .send_response(
                                http::Response::builder().status(200).body(()).unwrap(),
                                false,
                            )
                            .unwrap();
                        stream
                            .send_data(bytes::Bytes::from(desired.to_string()), true)
                            .unwrap();
                        if !ready_reported {
                            observations.send((generation, physical.clone())).unwrap();
                            ready_reported = true;
                        }
                        continue;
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
        if let Err(join) = peer.await {
            assert!(join.is_cancelled(), "successor peer assertions: {join}");
        }
    }

    #[tokio::test]
    async fn ready_epoch_terminal_exchange_exports_terminal_session_failure() {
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
            crate::epoch_runtime::EpochCoordinator::collection_fixture(&root.0);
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
                let bytes =
                    crate::boundary_tests::test_support::session_fixture::read_session_fixture_body(
                        &mut connection,
                        &mut body,
                        false,
                    )
                    .await
                    .unwrap()
                    .expect("complete request");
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
                                    crate::contract::Contract::NANOHOST_TRANSPORT_REVISION_HEADER,
                                    crate::contract::Contract::NANOHOST_TRANSPORT_REVISION.trim(),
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
                    assert!(ready, "exchange follows readiness");
                    assert_eq!(path, "/api/nanohost/transport/objects/exchange");
                    respond
                        .send_response(
                            http::Response::builder().status(400).body(()).unwrap(),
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
            .expect("terminal exchange")
            .expect_err("exchange rejection is terminal");
        assert_eq!(terminal.process_exit_status(), 1);
        let super::NanoHostRunFailure::OuterSession(failure) = terminal else {
            panic!("expected the original outer-session failure");
        };
        assert_eq!(
            failure.disposition(),
            crate::session::OuterSessionDisposition::Terminal
        );
        assert_eq!(failure.reason(), "object exchange rejected");
        assert_eq!(failure.status(), Some(400));
        let rendered = super::NanoHostRunFailure::OuterSession(failure).to_string();
        assert!(rendered.contains("object exchange rejected"));
        assert!(
            marker.is_file(),
            "terminal session failure preserves a fence marker"
        );
        peer.abort();
        let _ = peer.await;
    }

    const B3_REQUEST_ID: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn b3_acquire() -> serde_json::Value {
        serde_json::json!({
            "id": B3_REQUEST_ID, "kind": "image", "want": "run",
            "spec": {"operation":"acquire", "imageReference": format!("sha256:{}", "c".repeat(64))}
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

    /// R2 / B3: the first report of a definite image failure is unacknowledged.
    /// The real Worker stream still moves; a second exchange may not overlap it.
    #[tokio::test]
    async fn run_sessions_worker_stream_progresses_during_unacknowledged_inventory() {
        use crate::boundary_tests::test_support::session_fixture::{
            CorePeer, Reply, exchange, status,
        };
        let root = b3_root("inventory-ack");
        let (release, gate) = tokio::sync::oneshot::channel();
        let mut gate = Some(gate);
        let mut peer = CorePeer::start(move |seen, _| {
            if seen.path == "/worker-control/heartbeat" {
                return Reply::Status(204);
            }
            if status(seen, B3_REQUEST_ID).is_some_and(|entry| entry["phase"] == "failed") {
                let mut forget = b3_acquire();
                forget["want"] = serde_json::json!("forget");
                let Reply::Json(desired) = exchange(seen, 2, &[forget]) else {
                    unreachable!()
                };
                return Reply::Held(gate.take().expect("one outstanding report"), desired);
            }
            if seen.body["appliedRevision"] == 2 {
                return exchange(seen, 3, &[]);
            }
            exchange(seen, 1, &[b3_acquire()])
        })
        .await;
        let inputs = loopback_session_inputs(&root.0, &peer.url);
        let (mut coordinator, _) =
            crate::epoch_runtime::EpochCoordinator::collection_fixture(&root.0);
        coordinator.fixture_invalidation_reports(&root.0);
        let projection = coordinator.outer_route_projection();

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
                            crate::contract::RouteFamily::WorkerControl,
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

        tokio::select! {
            result = &mut host => panic!("Host ended: {}", result.unwrap_err()),
            observed = tokio::time::timeout(Duration::from_secs(20), async {
                while !peer.seen().iter().any(|s| status(s, B3_REQUEST_ID).is_some_and(|entry| entry["phase"] == "failed")) {
                    peer.version.changed().await.unwrap();
                }
            }) => observed.expect("first failed inventory"),
        }
        for _ in 0..3 {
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
                response = tokio::time::timeout(Duration::from_secs(5), response) =>
                    response.expect("Worker heartbeat bound").expect("Worker stream response").status(),
                result = &mut host => panic!("Host ended with unacknowledged inventory: {}", result.unwrap_err()),
            };
            let acked_in = sent.elapsed();
            assert_eq!(
                status,
                http::StatusCode::NO_CONTENT,
                "the Worker stream must progress during the deferral"
            );
            let log = peer.seen();
            let first = log
                .iter()
                .position(|s| {
                    crate::boundary_tests::test_support::session_fixture::status(s, B3_REQUEST_ID)
                        .is_some_and(|e| e["phase"] == "failed")
                })
                .unwrap();
            assert!(
                log[first + 1..]
                    .iter()
                    .all(|s| s.path == "/worker-control/heartbeat" && s.connection == 0)
            );
            assert_eq!(
                crate::boundary_tests::test_support::session_fixture::status(
                    &log[first],
                    B3_REQUEST_ID
                )
                .unwrap()["attempt"],
                1
            );
            assert!(
                acked_in < Duration::from_secs(2),
                "the Worker ACK took {acked_in:?}: carriage waited on the deferral"
            );
        }
        release.send(()).unwrap();
        tokio::select! {
            result = &mut host => panic!("Host ended: {}", result.unwrap_err()),
            observed = tokio::time::timeout(Duration::from_secs(5), async {
                while !peer.seen().iter().any(|s| s.body["appliedRevision"] == 2 && s.body["objects"] == serde_json::json!([])) {
                    peer.version.changed().await.unwrap();
                }
            }) => observed.expect("forget after the ACK"),
        }
        let log = peer.seen();
        assert!(log.iter().all(|s| s.connection == 0));
        assert_eq!(
            log.iter()
                .filter(|s| s.path == "/worker-control/heartbeat")
                .count(),
            3
        );
        nested_driver.abort();
        nested_server.abort();
    }

    /// Lost responses must not cause a second attempt or lose status.
    #[tokio::test]
    async fn run_sessions_first_successor_inventory_preserves_image_after_lost_responses() {
        use crate::boundary_tests::test_support::session_fixture::{
            CorePeer, Reply, exchange, status,
        };
        let root = b3_root("successor-inventory");
        let (mut coordinator, _) =
            crate::epoch_runtime::EpochCoordinator::collection_fixture(&root.0);
        coordinator.fixture_invalidation_reports(&root.0);
        let mut peer = CorePeer::start(|s, _| {
            if status(s, B3_REQUEST_ID).is_some_and(|entry| entry["phase"] == "failed") {
                match s.connection {
                    0 => return Reply::Close,
                    1 | 2 => return Reply::Reset,
                    _ => {}
                }
            }
            exchange(s, 1, &[b3_acquire()])
        })
        .await;
        let inputs = loopback_session_inputs(&root.0, &peer.url);
        let host = super::run_sessions_fixture(
            inputs,
            coordinator,
            None,
            tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
        );
        tokio::pin!(host);
        tokio::select! {
            result = &mut host => panic!("Host ended: {}", result.unwrap_err()),
            observed = tokio::time::timeout(Duration::from_secs(20), async {
                while !peer.seen().iter().any(|s| s.connection == 3 && s.path.ends_with("/objects/exchange")) {
                    peer.version.changed().await.unwrap();
                }
            }) => observed.expect("third successor"),
        }
        let log = peer.seen();
        let original = log
            .iter()
            .filter_map(|s| status(s, B3_REQUEST_ID))
            .find(|s| s["phase"] == "failed")
            .unwrap();
        assert_eq!(original["attempt"], 1);
        for generation in 1..=3 {
            let first = log
                .iter()
                .find(|s| s.connection == generation && s.path.ends_with("/objects/exchange"))
                .unwrap();
            assert_eq!(status(first, B3_REQUEST_ID), Some(original));
            assert_eq!(
                first.body["session"]["connectionGeneration"],
                generation + 1
            );
        }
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
        let (coordinator, _) = crate::epoch_runtime::EpochCoordinator::collection_fixture(&root.0);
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
        let armed_at = outer_session_reconnect_delays();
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
        for iter in 0..2000 {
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
            if iter % 50 == 49 {
                std::thread::sleep(Duration::from_millis(1));
            }
        }
        assert!(flushed, "the admission rejection must reach the host");
        let mut armed = outer_session_reconnect_delays() > armed_at;
        for iter in 0..2000 {
            if armed {
                break;
            }
            tokio::select! {
                biased;
                result = &mut host => panic!("Host ended on admission rejection: {}", result.unwrap_err()),
                accepted = listener.accept() => panic!("reconnected before the delay: {accepted:?}"),
                () = tokio::task::yield_now() => {}
            }
            if outer_session_reconnect_delays() > armed_at {
                armed = true;
                break;
            }
            if iter % 50 == 49 {
                std::thread::sleep(Duration::from_millis(1));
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
        for iter in 0..2000 {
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
            if iter % 50 == 49 {
                std::thread::sleep(Duration::from_millis(1));
            }
        }
        assert!(reconnected, "reconnect must follow the 250ms delay");
        peer.abort();
    }

    #[tokio::test]
    async fn member_loss_during_admission_stops_before_readiness() {
        use crate::epoch_runtime::{EpochCoordinator, EpochFault};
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
        use crate::epoch_runtime::EpochCoordinator;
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
            .split("\n#[cfg(test)]\nasync fn run_sessions_fixture(")
            .next()
            .expect("main production section");
        let rebuild = production
            .split_once("fn prepare_epoch_rebuild(")
            .expect("epoch rebuild preparation owner")
            .1
            .split_once("async fn run()")
            .expect("end of epoch rebuild preparation")
            .0;
        assert!(rebuild.contains("epoch_runtime::observe_recovery_at("));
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
            .find("epoch_runtime::require_previous_failure_group_gone(")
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
            .find("let hs_url = session_inputs.rendezvous_url.clone();")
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
            .split_once("match session_result")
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
        assert!(session_call.contains("coordinator.wait().await"));
        assert!(session_call.contains("run_object_exchange("));
        assert!(session_call.contains("connected.bind_route(&route_projection)"));
        let file_transfer = include_str!("workers/file_transfer.rs");
        let export = file_transfer
            .split_once("pub async fn run_transfer_export_attempt(")
            .unwrap()
            .1;
        for required in [
            "terminal_barrier_proved",
            "final_status_accepted",
            "max_byte_length",
        ] {
            assert!(export.contains(required), "export bypassed {required}");
        }
        assert!(!production.contains("process_group_absent"));
        let epoch_source = include_str!("epoch_runtime/epoch_coordinator.rs");
        let export_owner = epoch_source
            .split_once("fn export_file_inner(")
            .expect("terminal file export owner")
            .1
            .split_once("/// Waits for the monitor")
            .expect("end of terminal file export owner")
            .0;
        assert!(
            !export_owner.contains("monitor_exit"),
            "per-Turn export must not consume the Harness-lifetime monitor exit"
        );
        let sandbox_worker = include_str!("workers/sandbox_worker.rs");
        let bridge_owner = sandbox_worker
            .split_once("async fn run_sandbox_start_inner(")
            .unwrap()
            .1
            .split_once("async fn issue_sandbox_create(")
            .unwrap()
            .0;
        let vault_source = include_str!("epoch_runtime/standing_vault.rs");
        assert!(bridge_owner.contains("open_and_store_bridge_with_ctx"));
        assert!(vault_source.contains("WorkerBootstrapRequest"));
        assert!(bridge_owner.contains("sandbox_integration_binding_ref"));
        assert!(!session_call.contains("workerControlToken"));
        assert!(!session_call.contains("workerInferenceToken"));
        assert!(!session_call.contains("spawn_blocking(move ||"));
        assert!(!after_session_call.contains("coordinator.wait()"));
        assert!(file_transfer.contains("fetch_transfer_import_bytes("));
        assert!(file_transfer.contains("upload_transfer_export_bytes("));
        let session = include_str!("session/nanocore_session.rs");
        let upload = session
            .split_once("async fn upload_transfer_export_bytes(")
            .unwrap()
            .1;
        for field in ["content-length", "x-openkit-object-id", "RELATIVE_PATH"] {
            assert!(upload.contains(field), "missing directional field {field}");
        }

        let unit = include_str!("../deploy/openkit-nanohost.service");
        assert!(unit.contains("EnvironmentFile=/etc/openkit/nanohost.env"));
        assert!(!unit.contains("okt_"));
    }

    #[test]
    fn nhc_imp_5o_resolves_the_fixed_nameserver_source_before_epoch_planning() {
        let production = include_str!("main.rs")
            .split_once("\n#[cfg(test)]\nasync fn run_sessions_fixture(")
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

    #[tokio::test]
    async fn wp5_f6_returns_the_bounded_session_error_after_coordinator_teardown() {
        use crate::epoch_runtime::EpochCoordinator;
        use crate::session::OuterSessionDisposition;
        use std::io::{BufRead, BufReader, Read, Write};
        use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
        use tokio::net::{TcpListener, TcpStream};

        struct FixtureRoot(std::path::PathBuf);
        impl Drop for FixtureRoot {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        struct LiveMemberGuard {
            pid: u32,
            stdin: Option<ChildStdin>,
            stdout: Option<BufReader<ChildStdout>>,
        }
        impl Drop for LiveMemberGuard {
            fn drop(&mut self) {
                // Closing stdin lets the shell exit cleanly if an assertion failed early.
                self.stdin.take();
            }
        }
        impl LiveMemberGuard {
            fn spawn() -> (Child, Self) {
                let mut child = Command::new("/bin/sh")
                    .args([
                        "-c",
                        "while IFS= read -r line; do printf '%s\\n' \"$line\"; done",
                    ])
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .spawn()
                    .expect("spawn supervised fixture member");
                let pid = child.id();
                let stdin = child.stdin.take().expect("member stdin");
                let stdout = BufReader::new(child.stdout.take().expect("member stdout"));
                (
                    child,
                    Self {
                        pid,
                        stdin: Some(stdin),
                        stdout: Some(stdout),
                    },
                )
            }

            async fn assert_alive(&mut self, token: &str) {
                let stdin = self.stdin.as_mut().expect("open member stdin");
                writeln!(stdin, "{token}").expect("write ping to member");
                stdin.flush().expect("flush ping to member");
                let mut stdout = self.stdout.take().expect("member stdout");
                let (stdout, line) = tokio::time::timeout(
                    Duration::from_secs(2),
                    tokio::task::spawn_blocking(move || {
                        let mut line = String::new();
                        stdout.read_line(&mut line).expect("read ping reply");
                        (stdout, line)
                    }),
                )
                .await
                .expect("supervised member must remain responsive")
                .expect("member echo task");
                self.stdout = Some(stdout);
                assert_eq!(line, format!("{token}\n"));
            }

            async fn assert_terminated_while_stdin_open(&mut self) {
                assert!(
                    self.stdin.is_some(),
                    "stdin stays open so only coordinator teardown can end the member"
                );
                let mut stdout = self.stdout.take().expect("member stdout");
                let bytes = tokio::time::timeout(
                    Duration::from_secs(2),
                    tokio::task::spawn_blocking(move || {
                        let mut buf = [0u8; 1];
                        stdout.read(&mut buf)
                    }),
                )
                .await
                .expect("supervised member stdout must reach EOF after coordinator teardown")
                .expect("member EOF task")
                .expect("member stdout read");
                assert_eq!(
                    bytes, 0,
                    "supervised member must already be terminated before returning"
                );
                #[cfg(target_os = "linux")]
                assert!(
                    !std::path::Path::new(&format!("/proc/{}", self.pid)).exists(),
                    "supervised member must already be reaped before returning"
                );
            }
        }

        fn fresh_root(label: &str) -> FixtureRoot {
            let root = FixtureRoot(std::env::temp_dir().join(format!(
                "nanohost-wp5-f6-{label}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            )));
            std::fs::create_dir_all(&root.0).unwrap();
            root
        }

        async fn serve_post_readiness_connection(
            socket: TcpStream,
            generation: u64,
            expected_epoch: String,
            exchange_status: u16,
            gate: Option<(
                tokio::sync::oneshot::Sender<()>,
                tokio::sync::oneshot::Receiver<()>,
            )>,
        ) {
            let mut connection = h2::server::handshake(socket).await.unwrap();
            let mut admitted = false;
            let mut ready = false;
            let mut gate = gate;
            while let Some(Ok((request, mut respond))) = connection.accept().await {
                let path = request.uri().path().to_string();
                let mut body = request.into_body();
                let Some(bytes) =
                    crate::boundary_tests::test_support::session_fixture::read_session_fixture_body(
                        &mut connection,
                        &mut body,
                        false,
                    )
                    .await
                    .unwrap()
                else {
                    return;
                };
                if path == "/api/nanohost/transport/session/admit" {
                    assert!(!admitted);
                    admitted = true;
                    assert_eq!(bytes, b"{}");
                    let payload = serde_json::json!({
                        "connectionGeneration": generation,
                        "deploymentId": "deployment-main",
                        "identityId": "integration_nanohost_main",
                        "mayCarryWork": true,
                        "role": "authoritative"
                    });
                    let mut response = respond
                        .send_response(
                            http::Response::builder()
                                .status(200)
                                .header(
                                    crate::contract::Contract::NANOHOST_TRANSPORT_REVISION_HEADER,
                                    crate::contract::Contract::NANOHOST_TRANSPORT_REVISION.trim(),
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
                    assert!(admitted && !ready);
                    ready = true;
                    let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                    assert_eq!(body["physicalEpoch"], expected_epoch);
                    respond
                        .send_response(
                            http::Response::builder().status(204).body(()).unwrap(),
                            true,
                        )
                        .unwrap();
                } else {
                    assert!(ready, "exchange follows readiness");
                    assert_eq!(path, "/api/nanohost/transport/objects/exchange");
                    let inventory: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                    assert_eq!(inventory["session"]["physicalEpoch"], expected_epoch);
                    assert_eq!(inventory["session"]["connectionGeneration"], generation);
                    if let Some((arrived_tx, release_rx)) = gate.take() {
                        let _ = arrived_tx.send(());
                        let _ = release_rx.await;
                    }
                    if exchange_status == LOST_ANSWER {
                        respond.send_reset(h2::Reason::CANCEL);
                        continue;
                    }
                    let mut response = respond
                        .send_response(
                            http::Response::builder()
                                .status(exchange_status)
                                .body(())
                                .unwrap(),
                            false,
                        )
                        .unwrap();
                    let _ = response.send_data(
                        bytes::Bytes::from_static(
                            br#"{"detail":"okt_FAKE_4930 body-must-stay-hidden"}"#,
                        ),
                        true,
                    );
                }
            }
        }

        // Case 1: a lost answer preserves the Epoch and its live supervised member, then
        // a post-readiness terminal 400 fences and reaps the member before returning the bounded error.
        let root = fresh_root("post-readiness");
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let inputs = loopback_session_inputs(&root.0, &format!("http://{address}"));
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        let physical_epoch = coordinator.physical_epoch().to_string();
        let marker = root.0.join("fence-started");
        let (child, mut member) = LiveMemberGuard::spawn();
        member.assert_alive("before-session").await;
        coordinator.fixture_invalidation_reports_with_members(&root.0, marker.clone(), vec![child]);
        let signal = coordinator.member_failure_signal();

        let host = super::run_sessions_fixture(
            inputs,
            coordinator,
            None,
            tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
        );
        tokio::pin!(host);
        let (socket_1, _) = tokio::select! {
            result = &mut host => panic!("Host ended before generation 1: {}", result.unwrap_err()),
            accepted = tokio::time::timeout(Duration::from_secs(5), listener.accept()) => accepted.unwrap().unwrap(),
        };
        let peer_1 = tokio::spawn(serve_post_readiness_connection(
            socket_1,
            1,
            physical_epoch.clone(),
            LOST_ANSWER,
            None,
        ));
        let (socket_2, _) = tokio::select! {
            result = &mut host => panic!("Host failed to reconnect after a lost answer: {}", result.unwrap_err()),
            accepted = tokio::time::timeout(Duration::from_secs(5), listener.accept()) => accepted.unwrap().unwrap(),
        };
        let (arrived_tx, arrived_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let peer_2 = tokio::spawn(serve_post_readiness_connection(
            socket_2,
            2,
            physical_epoch,
            400,
            Some((arrived_tx, release_rx)),
        ));
        tokio::select! {
            result = &mut host => panic!("Host ended before generation 2 exchange: {}", result.unwrap_err()),
            arrived = tokio::time::timeout(Duration::from_secs(5), arrived_rx) => arrived.expect("generation 2 exchange").unwrap(),
        };
        assert!(
            !signal.is_failed(),
            "a lost answer must not fence the coordinator"
        );
        assert!(
            !marker.exists(),
            "a lost answer must not write a fence marker"
        );
        member.assert_alive("after-reconnect").await;
        release_tx.send(()).unwrap();

        let terminal = tokio::time::timeout(Duration::from_secs(5), &mut host)
            .await
            .expect("post-readiness terminal exchange")
            .expect_err("HTTP 400 exchange rejection is terminal");
        assert!(
            signal.is_failed(),
            "post-readiness terminal failure must fence the coordinator before returning"
        );
        assert!(
            marker.is_file(),
            "post-readiness terminal failure must record fence-started before returning"
        );
        member.assert_terminated_while_stdin_open().await;
        assert_eq!(terminal.process_exit_status(), 1);
        let super::NanoHostRunFailure::OuterSession(failure) = terminal else {
            panic!("expected bounded outer-session failure");
        };
        assert_eq!(failure.disposition(), OuterSessionDisposition::Terminal);
        assert_eq!(failure.reason(), "object exchange rejected");
        assert_eq!(failure.status(), Some(400));
        assert_eq!(failure.reconnect_after(), Some(2));
        let rendered = super::NanoHostRunFailure::OuterSession(failure).to_string();
        assert_eq!(
            rendered,
            "nanohost outer session failure: disposition=terminal stage=poll operation=none status=400\nnanohost outer session cause: kind=object_exchange_rejected message=\"object exchange rejected\""
        );
        assert!(!rendered.contains("body-must-stay-hidden"));
        assert!(!rendered.contains("okt_FAKE_4930"));
        peer_1.await.unwrap();
        peer_2.abort();
        let _ = peer_2.await;

        // Case 2: pre-readiness terminal admission refusal fences and reaps the live supervised
        // member via invalidate_startup before returning the credential-held bounded error.
        let startup_root = fresh_root("pre-readiness");
        let startup_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let startup_address = startup_listener.local_addr().unwrap();
        let startup_inputs =
            loopback_session_inputs(&startup_root.0, &format!("http://{startup_address}"));
        let (mut startup_coordinator, _) = EpochCoordinator::collection_fixture(&startup_root.0);
        let startup_marker = startup_root.0.join("fence-started");
        let (startup_child, mut startup_member) = LiveMemberGuard::spawn();
        startup_member.assert_alive("before-startup-refusal").await;
        startup_coordinator.fixture_invalidation_reports_with_members(
            &startup_root.0,
            startup_marker.clone(),
            vec![startup_child],
        );
        let startup_signal = startup_coordinator.member_failure_signal();

        let startup_host = super::run_sessions_fixture(
            startup_inputs,
            startup_coordinator,
            None,
            tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
        );
        tokio::pin!(startup_host);
        let (startup_socket, _) = tokio::select! {
            result = &mut startup_host => panic!("Host ended before admission: {}", result.unwrap_err()),
            accepted = tokio::time::timeout(Duration::from_secs(5), startup_listener.accept()) => accepted.unwrap().unwrap(),
        };
        let startup_peer = tokio::spawn(async move {
            let mut connection = h2::server::handshake(startup_socket).await.unwrap();
            let (request, mut respond) = connection.accept().await.unwrap().unwrap();
            assert_eq!(
                request.uri().path(),
                "/api/nanohost/transport/session/admit"
            );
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

        let startup_terminal = tokio::time::timeout(Duration::from_secs(5), &mut startup_host)
            .await
            .expect("pre-readiness admission refusal")
            .expect_err("HTTP 401 admission refusal is terminal");
        assert!(
            startup_signal.is_failed(),
            "pre-readiness terminal failure must fence the coordinator before returning"
        );
        assert!(
            startup_marker.is_file(),
            "pre-readiness terminal failure must record fence-started before returning"
        );
        startup_member.assert_terminated_while_stdin_open().await;
        assert_eq!(
            startup_terminal.process_exit_status(),
            CREDENTIAL_HELD_EXIT_STATUS
        );
        let super::NanoHostRunFailure::OuterSession(startup_failure) = startup_terminal else {
            panic!("expected bounded outer-session failure on admission refusal");
        };
        assert_eq!(
            startup_failure.disposition(),
            OuterSessionDisposition::Terminal
        );
        assert_eq!(startup_failure.reason(), "outer-session admission rejected");
        assert_eq!(startup_failure.status(), Some(401));
        assert_eq!(startup_failure.reconnect_after(), None);
        let startup_rendered = super::NanoHostRunFailure::OuterSession(startup_failure).to_string();
        assert_eq!(
            startup_rendered,
            "nanohost outer session failure: disposition=terminal stage=admission operation=none status=401\nnanohost outer session cause: kind=outer-session_admission_rejected message=\"outer-session admission rejected\""
        );
        assert!(!startup_rendered.contains("okt_FAKE_4930"));
        startup_peer.await.unwrap();
    }

    #[tokio::test]
    async fn readiness_503_preserves_epoch_and_worker_while_refusals_and_hard_bounds_stay_terminal()
    {
        use crate::epoch_runtime::EpochCoordinator;
        use crate::session::OuterSessionDisposition;
        use std::io::{BufRead, BufReader, Read, Write};
        use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
        use std::sync::Arc;
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::SystemTime;
        use tokio::net::TcpListener;

        struct FixtureRoot(std::path::PathBuf);
        impl Drop for FixtureRoot {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        struct LiveMemberGuard {
            pid: u32,
            stdin: Option<ChildStdin>,
            stdout: Option<BufReader<ChildStdout>>,
        }
        impl Drop for LiveMemberGuard {
            fn drop(&mut self) {
                self.stdin.take();
            }
        }
        impl LiveMemberGuard {
            fn spawn() -> (Child, Self) {
                let mut child = Command::new("/bin/sh")
                    .args([
                        "-c",
                        "while IFS= read -r line; do printf '%s\\n' \"$line\"; done",
                    ])
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .spawn()
                    .expect("spawn supervised fixture member");
                let pid = child.id();
                let stdin = child.stdin.take().expect("member stdin");
                let stdout = BufReader::new(child.stdout.take().expect("member stdout"));
                (
                    child,
                    Self {
                        pid,
                        stdin: Some(stdin),
                        stdout: Some(stdout),
                    },
                )
            }

            async fn assert_alive(&mut self, token: &str) {
                let stdin = self.stdin.as_mut().expect("open member stdin");
                writeln!(stdin, "{token}").expect("write ping to member");
                stdin.flush().expect("flush ping to member");
                let mut stdout = self.stdout.take().expect("member stdout");
                let (stdout, line) = tokio::time::timeout(
                    Duration::from_secs(2),
                    tokio::task::spawn_blocking(move || {
                        let mut line = String::new();
                        stdout.read_line(&mut line).expect("read ping reply");
                        (stdout, line)
                    }),
                )
                .await
                .expect("supervised member must remain responsive")
                .expect("member echo task");
                self.stdout = Some(stdout);
                assert_eq!(line, format!("{token}\n"));
            }

            async fn assert_terminated_while_stdin_open(&mut self) {
                assert!(self.stdin.is_some());
                let mut stdout = self.stdout.take().expect("member stdout");
                let bytes = tokio::time::timeout(
                    Duration::from_secs(2),
                    tokio::task::spawn_blocking(move || {
                        let mut buf = [0u8; 1];
                        stdout.read(&mut buf)
                    }),
                )
                .await
                .expect("supervised member stdout must reach EOF after teardown")
                .expect("member EOF task")
                .expect("member stdout read");
                assert_eq!(bytes, 0);
                #[cfg(target_os = "linux")]
                assert!(!std::path::Path::new(&format!("/proc/{}", self.pid)).exists());
            }
        }

        let unique = format!(
            "readiness-503-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let fresh_root = |label: &str| {
            let root = std::env::temp_dir().join(format!("{unique}-{label}"));
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(&root).unwrap();
            FixtureRoot(root)
        };

        async fn serve_connection(
            socket: tokio::net::TcpStream,
            generation: u64,
            expected_epoch: String,
            readiness_status: u16,
            exchange_status: u16,
            recorded_seq: Arc<AtomicU64>,
            gate: Option<(
                tokio::sync::oneshot::Sender<()>,
                tokio::sync::oneshot::Receiver<()>,
            )>,
        ) {
            let mut connection = h2::server::handshake(socket).await.unwrap();
            let mut admitted = false;
            let mut ready = false;
            let mut gate = gate;
            while let Some(Ok((request, mut respond))) = connection.accept().await {
                let path = request.uri().path().to_owned();
                let mut body = request.into_body();
                let Ok(Some(bytes)) =
                    crate::boundary_tests::test_support::session_fixture::read_session_fixture_body(
                        &mut connection,
                        &mut body,
                        false,
                    )
                    .await
                else {
                    return;
                };
                if path == "/api/nanohost/transport/session/admit" {
                    assert!(!admitted);
                    admitted = true;
                    let payload = serde_json::json!({
                        "connectionGeneration": generation,
                        "deploymentId": "deployment-main",
                        "identityId": "integration_nanohost_main",
                        "mayCarryWork": true,
                        "role": "authoritative"
                    });
                    let mut response = respond
                        .send_response(
                            http::Response::builder()
                                .status(200)
                                .header(
                                    crate::contract::Contract::NANOHOST_TRANSPORT_REVISION_HEADER,
                                    crate::contract::Contract::NANOHOST_TRANSPORT_REVISION.trim(),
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
                    assert!(admitted && !ready);
                    ready = true;
                    let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                    assert_eq!(body["physicalEpoch"], expected_epoch);
                    let seq = body["hostSequence"].as_u64().unwrap();
                    recorded_seq.store(seq, Ordering::SeqCst);
                    respond
                        .send_response(
                            http::Response::builder()
                                .status(readiness_status)
                                .body(())
                                .unwrap(),
                            true,
                        )
                        .unwrap();
                } else {
                    assert!(ready, "exchange follows readiness");
                    assert_eq!(path, "/api/nanohost/transport/objects/exchange");
                    let inventory: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                    assert_eq!(inventory["session"]["physicalEpoch"], expected_epoch);
                    assert_eq!(inventory["session"]["connectionGeneration"], generation);
                    if let Some((arrived_tx, release_rx)) = gate.take() {
                        let _ = arrived_tx.send(());
                        let _ = release_rx.await;
                    }
                    if exchange_status == LOST_ANSWER {
                        respond.send_reset(h2::Reason::CANCEL);
                        continue;
                    }
                    respond
                        .send_response(
                            http::Response::builder()
                                .status(exchange_status)
                                .body(())
                                .unwrap(),
                            true,
                        )
                        .unwrap();
                }
            }
        }

        // Case 1: Host with live work reconnects -> Core returns 503 once at readiness ->
        // Host reconnects in the SAME Epoch with a strictly higher hostSequence and keeps its
        // supervised member alive; then a real 409 readiness refusal stays terminal.
        let root = fresh_root("reconnect-readiness-503");
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let inputs = loopback_session_inputs(&root.0, &format!("http://{address}"));
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
        let physical_epoch = coordinator.physical_epoch().to_string();
        let marker = root.0.join("fence-started");
        let (child, mut member) = LiveMemberGuard::spawn();
        member.assert_alive("before-session").await;
        coordinator.fixture_invalidation_reports_with_members(&root.0, marker.clone(), vec![child]);
        let signal = coordinator.member_failure_signal();

        let host = super::run_sessions_fixture(
            inputs,
            coordinator,
            None,
            tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
        );
        tokio::pin!(host);

        let seq1 = Arc::new(AtomicU64::new(0));
        let (s1, _) = tokio::select! {
            result = &mut host => panic!("Host ended before gen 1: {}", result.unwrap_err()),
            accepted = tokio::time::timeout(Duration::from_secs(5), listener.accept()) => {
                accepted.unwrap().unwrap()
            }
        };
        let p1 = tokio::spawn(serve_connection(
            s1,
            1,
            physical_epoch.clone(),
            204,
            LOST_ANSWER,
            Arc::clone(&seq1),
            None,
        ));

        let seq2 = Arc::new(AtomicU64::new(0));
        let (s2, _) = tokio::select! {
            result = &mut host => panic!(
                "Host failed to reconnect after the lost answer of gen 1: {}",
                result.unwrap_err()
            ),
            accepted = tokio::time::timeout(Duration::from_secs(5), listener.accept()) => {
                accepted.unwrap().unwrap()
            }
        };
        let p2 = tokio::spawn(serve_connection(
            s2,
            2,
            physical_epoch.clone(),
            503,
            200,
            Arc::clone(&seq2),
            None,
        ));

        let seq3 = Arc::new(AtomicU64::new(0));
        let (s3, _) = tokio::select! {
            result = &mut host => panic!(
                "Host ended on transient readiness 503 instead of reconnecting: {}",
                result.unwrap_err()
            ),
            accepted = tokio::time::timeout(Duration::from_secs(5), listener.accept()) => {
                accepted.unwrap().unwrap()
            }
        };
        let (arrived_tx, arrived_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let p3 = tokio::spawn(serve_connection(
            s3,
            3,
            physical_epoch.clone(),
            204,
            LOST_ANSWER,
            Arc::clone(&seq3),
            Some((arrived_tx, release_rx)),
        ));
        tokio::select! {
            result = &mut host => panic!(
                "Host ended before gen 3 exchange: {}",
                result.unwrap_err()
            ),
            arrived = tokio::time::timeout(Duration::from_secs(5), arrived_rx) => {
                arrived.expect("gen 3 exchange").unwrap()
            }
        };
        assert!(
            !signal.is_failed(),
            "readiness 503 must not fence the Epoch"
        );
        assert!(
            !marker.exists(),
            "readiness 503 must not write fence-started"
        );
        member.assert_alive("after-readiness-503-reconnect").await;
        assert!(seq2.load(Ordering::SeqCst) > seq1.load(Ordering::SeqCst));
        assert!(seq3.load(Ordering::SeqCst) > seq2.load(Ordering::SeqCst));
        release_tx.send(()).unwrap();

        // Next reconnect: real 409 refusal at readiness stays terminal.
        let seq4 = Arc::new(AtomicU64::new(0));
        let (s4, _) = tokio::select! {
            result = &mut host => panic!("Host ended before gen 4: {}", result.unwrap_err()),
            accepted = tokio::time::timeout(Duration::from_secs(5), listener.accept()) => {
                accepted.unwrap().unwrap()
            }
        };
        let p4 = tokio::spawn(serve_connection(
            s4,
            4,
            physical_epoch,
            409,
            200,
            Arc::clone(&seq4),
            None,
        ));
        let terminal = tokio::time::timeout(Duration::from_secs(5), &mut host)
            .await
            .expect("readiness 409 must terminate")
            .expect_err("readiness 409 is terminal");
        assert!(signal.is_failed(), "readiness 409 must fence the Epoch");
        assert!(marker.is_file(), "readiness 409 must write fence-started");
        member.assert_terminated_while_stdin_open().await;
        let super::NanoHostRunFailure::OuterSession(failure) = terminal else {
            panic!("expected outer-session failure on 409");
        };
        assert_eq!(failure.disposition(), OuterSessionDisposition::Terminal);
        assert_eq!(failure.status(), Some(409));
        assert_eq!(failure.reason(), "outer-session readiness rejected");
        p1.await.unwrap();
        p2.await.unwrap();
        p3.await.unwrap();
        p4.await.unwrap();

        // Case 2: Repeated readiness 503 during initial startup still terminates at the startup
        // hard bound.
        let boot_root = fresh_root("startup-503-bound");
        let boot_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let boot_addr = boot_listener.local_addr().unwrap();
        let boot_inputs = loopback_session_inputs(&boot_root.0, &format!("http://{boot_addr}"));
        let (mut boot_coordinator, _) = EpochCoordinator::collection_fixture(&boot_root.0);
        let boot_epoch = boot_coordinator.physical_epoch().to_string();
        boot_coordinator.fixture_invalidation_reports(&boot_root.0);
        let boot_server = tokio::spawn(async move {
            let mut gen_n = 0_u64;
            let seq = Arc::new(AtomicU64::new(0));
            while let Ok((sock, _)) = boot_listener.accept().await {
                gen_n += 1;
                tokio::spawn(serve_connection(
                    sock,
                    gen_n,
                    boot_epoch.clone(),
                    503,
                    200,
                    Arc::clone(&seq),
                    None,
                ));
            }
        });
        let boot_err = tokio::time::timeout(
            Duration::from_secs(5),
            super::run_sessions_fixture(
                boot_inputs,
                boot_coordinator,
                None,
                tokio::time::Instant::now() + Duration::from_millis(600),
            ),
        )
        .await
        .expect("repeated readiness 503 must stop at startup hard bound")
        .expect_err("startup hard bound failure expected");
        boot_server.abort();
        let super::NanoHostRunFailure::OuterSession(boot_failure) = boot_err else {
            panic!("expected outer-session startup bound failure");
        };
        assert_eq!(
            boot_failure.disposition(),
            OuterSessionDisposition::Terminal
        );
        assert_eq!(
            boot_failure.reason(),
            "outer-session startup hard bound exceeded"
        );

        // Case 3: Expired rebuild hard bound stays terminal even when readiness returns 503.
        let rebuild_root = fresh_root("rebuild-503-bound");
        let rebuild_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let rebuild_addr = rebuild_listener.local_addr().unwrap();
        let rebuild_inputs =
            loopback_session_inputs(&rebuild_root.0, &format!("http://{rebuild_addr}"));
        let (mut rebuild_coordinator, _) = EpochCoordinator::collection_fixture(&rebuild_root.0);
        let rebuild_epoch = rebuild_coordinator.physical_epoch().to_string();
        rebuild_coordinator.fixture_invalidation_reports(&rebuild_root.0);
        let rebuild_server = tokio::spawn(async move {
            let mut gen_n = 0_u64;
            let seq = Arc::new(AtomicU64::new(0));
            while let Ok((sock, _)) = rebuild_listener.accept().await {
                gen_n += 1;
                tokio::spawn(serve_connection(
                    sock,
                    gen_n,
                    rebuild_epoch.clone(),
                    503,
                    200,
                    Arc::clone(&seq),
                    None,
                ));
            }
        });
        let rebuild_err = tokio::time::timeout(
            Duration::from_secs(5),
            super::run_sessions_fixture(
                rebuild_inputs,
                rebuild_coordinator,
                Some(SystemTime::now() - Duration::from_secs(600)),
                tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
            ),
        )
        .await
        .expect("expired rebuild bound must stop immediately")
        .expect_err("rebuild hard bound failure expected");
        rebuild_server.abort();
        let super::NanoHostRunFailure::OuterSession(rebuild_failure) = rebuild_err else {
            panic!("expected outer-session rebuild bound failure");
        };
        assert_eq!(
            rebuild_failure.disposition(),
            OuterSessionDisposition::Terminal
        );
        assert_eq!(
            rebuild_failure.reason(),
            "epoch rebuild hard bound exceeded"
        );
    }

    #[test]
    fn wp5_r8_orders_verified_image_input_before_build_and_retains_only_results() {
        let image_acq = include_str!("workers/image_acquisition.rs");
        let build = image_acq
            .split_once("pub async fn run_image_build_attempt(")
            .unwrap()
            .1
            .split_once("pub async fn run_image_inspect_attempt(")
            .unwrap()
            .0;
        let fetch = build.find("fetch_build_input(").unwrap();
        let definition = build.find("let definition = BuildDefinition").unwrap();
        let execute = build.find("execute_and_admit_with_ctx(").unwrap();
        assert!(fetch < definition && definition < execute);
        assert!(build[definition..execute].contains("context_ref"));
        assert!(build[definition..execute].contains("dockerfile,"));
        assert!(!build.contains("string(\"dockerfile\")"));
        let result = build[execute..]
            .split_once("match disposition.into_kind()")
            .unwrap()
            .1;
        assert!(result.contains("ExecutorOutcome::Succeeded"));
        assert!(result.contains("ExecutorOutcome::Failed"));
        assert!(result.contains("ExecutorOutcome::Unknown"));
        assert!(!result.contains("dockerfile"));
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
        use crate::contract::{MemberFailure, MemberFailureSubject, MemberObservation};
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
    fn resource_summary_carriage_is_delete_only_and_missing_means_absent() {
        use crate::contract::RuntimeEffectKind;
        use crate::epoch_runtime::LifecycleEffectOutput;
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
            .split("\n#[cfg(test)]\nasync fn run_sessions_fixture(")
            .next()
            .expect("main production section");
        let client_source = include_str!("epoch_runtime/openshell_client.rs")
            .split("\n#[cfg(test)]\nimpl NanoHostOpenShellClient {")
            .next()
            .expect("client production section");
        let coordinator_source = include_str!("epoch_runtime/epoch_coordinator.rs")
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
            .split("pub fn start(")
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
            .split("\n#[cfg(test)]\nasync fn run_sessions_fixture(")
            .next()
            .expect("main production section");
        let coordinator_source = include_str!("epoch_runtime/epoch_coordinator.rs")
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
            .split("\n#[cfg(test)]\nasync fn run_sessions_fixture(")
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
        crate::epoch_runtime::record_fence_started_at(&marker, started).expect("recovery marker");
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
            || crate::epoch_runtime::clear_fence_started_at(&marker),
            |started| crate::epoch_runtime::record_fence_started_at(&marker, started),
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
        crate::epoch_runtime::record_fence_started_at(&marker, started).expect("recovery marker");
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
                crate::epoch_runtime::clear_fence_started_at(&marker)
            },
            |started| crate::epoch_runtime::record_fence_started_at(&marker, started),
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
        use crate::durable_store::StoreError;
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

    #[tokio::test]
    async fn bounded_live_drain_caps_work_per_poll_and_preserves_remaining_events() {
        let dir =
            std::env::temp_dir().join(format!("nanohost-bounded-drain-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let (mut host, _) = crate::epoch_runtime::EpochCoordinator::collection_fixture(&dir);
        host.fixture_invalidation_reports(&dir);
        let inputs = loopback_session_inputs(&dir, "http://127.0.0.1:1");
        let receipts = crate::exec_core::ReceiptStore::open(
            &dir.join("receipts"),
            &dir.join("volume"),
            &inputs.rebuild_marker,
            &inputs.selection_context,
            host.physical_epoch(),
        )
        .expect("open receipt store");
        let shared = crate::exec_core::SharedReceiptStore::try_new(receipts).expect("shared");
        let mut session =
            crate::boundary_tests::test_support::session_fixture::session_with_store(&host, shared);

        let total = crate::LIVE_OBJECT_EVENT_DRAIN_QUANTUM * 2 + 13;
        for token in 0..total {
            session.owner_bridge.notify_release_cleanup_completed(
                format!("sbxi_burst_{token}"),
                token as u64,
                Ok(()),
            );
        }

        let first = crate::drain_object_events_bounded(
            &mut session,
            None,
            None,
            crate::LIVE_OBJECT_EVENT_DRAIN_QUANTUM,
        )
        .expect("first bounded slice");
        assert!(
            first.has_more,
            "first slice must stop at quantum and leave remaining events queued"
        );
        let second = crate::drain_object_events_bounded(
            &mut session,
            None,
            None,
            crate::LIVE_OBJECT_EVENT_DRAIN_QUANTUM,
        )
        .expect("second bounded slice");
        assert!(
            second.has_more,
            "second slice must stop at quantum and leave final tail queued"
        );
        let third = crate::drain_object_events_bounded(
            &mut session,
            None,
            None,
            crate::LIVE_OBJECT_EVENT_DRAIN_QUANTUM,
        )
        .expect("final bounded slice");
        assert!(
            !third.has_more,
            "final tail slice must finish draining with has_more=false"
        );
        assert!(
            session.owner_rx.try_recv().is_err(),
            "zero events may remain after draining all slices"
        );
        drop(session);
        drop(host);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn review_io_exit_then_fresh_owner_progress() {
        exercise_owner_progress_order(true).await;
    }

    #[tokio::test]
    async fn bounded_live_drain_preserves_owner_progress_before_exit_across_slices() {
        exercise_owner_progress_order(false).await;
    }

    async fn exercise_owner_progress_order(wait_for_io: bool) {
        let dir = std::env::temp_dir().join(format!(
            "nanohost-bounded-drain-order-{}-{wait_for_io}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let (mut host, _) = crate::epoch_runtime::EpochCoordinator::collection_fixture(&dir);
        host.fixture_invalidation_reports(&dir);
        let inputs = loopback_session_inputs(&dir, "http://127.0.0.1:1");
        let receipts = crate::exec_core::ReceiptStore::open(
            &dir.join("receipts"),
            &dir.join("volume"),
            &inputs.rebuild_marker,
            &inputs.selection_context,
            host.physical_epoch(),
        )
        .expect("open receipt store");
        let shared = crate::exec_core::SharedReceiptStore::try_new(receipts).expect("shared");
        let mut session =
            crate::boundary_tests::test_support::session_fixture::session_with_store(&host, shared);
        let (owner_tx, owner_rx) = tokio::sync::mpsc::unbounded_channel();
        session.owner_rx = owner_rx;
        let (exit_tx, exit_rx) = tokio::sync::mpsc::unbounded_channel();
        session.attempt_done_rx = exit_rx;

        // Admit two real Sandbox Create attempts on distinct storage refs in one DesiredSet so we
        // can test both the initial mixed-source batch and a newer exit arriving mid-drain.
        let obj1_id = crate::epoch_runtime::EpochCoordinator::COLLECTION_FIXTURE_ID;
        let obj2_id = "sbxi_order_two";
        let desired_set = crate::contract::HostDesiredSet {
            schema_version: 1,
            session: crate::contract::HostSessionRef {
                physical_epoch: session.worker_env.physical_epoch.clone(),
                connection_generation: 1,
            },
            revision: 1,
            objects: vec![
                crate::boundary_tests::test_support::session_fixture::sandbox(
                    obj1_id,
                    crate::contract::HostObjectWant::Run,
                ),
                crate::boundary_tests::test_support::session_fixture::sandbox(
                    obj2_id,
                    crate::contract::HostObjectWant::Run,
                ),
            ],
        };
        let canonical_bytes =
            crate::contract::canonical_json_string(&serde_json::json!(desired_set));
        let actions = session.control.step(
            crate::exec_core::ControlEvent::DesiredReceived {
                desired: desired_set,
                canonical_bytes,
                core_remaining_ms: std::collections::BTreeMap::new(),
            },
            crate::exec_core::Clock::now(&*session.clock),
        );
        let key1 = actions
            .iter()
            .find_map(|a| match a {
                crate::exec_core::ControlAction::SpawnAttempt { grant, .. }
                    if grant.key.object_id == obj1_id =>
                {
                    Some(grant.key.clone())
                }
                _ => None,
            })
            .expect("grant1 admitted");
        let key2 = actions
            .iter()
            .find_map(|a| match a {
                crate::exec_core::ControlAction::SpawnAttempt { grant, .. }
                    if grant.key.object_id == obj2_id =>
                {
                    Some(grant.key.clone())
                }
                _ => None,
            })
            .expect("grant2 admitted");
        assert!(session.control.kernel_exec_id_for(&key1).is_some());
        assert!(session.control.kernel_exec_id_for(&key2).is_some());

        // Place progress at the end of slice one (I/O wait) or three (live drain).
        let slices = if wait_for_io { 1 } else { 3 };
        let earlier = crate::LIVE_OBJECT_EVENT_DRAIN_QUANTUM * slices - 1;
        for token in 0..earlier {
            owner_tx
                .send(
                    crate::workers::ControlPublicationMsg::ReleaseCleanupCompleted {
                        object_id: format!("sbxi_noise_{token}"),
                        token: token as u64,
                        outcome: Ok(()),
                    },
                )
                .expect("send earlier owner msg");
        }
        owner_tx
            .send(crate::workers::ControlPublicationMsg::AttemptProgress {
                key: key1.clone(),
                step: Some("creating_container".into()),
                progress: Some(serde_json::json!({ "stage": "started" })),
                facts: Some(serde_json::json!({ "marker": "progress-before-exit-1" })),
            })
            .expect("send progress 1");
        exit_tx
            .send(crate::exec_core::AttemptExitNotice::for_unit_test(
                key1.clone(),
                crate::exec_core::ExecutorOutcome::Failed {
                    cause: "simulated_exit".into(),
                    detail: None,
                    residue: crate::contract::FailureResidue::Unknown,
                },
                crate::exec_core::AttemptReturns::default(),
                crate::exec_core::AttemptResidue::Unknown,
                None,
            ))
            .expect("send exit 1");

        // Slice 1: drains 64 owner events only; exit 1 must NOT overtake progress; review tick runs.
        let s1 = crate::drain_object_events_bounded(
            &mut session,
            None,
            None,
            crate::LIVE_OBJECT_EVENT_DRAIN_QUANTUM,
        )
        .expect("slice 1");
        assert!(s1.has_more);
        assert!(
            session.control.kernel_exec_id_for(&key1).is_some(),
            "exit 1 must not overtake earlier owner messages in slice 1"
        );
        session.step_and_dispatch_cleanup(crate::exec_core::ControlEvent::Tick);

        if wait_for_io {
            assert!(session.owner_rx.is_empty());
            assert_eq!(session.pending_exit_batch, 1);
            // Let the real wait consume exit 1 between live slices.
            let (tx, mut rx) = tokio::sync::oneshot::channel();
            tx.send(()).expect("ready I/O result");
            assert!(
                session
                    .await_unconnected_io(&host.member_failure_signal(), &mut rx)
                    .await
                    .is_ok()
            );
            assert!(session.control.kernel_exec_id_for(&key1).is_none());
            assert!(session.control.kernel_exec_id_for(&key2).is_some());
        }

        // Exit 2 must stay outside the initial batch.
        owner_tx
            .send(crate::workers::ControlPublicationMsg::AttemptProgress {
                key: key2.clone(),
                step: Some("preparing_mounts".into()),
                progress: None,
                facts: Some(serde_json::json!({ "marker": "progress-before-exit-2" })),
            })
            .expect("send progress 2");
        exit_tx
            .send(crate::exec_core::AttemptExitNotice::for_unit_test(
                key2.clone(),
                crate::exec_core::ExecutorOutcome::Failed {
                    cause: "simulated_exit_2".into(),
                    detail: None,
                    residue: crate::contract::FailureResidue::Unknown,
                },
                crate::exec_core::AttemptReturns::default(),
                crate::exec_core::AttemptResidue::Unknown,
                None,
            ))
            .expect("send exit 2");

        if wait_for_io {
            crate::drain_object_events_bounded(
                &mut session,
                None,
                None,
                crate::LIVE_OBJECT_EVENT_DRAIN_QUANTUM,
            )
            .expect("next slice");
            assert!(
                session.control.kernel_exec_id_for(&key2).is_some() || session.owner_rx.is_empty(),
                "exit two overtook progress two after the IO wait consumed exit one"
            );
            assert!(session.control.kernel_exec_id_for(&key2).is_none());
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }

        // Slice 2: drains next 64 owner events; neither exit may run yet.
        let s2 = crate::drain_object_events_bounded(
            &mut session,
            None,
            None,
            crate::LIVE_OBJECT_EVENT_DRAIN_QUANTUM,
        )
        .expect("slice 2");
        assert!(s2.has_more);
        assert!(session.control.kernel_exec_id_for(&key1).is_some());
        assert!(session.control.kernel_exec_id_for(&key2).is_some());
        session.step_and_dispatch_cleanup(crate::exec_core::ControlEvent::Tick);

        // Slice 3: drains final 64 owner events of batch 1 including grant1's Create progress,
        // filling the quantum before exit 1 runs so we can observe progress retained on active attempt.
        let s3 = crate::drain_object_events_bounded(
            &mut session,
            None,
            None,
            crate::LIVE_OBJECT_EVENT_DRAIN_QUANTUM,
        )
        .expect("slice 3");
        assert!(s3.has_more);
        assert!(
            session.control.kernel_exec_id_for(&key1).is_some(),
            "exit 1 must still be pending when slice 3 finishes the owner prefix"
        );
        let inv_before_exit1 = session
            .control
            .snapshot_inventory(crate::exec_core::Clock::now_ms(&*session.clock))
            .expect("snapshot before exit 1");
        let inv_json = serde_json::to_value(&inv_before_exit1).expect("serialize inventory");
        let obj1_json = inv_json["objects"]
            .as_array()
            .expect("objects array")
            .iter()
            .find(|o| o["id"] == serde_json::json!(obj1_id))
            .expect("obj1 present");
        assert_eq!(
            obj1_json["step"],
            serde_json::json!("creating_container"),
            "grant1 progress must be accepted and retained before exit 1 clears active_attempt"
        );
        assert_eq!(
            obj1_json["facts"]["marker"],
            serde_json::json!("progress-before-exit-1")
        );

        // Slice 4: consumes exit 1 ONLY (batch 1 had pending_exit_batch=1); exit 2 must NOT be
        // consumed ahead of grant2's owner progress!
        let s4 = crate::drain_object_events_bounded(
            &mut session,
            None,
            None,
            crate::LIVE_OBJECT_EVENT_DRAIN_QUANTUM,
        )
        .expect("slice 4");
        assert!(
            s4.has_more,
            "batch 2 (grant2 progress + exit 2) must remain queued"
        );
        assert!(
            session.control.kernel_exec_id_for(&key1).is_none(),
            "exit 1 must complete after its owner prefix"
        );
        assert!(
            session.control.kernel_exec_id_for(&key2).is_some(),
            "newer exit 2 must not be pulled into batch 1 ahead of grant2's owner progress"
        );

        // Slice 5: captures batch 2 (grant2 progress before exit 2) and drains both in order.
        let s5 = crate::drain_object_events_bounded(
            &mut session,
            None,
            None,
            crate::LIVE_OBJECT_EVENT_DRAIN_QUANTUM,
        )
        .expect("slice 5");
        assert!(!s5.has_more);
        assert!(session.control.kernel_exec_id_for(&key2).is_none());
        assert!(session.owner_rx.is_empty());
        assert!(session.attempt_done_rx.is_empty());

        drop(session);
        drop(host);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn healthy_restart_reset_task_cancels_before_threshold_and_fires_once_after() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        assert_eq!(
            crate::HEALTHY_RESTART_BACKOFF_RESET_DELAY,
            Duration::from_secs(60)
        );
        // Early disconnect cancels before the threshold so crash loops keep backing off.
        let early_calls = Arc::new(AtomicUsize::new(0));
        let early_done = Arc::new(AtomicBool::new(false));
        let guard = crate::spawn_healthy_restart_reset_task(
            Duration::from_millis(200),
            Arc::clone(&early_done),
            {
                let calls = Arc::clone(&early_calls);
                move || async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    true
                }
            },
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
        drop(guard);
        tokio::time::sleep(Duration::from_millis(240)).await;
        assert_eq!(early_calls.load(Ordering::SeqCst), 0);
        assert!(!early_done.load(Ordering::SeqCst));

        // Staying continuously healthy past the threshold triggers the reset once.
        let healthy_calls = Arc::new(AtomicUsize::new(0));
        let healthy_done = Arc::new(AtomicBool::new(false));
        let _guard = crate::spawn_healthy_restart_reset_task(
            Duration::from_millis(40),
            Arc::clone(&healthy_done),
            {
                let calls = Arc::clone(&healthy_calls);
                move || async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    true
                }
            },
        );
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(healthy_calls.load(Ordering::SeqCst), 1);
        assert!(healthy_done.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn run_sessions_resets_restart_backoff_only_after_sustained_ready_session() {
        use crate::boundary_tests::test_support::session_fixture::{CorePeer, exchange};
        use crate::epoch_runtime::{EpochCoordinator, EpochFault};
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let root = std::env::temp_dir().join(format!(
            "nanohost-backoff-session-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();

        // Case 1: member fails immediately after readiness — reset must NOT fire.
        let early_calls = Arc::new(AtomicUsize::new(0));
        {
            let (seen_tx, seen_rx) = tokio::sync::oneshot::channel();
            let mut notify = Some(seen_tx);
            let peer = CorePeer::start(move |seen, _| {
                if let Some(tx) = notify.take() {
                    let _ = tx.send(());
                }
                exchange(seen, 1, &[])
            })
            .await;
            let case_root = root.join("early");
            std::fs::create_dir_all(&case_root).unwrap();
            let mut inputs = loopback_session_inputs(&case_root, &peer.url);
            inputs.healthy_backoff_reset_hook = Some((
                Duration::from_millis(250),
                Arc::new({
                    let calls = Arc::clone(&early_calls);
                    move || {
                        calls.fetch_add(1, Ordering::SeqCst);
                        true
                    }
                }),
            ));
            let (mut coordinator, _) = EpochCoordinator::collection_fixture(&case_root);
            coordinator.fixture_invalidation_reports(&case_root);
            let members = coordinator.fixture_invalidation_requester();
            let host = super::run_sessions_fixture(
                inputs,
                coordinator,
                None,
                tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
            );
            tokio::pin!(host);
            tokio::select! {
                result = &mut host => panic!("Host ended before initial exchange: {}", result.unwrap_err()),
                ready = tokio::time::timeout(Duration::from_secs(5), seen_rx) => ready.unwrap().unwrap(),
            }
            members.send(Some(EpochFault::MemberExited(None))).unwrap();
            let _ = tokio::time::timeout(Duration::from_secs(5), &mut host)
                .await
                .unwrap();
            drop(peer);
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        assert_eq!(early_calls.load(Ordering::SeqCst), 0);

        // Case 2: connected, ready session stays healthy past threshold — reset fires once.
        let healthy_calls = Arc::new(AtomicUsize::new(0));
        {
            let (reset_tx, reset_rx) = tokio::sync::oneshot::channel();
            let reset_notify = Mutex::new(Some(reset_tx));
            let peer = CorePeer::start(|seen, _| exchange(seen, 1, &[])).await;
            let case_root = root.join("healthy");
            std::fs::create_dir_all(&case_root).unwrap();
            let mut inputs = loopback_session_inputs(&case_root, &peer.url);
            inputs.healthy_backoff_reset_hook = Some((
                Duration::from_millis(50),
                Arc::new({
                    let calls = Arc::clone(&healthy_calls);
                    move || {
                        calls.fetch_add(1, Ordering::SeqCst);
                        if let Some(tx) = reset_notify.lock().unwrap().take() {
                            let _ = tx.send(());
                        }
                        true
                    }
                }),
            ));
            let (mut coordinator, _) = EpochCoordinator::collection_fixture(&case_root);
            coordinator.fixture_invalidation_reports(&case_root);
            let members = coordinator.fixture_invalidation_requester();
            let host = super::run_sessions_fixture(
                inputs,
                coordinator,
                None,
                tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
            );
            tokio::pin!(host);
            tokio::select! {
                result = &mut host => panic!("Host ended before healthy reset: {}", result.unwrap_err()),
                fired = tokio::time::timeout(Duration::from_secs(5), reset_rx) => fired.unwrap().unwrap(),
            }
            members.send(Some(EpochFault::MemberExited(None))).unwrap();
            let _ = tokio::time::timeout(Duration::from_secs(5), &mut host)
                .await
                .unwrap();
            drop(peer);
        }
        assert_eq!(healthy_calls.load(Ordering::SeqCst), 1);
        let _ = std::fs::remove_dir_all(&root);
    }
}
