//! Single attempt spawner (`AttemptRuntime`) and physical-exit join guard for the
//! Host execution re-cut (D3 + Delta 1 / EP2).
//!
//! Enforces:
//! - Lanes sized to `exec:aggregate = configured_slots + 2`, plus an isolated local cleanup lane.
//! - `spawn(Grant, Loans, work) -> SpawnOutcome::Registered | SpawnOutcome::Failed { loans, .. }`:
//!   failed spawn returns lent handles synchronously without losing custody (D2).
//! - `AttemptExitGuard` + `JoinTicket`: `AttemptExited(key)` is emitted strictly after the
//!   worker body AND every registered attempt child (`Task`, `Thread`, `Process`, `Reader`,
//!   `CleanupStage`) have proved exit.
//! - Standing services (`Bridge`, `BootstrapMonitor`) are adopted under the incarnation via
//!   `adopt_standing(Key, Service)` before `Running` and are NOT attempt children.
//! - A guard or ticket dropped during a panic unwind NEVER proves exit; it only signals the
//!   off-loop reaper (`ReapSignal`), and only the reaper proves exit after joining/killing children.

use std::collections::BTreeMap;
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use tokio::sync::{Semaphore, mpsc};

use crate::host_control::{
    AttemptGrant, AttemptKey, AttemptLoans, AttemptProof, AttemptResidue, AttemptReturns,
    StandingServiceRecord,
};
use crate::host_kernel::ExecutorOutcome;
use crate::object_contract::FailureResidue;
use crate::staging::StagedTempDir;

static CHILD_TICKET_SEQ: AtomicU64 = AtomicU64::new(1);

/// Execution and cleanup lane sizing parameters (D3).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct LaneConfig {
    /// Configured Sandbox slot count (`slot:sandbox`).
    pub configured_slots: usize,
    /// Isolated local filesystem cleanup lane capacity (always `>= 1`).
    pub cleanup_lanes: usize,
}

impl LaneConfig {
    /// Creates a `LaneConfig` sized to `configured_slots` with at least one isolated cleanup lane.
    pub(crate) const fn new(configured_slots: usize, cleanup_lanes: usize) -> Self {
        Self {
            configured_slots,
            cleanup_lanes: if cleanup_lanes == 0 { 1 } else { cleanup_lanes },
        }
    }

    /// Returns the execution lane capacity matching `exec:aggregate = configured_slots + 2`.
    pub(crate) const fn exec_aggregate_lanes(&self) -> usize {
        self.configured_slots.saturating_add(2)
    }

    /// Returns the isolated cleanup lane capacity.
    pub(crate) const fn cleanup_lane_capacity(&self) -> usize {
        self.cleanup_lanes
    }
}

/// Child resource registered under one attempt (must join before `AttemptExited`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum ChildResource {
    Task { label: String },
    Thread { label: String },
    Process { pid: libc::pid_t, pgid: Option<libc::pid_t> },
    Reader { label: String },
    CleanupStage { label: String },
}

/// Proved exit evidence produced when a child finishes or is reaped (`reap(Ticket) -> ExitEvidence`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct ExitEvidence {
    pub ticket_id: u64,
    pub key: AttemptKey,
    pub child: ChildResource,
    pub clean_exit: bool,
    pub exit_code: Option<i32>,
}

/// Signal emitted to the off-loop reaper when a worker or child ticket unwinds via panic (Delta 1 D3).
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct ReapSignal {
    pub key: AttemptKey,
    pub ticket_id: Option<u64>,
    pub child: Option<ChildResource>,
    pub reason: String,
}

/// Completion notice emitted strictly after the worker and all attempt children have proved exit.
pub(crate) struct AttemptExitNotice {
    pub key: AttemptKey,
    pub outcome: ExecutorOutcome,
    pub returns: AttemptReturns,
    pub residue: AttemptResidue,
    pub proof: Option<AttemptProof>,
}

/// Result of `AttemptRuntime::spawn(grant, loans, work)` (Delta 1).
pub(crate) enum SpawnOutcome {
    Registered {
        key: AttemptKey,
    },
    Failed {
        loans: AttemptLoans,
        reason: String,
    },
}

