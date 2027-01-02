//! Epoch fault taxonomy, incarnation bindings, failure/fence signals, and watched tasks (Rank 4).
//!
//! Strictly below `sandbox_bridge`, `environment_provider`, `openshell_client`, `docker_ingress`,
//! `stop_verifier`, and `epoch_coordinator`.

// Owner of Epoch fence latch and member failure signal locks.
#![allow(clippy::disallowed_types)]

use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use opentelemetry::{Context, KeyValue};
use tokio::task::AbortHandle;

use crate::contract::{
    MemberFailure, MemberFailureSubject, MemberObservation, MemberProofKind,
    StorageAttachmentRequest,
};

pub const OPENKIT_NANOHOST_SLICE: &str = "openkit-nanohost.slice";
pub const STARTUP_READINESS_HARD_LIMIT: Duration = Duration::from_secs(120);
pub const GATEWAY_HEALTH_INTERVAL: Duration = Duration::from_secs(15);
pub const GATEWAY_HEALTH_TIMEOUT: Duration = Duration::from_secs(10);
pub const GATEWAY_HEALTH_IDLE_FENCE_LIMIT: Duration = Duration::from_secs(90);
/// Running Workers depend directly on `openshell-gateway` (`OpenSandboxBridge` `ForwardTcp` and
/// `ExecSandbox`); 300 s matches `sandbox.run` in the shared contract and outlasts slow-disk image writes
/// while fencing a truly stuck Gateway within the creation deadline (`A-FLT-37`).
pub const GATEWAY_HEALTH_ACTIVE_FENCE_LIMIT: Duration = Duration::from_secs(300);
pub const GATEWAY_HEALTH_SUSPICION_THRESHOLD: u32 = 2;
#[cfg_attr(not(test), allow(dead_code))]
pub const REFERENCE_IMPORT_CLEANUP_PROVED_FAILURE: &str =
    "reference.import carrier write failed; Sandbox absence proved";

pub(super) const MEMBER_ROLE_BY_START_INDEX: [MemberFailureSubject; 4] = [
    MemberFailureSubject::Containerd,
    MemberFailureSubject::Slirp4netns,
    MemberFailureSubject::Dockerd,
    MemberFailureSubject::OpenShellGateway,
];

/// Classifies one `try_wait` result for the child at this start-order index.
pub(super) fn member_failure_from_child_wait(
    index: usize,
    waited: io::Result<Option<std::process::ExitStatus>>,
) -> Option<MemberFailure> {
    let subject = MEMBER_ROLE_BY_START_INDEX
        .get(index)
        .copied()
        .unwrap_or(MemberFailureSubject::Unknown);
    let observation = match waited {
        Ok(None) => return None,
        Ok(Some(status)) => observation_from_exit_status(status),
        Err(_) => MemberObservation::ProofUnavailable(MemberProofKind::WaitError),
    };
    Some(MemberFailure::new(subject, observation))
}

/// Records only the failure class proved by the existing member observation.
pub(super) fn trace_member_failure(failure: &MemberFailure) {
    let kind = match failure.observation() {
        MemberObservation::ExitCode(_) => "exit-code",
        MemberObservation::Signal(_) => "signal",
        MemberObservation::Finished => "finished",
        MemberObservation::ProofUnavailable(_) => "proof-unavailable",
    };
    let mut observation = crate::observe::Observation::start(
        "nanohost.member.failure",
        &Context::new(),
        vec![
            KeyValue::new("openkit.member", failure.subject().token()),
            KeyValue::new("openkit.member.observation", kind),
        ],
        None,
    );
    observation.finish(false);
}

/// Closed certainty-loss points retained for an accepted sandbox create.
#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CreateCertaintyLossPoint {
    /// The Gateway create request did not produce a proved response.
    CreateRequestUnproved,
    /// The Gateway create response omitted a usable accepted identity.
    CreateResponseInvalid,
    /// A typed Ready observation could not be obtained.
    ReadyObservationUnproved,
    /// The accepted Sandbox entered the terminal Error phase.
    ReadyErrorPhase,
    /// The accepted Sandbox did not become Ready before the fixed deadline.
    ReadyTimeout,
}

