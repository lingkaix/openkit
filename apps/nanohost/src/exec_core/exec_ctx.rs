//! Single end-to-end execution context (`ExecCtx`) for the Host execution re-cut (D5 / EP3).
//!
//! All cancellation, absolute deadline, and Epoch-invalidation signals converge here.
//! Every inner client and subprocess takes `&ExecCtx` and derives remaining timeouts
//! exclusively from `ExecCtx::remaining()`, with no independent timers outside this module.

// Owner of ExecCtx clocks, pgid command factory, named Epoch threads, and cancellation locks.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::ffi::OsStr;
use std::fmt;
use std::future::Future;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, ExitStatus};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use tokio::sync::Notify;

use super::capabilities::AttemptId;

/// Monotonic clock source bound into `HostControl`, `ExecCtx`, and the witness harness.
pub trait Clock: Send + Sync {
    /// Returns the current monotonic `Instant`.
    fn now(&self) -> Instant;

    /// Returns elapsed monotonic milliseconds since the clock's epoch origin.
    fn now_ms(&self) -> u64;

    /// Returns a notification handle that fires when a manual clock advances (None for real time).
    fn tick_notify(&self) -> Option<Arc<Notify>> {
        None
    }
}

fn system_clock_now() -> Instant {
    if tokio::runtime::Handle::try_current().is_ok() {
        tokio::time::Instant::now().into_std()
    } else {
        Instant::now()
    }
}

/// Production monotonic clock backed by `std::time::Instant::now()` (or Tokio's paused clock in tests).
pub struct SystemClock {
    origin: Instant,
}

impl SystemClock {
    /// Creates a new `SystemClock` anchored at the current instant.
    pub fn new() -> Self {
        Self {
            origin: system_clock_now(),
        }
    }

    /// Returns the current Tokio monotonic instant (clock owner boundary).
    pub fn tokio_now() -> tokio::time::Instant {
        tokio::time::Instant::now()
    }

    /// Returns the current standard monotonic instant (clock owner boundary).
    pub fn std_now() -> Instant {
        Instant::now()
    }

    /// Returns the current wall-clock timestamp (clock owner boundary).
    pub fn wall_now() -> std::time::SystemTime {
        std::time::SystemTime::now()
    }
}

impl Default for SystemClock {
    fn default() -> Self {
        Self::new()
    }
}

impl Clock for SystemClock {
    fn now(&self) -> Instant {
        system_clock_now()
    }

    fn now_ms(&self) -> u64 {
        system_clock_now()
            .saturating_duration_since(self.origin)
            .as_millis() as u64
    }
}

/// Deterministic controllable monotonic clock for unit tests and W1..W8 witnesses.
#[cfg_attr(not(test), allow(dead_code))]
pub struct ManualClock {
    origin: Instant,
    elapsed_ms: Mutex<u64>,
    notify: Arc<Notify>,
}

#[cfg_attr(not(test), allow(dead_code))]
impl ManualClock {
    /// Creates a `ManualClock` starting at `initial_ms` elapsed from an internal origin.
    pub fn new(initial_ms: u64) -> Self {
        Self {
            origin: Instant::now(),
            elapsed_ms: Mutex::new(initial_ms),
            notify: Arc::new(Notify::new()),
        }
    }

    /// Advances the manual clock by `delta` and wakes all sleepers bound to it.
    pub fn advance(&self, delta: Duration) {
        let add_ms = delta.as_millis() as u64;
        let mut guard = self
            .elapsed_ms
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = guard.saturating_add(add_ms);
        drop(guard);
        self.notify.notify_waiters();
    }

    /// Advances the manual clock by `delta_ms` milliseconds.
    pub fn advance_ms(&self, delta_ms: u64) {
        self.advance(Duration::from_millis(delta_ms));
    }

    /// Returns the clock's origin `Instant`.
    pub fn origin(&self) -> Instant {
        self.origin
    }
}

impl Clock for ManualClock {
    fn now(&self) -> Instant {
        let ms = *self
            .elapsed_ms
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        self.origin + Duration::from_millis(ms)
    }

    fn now_ms(&self) -> u64 {
        *self
            .elapsed_ms
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn tick_notify(&self) -> Option<Arc<Notify>> {
        Some(Arc::clone(&self.notify))
    }
}

/// Admission-time execution budget combining contract class cap, spec user limit,
/// and optional Core owner expiry with transit deducted (Delta 1 D5).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct OwnerBudget {
    /// Static class ceiling from `docs/core/nanohost-object-contract.json` `deadlinesMs`.
    pub class_cap_ms: u64,
    /// Optional per-spec user limit (for example `image.build` `timeLimitSeconds * 1000`).
    pub spec_user_limit_ms: Option<u64>,
    /// Optional Core owner remaining budget with transit deducted (frozen for format batch).
    pub core_owner_remaining_ms: Option<u64>,
}

impl OwnerBudget {
    /// Creates an `OwnerBudget` from class cap, optional spec limit, and optional Core remaining budget.
    pub const fn new(
        class_cap_ms: u64,
        spec_user_limit_ms: Option<u64>,
        core_owner_remaining_ms: Option<u64>,
    ) -> Self {
        Self {
            class_cap_ms,
            spec_user_limit_ms,
            core_owner_remaining_ms,
        }
    }

    /// Returns `min(class_cap_ms, spec_user_limit_ms, core_owner_remaining_ms)` in milliseconds.
    pub fn effective_budget_ms(&self) -> u64 {
        let mut bound = self.class_cap_ms;
        if let Some(user_ms) = self.spec_user_limit_ms {
            bound = bound.min(user_ms);
        }
        if let Some(core_ms) = self.core_owner_remaining_ms {
            bound = bound.min(core_ms);
        }
        bound
    }

    /// Anchors an absolute monotonic deadline at admission (`admitted_at + effective_budget_ms`).
    pub fn deadline_from(&self, admitted_at: Instant) -> Instant {
        admitted_at + Duration::from_millis(self.effective_budget_ms())
    }

    /// Tightens (never extends) an existing deadline using an updated remaining budget.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) fn tighten(current_deadline: Instant, now: Instant, updated: &Self) -> Instant {
        current_deadline.min(updated.deadline_from(now))
    }
}

/// Why an `ExecCtx` stopped authorizing further work.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ExecAbortReason {
    /// The owning attempt was cancelled (for example `desired_absent` / `T13` / `T12` / `T22`).
    Cancelled,
    /// The attempt's single end-to-end monotonic deadline elapsed.
    DeadlineExceeded,
    /// The Host physical Epoch was invalidated; all child attempts abort immediately.
    EpochFailed,
}

impl fmt::Display for ExecAbortReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Cancelled => f.write_str("attempt cancelled"),
            Self::DeadlineExceeded => f.write_str("execution deadline exceeded"),
            Self::EpochFailed => f.write_str("host epoch invalidated"),
        }
    }
}

impl std::error::Error for ExecAbortReason {}

/// Constructs a `Command` placed in its own process group (`process_group(0)`) via the single
/// `exec_ctx` process boundary (SC7 / H-P3 / R5).
#[allow(dead_code)]
impl ExecCtx {
    pub fn command_pgid(program: impl AsRef<OsStr>) -> Command {
        command_pgid(program)
    }