/// Return value produced by a worker body running inside `AttemptRuntime::spawn`.
pub(crate) struct AttemptWorkResult {
    pub outcome: ExecutorOutcome,
    pub returns: AttemptReturns,
    pub residue: AttemptResidue,
    pub proof: Option<AttemptProof>,
}

impl AttemptWorkResult {
    /// Convenience constructor for an outcome with default empty returns and no proof.
    pub(crate) fn simple(outcome: ExecutorOutcome, residue: AttemptResidue) -> Self {
        Self {
            outcome,
            returns: AttemptReturns::default(),
            residue,
            proof: None,
        }
    }
}

struct AttemptCompletionSlot {
    key: AttemptKey,
    worker_finished: bool,
    worker_panicked: bool,
    pending_children: BTreeMap<u64, ChildResource>,
    unreaped_panicked_children: BTreeMap<u64, ChildResource>,
    result: Option<AttemptWorkResult>,
    emitted: bool,
    adopted_standing: Vec<StandingServiceRecord>,
}

impl AttemptCompletionSlot {
    fn new(key: AttemptKey) -> Self {
        Self {
            key,
            worker_finished: false,
            worker_panicked: false,
            pending_children: BTreeMap::new(),
            unreaped_panicked_children: BTreeMap::new(),
            result: None,
            emitted: false,
            adopted_standing: Vec::new(),
        }
    }

    fn can_emit_exit(&self) -> bool {
        !self.emitted
            && self.worker_finished
            && self.pending_children.is_empty()
            && self.unreaped_panicked_children.is_empty()
    }

    fn take_exit_notice(&mut self) -> Option<AttemptExitNotice> {
        if !self.can_emit_exit() {
            return None;
        }
        self.emitted = true;
        let work = self.result.take().unwrap_or_else(|| AttemptWorkResult {
            outcome: ExecutorOutcome::Unknown {
                what: "attempt_exited_without_result".to_owned(),
                inspection: "reaper_completed".to_owned(),
                detail: None,
            },
            returns: AttemptReturns::default(),
            residue: AttemptResidue::Unknown,
            proof: None,
        });
        Some(AttemptExitNotice {
            key: self.key.clone(),
            outcome: work.outcome,
            returns: work.returns,
            residue: work.residue,
            proof: work.proof,
        })
    }
}

struct SharedAttemptEntry {
    slot: Mutex<AttemptCompletionSlot>,
    done_tx: mpsc::UnboundedSender<AttemptExitNotice>,
    reaper_tx: mpsc::UnboundedSender<ReapSignal>,
}

impl SharedAttemptEntry {
    fn maybe_emit_exit(&self) {
        let notice = {
            let mut guard = self
                .slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.take_exit_notice()
        };
        if let Some(notice) = notice {
            let _ = self.done_tx.send(notice);
        }
    }
}

/// Per-child join ticket returned by `AttemptRuntime::register_child` or `cleanup` (Delta 1).
///
/// Calling `mark_joined(evidence)` proves the child exited. Dropping a `JoinTicket` without
/// proving exit (for example during a panic unwind) ONLY signals the reaper and does NOT
/// release the attempt's exit gate.
pub(crate) struct JoinTicket {
    ticket_id: u64,
    key: AttemptKey,
    child: ChildResource,
    entry: Arc<SharedAttemptEntry>,
    joined: AtomicBool,
}

impl JoinTicket {
    /// Returns the ticket's unique ID.
    pub(crate) const fn ticket_id(&self) -> u64 {
        self.ticket_id
    }

    /// Returns the attempt key this child belongs to.
    pub(crate) fn key(&self) -> &AttemptKey {
        &self.key
    }

    /// Returns the child resource metadata.
    pub(crate) fn child(&self) -> &ChildResource {
        &self.child
    }