#[cfg(test)]
impl CreateCertaintyLossPoint {
    /// Returns the exact private evidence literal for this certainty-loss point.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CreateRequestUnproved => "create-request-unproved",
            Self::CreateResponseInvalid => "create-response-invalid",
            Self::ReadyObservationUnproved => "ready-observation-unproved",
            Self::ReadyErrorPhase => "ready-error-phase",
            Self::ReadyTimeout => "ready-timeout",
        }
    }
}

/// Bounded private context for one uncertain sandbox create.
#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateUncertainty {
    pub(super) certainty_loss: CreateCertaintyLossPoint,
    pub(super) sandbox_lineage: String,
    pub(super) attempt_lineage: String,
    pub(super) elapsed_ms: u64,
}

/// Maps a proved exit onto the closed code or signal range.
///
/// A status outside those ranges is a wait proof failure, not a guessed code.
fn observation_from_exit_status(status: std::process::ExitStatus) -> MemberObservation {
    use std::os::unix::process::ExitStatusExt;
    if let Some(code) = status.code() {
        return match u8::try_from(code) {
            Ok(code) => MemberObservation::ExitCode(code),
            Err(_) => MemberObservation::ProofUnavailable(MemberProofKind::WaitError),
        };
    }
    if let Some(signal) = status.signal()
        && (1..=64).contains(&signal)
    {
        return MemberObservation::Signal(signal as u8);
    }
    MemberObservation::ProofUnavailable(MemberProofKind::WaitError)
}

/// Failure classes that invalidate the entire Runtime Epoch.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(test), allow(dead_code))]
pub enum EpochFault {
    /// At least one member failed during dependency-ordered startup.
    PartialStart,
    /// The outer NanoCore session of a ready epoch failed terminally.
    TerminalSession,
    /// A running epoch member exited or its liveness proof failed.
    ///
    /// `None` is an OpenShell or not-ready bridge failure whose member identity
    /// was not observed. `Some` is the monitor's first bounded observation.
    MemberExited(Option<MemberFailure>),
    /// Observed runtime identity does not match the active epoch.
    IdentityMismatch,
    /// Sandbox creation outcome cannot be proved.
    ///
    /// Only the test Create path raises it: a production Create settles its own request.
    #[cfg(test)]
    CreateOutcomeUncertain(CreateUncertainty),
    /// Sandbox deletion outcome cannot be proved.
    DeleteOutcomeUncertain,
}

/// Required whole-process response to an epoch fault.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(test), allow(dead_code))]
pub enum EpochAction {
    /// Stop the whole NanoHost process and its epoch members.
    TerminateProcess,
}

impl EpochFault {
    /// Returns the fail-closed action for this fault.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn action(&self) -> EpochAction {
        EpochAction::TerminateProcess
    }
}

/// The coordinator writes them. Stop observations borrow a snapshot of the original binding.
#[derive(Default)]
pub struct EpochIncarnationBindings {
    /// Per-incarnation admitted slots for concurrent live Sandboxes (r15, A2).
    #[cfg_attr(not(test), allow(dead_code))]
    pub admitted_slots: BTreeMap<String, SandboxIncarnation>,
    /// Configured physical slot capacity (0 or 1 defaults to 1).
    pub(super) max_slots: usize,
    /// Machine-derived default Sandbox count when Core does not set `nanohost.maxSandboxes`.
    pub(super) default_slots: usize,
    /// Machine-derived upper bound for concurrent Sandboxes on this Host.
    pub(super) machine_max_sandboxes: usize,
    #[cfg(test)]
    pub(super) stopped: BTreeMap<String, SandboxIncarnation>,
}

/// One Epoch-local original reservation, held even when the provider reply is lost.
#[derive(Clone)]
pub struct SandboxIncarnation {
    pub id: String,
    pub original_request: String,
    pub attempt: String,
    pub storage: StorageAttachmentRequest,
    pub native_id: Option<String>,
    pub stop_deadline: Option<Instant>,
}

/// Wakes the outer session when the member monitor or control owner closes the Epoch (R7 / B3).
///
/// Reads ONLY the single shared `EpochCancelToken` permit object across notification, admission,
/// and readiness consumption — zero separate `failed` or `epoch` flags.
/// `commit_gate` serializes failure publication with readiness consumption commit brackets.
#[derive(Clone)]
pub struct MemberFailureSignal {
    commit_gate: Arc<Mutex<()>>,
    /// R7 / H-P4: THE ONE Epoch permit object closed atomically by whoever observes failure first
    /// (monitor thread, worker fault, or HostControl).
    epoch_cancel: crate::exec_core::EpochCancelToken,
}