    pub async fn sleep_async_step(step: Duration) {
        sleep_async_step(step).await
    }

    pub fn sleep_blocking_step(step: Duration) {
        sleep_blocking_step(step)
    }

    pub fn spawn_epoch_thread<F, T>(name: &str, f: F) -> std::io::Result<std::thread::JoinHandle<T>>
    where
        F: FnOnce() -> T + Send + 'static,
        T: Send + 'static,
    {
        spawn_epoch_thread(name, f)
    }
}

pub fn command_pgid(program: impl AsRef<OsStr>) -> Command {
    let mut cmd = Command::new(program);
    cmd.process_group(0);
    cmd
}

/// Runs one fixed `/usr/bin/systemctl` command under `deadline`, capturing bounded UTF-8 stdout
/// via a non-blocking pipe and killing the child process group on any error or timeout.
pub(crate) fn run_bounded_systemctl(
    args: &[&str],
    deadline: Instant,
    max_stdout_bytes: usize,
) -> Option<String> {
    use std::io::Read;
    use std::os::fd::AsRawFd;
    use std::process::Stdio;

    if Instant::now() >= deadline {
        return None;
    }
    let mut cmd = command_pgid("/usr/bin/systemctl");
    cmd.env_clear()
        .env("LC_ALL", "C")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let bound = ExecDeadline::from_std_deadline(deadline);
    let mut registered = bound.spawn_pgid(&mut cmd).ok()?.ok()?;
    let mut output = match registered.take_stdout() {
        Some(stdout) => stdout,
        None => {
            let _ = registered.kill_and_reap();
            return None;
        }
    };
    let read_result = (|| -> Option<String> {
        // SAFETY: fcntl acts on our owned pipe descriptor; O_NONBLOCK changes no owner.
        if unsafe { libc::fcntl(output.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) } < 0 {
            return None;
        }
        let mut bytes = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            if Instant::now() >= deadline {
                return None;
            }
            match output.read(&mut chunk) {
                Ok(0) => break,
                Ok(count) => {
                    bytes.extend_from_slice(&chunk[..count]);
                    if bytes.len() > max_stdout_bytes {
                        return None;
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    sleep_blocking_step(Duration::from_millis(5));
                }
                Err(_) => return None,
            }
        }
        String::from_utf8(bytes).ok()
    })();
    drop(output);
    match read_result {
        Some(text) => match registered.wait_blocking() {
            Ok(status) if status.success() => Some(text),
            _ => None,
        },
        None => {
            let _ = registered.kill_and_reap();
            None
        }
    }
}

/// Sleeps a blocking caller for a bounded poll step via `exec_ctx` (SC3).
pub fn sleep_blocking_step(step: Duration) {
    std::thread::sleep(step);
}

/// Sleeps an async caller for a bounded poll step via `exec_ctx` (SC3).
pub async fn sleep_async_step(step: Duration) {
    tokio::time::sleep(step).await;
}