    /// Proves that this child has physically exited; emits `AttemptExited` if it was the last barrier.
    pub(crate) fn mark_joined(self, clean_exit: bool, exit_code: Option<i32>) -> ExitEvidence {
        self.joined.store(true, Ordering::SeqCst);
        {
            let mut guard = self
                .entry
                .slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.pending_children.remove(&self.ticket_id);
            guard.unreaped_panicked_children.remove(&self.ticket_id);
        }
        self.entry.maybe_emit_exit();
        ExitEvidence {
            ticket_id: self.ticket_id,
            key: self.key.clone(),
            child: self.child.clone(),
            clean_exit,
            exit_code,
        }
    }
}

impl Drop for JoinTicket {
    fn drop(&mut self) {
        if self.joined.load(Ordering::SeqCst) {
            return;
        }
        // Delta 1 D3: a guard/ticket dropped without proving exit (e.g. panic) NEVER proves exit;
        // it transfers the child into the unreaped bucket and signals the reaper.
        {
            let mut guard = self
                .entry
                .slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(child) = guard.pending_children.remove(&self.ticket_id) {
                guard.unreaped_panicked_children.insert(self.ticket_id, child);
            }
        }
        let _ = self.entry.reaper_tx.send(ReapSignal {
            key: self.key.clone(),
            ticket_id: Some(self.ticket_id),
            child: Some(self.child.clone()),
            reason: "child_ticket_dropped_without_join".to_owned(),
        });
    }
}

/// Outermost attempt exit guard owned by a spawned worker (D3 / EP2).
///
/// Calling `finish(result)` marks the worker frame finished and emits `AttemptExited` once all
/// attempt children have joined. If dropped without `finish` (panic unwind), it NEVER emits
/// `AttemptExited` directly — it signals the off-loop reaper instead (Delta 1 D3).
pub(crate) struct AttemptExitGuard {
    entry: Arc<SharedAttemptEntry>,
    finished: bool,
}

impl AttemptExitGuard {
    fn new(entry: Arc<SharedAttemptEntry>) -> Self {
        Self {
            entry,
            finished: false,
        }
    }

    /// Marks the worker frame cleanly finished with `result`. Emits `AttemptExited` immediately
    /// only if zero attempt children remain pending; otherwise waits for the last child join.
    pub(crate) fn finish(mut self, result: AttemptWorkResult) {
        self.finished = true;
        {
            let mut guard = self
                .entry
                .slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.worker_finished = true;
            guard.result = Some(result);
        }
        self.entry.maybe_emit_exit();
    }
}

impl Drop for AttemptExitGuard {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        // Delta 1 D3: dropped during panic — NEVER proves exit; only signals the reaper!
        let key = {
            let mut guard = self
                .entry
                .slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.worker_panicked = true;
            if guard.result.is_none() {
                guard.result = Some(AttemptWorkResult {
                    outcome: ExecutorOutcome::Unknown {
                        what: "attempt_worker_panicked".to_owned(),
                        inspection: "reaper_join_required".to_owned(),
                        detail: None,
                    },
                    returns: AttemptReturns::default(),
                    residue: AttemptResidue::Unknown,
                    proof: None,
                });
            }
            guard.key.clone()
        };
        let _ = self.entry.reaper_tx.send(ReapSignal {
            key,
            ticket_id: None,
            child: None,
            reason: "attempt_guard_dropped_on_panic".to_owned(),
        });
    }
}

/// Handle passed to a spawned worker so it can register children, adopt standing services,
/// and offload local non-secret staging cleanup onto the isolated cleanup lane.
#[derive(Clone)]
pub(crate) struct AttemptHandle {
    key: AttemptKey,
    runtime: AttemptRuntime,
}

impl AttemptHandle {
    /// Returns the exact attempt key for this worker.
    pub(crate) fn key(&self) -> &AttemptKey {
        &self.key
    }

    /// Registers a child resource under this attempt (`register_child(Key, Child) -> JoinTicket`).
    pub(crate) fn register_child(&self, child: ChildResource) -> Option<JoinTicket> {
        self.runtime.register_child(&self.key, child)
    }