impl MemberFailureSignal {
    pub(super) fn with_cancel_token(epoch_cancel: crate::exec_core::EpochCancelToken) -> Self {
        Self {
            commit_gate: Arc::new(Mutex::new(())),
            epoch_cancel,
        }
    }

    pub fn epoch_cancel_token(&self) -> crate::exec_core::EpochCancelToken {
        self.epoch_cancel.clone()
    }

    pub(super) fn fail(&self) {
        // Close the single shared Epoch permit lock-free BEFORE notifying waiters or fencing members
        // (R7 / H-P4 / R2-4 CR2 Rule 8).
        self.epoch_cancel.invalidate("nanohost epoch member failed");
    }

    pub fn is_failed(&self) -> bool {
        self.epoch_cancel.is_invalidated()
    }

    /// Reads the single Epoch permit in the same order as a readiness consumption permit.
    ///
    /// The gate is released before the caller performs network I/O.
    pub fn observed_failed(&self) -> bool {
        let _gate = self
            .commit_gate
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        self.epoch_cancel.is_invalidated()
    }

    /// Permits marker removal only while the single shared Epoch permit is still open (U6).
    pub fn begin_consumption(&self) -> Result<(), ()> {
        let _gate = self
            .commit_gate
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if self.epoch_cancel.is_invalidated() {
            return Err(());
        }
        Ok(())
    }

    /// Applies `commit` only while the single shared Epoch permit is still open (U6).
    ///
    /// `commit` must not perform filesystem or network I/O. `Err(())` means the
    /// Epoch permit was invalidated after `begin_consumption` and `commit` did not run.
    pub fn finish_consumption<T>(&self, commit: impl FnOnce() -> T) -> Result<T, ()> {
        let _gate = self
            .commit_gate
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if self.epoch_cancel.is_invalidated() {
            return Err(());
        }
        Ok(commit())
    }

    /// Resolves when the single shared Epoch permit is invalidated, including an invalidation
    /// that won the race before this wait subscribed.
    pub async fn cancelled(&self) {
        self.epoch_cancel.wait_invalidated().await;
    }
}

/// Completion latch resolved strictly AFTER `fence_initiated` has written `fence-started`
/// and started member teardown (separate from the single `EpochCancelToken` permit, R7).
#[derive(Clone, Default)]
pub struct FenceCompletionLatch {
    inner: Arc<FenceCompletionInner>,
}

#[derive(Default)]
struct FenceCompletionInner {
    done: AtomicBool,
    notify: tokio::sync::Notify,
}

impl FenceCompletionLatch {
    pub fn new() -> Self {
        Self::default()
    }

    pub(super) fn mark_done(&self) {
        self.inner.done.store(true, Ordering::SeqCst);
        self.inner.notify.notify_waiters();
    }

    pub async fn wait(&self) {
        loop {
            let notified = self.inner.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.inner.done.load(Ordering::SeqCst) {
                return;
            }
            notified.await;
        }
    }
}

/// Opens a fixed virtual process entry relative to the retained incarnation, including its exe link.
fn open_process_entry(process: &File, entry: &std::ffi::CStr) -> Option<File> {
    // SAFETY: the directory remains owned, the entry is a fixed NUL-terminated name,
    // and a successful call transfers one new descriptor into File ownership.
    let fd = unsafe {
        libc::openat(
            process.as_raw_fd(),
            entry.as_ptr(),
            libc::O_RDONLY | libc::O_CLOEXEC,
        )
    };
    (fd >= 0).then(|| unsafe { File::from_raw_fd(fd) })
}

/// Reads only a bounded kernel cgroup membership projection, with no retained path text.
pub fn read_process_cgroup(process: &File) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    open_process_entry(process, c"cgroup")?
        .take(8193)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() <= 8192).then_some(bytes)
}

/// Shares an existing join handle only for diagnostics; liveness remains its abort handle.
///
/// A completed join is consumed once, never cached. Reading it cannot choose a
/// member fault, wait for completion, or add a second task to supervision.
pub struct WatchedTask<T> {
    abort: AbortHandle,
    join: Arc<Mutex<Option<tokio::task::JoinHandle<T>>>>,
}

impl<T> Clone for WatchedTask<T> {
    fn clone(&self) -> Self {
        Self {
            abort: self.abort.clone(),
            join: Arc::clone(&self.join),
        }
    }
}