/// Unconditionally SIGKILLs `-pgid`, reaps any direct children in the group, and waits
/// until `kill(-pgid, 0)` returns `ESRCH` (H-P3). Returns `true` iff the entire process
/// group is proved empty; `false` if emptiness could not be proved within the bounded wait.
pub(super) fn reap_process_group_until_empty(pgid: libc::pid_t) -> bool {
    if pgid <= 1 {
        return true;
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        // SAFETY: sending SIGKILL to a recorded child process group owned by this attempt.
        let rc = unsafe { libc::kill(-pgid, libc::SIGKILL) };
        if rc == -1 {
            match std::io::Error::last_os_error().raw_os_error() {
                Some(libc::ESRCH) => return true,
                Some(libc::EPERM) => return false,
                _ => {}
            }
        }
        // Reap any direct zombie children that belonged to this process group.
        loop {
            let mut status: libc::c_int = 0;
            // SAFETY: non-blocking waitpid for any direct child in owned process group `pgid`.
            let waited = unsafe { libc::waitpid(-pgid, &mut status, libc::WNOHANG) };
            if waited <= 0 {
                break;
            }
        }
        // SAFETY: signal 0 probes whether any process remains in process group `pgid`.
        if unsafe { libc::kill(-pgid, 0) } == -1
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
        {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct RegisteredPid {
    pid: libc::pid_t,
    pgid: Option<libc::pid_t>,
}

impl RegisteredPid {
    fn kill(self) {
        // Prefer process-group SIGKILL when the child owns a process group; otherwise signal PID.
        if let Some(pgid) = self.pgid
            && pgid > 1
        {
            // SAFETY: sending SIGKILL to a recorded child process group owned by this attempt.
            let _ = unsafe { libc::kill(-pgid, libc::SIGKILL) };
        }
        if self.pid > 1 {
            // SAFETY: sending SIGKILL to a recorded child PID owned by this attempt.
            let _ = unsafe { libc::kill(self.pid, libc::SIGKILL) };
        }
    }
}

static NEXT_EPOCH_CANCEL_ID: AtomicU64 = AtomicU64::new(1);

enum PidKillerCmd {
    RegisterEpochAttempt {
        epoch_id: u64,
        state: Weak<AttemptCancelState>,
    },
    KillAttempt(Arc<AttemptCancelState>),
    KillEpoch(u64),
}

fn enqueue_pid_killer(cmd: PidKillerCmd) {
    static PID_KILLER_TX: OnceLock<std::sync::mpsc::Sender<PidKillerCmd>> = OnceLock::new();
    let tx = PID_KILLER_TX.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<PidKillerCmd>();
        let _ = std::thread::Builder::new()
            .name("nanohost-pid-killer".to_owned())
            .spawn(move || {
                let mut by_epoch: std::collections::HashMap<u64, Vec<Weak<AttemptCancelState>>> =
                    std::collections::HashMap::new();
                while let Ok(cmd) = rx.recv() {
                    match cmd {
                        PidKillerCmd::RegisterEpochAttempt { epoch_id, state } => {
                            let list = by_epoch.entry(epoch_id).or_default();
                            list.retain(|w| w.strong_count() > 0);
                            list.push(state);
                        }
                        PidKillerCmd::KillAttempt(state) => {
                            state.kill_all_registered();
                        }
                        PidKillerCmd::KillEpoch(epoch_id) => {
                            if let Some(states) = by_epoch.remove(&epoch_id) {
                                for weak in states {
                                    if let Some(state) = weak.upgrade() {
                                        state.kill_all_registered();
                                    }
                                }
                            }
                        }
                    }
                }
            });
        tx
    });
    let _ = tx.send(cmd);
}

struct EpochCancelInner {
    epoch_id: u64,
    invalidated: AtomicBool,
    /// Shared lock-free Epoch material revocation flag (U6 / U7): set BEFORE notifying waiters.
    material_revoked: Arc<AtomicBool>,
    /// Set atomically by workers on `register_child` so `close` only messages the killer when needed.
    has_registered_pids: AtomicBool,
    /// First latched cause of Epoch close (U6).
    first_cause: OnceLock<String>,
    /// Direct monitor wake hook installed once by `EpochCoordinator` (U6, lock-free `OnceLock`).
    #[allow(clippy::type_complexity)]
    monitor_wake: OnceLock<Arc<dyn Fn(&str) + Send + Sync>>,
    /// Active outer-session liveness trip hook installed by `SessionLiveness::new` (R2-4 C1).
    /// Invoked synchronously inside `EpochCancelInner::close` BEFORE notifying waiters or fencing
    /// so every session generation sees end before any cleanup or await.
    #[allow(clippy::type_complexity)]
    session_end_hook: tokio::sync::watch::Sender<Option<Arc<dyn Fn() + Send + Sync>>>,
    monitor_woken: AtomicBool,
    notify: Notify,
}

impl Default for EpochCancelInner {
    fn default() -> Self {
        Self {
            epoch_id: NEXT_EPOCH_CANCEL_ID.fetch_add(1, Ordering::Relaxed),
            invalidated: AtomicBool::new(false),
            material_revoked: Arc::new(AtomicBool::new(false)),
            has_registered_pids: AtomicBool::new(false),
            first_cause: OnceLock::new(),
            monitor_wake: OnceLock::new(),
            session_end_hook: tokio::sync::watch::channel(None).0,
            monitor_woken: AtomicBool::new(false),
            notify: Notify::new(),
        }
    }
}

impl EpochCancelInner {
    /// Single Epoch close sequence (U6 / U8 / R2-4 C1):
    /// 1. Record first cause (lock-free `OnceLock`).
    /// 2. Mark all Epoch material revoked (lock-free atomic store).
    /// 3. Close Epoch permits (`invalidated = true`), trip the active session liveness latch
    ///    synchronously, and enqueue off-loop child-PID kill if any.
    /// 4. Wake async waiters and the Epoch monitor directly (zero mutexes, zero syscalls inline).
    fn close(&self, reason: String) {
        let _ = self.first_cause.set(reason.clone());
        self.material_revoked.store(true, Ordering::SeqCst);
        let was_already_closed = self.invalidated.swap(true, Ordering::SeqCst);
        let session_hook = self.session_end_hook.borrow().clone();
        if let Some(hook) = session_hook {
            hook();
        }
        if self.has_registered_pids.load(Ordering::SeqCst) {
            enqueue_pid_killer(PidKillerCmd::KillEpoch(self.epoch_id));
        }
        #[cfg(test)]
        {
            super::test_points::record_epoch_close_observation(
                super::test_points::EpochCloseObservation {
                    cause: self
                        .first_cause
                        .get()
                        .cloned()
                        .unwrap_or_else(|| reason.clone()),
                    permit_closed_before_notify: self.invalidated.load(Ordering::SeqCst),
                    material_revoked_before_notify: self.material_revoked.load(Ordering::SeqCst),
                },
            );
            super::test_points::hit_epoch_close_notification_blocking();
        }
        self.notify.notify_waiters();
        if !was_already_closed
            && let Some(wake) = self.monitor_wake.get()
            && !self.monitor_woken.swap(true, Ordering::SeqCst)
        {
            let first = self
                .first_cause
                .get()
                .map(String::as_str)
                .unwrap_or(reason.as_str());
            wake(first);
        }
    }
}

/// Single Epoch close owner (U6, non-`Clone`, non-`Default`, non-`Deserialize`).
///
/// One `close(reason)` closes permits, marks all Epoch material revoked, records the first
/// cause, and wakes the monitor in one atomic step.
pub struct EpochOwner {
    inner: Arc<EpochCancelInner>,
    _sealed: (),
}

#[allow(dead_code)]
impl EpochOwner {
    /// Creates an `EpochOwner` backed by an existing `EpochCancelToken`.
    pub(super) fn from_token(token: &EpochCancelToken) -> Self {
        Self {
            inner: Arc::clone(&token.inner),
            _sealed: (),
        }
    }

    /// Closes this Epoch atomically (U6): revokes material, closes permits, records first cause,
    /// and wakes the monitor directly.
    pub fn close(&self, reason: impl Into<String>) {
        self.inner.close(reason.into());
    }

    /// Returns true once this Epoch has been closed.
    pub(super) fn is_closed(&self) -> bool {
        self.inner.invalidated.load(Ordering::SeqCst)
    }

    /// Returns the first recorded cause of Epoch close, if closed.
    pub fn cause(&self) -> Option<String> {
        self.inner.first_cause.get().cloned()
    }

    /// Returns the cloneable read/cancel token view sharing this owner's state.
    pub(super) fn cancel_token(&self) -> EpochCancelToken {
        EpochCancelToken {
            inner: Arc::clone(&self.inner),
        }
    }

    /// Returns the lock-free Epoch material revocation atomic flag (U7).
    pub(super) fn material_revoked_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.inner.material_revoked)
    }

    /// Installs the direct monitor wake hook invoked synchronously when `close(reason)` runs.
    pub fn attach_monitor_wake(&self, wake: Arc<dyn Fn(&str) + Send + Sync>) {
        let _ = self.inner.monitor_wake.set(Arc::clone(&wake));
        if self.inner.invalidated.load(Ordering::SeqCst)
            && !self.inner.monitor_woken.swap(true, Ordering::SeqCst)
        {
            let reason = self
                .inner
                .first_cause
                .get()
                .map(String::as_str)
                .unwrap_or("nanohost epoch invalidated");
            wake(reason);
        }
    }
}

/// Root Epoch cancellation handle; invalidation cascades via the single `EpochCancelInner::close`.
#[derive(Clone, Default)]
pub struct EpochCancelToken {
    inner: Arc<EpochCancelInner>,
}

impl EpochCancelToken {
    /// Creates a healthy root Epoch cancellation token.
    pub fn new() -> Self {
        Self::default()
    }

    /// Latches Epoch close monotonically, revoking material, waking attempts, and waking monitor.
    pub fn invalidate(&self, reason: impl Into<String>) {
        self.inner.close(reason.into());
    }

    /// Installs the direct monitor wake hook invoked synchronously on Epoch close (U6).
    pub fn attach_monitor_wake(&self, wake: Arc<dyn Fn(&str) + Send + Sync>) {
        EpochOwner::from_token(self).attach_monitor_wake(wake);
    }

    /// Installs the active outer-session liveness trip hook invoked synchronously on Epoch close
    /// before any member cleanup or await (R2-4 C1). Register-then-read: if already invalidated,
    /// invokes `hook` immediately.
    pub fn set_session_end_hook(&self, hook: Arc<dyn Fn() + Send + Sync>) {
        self.inner
            .session_end_hook
            .send_replace(Some(Arc::clone(&hook)));
        if self.is_invalidated() {
            hook();
        }
    }

    /// Returns the lock-free Epoch material revocation flag (U7).
    pub(super) fn material_revoked_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.inner.material_revoked)
    }

    /// Awaits until this Epoch permit is invalidated (R7 / B3).
    pub async fn wait_invalidated(&self) {
        loop {
            let notified = self.inner.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.is_invalidated() {
                return;
            }
            notified.await;
        }
    }

    /// Returns true once the Epoch has been invalidated.
    pub fn is_invalidated(&self) -> bool {
        self.inner.invalidated.load(Ordering::SeqCst)
    }

    /// Returns the latched invalidation reason, if any.
    pub fn reason(&self) -> Option<String> {
        self.inner.first_cause.get().cloned()
    }
}