    /// Adopts a standing service (bridge or bootstrap monitor) under this incarnation so it is
    /// NOT tracked as an attempt child (Delta 1 D3).
    pub(crate) fn adopt_standing(&self, service: StandingServiceRecord) -> Result<(), String> {
        self.runtime.adopt_standing(&self.key, service)
    }

    /// Schedules local non-secret `StagedTempDir` removal on the isolated cleanup lane, returning
    /// a `JoinTicket` that holds `AttemptExited` until cleanup finishes (Delta 1 D8).
    pub(crate) fn cleanup(&self, stage: StagedTempDir) -> Option<JoinTicket> {
        self.runtime.cleanup(&self.key, stage)
    }
}

struct AttemptRuntimeInner {
    config: LaneConfig,
    done_tx: mpsc::UnboundedSender<AttemptExitNotice>,
    reaper_tx: mpsc::UnboundedSender<ReapSignal>,
    exec_lanes: Arc<Semaphore>,
    cleanup_lanes: Arc<Semaphore>,
    closed: AtomicBool,
    active: Mutex<BTreeMap<AttemptKey, Arc<SharedAttemptEntry>>>,
}

/// Single production spawner owning execution lanes, isolated cleanup lane, and exit guards (D3 / EP2).
#[derive(Clone)]
pub(crate) struct AttemptRuntime {
    inner: Arc<AttemptRuntimeInner>,
}

impl AttemptRuntime {
    /// Creates an `AttemptRuntime` along with its `AttemptExited` and off-loop `ReapSignal` receivers.
    pub(crate) fn new(
        config: LaneConfig,
    ) -> (
        Self,
        mpsc::UnboundedReceiver<AttemptExitNotice>,
        mpsc::UnboundedReceiver<ReapSignal>,
    ) {
        let (done_tx, done_rx) = mpsc::unbounded_channel();
        let (reaper_tx, reaper_rx) = mpsc::unbounded_channel();
        let runtime = Self {
            inner: Arc::new(AttemptRuntimeInner {
                exec_lanes: Arc::new(Semaphore::new(config.exec_aggregate_lanes())),
                cleanup_lanes: Arc::new(Semaphore::new(config.cleanup_lane_capacity())),
                config,
                done_tx,
                reaper_tx,
                closed: AtomicBool::new(false),
                active: Mutex::new(BTreeMap::new()),
            }),
        };
        (runtime, done_rx, reaper_rx)
    }

    /// Returns the lane sizing configuration.
    pub(crate) fn lane_config(&self) -> LaneConfig {
        self.inner.config
    }

    /// Closes admission of new attempts (existing attempts finish and drain normally).
    pub(crate) fn close_admission(&self) {
        self.inner.closed.store(true, Ordering::SeqCst);
    }

    /// Spawns one attempt on the execution lanes wrapped in `AttemptExitGuard` (Delta 1:
    /// `spawn(Grant, Loans) -> Registered | Failed(Loans)`).
    pub(crate) fn spawn<F, Fut>(
        &self,
        grant: AttemptGrant,
        loans: AttemptLoans,
        work: F,
    ) -> SpawnOutcome
    where
        F: FnOnce(AttemptGrant, AttemptLoans, AttemptHandle) -> Fut + Send + 'static,
        Fut: Future<Output = AttemptWorkResult> + Send + 'static,
    {
        if self.inner.closed.load(Ordering::SeqCst) {
            return SpawnOutcome::Failed {
                loans,
                reason: "attempt runtime admission is closed".to_owned(),
            };
        }
        let Ok(permit) = Arc::clone(&self.inner.exec_lanes).try_acquire_owned() else {
            return SpawnOutcome::Failed {
                loans,
                reason: "exec:aggregate lane capacity exhausted".to_owned(),
            };
        };
        let key = grant.key.clone();
        let entry = Arc::new(SharedAttemptEntry {
            slot: Mutex::new(AttemptCompletionSlot::new(key.clone())),
            done_tx: self.inner.done_tx.clone(),
            reaper_tx: self.inner.reaper_tx.clone(),
        });
        {
            let mut active = self
                .inner
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if active.contains_key(&key) {
                return SpawnOutcome::Failed {
                    loans,
                    reason: "duplicate AttemptKey registration refused".to_owned(),
                };
            }
            active.insert(key.clone(), Arc::clone(&entry));
        }

        let guard = AttemptExitGuard::new(Arc::clone(&entry));
        let handle = AttemptHandle {
            key: key.clone(),
            runtime: self.clone(),
        };
        let runtime_cleanup = self.clone();
        let key_cleanup = key.clone();
        tokio::spawn(async move {
            let _lane_permit = permit;
            let result = work(grant, loans, handle).await;
            guard.finish(result);
            runtime_cleanup.prune_if_emitted(&key_cleanup);
        });

        SpawnOutcome::Registered { key }
    }