impl<T> WatchedTask<T> {
    /// Retains the original task identity and join ownership without another runner.
    pub fn new(join: tokio::task::JoinHandle<T>) -> Self {
        Self {
            abort: join.abort_handle(),
            join: Arc::new(Mutex::new(Some(join))),
        }
    }

    /// Uses exactly the prior abort-handle completion proof.
    pub fn is_finished(&self) -> bool {
        self.abort.is_finished()
    }

    pub fn abort_handle(&self) -> tokio::task::AbortHandle {
        self.abort.clone()
    }

    /// Preserves the existing abort operation; callers separately log their intent.
    pub fn abort(&self) {
        self.abort.abort();
    }

    /// Requests cancellation and awaits the watched task's termination bounded by `deadline` (R2-5).
    pub(super) async fn abort_and_join(
        &self,
        member: Option<MemberFailureSubject>,
        deadline: std::time::Instant,
    ) -> Result<(), &'static str> {
        self.abort.abort();
        let join = self.join.lock().unwrap_or_else(|e| e.into_inner()).take();
        if self.abort.is_finished() {
            if let Some(join) = join
                && let Err(error) = join.await
                && let Some(member) = member
            {
                let outcome = if error.is_panic() {
                    "panicked"
                } else {
                    "cancelled"
                };
                record_task_outcome(member, outcome, "none");
            }
            return Ok(());
        }
        let wait = async {
            if let Some(join) = join {
                if let Err(error) = join.await
                    && let Some(member) = member
                {
                    let outcome = if error.is_panic() {
                        "panicked"
                    } else {
                        "cancelled"
                    };
                    record_task_outcome(member, outcome, "none");
                }
            } else {
                while !self.abort.is_finished() {
                    tokio::task::yield_now().await;
                }
            }
        };
        crate::exec_core::ExecDeadline::from_std_deadline(deadline)
            .run_cancellable(wait)
            .await
            .map_err(|_| "standing_monitor_join_timed_out")
    }

    /// Observes only a ready JoinError, without waiting, catching panics or reading payloads.
    pub(super) fn record_join_failure(&self, member: MemberFailureSubject) {
        if self.is_finished() {
            let mut context = std::task::Context::from_waker(std::task::Waker::noop());
            let _ = self.poll_completion(&mut context, member);
        }
    }

    /// Delegates to the same join for startup and the nonblocking diagnostic observation.
    pub(super) fn poll_completion(
        &self,
        context: &mut std::task::Context<'_>,
        member: MemberFailureSubject,
    ) -> std::task::Poll<()> {
        let Ok(mut slot) = self.join.try_lock() else {
            if self.is_finished() {
                return std::task::Poll::Ready(());
            }
            context.waker().wake_by_ref();
            return std::task::Poll::Pending;
        };
        let Some(join) = slot.as_mut() else {
            return std::task::Poll::Ready(());
        };
        let std::task::Poll::Ready(result) =
            std::future::Future::poll(std::pin::Pin::new(join), context)
        else {
            return std::task::Poll::Pending;
        };
        slot.take();
        drop(slot);
        if let Err(error) = result {
            let outcome = if error.is_panic() {
                "panicked"
            } else {
                "cancelled"
            };
            record_task_outcome(member, outcome, "none");
        }
        std::task::Poll::Ready(())
    }
}

/// Logs a producer's actual return without raw error text or authority-bearing fields.
pub fn record_task_return(member: MemberFailureSubject, error_kind: Option<&str>) {
    record_task_outcome(
        member,
        if error_kind.is_some() {
            "returned-err"
        } else {
            "returned-ok"
        },
        error_kind.unwrap_or("none"),
    );
}

/// Records an actual owner abort request, not proof that cancellation completed.
pub fn record_task_abort(member: MemberFailureSubject) {
    let _ = writeln!(
        io::stderr().lock(),
        "nanohost watched task abort member={} action=requested",
        member.token()
    );
}

/// Uses the existing private journal path; sink failure cannot choose a member fault.
fn record_task_outcome(member: MemberFailureSubject, outcome: &str, error_kind: &str) {
    let _ = writeln!(
        io::stderr().lock(),
        "nanohost watched task outcome member={} outcome={outcome} error_kind={error_kind}",
        member.token()
    );
}

#[cfg(test)]
mod fixtures;