impl fmt::Debug for EpochCancelToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EpochCancelToken")
            .field("invalidated", &self.is_invalidated())
            .finish()
    }
}

struct AttemptCancelState {
    cancelled: AtomicBool,
    /// Lock-free material revocation flag flipped immediately on cancel or Epoch fail (U7).
    material_revoked: Arc<AtomicBool>,
    /// Set atomically by workers in `register_child` so `cancel()` only messages the killer when needed.
    has_pids: AtomicBool,
    /// Ensures this attempt is registered with the off-loop killer for its Epoch at most once.
    epoch_pid_registered: AtomicBool,
    notify: Notify,
    pids: Mutex<Vec<RegisteredPid>>,
}

impl AttemptCancelState {
    fn kill_all_registered(&self) {
        let snapshot: Vec<RegisteredPid> = {
            let guard = self
                .pids
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.clone()
        };
        for entry in snapshot {
            entry.kill();
        }
    }
}

/// Level-triggered per-attempt cancel handle owned by `HostControl` (never blocks, zero locks/I/O).
#[derive(Clone)]
pub struct AttemptCancelHandle {
    state: Arc<AttemptCancelState>,
}

impl AttemptCancelHandle {
    /// Creates an unarmed level-triggered cancel handle.
    pub fn new() -> Self {
        Self {
            state: Arc::new(AttemptCancelState {
                cancelled: AtomicBool::new(false),
                material_revoked: Arc::new(AtomicBool::new(false)),
                has_pids: AtomicBool::new(false),
                epoch_pid_registered: AtomicBool::new(false),
                notify: Notify::new(),
                pids: Mutex::new(Vec::new()),
            }),
        }
    }

    /// Returns the lock-free attempt material revocation flag (U7).
    pub(super) fn material_revoked_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.state.material_revoked)
    }

    /// Latches cancellation, flips lock-free material revocation flag, wakes async waiters, and
    /// enqueues off-loop SIGKILL for registered children (U7 / U8: zero mutexes, zero syscalls inline).
    pub fn cancel(&self) {
        self.state.material_revoked.store(true, Ordering::SeqCst);
        self.state.cancelled.store(true, Ordering::SeqCst);
        self.state.notify.notify_waiters();
        if self.state.has_pids.load(Ordering::SeqCst) {
            enqueue_pid_killer(PidKillerCmd::KillAttempt(Arc::clone(&self.state)));
        }
    }

    /// Marks this cancel handle closed after attempt exit (lock-free atomic store).
    pub fn close(&self) {
        self.state.material_revoked.store(true, Ordering::SeqCst);
    }

    /// Returns true if cancellation has been latched.
    pub fn is_cancelled(&self) -> bool {
        self.state.cancelled.load(Ordering::SeqCst)
    }
}

impl Default for AttemptCancelHandle {
    fn default() -> Self {
        Self::new()
    }
}

impl fmt::Debug for AttemptCancelHandle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AttemptCancelHandle")
            .field("cancelled", &self.is_cancelled())
            .finish()
    }
}

/// Shared execution-deadline core (clock, level-triggered cancel, Epoch latch, child PID registry).
/// Used internally by `ExecCtx` and by pre-Epoch bootstrap entry points
/// without minting an `AttemptId` outside `HostControl` (D4 / SC2).
#[derive(Clone)]
pub struct ExecDeadline {
    deadline_at: Instant,
    clock: Arc<dyn Clock>,
    cancel: AttemptCancelHandle,
    epoch: Option<EpochCancelToken>,
}

impl ExecDeadline {
    /// Creates an execution deadline bound to an existing clock, cancel handle, and Epoch latch.
    /// Zero locks (U8): cancellation and Epoch invalidation are observed via lock-free atomics/Notify.
    pub fn bind_deadline(
        deadline_at: Instant,
        clock: Arc<dyn Clock>,
        cancel: AttemptCancelHandle,
        epoch: EpochCancelToken,
    ) -> Self {
        Self {
            deadline_at,
            clock,
            cancel,
            epoch: Some(epoch),
        }
    }

    /// Creates a pre-Epoch or standalone deadline scope using `SystemClock` without allocating
    /// a second `EpochCancelToken` (SC8).
    pub fn from_std_deadline(deadline_at: Instant) -> Self {
        Self {
            deadline_at,
            clock: Arc::new(SystemClock::new()),
            cancel: AttemptCancelHandle::new(),
            epoch: None,
        }
    }

    /// Creates an Epoch-bound deadline scope from a duration in milliseconds.
    pub fn from_ms(ms: u64, clock: Arc<dyn Clock>, epoch: EpochCancelToken) -> Self {
        Self::from_budget(OwnerBudget::new(ms, None, None), clock, epoch)
    }

    /// Creates an Epoch-bound deadline scope from a budget anchored at `clock.now()`.
    pub fn from_budget(
        budget: OwnerBudget,
        clock: Arc<dyn Clock>,
        epoch: EpochCancelToken,
    ) -> Self {
        let deadline_at = budget.deadline_from(clock.now());
        Self::bind_deadline(deadline_at, clock, AttemptCancelHandle::new(), epoch)
    }

    /// Returns the absolute monotonic deadline.
    pub const fn deadline_at(&self) -> Instant {
        self.deadline_at
    }

    /// Returns the remaining monotonic budget (`Duration::ZERO` once expired).
    pub fn remaining(&self) -> Duration {
        self.deadline_at.saturating_duration_since(self.clock.now())
    }

    /// Checks Epoch health, level-triggered cancellation, and absolute deadline in priority order.
    pub fn check(&self) -> Result<(), ExecAbortReason> {
        if self
            .epoch
            .as_ref()
            .is_some_and(EpochCancelToken::is_invalidated)
        {
            return Err(ExecAbortReason::EpochFailed);
        }
        if self.cancel.is_cancelled() {
            return Err(ExecAbortReason::Cancelled);
        }
        if self.clock.now() >= self.deadline_at {
            return Err(ExecAbortReason::DeadlineExceeded);
        }
        Ok(())
    }

    /// Awaits until this deadline scope aborts (by Epoch failure, cancel, or deadline expiry).
    pub async fn wait_until_aborted(&self) -> ExecAbortReason {
        loop {
            let notified = self.cancel.state.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let epoch_notified = async {
                match self.epoch.as_ref() {
                    Some(ep) => ep.wait_invalidated().await,
                    None => std::future::pending().await,
                }
            };
            tokio::pin!(epoch_notified);
            if let Some(clock_notify) = self.clock.tick_notify() {
                let tick = clock_notify.notified();
                tokio::pin!(tick);
                tick.as_mut().enable();
                if let Err(reason) = self.check() {
                    return reason;
                }
                tokio::select! {
                    biased;
                    () = &mut epoch_notified => {}
                    () = &mut notified => {}
                    () = &mut tick => {}
                }
            } else {
                if let Err(reason) = self.check() {
                    return reason;
                }
                let sleep_target = tokio::time::Instant::from_std(self.deadline_at);
                tokio::select! {
                    biased;
                    () = &mut epoch_notified => {}
                    () = &mut notified => {}
                    () = tokio::time::sleep_until(sleep_target) => {}
                }
            }
        }
    }