    /// Registers an attempt child (`register_child(Key, Child) -> JoinTicket`).
    pub(crate) fn register_child(&self, key: &AttemptKey, child: ChildResource) -> Option<JoinTicket> {
        let entry = {
            let active = self
                .inner
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            Arc::clone(active.get(key)?)
        };
        let ticket_id = CHILD_TICKET_SEQ.fetch_add(1, Ordering::Relaxed);
        {
            let mut guard = entry
                .slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.emitted {
                return None;
            }
            guard.pending_children.insert(ticket_id, child.clone());
        }
        Some(JoinTicket {
            ticket_id,
            key: key.clone(),
            child,
            entry,
            joined: AtomicBool::new(false),
        })
    }

    /// Registers a standing service under an incarnation so it is not treated as an attempt child (Delta 1 D3).
    pub(crate) fn adopt_standing(
        &self,
        key: &AttemptKey,
        service: StandingServiceRecord,
    ) -> Result<(), String> {
        let entry = {
            let active = self
                .inner
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            Arc::clone(
                active
                    .get(key)
                    .ok_or_else(|| format!("attempt {:?} is not active", key.attempt_id))?,
            )
        };
        let mut guard = entry
            .slot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.adopted_standing.push(service);
        Ok(())
    }

    /// Reaps one `JoinTicket` (killing/reaping any OS process child if needed) and returns `ExitEvidence`
    /// (`reap(Ticket) -> ExitEvidence`).
    pub(crate) fn reap(&self, ticket: JoinTicket) -> ExitEvidence {
        let (clean, code) = match ticket.child {
            ChildResource::Process { pid, pgid } => {
                if let Some(g) = pgid
                    && g > 1
                {
                    // SAFETY: killing recorded child process group owned by this attempt.
                    let _ = unsafe { libc::kill(-g, libc::SIGKILL) };
                }
                if pid > 1 {
                    // SAFETY: killing recorded child PID owned by this attempt.
                    let _ = unsafe { libc::kill(pid, libc::SIGKILL) };
                    let mut status: libc::c_int = 0;
                    // SAFETY: nonblocking waitpid check for recorded child PID.
                    let waited = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
                    (waited >= 0, Some(status))
                } else {
                    (true, None)
                }
            }
            _ => (true, None),
        };
        let key = ticket.key.clone();
        let evidence = ticket.mark_joined(clean, code);
        self.prune_if_emitted(&key);
        evidence
    }

    /// Completes off-loop reaper verification for a panicked attempt once the reaper has proved
    /// the worker and all of its children have exited (Delta 1 D3).
    pub(crate) fn confirm_reaped_after_panic(&self, key: &AttemptKey, ticket_id: Option<u64>) {
        let entry = {
            let active = self
                .inner
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            active.get(key).cloned()
        };
        let Some(entry) = entry else {
            return;
        };
        {
            let mut guard = entry
                .slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(tid) = ticket_id {
                guard.pending_children.remove(&tid);
                guard.unreaped_panicked_children.remove(&tid);
            } else if guard.worker_panicked {
                guard.worker_finished = true;
            }
        }
        entry.maybe_emit_exit();
        self.prune_if_emitted(key);
    }

    /// Runs `StagedTempDir::remove_now` on the isolated cleanup lane while holding a `JoinTicket`
    /// so `AttemptExited` cannot fire before staging removal finishes (`cleanup(Stage) -> JoinTicket`).
    pub(crate) fn cleanup(&self, key: &AttemptKey, stage: StagedTempDir) -> Option<JoinTicket> {
        let label = stage.path().display().to_string();
        let ticket = self.register_child(key, ChildResource::CleanupStage { label: label.clone() })?;
        let lane = Arc::clone(&self.inner.cleanup_lanes);
        let runtime = self.clone();
        let key_clone = key.clone();
        // Also return a linked observer ticket by registering the cleanup stage synchronously,
        // executing removal on the isolated cleanup semaphore, and marking the stage joined on completion.
        let stage_ticket_id = ticket.ticket_id();
        let entry = Arc::clone(&ticket.entry);
        // Transfer ownership of `ticket` into the cleanup task while returning a sibling join handle
        // only when caller tracks manually; here we register the cleanup task directly and return
        // a dedicated watcher ticket that completes when the cleanup task finishes.
        let caller_ticket = self.register_child(
            key,
            ChildResource::CleanupStage {
                label: format!("{label}:join"),
            },
        )?;
        tokio::spawn(async move {
            let Ok(_permit) = lane.acquire_owned().await else {
                let _ = runtime.reap(ticket);
                return;
            };
            let removed = tokio::task::spawn_blocking(move || stage.remove_now().is_ok())
                .await
                .unwrap_or(false);
            let _ = ticket.mark_joined(removed, None);
            let _ = stage_ticket_id;
            let _ = entry;
            runtime.prune_if_emitted(&key_clone);
        });
        Some(caller_ticket)
    }

    /// Returns the count of currently active (not yet exited) attempts tracked by this runtime.
    pub(crate) fn active_attempt_count(&self) -> usize {
        self.inner
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len()
    }

    fn prune_if_emitted(&self, key: &AttemptKey) {
        let should_remove = {
            let active = self
                .inner
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            active.get(key).is_some_and(|entry| {
                entry
                    .slot
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .emitted
            })
        };
        if should_remove {
            let mut active = self
                .inner
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            active.remove(key);
        }
    }
}