    /// Runs an async future bounded by this deadline scope's cancel token, Epoch latch, and deadline.
    pub async fn run_cancellable<F, T>(&self, fut: F) -> Result<T, ExecAbortReason>
    where
        F: Future<Output = T>,
    {
        self.check()?;
        tokio::pin!(fut);
        let abort = self.wait_until_aborted();
        tokio::pin!(abort);
        tokio::select! {
            biased;
            reason = &mut abort => Err(reason),
            output = &mut fut => Ok(output),
        }
    }

    /// Sleeps for at most `max_wait`, bounded by `self.remaining()` and immediately waking on abort.
    pub async fn sleep_bounded(&self, max_wait: Duration) -> Result<(), ExecAbortReason> {
        self.check()?;
        let bound = max_wait.min(self.remaining());
        if bound.is_zero() {
            return self.check();
        }
        let target_instant = self.clock.now() + bound;
        loop {
            let notified = self.cancel.state.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let epoch_notified = async {
                match self.epoch.as_ref() {
                    Some(ep) => ep.wait_invalidated().await,
                    None => std::future::pending().await,
                }
            };
            tokio::pin!(epoch_notified);
            if let Some(clock_notify) = self.clock.tick_notify() {
                let tick = clock_notify.notified();
                tokio::pin!(tick);
                tick.as_mut().enable();
                self.check()?;
                if self.clock.now() >= target_instant {
                    return Ok(());
                }
                tokio::select! {
                    biased;
                    () = &mut epoch_notified => {}
                    () = &mut notified => {}
                    () = &mut tick => {}
                }
            } else {
                self.check()?;
                if self.clock.now() >= target_instant {
                    return Ok(());
                }
                let sleep_target = tokio::time::Instant::from_std(target_instant);
                tokio::select! {
                    biased;
                    () = &mut epoch_notified => {}
                    () = &mut notified => {}
                    () = tokio::time::sleep_until(sleep_target) => {}
                }
            }
        }
    }

    /// Spawns `command` in its own process group (`process_group(0)`) and registers it with this
    /// deadline scope (R5 / H-P3 / SC7). This is the single managed child-process primitive.
    pub fn spawn_pgid(
        &self,
        command: &mut std::process::Command,
    ) -> Result<std::io::Result<RegisteredChild>, ExecAbortReason> {
        self.spawn_pgid_notifying(command, None)
    }

    pub fn spawn_pgid_notifying(
        &self,
        command: &mut std::process::Command,
        on_spawned: Option<&AtomicBool>,
    ) -> Result<std::io::Result<RegisteredChild>, ExecAbortReason> {
        self.check()?;
        command.process_group(0);
        let child = match command.spawn() {
            Ok(child) => child,
            Err(err) => return Ok(Err(err)),
        };
        if let Some(flag) = on_spawned {
            flag.store(true, Ordering::SeqCst);
        }
        self.register_child(child, true).map(Ok)
    }

    /// Registers a spawned child process with this deadline scope so cancellation or Epoch invalidation
    /// kills it immediately; if already aborted, kills and reaps the child before returning `Err`.
    /// R4 / A15: if the process group cannot be proved empty (`ESRCH`), the registration is kept
    /// so `AttemptRuntime` retains responsibility until `ESRCH`.
    pub fn register_child(
        &self,
        mut child: Child,
        own_process_group: bool,
    ) -> Result<RegisteredChild, ExecAbortReason> {
        let pid = child.id() as libc::pid_t;
        let entry = RegisteredPid {
            pid,
            pgid: own_process_group.then_some(pid),
        };
        {
            let mut guard = self
                .cancel
                .state
                .pids
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.push(entry);
        }
        self.cancel.state.has_pids.store(true, Ordering::SeqCst);
        if let Some(ep) = &self.epoch
            && !self
                .cancel
                .state
                .epoch_pid_registered
                .swap(true, Ordering::SeqCst)
        {
            ep.inner.has_registered_pids.store(true, Ordering::SeqCst);
            enqueue_pid_killer(PidKillerCmd::RegisterEpochAttempt {
                epoch_id: ep.inner.epoch_id,
                state: Arc::downgrade(&self.cancel.state),
            });
        }
        if let Err(reason) = self.check() {
            entry.kill();
            let _ = child.wait();
            let group_empty = match entry.pgid {
                Some(pgid) => reap_process_group_until_empty(pgid),
                None => true,
            };
            if group_empty {
                self.unregister_pid(entry);
            }
            return Err(reason);
        }
        Ok(RegisteredChild {
            child: Some(child),
            entry,
            deadline: self.clone(),
        })
    }

    /// Returns true iff any registered child PIDs/PGIDs remain unproved/unreaped (R4 / A15).
    pub(super) fn has_remaining_children(&self) -> bool {
        !self
            .cancel
            .state
            .pids
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_empty()
    }

    /// Reaps any still-registered child PIDs/PGIDs, unregistering ONLY entries proved empty
    /// (`ESRCH`). Returns `true` iff no unproved child registrations remain (R4 / A15).
    pub(super) fn reap_remaining_children_once(&self) -> bool {
        let entries: Vec<RegisteredPid> = {
            let guard = self
                .cancel
                .state
                .pids
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.clone()
        };
        if entries.is_empty() {
            return true;
        }
        let mut all_empty = true;
        for entry in entries {
            entry.kill();
            let group_empty = match entry.pgid {
                Some(pgid) => reap_process_group_until_empty(pgid),
                None => {
                    if entry.pid > 1 {
                        // SAFETY: signal 0 probes whether PID still exists.
                        let kill_failed = unsafe { libc::kill(entry.pid, 0) } == -1;
                        kill_failed
                            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
                    } else {
                        true
                    }
                }
            };
            if group_empty {
                self.unregister_pid(entry);
            } else {
                all_empty = false;
            }
        }
        all_empty
    }

    /// Returns a child `ExecDeadline` sharing the same cancel handle, Epoch permit, and clock,
    /// with its deadline capped to `min(self.deadline_at, cap)`.
    pub fn with_capped_deadline(&self, cap: Instant) -> Self {
        Self {
            deadline_at: self.deadline_at.min(cap),
            clock: Arc::clone(&self.clock),
            cancel: self.cancel.clone(),
            epoch: self.epoch.clone(),
        }
    }

    /// Returns a child `ExecDeadline` sharing the same cancel handle, Epoch permit, and clock,
    /// with its deadline capped to `min(self.deadline_at, self.clock.now() + cap)`.
    pub fn with_capped_duration(&self, cap: Duration) -> Self {
        let cap_at = self.clock.now() + cap;
        self.with_capped_deadline(cap_at)
    }

    fn unregister_pid(&self, entry: RegisteredPid) {
        let mut guard = self
            .cancel
            .state
            .pids
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(pos) = guard.iter().position(|existing| *existing == entry) {
            guard.swap_remove(pos);
        }
    }
}

/// Single execution context passed to every inner client and subprocess (D5 / EP3).
#[derive(Clone)]
pub struct ExecCtx {
    attempt_id: AttemptId,
    deadline: ExecDeadline,
}

#[allow(dead_code)]
impl ExecCtx {
    /// Binds one `ExecCtx` from `(OwnerBudget, Clock, Cancel, Epoch)` anchored at `admitted_at`
    /// (Delta 1: `bind(OwnerBudget, Clock, Cancel, Epoch) -> ExecCtx`).
    pub fn bind(
        attempt_id: AttemptId,
        budget: OwnerBudget,
        admitted_at: Instant,
        clock: Arc<dyn Clock>,
        cancel: AttemptCancelHandle,
        epoch: EpochCancelToken,
    ) -> Self {
        let deadline_at = budget.deadline_from(admitted_at);
        Self::bind_deadline(attempt_id, deadline_at, clock, cancel, epoch)
    }

    /// Binds an `ExecCtx` directly to an already-anchored absolute `deadline_at`.
    pub fn bind_deadline(
        attempt_id: AttemptId,
        deadline_at: Instant,
        clock: Arc<dyn Clock>,
        cancel: AttemptCancelHandle,
        epoch: EpochCancelToken,
    ) -> Self {
        let deadline = ExecDeadline::bind_deadline(deadline_at, clock, cancel, epoch);
        Self {
            attempt_id,
            deadline,
        }
    }

    /// Returns a borrowed view of this context's deadline/cancel/Epoch core.
    pub fn as_deadline(&self) -> &ExecDeadline {
        &self.deadline
    }

    /// Returns the attempt identity bound to this context.
    pub const fn attempt_id(&self) -> AttemptId {
        self.attempt_id
    }

    /// Returns the single absolute monotonic deadline for this attempt.
    pub const fn deadline_at(&self) -> Instant {
        self.deadline.deadline_at
    }

    /// Returns the remaining monotonic budget (`Duration::ZERO` once expired).
    pub fn remaining(&self) -> Duration {
        self.deadline.remaining()
    }

    /// Checks Epoch health, level-triggered cancellation, and absolute deadline in priority order.
    pub fn check(&self) -> Result<(), ExecAbortReason> {
        self.deadline.check()
    }

    /// Returns true iff Epoch is healthy, attempt is not cancelled, and deadline has not elapsed.
    pub fn is_live(&self) -> bool {
        self.deadline.check().is_ok()
    }

    /// Awaits until this context aborts (by Epoch failure, cancel, or deadline expiry).
    pub async fn wait_until_aborted(&self) -> ExecAbortReason {
        self.deadline.wait_until_aborted().await
    }

    /// Runs an async future bounded by this context's cancel token, Epoch latch, and deadline.
    pub async fn run_cancellable<F, T>(&self, fut: F) -> Result<T, ExecAbortReason>
    where
        F: Future<Output = T>,
    {
        self.deadline.run_cancellable(fut).await
    }

    /// Sleeps for at most `max_wait`, bounded by `self.remaining()` and immediately waking on abort.
    pub async fn sleep_bounded(&self, max_wait: Duration) -> Result<(), ExecAbortReason> {
        self.deadline.sleep_bounded(max_wait).await
    }

    /// Registers a spawned child process with this context so cancellation or Epoch invalidation
    /// kills it immediately; if already aborted, kills and reaps the child before returning `Err`.
    pub fn register_child(
        &self,
        child: Child,
        own_process_group: bool,
    ) -> Result<RegisteredChild, ExecAbortReason> {
        self.deadline.register_child(child, own_process_group)
    }

    /// Spawns `command` in its own process group (`process_group(0)`) and registers it with this
    /// context (H-P3 / SC7 / R5). Delegates to the single `ExecDeadline::spawn_pgid_notifying` primitive.
    pub fn spawn_pgid(
        &self,
        command: &mut std::process::Command,
    ) -> Result<std::io::Result<RegisteredChild>, ExecAbortReason> {
        self.deadline.spawn_pgid(command)
    }

    pub fn spawn_pgid_notifying(
        &self,
        command: &mut std::process::Command,
        on_spawned: Option<&AtomicBool>,
    ) -> Result<std::io::Result<RegisteredChild>, ExecAbortReason> {
        self.deadline.spawn_pgid_notifying(command, on_spawned)
    }

    /// Returns a derived `ExecCtx` with the same attempt/cancel/Epoch permit and a capped deadline.
    pub fn with_capped_deadline(&self, cap: Instant) -> Self {
        Self {
            attempt_id: self.attempt_id,
            deadline: self.deadline.with_capped_deadline(cap),
        }
    }

    /// Returns a derived `ExecCtx` with the same attempt/cancel/Epoch permit and its deadline
    /// capped to `min(self.deadline_at(), clock.now() + cap)` on the attempt's `Clock`.
    pub fn with_capped_duration(&self, cap: Duration) -> Self {
        Self {
            attempt_id: self.attempt_id,
            deadline: self.deadline.with_capped_duration(cap),
        }
    }

    /// Returns the lock-free attempt material revocation flag (U7).
    pub fn attempt_material_revoked_flag(&self) -> Arc<AtomicBool> {
        self.deadline.cancel.material_revoked_flag()
    }

    /// Returns the lock-free Epoch material revocation flag (U7).
    pub fn epoch_material_revoked_flag(&self) -> Arc<AtomicBool> {
        self.deadline
            .epoch
            .as_ref()
            .map(EpochCancelToken::material_revoked_flag)
            .unwrap_or_else(|| Arc::new(AtomicBool::new(false)))
    }

    /// Builds a lock-free `MaterialRevocationScope` bound to this attempt and its Epoch (U7).
    pub(super) fn material_revocation_scope(&self) -> super::staging::MaterialRevocationScope {
        super::staging::MaterialRevocationScope::from_flags(
            self.epoch_material_revoked_flag(),
            self.attempt_material_revoked_flag(),
            Arc::new(AtomicBool::new(false)),
        )
    }

    /// Returns true iff any registered child PIDs/PGIDs remain unproved/unreaped (R4 / A15).
    pub(super) fn has_remaining_children(&self) -> bool {
        self.deadline.has_remaining_children()
    }

    /// Reaps any still-registered child PIDs/PGIDs, returning `true` iff every registered group
    /// has reached `ESRCH` (R4 / A15).
    pub(super) fn reap_remaining_children_once(&self) -> bool {
        self.deadline.reap_remaining_children_once()
    }

    /// Immediately invalidates the shared Epoch permit bound to this attempt (R7 / B3).
    pub fn invalidate_epoch(&self, reason: impl Into<String>) {
        if let Some(epoch) = &self.deadline.epoch {
            epoch.invalidate(reason);
        } else {
            self.deadline.cancel.cancel();
        }
    }

    /// Sleeps synchronously on a blocking worker thread for at most `max_wait`, bounded by
    /// `self.remaining()` so blocking poll loops never bypass `exec_ctx` timers (SC3).
    pub fn sleep_blocking_bounded(&self, max_wait: Duration) {
        let bound = max_wait.min(self.remaining());
        if !bound.is_zero() {
            std::thread::sleep(bound);
        }
    }
}

impl fmt::Debug for ExecCtx {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ExecCtx")
            .field("attempt_id", &self.attempt_id)
            .field("remaining_ms", &(self.remaining().as_millis() as u64))
            .field("live", &self.is_live())
            .finish()
    }
}

/// Registered OS child process tied to an `ExecCtx`; guarantees kill and reap on abort or drop.
pub struct RegisteredChild {
    child: Option<Child>,
    entry: RegisteredPid,
    deadline: ExecDeadline,
}