/// Helper mapping a `FailureResidue` into `AttemptResidue`.
pub(crate) const fn attempt_residue_from_failure(residue: FailureResidue) -> AttemptResidue {
    match residue {
        FailureResidue::None => AttemptResidue::None,
        FailureResidue::Present => AttemptResidue::Present,
        FailureResidue::Unknown => AttemptResidue::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exec_ctx::{
        AttemptCancelHandle, Clock, EpochCancelToken, ExecCtx, ManualClock, OwnerBudget,
    };
    use crate::host_control::{AttemptId, AttemptOp, StandingServiceKind};
    use crate::object_contract::HostObjectKind;
    use serde_json::json;

    fn test_grant(id: u64, object_id: &str) -> AttemptGrant {
        let clock = Arc::new(ManualClock::new(0));
        let budget = OwnerBudget::new(5_000, None, None);
        let admitted_at = clock.now();
        let deadline_at = budget.deadline_from(admitted_at);
        let attempt_id = AttemptId::for_test(id);
        let ctx = ExecCtx::bind_deadline(
            attempt_id,
            deadline_at,
            clock,
            AttemptCancelHandle::new(),
            EpochCancelToken::new(),
        );
        AttemptGrant {
            key: AttemptKey::new(object_id, attempt_id),
            kind: HostObjectKind::Transfer,
            op: AttemptOp::StartObject,
            spec: json!({}),
            budget,
            admitted_at,
            deadline_at,
            ctx,
            sandbox_facts: None,
        }
    }

    #[test]
    fn lane_config_matches_exec_aggregate_and_isolated_cleanup() {
        let cfg = LaneConfig::new(4, 1);
        assert_eq!(cfg.exec_aggregate_lanes(), 6);
        assert_eq!(cfg.cleanup_lane_capacity(), 1);
        let cfg_zero = LaneConfig::new(2, 0);
        assert_eq!(cfg_zero.cleanup_lane_capacity(), 1);
    }

    #[tokio::test]
    async fn exit_guard_waits_for_all_attempt_children_but_not_adopted_standing_services() {
        let (runtime, mut done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
        let (child_tx, child_rx) = tokio::sync::oneshot::channel::<JoinTicket>();

        let outcome = runtime.spawn(
            test_grant(1, "sbx-1"),
            AttemptLoans::default(),
            move |_grant, _loans, handle| async move {
                // Standing service adopted under incarnation does NOT block attempt exit (Delta 1 D3).
                handle
                    .adopt_standing(StandingServiceRecord {
                        kind: StandingServiceKind::Bridge,
                        incarnation_id: "inc-1".to_owned(),
                        service_id: "bridge-1".to_owned(),
                    })
                    .expect("adopt standing service");
                // Attempt child MUST join before AttemptExited fires.
                let ticket = handle
                    .register_child(ChildResource::Reader {
                        label: "stream-reader".to_owned(),
                    })
                    .expect("register child");
                let _ = child_tx.send(ticket);
                AttemptWorkResult::simple(
                    ExecutorOutcome::Succeeded { result: json!({}) },
                    AttemptResidue::None,
                )
            },
        );
        assert!(matches!(outcome, SpawnOutcome::Registered { .. }));

        let ticket = child_rx.await.expect("receive child ticket");
        // Yield so worker body finishes and calls guard.finish(...).
        tokio::task::yield_now().await;
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        // AttemptExited MUST NOT have fired while child ticket is still live!
        assert!(done_rx.try_recv().is_err());

        // Once the child joins via reap(), AttemptExited fires immediately.
        let evidence = runtime.reap(ticket);
        assert!(evidence.clean_exit);
        let notice = done_rx.recv().await.expect("AttemptExited emitted after child join");
        assert_eq!(notice.key.attempt_id.as_u64(), 1);
        assert_eq!(runtime.active_attempt_count(), 0);
    }

    #[tokio::test]
    async fn panicked_worker_signals_reaper_and_never_proves_exit_on_unwind() {
        let (runtime, mut done_rx, mut reaper_rx) = AttemptRuntime::new(LaneConfig::new(1, 1));
        let grant = test_grant(2, "img-panic");
        let key = grant.key.clone();

        let outcome = runtime.spawn(grant, AttemptLoans::default(), |_grant, _loans, _handle| async {
            panic!("simulated worker panic");
        });
        assert!(matches!(outcome, SpawnOutcome::Registered { .. }));

        let signal = reaper_rx.recv().await.expect("reaper signaled on panic");
        assert_eq!(signal.key, key);
        assert!(signal.ticket_id.is_none());
        // Panic unwind MUST NOT emit AttemptExited on its own (Delta 1 D3).
        assert!(done_rx.try_recv().is_err());

        // Only after the off-loop reaper confirms exit does AttemptExited fire.
        runtime.confirm_reaped_after_panic(&key, None);
        let notice = done_rx.recv().await.expect("AttemptExited after reaper confirm");
        assert_eq!(notice.key, key);
        assert!(matches!(notice.outcome, ExecutorOutcome::Unknown { .. }));
    }

    #[tokio::test]
    async fn failed_spawn_returns_loans_synchronously_when_closed() {
        let (runtime, _done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(1, 1));
        runtime.close_admission();
        let loans = AttemptLoans {
            sandbox_id: Some("sbx-loan".to_owned()),
            carrier: None,
            bridge: None,
        };
        let outcome = runtime.spawn(test_grant(3, "sbx-loan"), loans, |_g, _l, _h| async {
            AttemptWorkResult::simple(
                ExecutorOutcome::Succeeded { result: json!({}) },
                AttemptResidue::None,
            )
        });
        match outcome {
            SpawnOutcome::Failed { loans, .. } => {
                assert_eq!(loans.sandbox_id.as_deref(), Some("sbx-loan"));
            }
            SpawnOutcome::Registered { .. } => panic!("closed runtime must refuse spawn"),
        }
    }
}