impl RegisteredChild {
    /// Returns the child's OS PID.
    #[cfg_attr(not(test), allow(dead_code))]
    pub const fn pid(&self) -> libc::pid_t {
        self.entry.pid
    }

    /// Takes the child's piped stdin handle, if configured.
    pub fn take_stdin(&mut self) -> Option<std::process::ChildStdin> {
        self.child.as_mut().and_then(|c| c.stdin.take())
    }

    /// Takes the child's piped stdout handle, if configured.
    pub fn take_stdout(&mut self) -> Option<std::process::ChildStdout> {
        self.child.as_mut().and_then(|c| c.stdout.take())
    }

    /// Waits for the child process to exit while polling `ctx.check()`; on normal exit, error,
    /// or abort, unconditionally kills any remaining members of an owned process group and waits
    /// until the group is proved empty (`ESRCH`) before unregistering and returning (H-P3 / R4).
    /// If `ESRCH` cannot be proved, the registration is KEPT so `AttemptRuntime` retains
    /// responsibility until `ESRCH`.
    pub fn wait_blocking(mut self) -> Result<ExitStatus, ExecAbortReason> {
        let poll_interval = Duration::from_millis(10);
        loop {
            if let Some(child) = self.child.as_mut() {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        self.child = None;
                        let group_empty = match self.entry.pgid {
                            Some(pgid) => reap_process_group_until_empty(pgid),
                            None => true,
                        };
                        if group_empty {
                            self.deadline.unregister_pid(self.entry);
                        } else {
                            return Err(self
                                .deadline
                                .check()
                                .err()
                                .unwrap_or(ExecAbortReason::Cancelled));
                        }
                        if !status.success()
                            && let Err(reason) = self.deadline.check()
                        {
                            return Err(reason);
                        }
                        return Ok(status);
                    }
                    Ok(None) => {}
                    Err(_) => {
                        let _ = self.kill_and_reap();
                        return Err(self
                            .deadline
                            .check()
                            .err()
                            .unwrap_or(ExecAbortReason::Cancelled));
                    }
                }
            } else {
                return Err(ExecAbortReason::Cancelled);
            }
            if let Err(reason) = self.deadline.check() {
                let _ = self.kill_and_reap();
                return Err(reason);
            }
            let sleep_for = poll_interval.min(self.deadline.remaining());
            if !sleep_for.is_zero() {
                std::thread::sleep(sleep_for);
            }
        }
    }

    /// Sends SIGKILL (to process group if owned, else PID), synchronously reaps the leader via
    /// `wait()`, and waits until the entire process group reaches `ESRCH` (H-P3 / R4).
    /// Unregisters ONLY when `ESRCH` is proved.
    pub fn kill_and_reap(&mut self) -> Option<ExitStatus> {
        let mut child = self.child.take()?;
        self.entry.kill();
        let status = child.wait().ok();
        let group_empty = match self.entry.pgid {
            Some(pgid) => reap_process_group_until_empty(pgid),
            None => true,
        };
        if group_empty {
            self.deadline.unregister_pid(self.entry);
        }
        status
    }
}

impl Drop for RegisteredChild {
    fn drop(&mut self) {
        if self.child.is_some() {
            let _ = self.kill_and_reap();
        }
    }
}

/// Spawns a named OS thread for an Epoch-scoped service (e.g., receipt writer, monitor).
pub fn spawn_epoch_thread<F, T>(name: &str, f: F) -> std::io::Result<std::thread::JoinHandle<T>>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    std::thread::Builder::new().name(name.to_owned()).spawn(f)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn owner_budget_picks_minimum_of_class_spec_and_core_expiry() {
        let b1 = OwnerBudget::new(1_800_000, None, None);
        assert_eq!(b1.effective_budget_ms(), 1_800_000);

        let b2 = OwnerBudget::new(1_800_000, Some(1_000), None);
        assert_eq!(b2.effective_budget_ms(), 1_000);

        let b3 = OwnerBudget::new(1_800_000, Some(5_000), Some(2_500));
        assert_eq!(b3.effective_budget_ms(), 2_500);

        let b4 = OwnerBudget::new(60_000, Some(120_000), Some(90_000));
        assert_eq!(b4.effective_budget_ms(), 60_000);

        // Tightening never extends an existing deadline.
        let origin = Instant::now();
        let d0 = b2.deadline_from(origin);
        let d_wider = OwnerBudget::tighten(d0, origin + Duration::from_millis(200), &b1);
        assert_eq!(d_wider, d0);
        let d_tighter = OwnerBudget::tighten(
            d0,
            origin + Duration::from_millis(200),
            &OwnerBudget::new(1_800_000, Some(300), None),
        );
        assert_eq!(d_tighter, origin + Duration::from_millis(500));
    }

    #[test]
    fn exec_ctx_check_priority_and_queue_time_accounting() {
        let clock = Arc::new(ManualClock::new(1_000));
        let admitted_at = clock.now();
        // Simulate 400ms spent in queue before binding a 1_000ms budget.
        clock.advance_ms(400);
        let cancel = AttemptCancelHandle::new();
        let epoch = EpochCancelToken::new();
        let ctx = ExecCtx::bind(
            AttemptId::for_test(7),
            OwnerBudget::new(10_000, Some(1_000), None),
            admitted_at,
            clock.clone(),
            cancel.clone(),
            epoch.clone(),
        );
        assert_eq!(ctx.remaining(), Duration::from_millis(600));
        assert_eq!(ctx.check(), Ok(()));

        // Advance past deadline (queue time included).
        clock.advance_ms(600);
        assert_eq!(ctx.remaining(), Duration::ZERO);
        assert_eq!(ctx.check(), Err(ExecAbortReason::DeadlineExceeded));

        // Cancel takes precedence over deadline; EpochFailed takes precedence over both.
        cancel.cancel();
        assert_eq!(ctx.check(), Err(ExecAbortReason::Cancelled));
        epoch.invalidate("seed helper uncertain");
        assert_eq!(ctx.check(), Err(ExecAbortReason::EpochFailed));
    }

    #[tokio::test]
    async fn exec_ctx_run_cancellable_wakes_on_cancel_and_manual_deadline() {
        let clock = Arc::new(ManualClock::new(0));
        let cancel = AttemptCancelHandle::new();
        let epoch = EpochCancelToken::new();
        let ctx = ExecCtx::bind(
            AttemptId::for_test(11),
            OwnerBudget::new(500, None, None),
            clock.now(),
            clock.clone(),
            cancel.clone(),
            epoch,
        );

        let clock_adv = clock.clone();
        let handle = tokio::spawn(async move {
            tokio::task::yield_now().await;
            clock_adv.advance_ms(500);
        });
        let res = ctx.run_cancellable(std::future::pending::<()>()).await;
        handle.await.unwrap();
        assert_eq!(res, Err(ExecAbortReason::DeadlineExceeded));
    }

    #[test]
    fn exec_ctx_register_child_kills_and_reaps_on_cancel() {
        let clock = Arc::new(SystemClock::new());
        let cancel = AttemptCancelHandle::new();
        let epoch = EpochCancelToken::new();
        let ctx = ExecCtx::bind(
            AttemptId::for_test(12),
            OwnerBudget::new(30_000, None, None),
            clock.now(),
            clock,
            cancel.clone(),
            epoch,
        );
        let child = Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn sleep");
        let registered = ctx
            .register_child(child, false)
            .expect("register child while live");
        let pid = registered.pid();

        let cancel_bg = cancel.clone();
        let trigger = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            cancel_bg.cancel();
        });
        let result = registered.wait_blocking();
        trigger.join().unwrap();
        assert_eq!(result, Err(ExecAbortReason::Cancelled));
        // Confirm the child was reaped (ESRCH on kill(pid, 0)).
        let alive = unsafe { libc::kill(pid, 0) };
        assert_eq!(alive, -1);
    }

    #[tokio::test(start_paused = true)]
    async fn exec_ctx_wait_until_aborted_wakes_with_tokio_paused_clock() {
        let clock = Arc::new(SystemClock::new());
        let start = clock.now();
        let cancel = AttemptCancelHandle::new();
        let epoch = EpochCancelToken::new();
        let ctx = ExecCtx::bind(
            AttemptId::for_test(13),
            OwnerBudget::new(5_000, None, None),
            start,
            clock.clone(),
            cancel,
            epoch,
        );
        // Advance Tokio paused time by 3s first: clock must observe the advance.
        tokio::time::advance(Duration::from_secs(3)).await;
        assert!(
            clock.now() >= start + Duration::from_secs(3),
            "SystemClock must track Tokio paused clock advances"
        );
        let res = ctx.run_cancellable(std::future::pending::<()>()).await;
        assert_eq!(res, Err(ExecAbortReason::DeadlineExceeded));
    }

    #[test]
    fn exec_ctx_process_group_kill_reaps_grandchild_on_cancel() {
        use std::os::unix::process::CommandExt;

        let clock = Arc::new(SystemClock::new());
        let cancel = AttemptCancelHandle::new();
        let epoch = EpochCancelToken::new();
        let ctx = ExecCtx::bind(
            AttemptId::for_test(14),
            OwnerBudget::new(30_000, None, None),
            clock.now(),
            clock,
            cancel.clone(),
            epoch,
        );
        let pid_file = std::env::temp_dir().join(format!(
            "openkit-exec-ctx-pgid-{}-{}.pid",
            std::process::id(),
            14
        ));
        let _ = std::fs::remove_file(&pid_file);
        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c")
            .arg("sleep 30 & echo $! > \"$1\"; wait")
            .arg("sh")
            .arg(&pid_file)
            .process_group(0);
        let child = cmd.spawn().expect("spawn process-group shell");
        let registered = ctx
            .register_child(child, true)
            .expect("register process-group child");
        let leader_pid = registered.pid();

        // Wait until the grandchild PID file is written.
        let mut grandchild_pid = None;
        for _ in 0..200 {
            if let Ok(text) = std::fs::read_to_string(&pid_file)
                && let Ok(pid) = text.trim().parse::<libc::pid_t>()
                && pid > 1
            {
                grandchild_pid = Some(pid);
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let grandchild_pid = grandchild_pid.expect("grandchild pid recorded");

        cancel.cancel();
        let result = registered.wait_blocking();
        assert_eq!(result, Err(ExecAbortReason::Cancelled));
        let _ = std::fs::remove_file(&pid_file);

        // Confirm both leader and grandchild process-group member are dead.
        assert_eq!(unsafe { libc::kill(leader_pid, 0) }, -1);
        let mut grandchild_dead = false;
        for _ in 0..50 {
            if unsafe { libc::kill(grandchild_pid, 0) } == -1 {
                grandchild_dead = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(
            grandchild_dead,
            "grandchild pid {grandchild_pid} survived process-group kill"
        );
    }

    #[test]
    fn exec_ctx_process_group_kill_on_epoch_invalidation_and_manual_deadline() {
        use std::os::unix::process::CommandExt;

        // Case 1: Epoch invalidation kills and reaps registered process group.
        let clock = Arc::new(ManualClock::new(100));
        let cancel = AttemptCancelHandle::new();
        let epoch = EpochCancelToken::new();
        let ctx = ExecCtx::bind(
            AttemptId::for_test(15),
            OwnerBudget::new(60_000, None, None),
            clock.now(),
            clock.clone(),
            cancel,
            epoch.clone(),
        );
        let mut cmd = Command::new("sleep");
        cmd.arg("30").process_group(0);
        let child = cmd.spawn().expect("spawn sleep");
        let registered = ctx.register_child(child, true).expect("register child");
        let pid = registered.pid();
        let epoch_bg = epoch.clone();
        let t = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            epoch_bg.invalidate("epoch fault");
        });
        assert_eq!(
            registered.wait_blocking(),
            Err(ExecAbortReason::EpochFailed)
        );
        t.join().unwrap();
        assert_eq!(unsafe { libc::kill(pid, 0) }, -1);

        // Case 2: ManualClock deadline expiry kills and reaps registered process group.
        let clock2 = Arc::new(ManualClock::new(500));
        let cancel2 = AttemptCancelHandle::new();
        let epoch2 = EpochCancelToken::new();
        let ctx2 = ExecCtx::bind(
            AttemptId::for_test(16),
            OwnerBudget::new(1_000, None, None),
            clock2.now(),
            clock2.clone(),
            cancel2,
            epoch2,
        );
        let mut cmd2 = Command::new("sleep");
        cmd2.arg("30").process_group(0);
        let child2 = cmd2.spawn().expect("spawn sleep");
        let registered2 = ctx2.register_child(child2, true).expect("register child");
        let pid2 = registered2.pid();
        let clock_bg = clock2.clone();
        let t2 = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            clock_bg.advance_ms(1_000);
        });
        assert_eq!(
            registered2.wait_blocking(),
            Err(ExecAbortReason::DeadlineExceeded)
        );
        t2.join().unwrap();
        assert_eq!(unsafe { libc::kill(pid2, 0) }, -1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn exec_ctx_cancel_and_epoch_invalidation_never_lose_wakeup() {
        for iter in 0..40_u64 {
            let clock = Arc::new(ManualClock::new(0));
            let cancel = AttemptCancelHandle::new();
            let epoch = EpochCancelToken::new();
            let ctx = ExecCtx::bind(
                AttemptId::for_test(100 + iter),
                OwnerBudget::new(60_000, None, None),
                clock.now(),
                clock.clone(),
                cancel.clone(),
                epoch.clone(),
            );
            let ctx_wait = ctx.clone();
            let waiter = tokio::spawn(async move { ctx_wait.wait_until_aborted().await });
            let trigger = tokio::spawn(async move {
                match iter % 3 {
                    0 => cancel.cancel(),
                    1 => epoch.invalidate("race check"),
                    _ => clock.advance_ms(60_000),
                }
            });
            let reason = tokio::time::timeout(Duration::from_secs(2), async {
                let r = waiter.await.unwrap();
                trigger.await.unwrap();
                r
            })
            .await
            .expect("wakeup must never be lost");
            let expected = match iter % 3 {
                0 => ExecAbortReason::Cancelled,
                1 => ExecAbortReason::EpochFailed,
                _ => ExecAbortReason::DeadlineExceeded,
            };
            assert_eq!(reason, expected);
        }
    }
}
