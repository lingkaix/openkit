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

// Owner of attempt table, child tracking, and release pool locks.
#![allow(clippy::disallowed_types)]

use std::collections::BTreeMap;
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};

use std::time::Duration;

use serde_json::Value;
use tokio::sync::{Semaphore, mpsc};

#[cfg(test)]
use super::capabilities::{AttemptId, StandingServiceKind};
use super::capabilities::{
    AttemptKey, AttemptOp, RetainedCleanupFacts, SandboxFacts, StandingCustodyHandle,
    StandingServiceRecord,
};
use super::exec_ctx::ExecCtx;
#[cfg(test)]
use super::exec_ctx::{AttemptCancelHandle, Clock, EpochCancelToken, ManualClock, OwnerBudget};
use super::kernel::{ExactStopProof, ExecutorOutcome};
use super::receipt_store::StorageEvidence;
use super::staging::{MaterialRevocationScope, RevocableView, StagedTempDir};
use crate::contract::{FailureResidue, HostObjectKind, StaticProviderBinding};

/// Immutable per-attempt grant passed by value into `AttemptRuntime::spawn` (U1 / U4).
///
/// Non-`Clone`, non-`Default`, non-`Deserialize`, private `_sealed` field; constructed ONLY
/// inside `HostControl` at T04 admission.
#[derive(Debug)]
#[allow(dead_code)]
pub struct AttemptGrant {
    pub key: AttemptKey,
    pub kind: HostObjectKind,
    pub op: AttemptOp,
    pub spec: Value,
    pub ctx: ExecCtx,
    pub sandbox_facts: Option<SandboxFacts>,
    pub material_scope: MaterialRevocationScope,
    _sealed: (),
}

impl AttemptGrant {
    pub(super) fn new_admitted(
        key: AttemptKey,
        kind: HostObjectKind,
        op: AttemptOp,
        spec: Value,
        ctx: ExecCtx,
        sandbox_facts: Option<SandboxFacts>,
        material_scope: MaterialRevocationScope,
    ) -> Self {
        Self {
            key,
            kind,
            op,
            spec,
            ctx,
            sandbox_facts,
            material_scope,
            _sealed: (),
        }
    }
}

/// Complete set of admission-bound loans matched once at T04 against full identity (U4 / U10 R4).
///
/// Carries only lightweight custody handles (`StandingCustodyHandle`); heavy I/O handles
/// stay in `epoch_runtime::StandingResourceVault`. Rights type: no `Clone`/`Copy`/`Default`.
pub struct AttemptLoans {
    pub sandbox_id: Option<String>,
    pub carrier: Option<StandingCustodyHandle>,
    pub bridge: Option<StandingCustodyHandle>,
    pub static_provider_bindings: Vec<StaticProviderBinding>,
    pub provider_secret_views: Vec<RevocableView>,
    pub has_live_sandbox_named: bool,
}

impl AttemptLoans {
    /// Internal empty loan set constructed solely inside `exec_core` (U4).
    pub(super) fn empty() -> Self {
        Self {
            sandbox_id: None,
            carrier: None,
            bridge: None,
            static_provider_bindings: Vec::new(),
            provider_secret_views: Vec::new(),
            has_live_sandbox_named: false,
        }
    }
}

/// Handles and late physical evidence returned by an attempt on exit (Delta 1 D2, D7, O2).
#[derive(Default)]
pub struct AttemptReturns {
    pub sandbox_id: Option<String>,
    pub carrier: Option<StandingCustodyHandle>,
    pub bridge: Option<StandingCustodyHandle>,
    pub late_native_id: Option<String>,
    pub cleanup_facts: Option<RetainedCleanupFacts>,
}

/// Residue reported on attempt exit (Delta 1).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AttemptResidue {
    None,
    Present,
    Unknown,
}

impl From<AttemptResidue> for FailureResidue {
    fn from(value: AttemptResidue) -> Self {
        match value {
            AttemptResidue::None => Self::None,
            AttemptResidue::Present => Self::Present,
            AttemptResidue::Unknown => Self::Unknown,
        }
    }
}

/// Optional proof attached to an attempt exit (Delta 1).
#[derive(Debug, Eq, PartialEq)]
#[allow(dead_code)]
pub enum AttemptProof {
    CreateReceipt { outcome_digest: String },
    StorageEvidence(StorageEvidence),
    PhysicalAbsence(ExactStopProof),
    NeverStarted,
}

static CHILD_TICKET_SEQ: AtomicU64 = AtomicU64::new(1);

/// Execution and cleanup lane sizing parameters (D3).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LaneConfig {
    /// Configured Sandbox slot count (`slot:sandbox`).
    pub configured_slots: usize,
    /// Isolated local filesystem cleanup lane capacity (always `>= 1`).
    pub cleanup_lanes: usize,
}

impl LaneConfig {
    /// Creates a `LaneConfig` sized to `configured_slots` with at least one isolated cleanup lane.
    pub const fn new(configured_slots: usize, cleanup_lanes: usize) -> Self {
        Self {
            configured_slots,
            cleanup_lanes: if cleanup_lanes == 0 { 1 } else { cleanup_lanes },
        }
    }

    /// Returns the execution lane capacity matching `exec:aggregate = configured_slots + 2`.
    pub(super) const fn exec_aggregate_lanes(&self) -> usize {
        super::kernel::max_concurrent_executors(self.configured_slots)
    }

    /// Returns the isolated cleanup lane capacity.
    pub(super) const fn cleanup_lane_capacity(&self) -> usize {
        self.cleanup_lanes
    }
}

/// Child resource registered under one attempt (must join before `AttemptExited`).
#[derive(Clone, Debug, Eq, PartialEq)]
#[allow(dead_code)]
pub enum ChildResource {
    Task {
        label: String,
    },
    Thread {
        label: String,
    },
    Process {
        pid: libc::pid_t,
        pgid: Option<libc::pid_t>,
    },
    Reader {
        label: String,
    },
    CleanupStage {
        label: String,
    },
}

/// Proved exit evidence produced when a child finishes or is reaped (`reap(Ticket) -> ExitEvidence`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExitEvidence {
    pub ticket_id: u64,
    pub key: AttemptKey,
    pub child: ChildResource,
    pub clean_exit: bool,
    pub exit_code: Option<i32>,
}

/// Signal emitted to the off-loop reaper when a worker or child ticket unwinds via panic (Delta 1 D3).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReapSignal {
    pub key: AttemptKey,
    pub ticket_id: Option<u64>,
    pub child: Option<ChildResource>,
    pub reason: String,
}

/// Completion notice emitted strictly after the worker and all attempt children have proved exit.
///
/// U1: non-`Clone`, non-`Default`, non-`Deserialize`, private fields; built ONLY by
/// `AttemptCompletionSlot::take_exit_notice` inside `attempt_runtime`.
pub struct AttemptExitNotice {
    key: AttemptKey,
    outcome: ExecutorOutcome,
    returns: AttemptReturns,
    residue: AttemptResidue,
    proof: Option<AttemptProof>,
    _sealed: (),
}

impl AttemptExitNotice {
    fn new(
        key: AttemptKey,
        outcome: ExecutorOutcome,
        returns: AttemptReturns,
        residue: AttemptResidue,
        proof: Option<AttemptProof>,
    ) -> Self {
        Self {
            key,
            outcome,
            returns,
            residue,
            proof,
            _sealed: (),
        }
    }

    pub fn key(&self) -> &AttemptKey {
        &self.key
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn outcome(&self) -> &ExecutorOutcome {
        &self.outcome
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn residue(&self) -> AttemptResidue {
        self.residue
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn proof(&self) -> Option<&AttemptProof> {
        self.proof.as_ref()
    }

    pub(super) fn into_parts(
        self,
    ) -> (
        AttemptKey,
        ExecutorOutcome,
        AttemptReturns,
        AttemptResidue,
        Option<AttemptProof>,
    ) {
        (
            self.key,
            self.outcome,
            self.returns,
            self.residue,
            self.proof,
        )
    }
}

/// Result of `AttemptRuntime::spawn(grant, loans, work)` (U4: returns original unstarted grant+loans on failure).
#[allow(clippy::large_enum_variant, dead_code)]
pub enum SpawnOutcome {
    Registered {
        key: AttemptKey,
    },
    Failed {
        grant: AttemptGrant,
        loans: AttemptLoans,
        reason: String,
    },
}

/// Return value produced by a worker body running inside `AttemptRuntime::spawn`.
pub struct AttemptWorkResult {
    pub outcome: ExecutorOutcome,
    pub returns: AttemptReturns,
    pub residue: AttemptResidue,
    pub proof: Option<AttemptProof>,
}

impl AttemptWorkResult {
    /// Convenience constructor for an outcome with default empty returns and no proof.
    pub fn simple(outcome: ExecutorOutcome, residue: AttemptResidue) -> Self {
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
    failed_cleanups: Vec<String>,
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
            failed_cleanups: Vec::new(),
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
        let mut work = self.result.take().unwrap_or_else(|| AttemptWorkResult {
            outcome: ExecutorOutcome::Unknown {
                what: "attempt_exited_without_result".to_owned(),
                inspection: "reaper_completed".to_owned(),
                detail: None,
            },
            returns: AttemptReturns::default(),
            residue: AttemptResidue::Unknown,
            proof: None,
        });
        // H-P3: cleanup failure enters the exit record; failed cleanup NEVER reports clean success.
        if !self.failed_cleanups.is_empty() {
            let failed_stages = std::mem::take(&mut self.failed_cleanups);
            if matches!(
                work.outcome,
                ExecutorOutcome::Succeeded { .. }
                    | ExecutorOutcome::Failed {
                        residue: FailureResidue::None,
                        ..
                    }
            ) {
                work.outcome = ExecutorOutcome::Unknown {
                    what: "staging_cleanup_unproved".to_owned(),
                    inspection: "staging_cleanup_failed".to_owned(),
                    detail: Some(serde_json::json!({ "failedCleanups": failed_stages })),
                };
            }
            if work.residue == AttemptResidue::None {
                work.residue = AttemptResidue::Unknown;
            }
        }
        Some(AttemptExitNotice::new(
            self.key.clone(),
            work.outcome,
            work.returns,
            work.residue,
            work.proof,
        ))
    }
}

struct SharedAttemptEntry {
    slot: Mutex<AttemptCompletionSlot>,
    ctx: super::exec_ctx::ExecCtx,
    lane: BlockingLane,
    done_tx: mpsc::UnboundedSender<AttemptExitNotice>,
    reaper_tx: mpsc::UnboundedSender<ReapSignal>,
    runtime: Weak<AttemptRuntimeInner>,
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
            // U5: decrement lock-free `active_count` and remove from `active` strictly BEFORE
            // sending `AttemptExitNotice` so any receiver immediately sees `active_attempt_count() == 0`.
            if let Some(runtime) = self.runtime.upgrade() {
                runtime.active_count.fetch_sub(1, Ordering::SeqCst);
                let mut active = runtime
                    .active
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some(current) = active.get(notice.key())
                    && std::ptr::eq(Arc::as_ptr(current), self as *const Self)
                {
                    active.remove(notice.key());
                }
            }
            let _ = self.done_tx.send(notice);
        }
    }
}

/// Per-child join ticket returned by `AttemptRuntime::register_child` or `cleanup` (Delta 1).
///
/// Calling `mark_joined(evidence)` proves the child exited. Dropping a `JoinTicket` without
/// proving exit (for example during a panic unwind) ONLY signals the reaper and does NOT
/// release the attempt's exit gate.
pub struct JoinTicket {
    ticket_id: u64,
    key: AttemptKey,
    child: ChildResource,
    entry: Arc<SharedAttemptEntry>,
    joined: AtomicBool,
    auto_reaped: bool,
}

#[allow(dead_code)]
impl JoinTicket {
    /// Returns the ticket's unique ID.
    pub const fn ticket_id(&self) -> u64 {
        self.ticket_id
    }

    /// Returns the attempt key this child belongs to.
    pub fn key(&self) -> &AttemptKey {
        &self.key
    }

    /// Returns the child resource metadata.
    pub fn child(&self) -> &ChildResource {
        &self.child
    }

    /// Proves that this child has physically exited; records failed cleanup/reap evidence
    /// into the exit record and emits `AttemptExited` if it was the last barrier (U1: private).
    fn mark_joined(self, clean_exit: bool, exit_code: Option<i32>) -> ExitEvidence {
        self.joined.store(true, Ordering::SeqCst);
        {
            let mut guard = self
                .entry
                .slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.pending_children.remove(&self.ticket_id);
            guard.unreaped_panicked_children.remove(&self.ticket_id);
            if !clean_exit {
                let label = match &self.child {
                    ChildResource::CleanupStage { label } => label.clone(),
                    other => format!("{other:?}"),
                };
                guard.failed_cleanups.push(label);
            }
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
        if self.auto_reaped {
            // Observer ticket for a runtime-managed cleanup stage: remove only the observer
            // entry without emitting a spurious panic signal; the cleanup task's own ticket
            // still gates AttemptExited until staging removal completes.
            {
                let mut guard = self
                    .entry
                    .slot
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.pending_children.remove(&self.ticket_id);
            }
            self.entry.maybe_emit_exit();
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
                guard
                    .unreaped_panicked_children
                    .insert(self.ticket_id, child);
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
pub(super) struct AttemptExitGuard {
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
    pub(super) fn finish(mut self, result: AttemptWorkResult) {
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

/// Capacity lane selected for an attempt's blocking jobs (U5).
///
/// Selects worker pool capacity only; never grants execution permission.
#[derive(Clone, Copy, PartialEq, Eq)]
enum BlockingLane {
    Ordinary,
    Release,
}

/// One-shot handover container owning a queued blocking job and its `JoinTicket` together (R2-3).
enum ClaimState<F> {
    Queued { f: F, ticket: JoinTicket },
    Claimed { ticket: JoinTicket },
    Revoked,
}

fn revoke_queued<F>(claim: &Mutex<ClaimState<F>>) -> bool {
    let taken = {
        let mut guard = claim
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match std::mem::replace(&mut *guard, ClaimState::Revoked) {
            ClaimState::Queued { f, ticket } => Some((f, ticket)),
            other => {
                *guard = other;
                None
            }
        }
    };
    if let Some((f, ticket)) = taken {
        drop(f);
        let _ = ticket.mark_joined(true, None);
        true
    } else {
        false
    }
}

fn take_claimed_ticket<F>(claim: &Mutex<ClaimState<F>>) -> Option<JoinTicket> {
    let mut guard = claim
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match std::mem::replace(&mut *guard, ClaimState::Revoked) {
        ClaimState::Claimed { ticket } => Some(ticket),
        other => {
            *guard = other;
            None
        }
    }
}

/// Sole blocking-job invocation site after `ClaimState::Queued -> Claimed` and `effective_ctx.check()` (R2-3).
fn invoke_claimed_job<T, F>(#[cfg(test)] label: &str, f: F) -> std::thread::Result<T>
where
    F: FnOnce() -> T,
{
    #[cfg(test)]
    {
        let label_for_entry = label.to_owned();
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            super::test_points::hit_blocking_callback_entry(&label_for_entry);
            f()
        }))
    }
    #[cfg(not(test))]
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f))
}

/// Handle passed to a spawned worker so it can register children, adopt standing services,
/// and offload local non-secret staging cleanup onto the isolated cleanup lane.
///
/// Only `AttemptHandle<true>` (minted exclusively by `AttemptRuntime::spawn_sandbox_create`
/// for `HostObjectKind::Sandbox` + `AttemptOp::StartObject`) exposes `run_create_unwind`.
/// All other workers (Image, Storage, Transfer, and Sandbox Stop) receive `AttemptHandle<false>`.
#[derive(Clone)]
pub struct AttemptHandle<const CREATE_UNWIND: bool = false> {
    key: AttemptKey,
    entry: Arc<SharedAttemptEntry>,
    runtime: AttemptRuntime,
    /// Single absolute capped deadline computed once at entry from `entry.ctx` (R2-3 item 4).
    /// Once stored, capped blocking calls read this fixed instant and never recompute `now + cap`.
    capped_ctx: Option<ExecCtx>,
}

/// Typed outcome error from `AttemptHandle::run_blocking` and `AttemptHandle::run_blocking_capped`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BlockingError {
    /// Context aborted before the queued blocking job started (not a started child; D3 / R2-3).
    Aborted(super::exec_ctx::ExecAbortReason),
    /// Blocking child failed to register, panicked, or dropped without result.
    Failed(String),
}

#[allow(dead_code)]
impl<const CREATE_UNWIND: bool> AttemptHandle<CREATE_UNWIND> {
    /// Returns the exact attempt key for this worker.
    pub fn key(&self) -> &AttemptKey {
        &self.key
    }

    /// Registers a child resource under this attempt (`register_child(Key, Child) -> JoinTicket`).
    pub fn register_child(&self, child: ChildResource) -> Option<JoinTicket> {
        AttemptRuntime::register_child_for_entry(&self.key, Arc::clone(&self.entry), child, false)
    }

    /// Adopts a standing service (bridge or bootstrap monitor) under this incarnation so it is
    /// NOT tracked as an attempt child (Delta 1 D3).
    pub fn adopt_standing(&self, service: StandingServiceRecord) -> Result<(), String> {
        self.runtime.adopt_standing_for_entry(&self.entry, service)
    }

    /// Schedules local non-secret `StagedTempDir` removal on the isolated cleanup lane, returning
    /// a `JoinTicket` that holds `AttemptExited` until cleanup finishes (Delta 1 D8).
    pub fn cleanup(&self, stage: StagedTempDir) -> Option<JoinTicket> {
        self.runtime
            .cleanup_for_entry(&self.key, Arc::clone(&self.entry), stage)
    }

    /// Returns a cloned handle carrying a single absolute capped deadline computed once as
    /// `min(effective_deadline, clock.now() + cap)` on the attempt's `Clock` (R2-3 item 4).
    /// Subsequent `run_blocking_capped` calls read the stored instant and never recompute `now + cap`.
    pub fn with_cap(&self, cap: Duration) -> Self {
        let capped = self.effective_ctx().with_capped_duration(cap);
        Self {
            key: self.key.clone(),
            entry: Arc::clone(&self.entry),
            runtime: self.runtime.clone(),
            capped_ctx: Some(capped),
        }
    }

    /// Returns the active context bound to this handle (the stored capped instant if `with_cap`
    /// was called, otherwise the original entry context).
    pub fn effective_ctx(&self) -> &ExecCtx {
        self.capped_ctx.as_ref().unwrap_or(&self.entry.ctx)
    }

    /// Downgrades to an ordinary `AttemptHandle<false>` without Create unwind capability.
    pub fn without_create_unwind(&self) -> AttemptHandle<false> {
        AttemptHandle {
            key: self.key.clone(),
            entry: Arc::clone(&self.entry),
            runtime: self.runtime.clone(),
            capped_ctx: self.capped_ctx.clone(),
        }
    }

    /// Selects worker pool capacity for a blocking job. Reads `self.entry.lane` only here (U5 / R2-3).
    // Owner of attempt runtime task/blocking/cleanup spawning.
    #[allow(clippy::disallowed_methods)]
    fn dispatch_on_lane<F>(&self, job: F, #[cfg(test)] record_ordinary_queued: bool)
    where
        F: FnOnce() + Send + 'static,
    {
        match self.entry.lane {
            BlockingLane::Release => {
                // R10 / B9: approved Stop runs on its own release worker pool independent of Tokio's
                // ordinary blocking pool so busy ordinary work never stalls ingress close or teardown.
                drop(self.runtime.dispatch_release_blocking(job));
            }
            BlockingLane::Ordinary => {
                drop(tokio::task::spawn_blocking(job));
                #[cfg(test)]
                if record_ordinary_queued {
                    super::test_points::record_blocking_job_queued();
                }
            }
        }
    }

    /// Single blocking handover gate unifying `run_blocking` and `run_blocking_capped` (U5 / H7 / R2-3).
    ///
    /// Every unclaimed attempt job on every lane starts only if `effective_ctx.check()` succeeds.
    /// `ClaimState<F>` owns `f` and `JoinTicket` together under one off-loop lock:
    /// - Worker: take `Queued -> Claimed`, then check `effective_ctx`; `Ok` -> invoke `f`; `Err` -> settle as not started.
    /// - Waiter (on any stop fact or drop): take `Queued -> Revoked`, drop `f` off-lock, settle ticket as not started.
    async fn run_blocking_inner<T, F>(
        &self,
        effective_ctx: ExecCtx,
        label: String,
        #[cfg_attr(not(test), allow(unused_variables))] is_metadata: bool,
        f: F,
    ) -> Result<T, BlockingError>
    where
        F: FnOnce() -> T + Send + 'static,
        T: Send + 'static,
    {
        if let Err(abort) = effective_ctx.check() {
            return Err(BlockingError::Aborted(abort));
        }

        let ticket = self
            .register_child(ChildResource::Thread {
                label: label.clone(),
            })
            .ok_or_else(|| {
                BlockingError::Failed(format!("attempt {:?} is not active", self.key.attempt_id))
            })?;
        let claim = Arc::new(Mutex::new(ClaimState::Queued { f, ticket }));
        let claim_worker = Arc::clone(&claim);
        let (done_tx, mut done_rx) = tokio::sync::oneshot::channel::<Result<T, BlockingError>>();

        // RAII drop guard revokes the queued slot if caller drops the future before claim (U5 / D12).
        struct RevokeOnDrop<F> {
            claim: Arc<Mutex<ClaimState<F>>>,
        }
        impl<F> Drop for RevokeOnDrop<F> {
            fn drop(&mut self) {
                revoke_queued(&self.claim);
            }
        }
        let _drop_guard = RevokeOnDrop {
            claim: Arc::clone(&claim),
        };

        let ctx_worker = effective_ctx.clone();
        let label_worker = label.clone();
        let job = move || {
            #[cfg(test)]
            let _worker_return_guard =
                super::test_points::BlockingWorkerReturnGuard::new(label_worker.clone());
            #[cfg(test)]
            if is_metadata {
                super::test_points::hit_worker_metadata_dispatch_blocking();
            }
            #[cfg(test)]
            super::test_points::hit_blocking_worker_before_claim(&label_worker);

            let claimed_f = {
                let mut guard = claim_worker
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                match std::mem::replace(&mut *guard, ClaimState::Revoked) {
                    ClaimState::Queued { f, ticket } => {
                        *guard = ClaimState::Claimed { ticket };
                        Some(f)
                    }
                    other => {
                        *guard = other;
                        None
                    }
                }
            };
            let Some(f) = claimed_f else {
                return;
            };

            if let Err(abort) = ctx_worker.check() {
                drop(f);
                if let Some(ticket) = take_claimed_ticket(&claim_worker) {
                    let _ = ticket.mark_joined(true, None);
                }
                let _ = done_tx.send(Err(BlockingError::Aborted(abort)));
                return;
            }

            #[cfg(test)]
            if is_metadata {
                super::test_points::record_worker_metadata_started();
            }
            let outcome = invoke_claimed_job(
                #[cfg(test)]
                &label_worker,
                f,
            );
            let ticket = take_claimed_ticket(&claim_worker);
            match outcome {
                Ok(value) => {
                    if let Some(ticket) = ticket {
                        let _ = ticket.mark_joined(true, None);
                    }
                    let _ = done_tx.send(Ok(value));
                }
                Err(_panic) => {
                    // Drop ticket without `mark_joined`: transfers child to unreaped bucket and
                    // signals the off-loop reaper (never proves exit on panic).
                    drop(ticket);
                    let _ = done_tx.send(Err(BlockingError::Failed(format!(
                        "attempt blocking child '{label_worker}' panicked"
                    ))));
                }
            }
        };

        self.dispatch_on_lane(
            job,
            #[cfg(test)]
            !is_metadata,
        );
        #[cfg(test)]
        super::test_points::record_blocking_label_queued(&label);
        #[cfg(test)]
        if is_metadata {
            super::test_points::hit_metadata_waiter_blocking();
        }

        let aborted = tokio::select! {
            biased;
            res = &mut done_rx => {
                return match res {
                    Ok(result) => result,
                    Err(_) => Err(BlockingError::Failed(format!(
                        "attempt blocking child '{label}' channel dropped"
                    ))),
                };
            }
            reason = effective_ctx.wait_until_aborted() => reason,
        };

        if revoke_queued(&claim) {
            return Err(BlockingError::Aborted(aborted));
        }

        // Claimed before revoke: keep join barrier until the worker releases its ticket.
        match done_rx.await {
            Ok(result) => result,
            Err(_) => Err(BlockingError::Failed(format!(
                "attempt blocking child '{label}' channel dropped"
            ))),
        }
    }

    /// Runs blocking work on Tokio's blocking pool (or dedicated release pool for Stop) as a
    /// registered `ChildResource::Thread` child of this attempt via the single handover gate (U5 / H7 / R2-3).
    pub async fn run_blocking<T, F>(
        &self,
        label: impl Into<String>,
        f: F,
    ) -> Result<T, BlockingError>
    where
        F: FnOnce() -> T + Send + 'static,
        T: Send + 'static,
    {
        self.run_blocking_inner(self.entry.ctx.clone(), label.into(), false, f)
            .await
    }

    /// Runs blocking work via the single handover gate while holding a lent resource (`loan`, e.g.
    /// `CredentialCarrier`) outside the queued closure so revoking before claim never drops it (R2-3).
    pub async fn run_blocking_with_loan<S, T, F>(
        &self,
        label: impl Into<String>,
        loan: S,
        work: F,
    ) -> (S, Result<T, BlockingError>)
    where
        F: FnOnce(&mut S) -> T + Send + 'static,
        S: Send + 'static,
        T: Send + 'static,
    {
        let slot = Arc::new(Mutex::new(Some(loan)));
        let slot_worker = Arc::clone(&slot);
        let result = self
            .run_blocking_inner(self.entry.ctx.clone(), label.into(), false, move || {
                let mut guard = slot_worker
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let state = guard
                    .as_mut()
                    .expect("blocking loan slot populated while job runs");
                work(state)
            })
            .await;
        let returned = slot
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
            .expect("blocking loan slot preserved across run_blocking");
        (returned, result)
    }

    /// Runs a capped blocking job (such as metadata observation) via the single handover gate.
    ///
    /// When this handle was created via `with_cap`, reads the stored absolute deadline instant
    /// directly without recomputing `now + cap`. Otherwise derives `min(entry_deadline, now + cap)`
    /// once from the attempt's original entry context (R2-3 item 4).
    pub async fn run_blocking_capped<T, F>(
        &self,
        cap: Duration,
        label: impl Into<String>,
        work: F,
    ) -> Result<T, BlockingError>
    where
        F: FnOnce(ExecCtx) -> T + Send + 'static,
        T: Send + 'static,
    {
        #[cfg(test)]
        super::test_points::hit_metadata_cap_handoff_blocking();
        let effective_ctx = match &self.capped_ctx {
            Some(stored) => stored.clone(),
            None => self.entry.ctx.with_capped_duration(cap),
        };
        let ctx_for_work = effective_ctx.clone();
        self.run_blocking_inner(effective_ctx, label.into(), true, move || {
            work(ctx_for_work)
        })
        .await
    }

    /// Adopts a standing service under this incarnation and spawns its long-lived async task
    /// inside `attempt_runtime` so it survives `AttemptExited` and keeps `SC2 == 0` (Delta 1 D3).
    // Owner of attempt runtime task/blocking/cleanup spawning.
    #[allow(clippy::disallowed_methods)]
    pub(super) fn spawn_standing_service<F>(
        &self,
        service: StandingServiceRecord,
        fut: F,
    ) -> Result<tokio::task::JoinHandle<F::Output>, String>
    where
        F: Future + Send + 'static,
        F::Output: Send + 'static,
    {
        self.adopt_standing(service)?;
        Ok(tokio::spawn(fut))
    }
}

impl AttemptHandle<true> {
    /// Runs one closed pre-Gateway Create unwind / failure-inspection step on the isolated
    /// cleanup pool as a registered `ChildResource::Thread` child (D3 / H13 / R2-3 item 5).
    ///
    /// Exists only on `AttemptHandle<true>`, minted solely for `HostObjectKind::Sandbox` +
    /// `AttemptOp::StartObject`. Only `workers::sandbox_worker::create_unwind::CreateUnwind::run`
    /// may call this method.
    pub async fn run_create_unwind<T, F>(&self, label: &'static str, action: F) -> Result<T, String>
    where
        F: FnOnce() -> T + Send + 'static,
        T: Send + 'static,
    {
        let ticket = self
            .register_child(ChildResource::Thread {
                label: label.to_owned(),
            })
            .ok_or_else(|| format!("attempt {:?} is not active", self.key.attempt_id))?;
        let job = move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(action));
            (outcome, ticket)
        };
        let joined = spawn_epoch_blocking("attempt.blocking.cleanup", job)
            .await
            .map_err(|_| format!("attempt blocking child '{label}' cleanup worker closed"));
        match joined {
            Ok((Ok(value), ticket)) => {
                let _ = ticket.mark_joined(true, None);
                Ok(value)
            }
            Ok((Err(_panic), ticket)) => {
                drop(ticket);
                Err(format!("attempt blocking child '{label}' panicked"))
            }
            Err(err) => Err(err),
        }
    }
}

/// Spawns an Epoch-standing async service task (for example `docker_ingress` listener/connection
/// loops, `live_inspection` server, H2 connection driver, or standing bridge tasks) from the
/// single `attempt_runtime` spawner boundary (`SC2 == 0`, D3).
// Owner of attempt runtime task/blocking/cleanup spawning.
#[allow(clippy::disallowed_methods)]
pub fn spawn_epoch_standing_task<F>(
    _label: &'static str,
    fut: F,
) -> tokio::task::JoinHandle<F::Output>
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    tokio::spawn(fut)
}

/// Spawns an Epoch-level off-loop blocking job outside an attempt (for example readiness
/// receipt identity, readiness mount observation, live inspection, or receipt retirement)
/// on a dedicated Epoch blocking lane isolated from Tokio's attempt blocking pool (`SC2 == 0`,
/// Class E / D3).
// Owner of attempt runtime task/blocking/cleanup spawning.
#[allow(clippy::disallowed_methods)]
pub fn spawn_epoch_blocking<T, F>(_label: &'static str, f: F) -> tokio::sync::oneshot::Receiver<T>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    static EPOCH_BLOCKING_TX: OnceLock<std::sync::mpsc::Sender<Box<dyn FnOnce() + Send>>> =
        OnceLock::new();
    let tx = EPOCH_BLOCKING_TX.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<Box<dyn FnOnce() + Send>>();
        let rx = Arc::new(Mutex::new(rx));
        // 6 dedicated epoch-blocking threads: accommodates live_inspection's 4 concurrent
        // measurement slots plus readiness/receipt commits without touching Tokio's attempt pool.
        for idx in 0..6 {
            let rx_worker = Arc::clone(&rx);
            let _ = std::thread::Builder::new()
                .name(format!("nanohost-epoch-blocking-{idx}"))
                .spawn(move || {
                    loop {
                        let job = {
                            let guard = rx_worker
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner());
                            guard.recv()
                        };
                        let Ok(job) = job else {
                            break;
                        };
                        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(job));
                    }
                });
        }
        tx
    });
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    let _ = tx.send(Box::new(move || {
        let _ = done_tx.send(f());
    }));
    done_rx
}

/// Runs a short scoped helper thread (for example private mount-namespace unshare) from the
/// single `attempt_runtime` spawner boundary (`SC2 == 0`).
pub fn run_scoped_thread<T, F>(f: F) -> Result<T, Box<dyn std::any::Any + Send>>
where
    F: FnOnce() -> T + Send,
    T: Send,
{
    std::thread::scope(|scope| scope.spawn(f).join())
}

/// Spawns one connection/exchange task inside an Epoch-owned `tokio::task::JoinSet` from the
/// single `attempt_runtime` spawner boundary (`SC2 == 0`).
pub fn spawn_in_join_set<F>(jobs: &mut tokio::task::JoinSet<F::Output>, fut: F)
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    jobs.spawn(fut);
}

/// Runs a synchronous startup blocking bridge via `tokio::task::block_in_place` from the single
/// `attempt_runtime` spawner boundary (`SC2 == 0`).
// Owner of attempt runtime task/blocking/cleanup spawning.
#[allow(clippy::disallowed_methods)]
pub fn run_startup_block_in_place<T, F>(f: F) -> T
where
    F: FnOnce() -> T,
{
    tokio::task::block_in_place(f)
}

struct AttemptRuntimeInner {
    config: LaneConfig,
    done_tx: mpsc::UnboundedSender<AttemptExitNotice>,
    reaper_tx: mpsc::UnboundedSender<ReapSignal>,
    exec_lanes: Arc<Semaphore>,
    /// Reserved release lane for approved Sandbox Stop attempts apart from ordinary attempts (H-P6).
    release_lanes: Arc<Semaphore>,
    cleanup_lanes: Arc<Semaphore>,
    /// Dedicated OS worker channel for isolated cleanup and child reaping, independent of
    /// Tokio's blocking pool so saturated blocking workers never delay cleanup/join (D3/W7).
    cleanup_worker: OnceLock<std::sync::mpsc::Sender<Box<dyn FnOnce() + Send>>>,
    /// Dedicated OS worker pool for approved Sandbox Stop blocking work (R10 / B9), isolated
    /// from Tokio's ordinary blocking pool so busy ordinary attempts never stall ingress close.
    release_worker: OnceLock<std::sync::mpsc::Sender<Box<dyn FnOnce() + Send>>>,
    closed: AtomicBool,
    /// Lock-free active attempt counter read by `active_attempt_count` and updated on spawn/exit (U5/U8).
    active_count: AtomicUsize,
    /// Off-loop attempt registry populated on the worker task (never locked on the session loop, U8).
    active: Mutex<BTreeMap<AttemptKey, Arc<SharedAttemptEntry>>>,
    /// Standing services adopted under an incarnation (survive `AttemptExited`, Delta 1 D3).
    standing_services: Mutex<BTreeMap<String, Vec<StandingServiceRecord>>>,
}

// Owner of attempt runtime task/blocking/cleanup spawning.
#[allow(clippy::disallowed_methods)]
fn dispatch_isolated_cleanup<T, F>(
    worker: &OnceLock<std::sync::mpsc::Sender<Box<dyn FnOnce() + Send>>>,
    f: F,
) -> tokio::sync::oneshot::Receiver<T>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    let tx = worker.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<Box<dyn FnOnce() + Send>>();
        let _ = std::thread::Builder::new()
            .name("nanohost-cleanup".to_owned())
            .spawn(move || {
                while let Ok(job) = rx.recv() {
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(job));
                }
            });
        tx
    });
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    let _ = tx.send(Box::new(move || {
        let _ = done_tx.send(f());
    }));
    done_rx
}

/// Single production spawner owning execution lanes, isolated cleanup lane, and exit guards (D3 / EP2).
#[derive(Clone)]
pub struct AttemptRuntime {
    inner: Arc<AttemptRuntimeInner>,
}

impl AttemptRuntime {
    /// Creates an `AttemptRuntime` along with its `AttemptExited` and off-loop `ReapSignal` receivers.
    pub fn new(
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
                release_lanes: Arc::new(Semaphore::new(config.configured_slots.max(1))),
                cleanup_lanes: Arc::new(Semaphore::new(config.cleanup_lane_capacity())),
                cleanup_worker: OnceLock::new(),
                release_worker: OnceLock::new(),
                config,
                done_tx,
                reaper_tx,
                closed: AtomicBool::new(false),
                active_count: AtomicUsize::new(0),
                active: Mutex::new(BTreeMap::new()),
                standing_services: Mutex::new(BTreeMap::new()),
            }),
        };
        (runtime, done_rx, reaper_rx)
    }

    /// Spawns the off-loop reaper that kills/reaps orphaned child processes on panic/unwind
    /// signals and confirms exit strictly after child termination (Delta 1 D3).
    // Owner of attempt runtime task/blocking/cleanup spawning.
    #[allow(clippy::disallowed_methods)]
    pub fn spawn_reaper(&self, mut reaper_rx: mpsc::UnboundedReceiver<ReapSignal>) {
        let runtime = self.clone();
        tokio::spawn(async move {
            while let Some(signal) = reaper_rx.recv().await {
                if let Some(ChildResource::Process { pid, pgid }) = signal.child {
                    loop {
                        let proved =
                            dispatch_isolated_cleanup(&runtime.inner.cleanup_worker, move || {
                                kill_and_wait_pid(pid, pgid).0
                            })
                            .await
                            .unwrap_or(false);
                        if proved {
                            break;
                        }
                        super::exec_ctx::sleep_async_step(std::time::Duration::from_millis(50))
                            .await;
                    }
                }
                let entry_ctx = {
                    let active = runtime
                        .inner
                        .active
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    active.get(&signal.key).map(|entry| entry.ctx.clone())
                };
                if let Some(ctx) = entry_ctx {
                    while ctx.has_remaining_children() {
                        let ctx_clone = ctx.clone();
                        let proved =
                            dispatch_isolated_cleanup(&runtime.inner.cleanup_worker, move || {
                                ctx_clone.reap_remaining_children_once()
                            })
                            .await
                            .unwrap_or(false);
                        if proved {
                            break;
                        }
                        super::exec_ctx::sleep_async_step(std::time::Duration::from_millis(50))
                            .await;
                    }
                }
                runtime.confirm_reaped_after_panic(&signal.key, signal.ticket_id);
            }
        });
    }

    /// Returns standing services currently adopted under `incarnation_id` (Delta 1 D3).
    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) fn standing_services_for_incarnation(
        &self,
        incarnation_id: &str,
    ) -> Vec<StandingServiceRecord> {
        self.inner
            .standing_services
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(incarnation_id)
            .cloned()
            .unwrap_or_default()
    }

    /// Retires and returns all standing services bound to `incarnation_id` when the incarnation stops.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) fn retire_standing_incarnation(
        &self,
        incarnation_id: &str,
    ) -> Vec<StandingServiceRecord> {
        self.inner
            .standing_services
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(incarnation_id)
            .unwrap_or_default()
    }

    /// Returns the lane sizing configuration.
    #[allow(dead_code)]
    pub(super) fn lane_config(&self) -> LaneConfig {
        self.inner.config
    }

    /// Closes admission of new attempts (existing attempts finish and drain normally).
    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) fn close_admission(&self) {
        self.inner.closed.store(true, Ordering::SeqCst);
    }

    /// Spawns one attempt on the execution lanes wrapped in `AttemptExitGuard` (Delta 1:
    /// `spawn(Grant, Loans) -> Registered | Failed(Loans)`).
    pub fn spawn<F, Fut>(&self, grant: AttemptGrant, loans: AttemptLoans, work: F) -> SpawnOutcome
    where
        F: FnOnce(AttemptGrant, AttemptLoans, AttemptHandle<false>) -> Fut + Send + 'static,
        Fut: Future<Output = AttemptWorkResult> + Send + 'static,
    {
        self.spawn_inner::<false, F, Fut>(grant, loans, work)
    }

    /// Spawns one Sandbox Create attempt with `AttemptHandle<true>`, the sole handle type that
    /// permits closed pre-Gateway Create unwind (R2-3 item 5).
    pub fn spawn_sandbox_create<F, Fut>(
        &self,
        grant: AttemptGrant,
        loans: AttemptLoans,
        work: F,
    ) -> SpawnOutcome
    where
        F: FnOnce(AttemptGrant, AttemptLoans, AttemptHandle<true>) -> Fut + Send + 'static,
        Fut: Future<Output = AttemptWorkResult> + Send + 'static,
    {
        if grant.kind != HostObjectKind::Sandbox || grant.op != AttemptOp::StartObject {
            return SpawnOutcome::Failed {
                grant,
                loans,
                reason: "spawn_sandbox_create requires Sandbox StartObject".to_owned(),
            };
        }
        self.spawn_inner::<true, F, Fut>(grant, loans, work)
    }

    // Owner of attempt runtime task/blocking/cleanup spawning.
    #[allow(clippy::disallowed_methods)]
    fn spawn_inner<const CREATE_UNWIND: bool, F, Fut>(
        &self,
        grant: AttemptGrant,
        loans: AttemptLoans,
        work: F,
    ) -> SpawnOutcome
    where
        F: FnOnce(AttemptGrant, AttemptLoans, AttemptHandle<CREATE_UNWIND>) -> Fut + Send + 'static,
        Fut: Future<Output = AttemptWorkResult> + Send + 'static,
    {
        if self.inner.closed.load(Ordering::SeqCst) {
            return SpawnOutcome::Failed {
                grant,
                loans,
                reason: "attempt runtime admission is closed".to_owned(),
            };
        }
        let lane_pool = if grant.op == AttemptOp::StopObject {
            &self.inner.release_lanes
        } else {
            &self.inner.exec_lanes
        };
        let Ok(permit) = Arc::clone(lane_pool).try_acquire_owned() else {
            return SpawnOutcome::Failed {
                grant,
                loans,
                reason: "exec:aggregate lane capacity exhausted".to_owned(),
            };
        };
        let key = grant.key.clone();
        let ctx_for_attempt = grant.ctx.clone();
        let lane = if grant.op == AttemptOp::StopObject {
            BlockingLane::Release
        } else {
            BlockingLane::Ordinary
        };
        let entry = Arc::new(SharedAttemptEntry {
            slot: Mutex::new(AttemptCompletionSlot::new(key.clone())),
            ctx: ctx_for_attempt.clone(),
            lane,
            done_tx: self.inner.done_tx.clone(),
            reaper_tx: self.inner.reaper_tx.clone(),
            runtime: Arc::downgrade(&self.inner),
        });
        // U8: zero mutexes taken on the session loop during spawn; active_count is lock-free and
        // the worker registers itself into the off-loop `active` table on its own task.
        self.inner.active_count.fetch_add(1, Ordering::SeqCst);

        let handle = AttemptHandle::<CREATE_UNWIND> {
            key: key.clone(),
            entry: Arc::clone(&entry),
            runtime: self.clone(),
            capped_ctx: None,
        };
        let guard = AttemptExitGuard::new(Arc::clone(&entry));
        let runtime_cleanup = self.clone();
        let key_cleanup = key.clone();
        let entry_reap = Arc::clone(&entry);
        tokio::spawn(async move {
            {
                let mut active = runtime_cleanup
                    .inner
                    .active
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                active.insert(key_cleanup.clone(), Arc::clone(&entry_reap));
            }
            let result = work(grant, loans, handle).await;
            // R4 / A15: if any registered child process group has not proved ESRCH, keep
            // attempt registration and responsibility until ESRCH is proved; record cleanup fault
            // so the attempt cannot report clean success.
            if ctx_for_attempt.has_remaining_children() {
                {
                    let mut slot = entry_reap
                        .slot
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    slot.failed_cleanups
                        .push("unproved_process_group_reaped".to_owned());
                }
                while ctx_for_attempt.has_remaining_children() {
                    let ctx_clone = ctx_for_attempt.clone();
                    let proved = dispatch_isolated_cleanup(
                        &runtime_cleanup.inner.cleanup_worker,
                        move || ctx_clone.reap_remaining_children_once(),
                    )
                    .await
                    .unwrap_or(false);
                    if proved {
                        break;
                    }
                    super::exec_ctx::sleep_async_step(std::time::Duration::from_millis(50)).await;
                }
            }
            // Release the exec:aggregate lane permit strictly BEFORE emitting AttemptExited so
            // the owner loop can immediately dispatch queued work on the freed lane without racing.
            drop(permit);
            guard.finish(result);
            runtime_cleanup.prune_if_emitted(&key_cleanup);
        });

        SpawnOutcome::Registered { key }
    }

    /// Runs one blocking job on the dedicated release worker pool (R10 / B9), never touching
    /// Tokio's shared ordinary blocking pool.
    // Owner of attempt runtime task/blocking/cleanup spawning.
    #[allow(clippy::disallowed_methods)]
    fn dispatch_release_blocking<T, F>(&self, f: F) -> tokio::sync::oneshot::Receiver<T>
    where
        F: FnOnce() -> T + Send + 'static,
        T: Send + 'static,
    {
        let workers = self.inner.config.configured_slots.max(2);
        let tx = self.inner.release_worker.get_or_init(|| {
            let (tx, rx) = std::sync::mpsc::channel::<Box<dyn FnOnce() + Send>>();
            let rx = Arc::new(Mutex::new(rx));
            for idx in 0..workers {
                let rx_worker = Arc::clone(&rx);
                let _ = std::thread::Builder::new()
                    .name(format!("nanohost-release-worker-{idx}"))
                    .spawn(move || {
                        #[cfg(test)]
                        super::test_points::hit_release_worker_startup_blocking();
                        loop {
                            let job = {
                                let guard = rx_worker
                                    .lock()
                                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                                guard.recv()
                            };
                            let Ok(job) = job else {
                                break;
                            };
                            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(job));
                        }
                    });
            }
            tx
        });
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        let _ = tx.send(Box::new(move || {
            let _ = done_tx.send(f());
        }));
        done_rx
    }

    fn register_child_for_entry(
        key: &AttemptKey,
        entry: Arc<SharedAttemptEntry>,
        child: ChildResource,
        auto_reaped: bool,
    ) -> Option<JoinTicket> {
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
            auto_reaped,
        })
    }

    fn adopt_standing_for_entry(
        &self,
        entry: &SharedAttemptEntry,
        service: StandingServiceRecord,
    ) -> Result<(), String> {
        {
            let mut guard = entry
                .slot
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.adopted_standing.push(service.clone());
        }
        let mut standing = self
            .inner
            .standing_services
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        standing
            .entry(service.incarnation_id.clone())
            .or_default()
            .push(service);
        Ok(())
    }

    /// Completes off-loop reaper verification for a panicked attempt once the reaper has proved
    /// the worker and all of its children have exited (Delta 1 D3).
    pub fn confirm_reaped_after_panic(&self, key: &AttemptKey, ticket_id: Option<u64>) {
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

    fn cleanup_for_entry(
        &self,
        key: &AttemptKey,
        entry: Arc<SharedAttemptEntry>,
        stage: StagedTempDir,
    ) -> Option<JoinTicket> {
        let label = stage.path().display().to_string();
        let task_ticket = Self::register_child_for_entry(
            key,
            Arc::clone(&entry),
            ChildResource::CleanupStage {
                label: label.clone(),
            },
            false,
        )?;
        let caller_ticket = Self::register_child_for_entry(
            key,
            entry,
            ChildResource::CleanupStage {
                label: format!("{label}:join"),
            },
            true,
        )?;
        let lane = Arc::clone(&self.inner.cleanup_lanes);
        let runtime = self.clone();
        let key_clone = key.clone();
        drop(spawn_epoch_standing_task("attempt.cleanup", async move {
            let Ok(_permit) = lane.acquire_owned().await else {
                let _ = task_ticket.mark_joined(false, None);
                runtime.prune_if_emitted(&key_clone);
                return;
            };
            let removed = dispatch_isolated_cleanup(&runtime.inner.cleanup_worker, move || {
                stage.remove_now().is_ok()
            })
            .await
            .unwrap_or(false);
            let _ = task_ticket.mark_joined(removed, None);
            runtime.prune_if_emitted(&key_clone);
        }));
        Some(caller_ticket)
    }

    /// Returns the count of currently active (not yet exited) attempts tracked by this runtime.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn active_attempt_count(&self) -> usize {
        self.inner.active_count.load(Ordering::SeqCst)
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

/// Kills a registered child process (and its process group when set) with SIGKILL, reaps
/// the leader via `waitpid`, and waits until the entire process group reaches `ESRCH` (H-P3).
fn kill_and_wait_pid(pid: libc::pid_t, pgid: Option<libc::pid_t>) -> (bool, Option<i32>) {
    if let Some(g) = pgid
        && g > 1
    {
        // SAFETY: killing recorded child process group owned by this attempt.
        let _ = unsafe { libc::kill(-g, libc::SIGKILL) };
    }
    let (leader_reaped, code) = if pid > 1 {
        // SAFETY: killing recorded child PID owned by this attempt.
        let _ = unsafe { libc::kill(pid, libc::SIGKILL) };
        let mut status: libc::c_int = 0;
        loop {
            // SAFETY: reaping recorded child PID after SIGKILL.
            let waited = unsafe { libc::waitpid(pid, &mut status, 0) };
            if waited >= 0 {
                break (true, Some(status));
            }
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            // ECHILD means already reaped by another owner (child is gone).
            break (err.raw_os_error() == Some(libc::ECHILD), None);
        }
    } else {
        (true, None)
    };
    let group_empty = pgid.is_none_or(super::exec_ctx::reap_process_group_until_empty);
    (leader_reaped && group_empty, code)
}

/// Helper mapping a `FailureResidue` into `AttemptResidue`.
impl AttemptResidue {
    pub const fn from_failure(residue: FailureResidue) -> Self {
        attempt_residue_from_failure(residue)
    }
}

impl AttemptRuntime {
    pub fn run_scoped_thread<T, F>(f: F) -> Result<T, Box<dyn std::any::Any + Send>>
    where
        F: FnOnce() -> T + Send,
        T: Send,
    {
        run_scoped_thread(f)
    }

    pub fn run_startup_block_in_place<T, F>(f: F) -> T
    where
        F: FnOnce() -> T,
    {
        run_startup_block_in_place(f)
    }

    pub fn spawn_epoch_blocking<T, F>(
        label: &'static str,
        f: F,
    ) -> tokio::sync::oneshot::Receiver<T>
    where
        F: FnOnce() -> T + Send + 'static,
        T: Send + 'static,
    {
        spawn_epoch_blocking(label, f)
    }

    pub fn spawn_epoch_standing_task<F>(
        label: &'static str,
        fut: F,
    ) -> tokio::task::JoinHandle<F::Output>
    where
        F: Future + Send + 'static,
        F::Output: Send + 'static,
    {
        spawn_epoch_standing_task(label, fut)
    }

    pub fn spawn_in_join_set<F>(jobs: &mut tokio::task::JoinSet<F::Output>, fut: F)
    where
        F: Future + Send + 'static,
        F::Output: Send + 'static,
    {
        spawn_in_join_set(jobs, fut)
    }
}

pub const fn attempt_residue_from_failure(residue: FailureResidue) -> AttemptResidue {
    match residue {
        FailureResidue::None => AttemptResidue::None,
        FailureResidue::Present => AttemptResidue::Present,
        FailureResidue::Unknown => AttemptResidue::Unknown,
    }
}

#[cfg(test)]
mod fixtures;

#[cfg(test)]
mod tests {
    #![allow(clippy::disallowed_methods, clippy::disallowed_types)]
    use super::*;
    use crate::contract::HostObjectKind;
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
        AttemptGrant::for_unit_test(
            AttemptKey::new(object_id, attempt_id),
            HostObjectKind::Transfer,
            AttemptOp::StartObject,
            json!({}),
            ctx,
            None,
        )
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
    async fn panicked_worker_signals_reaper_and_never_proves_exit_on_unwind() {
        let (runtime, mut done_rx, mut reaper_rx) = AttemptRuntime::new(LaneConfig::new(1, 1));
        let grant = test_grant(2, "img-panic");
        let key = grant.key.clone();

        let outcome = runtime.spawn(
            grant,
            AttemptLoans::empty(),
            |_grant, _loans, _handle| async {
                panic!("simulated worker panic");
            },
        );
        assert!(matches!(outcome, SpawnOutcome::Registered { .. }));

        let signal = reaper_rx.recv().await.expect("reaper signaled on panic");
        assert_eq!(signal.key, key);
        assert!(signal.ticket_id.is_none());
        // Panic unwind MUST NOT emit AttemptExited on its own (Delta 1 D3).
        assert!(done_rx.try_recv().is_err());

        // Only after the off-loop reaper confirms exit does AttemptExited fire.
        runtime.confirm_reaped_after_panic(&key, None);
        let notice = done_rx
            .recv()
            .await
            .expect("AttemptExited after reaper confirm");
        assert_eq!(notice.key(), &key);
        assert!(matches!(notice.outcome(), ExecutorOutcome::Unknown { .. }));
    }

    #[tokio::test]
    async fn failed_spawn_returns_loans_synchronously_when_closed() {
        let (runtime, _done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(1, 1));
        runtime.close_admission();
        let loans = AttemptLoans {
            sandbox_id: Some("sbx-loan".to_owned()),
            carrier: None,
            bridge: None,
            ..AttemptLoans::empty()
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

    #[tokio::test]
    async fn l1_cleanup_stage_runs_when_exec_lanes_full_and_does_not_leak_reaper_signal() {
        // 1 slot -> exec:aggregate = 3 lanes; occupy all 3 exec lanes.
        let (runtime, mut done_rx, mut reaper_rx) = AttemptRuntime::new(LaneConfig::new(1, 1));
        let (release_tx, release_rx) = tokio::sync::watch::channel(false);

        let parent =
            std::env::temp_dir().join(format!("nanohost-l1-cleanup-test-{}", std::process::id()));
        std::fs::create_dir_all(&parent).expect("create parent");
        let stage = StagedTempDir::create(&parent, "cleanup-test").expect("create staged dir");
        stage
            .stage_file("data.bin", b"non-secret")
            .expect("stage file");
        let stage_path = stage.path().to_path_buf();

        // Spawn 2 blocking attempts on exec lanes.
        for idx in 1..=2 {
            let mut rx = release_rx.clone();
            let outcome = runtime.spawn(
                test_grant(idx, &format!("blocker-{idx}")),
                AttemptLoans::empty(),
                move |_g, _l, _h| async move {
                    let _ = rx.wait_for(|v| *v).await;
                    AttemptWorkResult::simple(
                        ExecutorOutcome::Succeeded { result: json!({}) },
                        AttemptResidue::None,
                    )
                },
            );
            assert!(matches!(outcome, SpawnOutcome::Registered { .. }));
        }

        // 3rd attempt occupies the last exec lane, schedules cleanup on isolated lane, and drops its returned ticket.
        let outcome = runtime.spawn(
            test_grant(3, "cleaner"),
            AttemptLoans::empty(),
            move |_g, _l, handle| async move {
                let ticket = handle.cleanup(stage).expect("schedule cleanup stage");
                // Dropping the returned observer ticket must NOT wedge exit or fire a panic ReapSignal!
                drop(ticket);
                AttemptWorkResult::simple(
                    ExecutorOutcome::Succeeded { result: json!({}) },
                    AttemptResidue::None,
                )
            },
        );
        assert!(matches!(outcome, SpawnOutcome::Registered { .. }));

        // Attempt 3 MUST complete even while the other 2 exec lanes are busy, and stage_path must be gone before exit!
        let notice = tokio::time::timeout(std::time::Duration::from_secs(3), done_rx.recv())
            .await
            .expect("cleanup attempt did not wedge")
            .expect("exit notice");
        assert_eq!(notice.key().object_id, "cleaner");
        assert!(
            !stage_path.exists(),
            "staged temp dir must be removed before AttemptExited"
        );
        assert!(
            reaper_rx.try_recv().is_err(),
            "clean observer ticket drop must not trigger spurious panic ReapSignal"
        );
        let _ = release_tx.send(true);
    }

    #[tokio::test]
    async fn unproved_stage_removal_invalidates_otherwise_successful_completion() {
        let root = crate::boundary_tests::session_test_peer::FixtureRoot::new("failed-cleanup");
        let stage = StagedTempDir::create(&root.0, "stage").unwrap();
        stage.stage_file("data", b"payload").unwrap();
        let path = stage.path().to_owned();

        // Replace the directory with its own file. A missing path would count as removed.
        let displaced = root.0.join("displaced");
        std::fs::rename(&path, &displaced).unwrap();
        std::fs::rename(displaced.join("data"), &path).unwrap();

        let (runtime, mut done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(1, 1));
        let grant = test_grant(1, "transfer");
        let key = grant.key.clone();
        let outcome = runtime.spawn(
            grant,
            AttemptLoans::empty(),
            move |_grant, _loans, handle| async move {
                let ticket = handle.cleanup(stage).expect("schedule stage cleanup");
                drop(ticket);
                AttemptWorkResult::simple(
                    ExecutorOutcome::Succeeded { result: json!({}) },
                    AttemptResidue::None,
                )
            },
        );
        assert!(matches!(outcome, SpawnOutcome::Registered { .. }));
        let notice = tokio::time::timeout(std::time::Duration::from_secs(3), done_rx.recv())
            .await
            .expect("cleanup and exit")
            .expect("exit notice");
        assert_eq!(notice.key(), &key);
        assert!(path.is_file());
        assert!(matches!(notice.outcome(), ExecutorOutcome::Unknown { .. }));
        assert_eq!(notice.residue(), AttemptResidue::Unknown);
    }

    #[tokio::test]
    async fn l1_exec_lane_permit_is_released_before_exit_notice_is_sent() {
        // 0 slots -> exec:aggregate = 2 lanes.
        let (runtime, mut done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(0, 1));
        let (tx1, rx1) = tokio::sync::oneshot::channel::<()>();
        let (_tx2, rx2) = tokio::sync::oneshot::channel::<()>();
        assert!(matches!(
            runtime.spawn(
                test_grant(10, "a1"),
                AttemptLoans::empty(),
                move |_g, _l, _h| async move {
                    let _ = rx1.await;
                    AttemptWorkResult::simple(
                        ExecutorOutcome::Succeeded { result: json!({}) },
                        AttemptResidue::None,
                    )
                }
            ),
            SpawnOutcome::Registered { .. }
        ));
        assert!(matches!(
            runtime.spawn(
                test_grant(11, "a2"),
                AttemptLoans::empty(),
                move |_g, _l, _h| async move {
                    let _ = rx2.await;
                    AttemptWorkResult::simple(
                        ExecutorOutcome::Succeeded { result: json!({}) },
                        AttemptResidue::None,
                    )
                }
            ),
            SpawnOutcome::Registered { .. }
        ));
        // Both lanes are occupied now.
        assert!(matches!(
            runtime.spawn(
                test_grant(12, "a3"),
                AttemptLoans::empty(),
                |_g, _l, _h| async {
                    AttemptWorkResult::simple(
                        ExecutorOutcome::Succeeded { result: json!({}) },
                        AttemptResidue::None,
                    )
                }
            ),
            SpawnOutcome::Failed { .. }
        ));
        // Complete a1 and immediately respawn upon receiving AttemptExitNotice: must succeed without racing!
        let _ = tx1.send(());
        let notice = done_rx.recv().await.expect("a1 exit notice");
        assert_eq!(notice.key().object_id, "a1");
        let respawn = runtime.spawn(
            test_grant(13, "a4"),
            AttemptLoans::empty(),
            |_g, _l, _h| async {
                AttemptWorkResult::simple(
                    ExecutorOutcome::Succeeded { result: json!({}) },
                    AttemptResidue::None,
                )
            },
        );
        assert!(
            matches!(respawn, SpawnOutcome::Registered { .. }),
            "lane permit must already be released when AttemptExitNotice is received"
        );
    }

    #[tokio::test]
    async fn l1_spawn_reaper_kills_and_reaps_child_process_before_emitting_exit_after_panic() {
        let (runtime, mut done_rx, reaper_rx) = AttemptRuntime::new(LaneConfig::new(1, 1));
        runtime.spawn_reaper(reaper_rx);

        let (pid_tx, pid_rx) = tokio::sync::oneshot::channel::<libc::pid_t>();
        let outcome = runtime.spawn(
            test_grant(20, "panic-with-child"),
            AttemptLoans::empty(),
            move |_g, _l, handle| async move {
                let child = std::process::Command::new("/bin/sleep")
                    .arg("30")
                    .spawn()
                    .expect("spawn sleep child");
                let pid = child.id() as libc::pid_t;
                // Keep std::process::Child alive without reaping (simulating panic before wait).
                std::mem::forget(child);
                let _ticket = handle
                    .register_child(ChildResource::Process { pid, pgid: None })
                    .expect("register child process");
                let _ = pid_tx.send(pid);
                panic!("simulated worker panic with live OS child");
            },
        );
        assert!(matches!(outcome, SpawnOutcome::Registered { .. }));

        let pid = pid_rx.await.expect("child pid");
        let notice = tokio::time::timeout(std::time::Duration::from_secs(5), done_rx.recv())
            .await
            .expect("reaper completes panic exit")
            .expect("exit notice");
        assert_eq!(notice.key().object_id, "panic-with-child");
        assert!(matches!(notice.outcome(), ExecutorOutcome::Unknown { .. }));
        // Verify child process is genuinely dead and reaped (kill(pid, 0) returns ESRCH).
        // SAFETY: signal 0 only checks process existence.
        let alive = unsafe { libc::kill(pid, 0) };
        assert_ne!(alive, 0, "reaped child pid {pid} must no longer exist");
    }

    #[tokio::test]
    async fn l1_adopted_standing_services_survive_attempt_exit_until_incarnation_retires() {
        let (runtime, mut done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(1, 1));
        let outcome = runtime.spawn(
            test_grant(21, "sbx-standing"),
            AttemptLoans::empty(),
            |_g, _l, handle| async move {
                handle
                    .adopt_standing(StandingServiceRecord {
                        kind: StandingServiceKind::Bridge,
                        incarnation_id: "inc-standing".to_owned(),
                        service_id: "bridge-21".to_owned(),
                    })
                    .expect("adopt bridge");
                handle
                    .adopt_standing(StandingServiceRecord {
                        kind: StandingServiceKind::BootstrapMonitor,
                        incarnation_id: "inc-standing".to_owned(),
                        service_id: "monitor-21".to_owned(),
                    })
                    .expect("adopt monitor");
                AttemptWorkResult::simple(
                    ExecutorOutcome::Succeeded { result: json!({}) },
                    AttemptResidue::None,
                )
            },
        );
        assert!(matches!(outcome, SpawnOutcome::Registered { .. }));
        let _notice = done_rx.recv().await.expect("attempt exited");
        assert_eq!(runtime.active_attempt_count(), 0);
        let standing = runtime.standing_services_for_incarnation("inc-standing");
        assert_eq!(standing.len(), 2);
        let retired = runtime.retire_standing_incarnation("inc-standing");
        assert_eq!(retired.len(), 2);
        assert!(
            runtime
                .standing_services_for_incarnation("inc-standing")
                .is_empty()
        );
    }

    #[tokio::test]
    async fn l4_run_blocking_joins_child_before_attempt_exit_and_reaps_on_panic() {
        // Case 1: clean blocking work returns value and joins child before AttemptExited.
        let (runtime, mut done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(1, 1));
        let outcome = runtime.spawn(
            test_grant(30, "blocking-ok"),
            AttemptLoans::empty(),
            |_g, _l, handle| async move {
                let value = handle
                    .run_blocking("compute", || 42usize)
                    .await
                    .expect("blocking succeeded");
                AttemptWorkResult::simple(
                    ExecutorOutcome::Succeeded {
                        result: json!({ "value": value }),
                    },
                    AttemptResidue::None,
                )
            },
        );
        assert!(matches!(outcome, SpawnOutcome::Registered { .. }));
        let notice = done_rx.recv().await.expect("attempt exited");
        assert!(matches!(
            notice.outcome(),
            ExecutorOutcome::Succeeded { result } if result["value"] == 42
        ));

        // Case 2: panicking blocking child MUST NOT prove exit on unwind; signals reaper first.
        let (runtime2, mut done_rx2, mut reaper_rx2) = AttemptRuntime::new(LaneConfig::new(1, 1));
        let grant2 = test_grant(31, "blocking-panic");
        let key2 = grant2.key.clone();
        let outcome2 = runtime2.spawn(grant2, AttemptLoans::empty(), |_g, _l, handle| async move {
            let res: Result<(), BlockingError> = handle
                .run_blocking("boom", || panic!("simulated blocking child panic"))
                .await;
            assert!(matches!(res, Err(BlockingError::Failed(_))));
            AttemptWorkResult::simple(
                ExecutorOutcome::Unknown {
                    what: "blocking_child_panicked".to_owned(),
                    inspection: "reaper".to_owned(),
                    detail: None,
                },
                AttemptResidue::Unknown,
            )
        });
        assert!(matches!(outcome2, SpawnOutcome::Registered { .. }));
        let signal = reaper_rx2
            .recv()
            .await
            .expect("reaper signaled for panicked blocking child");
        assert_eq!(signal.key, key2);
        assert!(signal.ticket_id.is_some());
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        assert!(
            done_rx2.try_recv().is_err(),
            "AttemptExited must not fire until reaper confirms panicked blocking child"
        );
        runtime2.confirm_reaped_after_panic(&key2, signal.ticket_id);
        let notice2 = done_rx2
            .recv()
            .await
            .expect("AttemptExited after reaper confirm");
        assert_eq!(notice2.key(), &key2);
    }

    #[tokio::test]
    async fn l4_spawn_standing_service_adopts_under_incarnation_and_survives_attempt_exit() {
        let (runtime, mut done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(1, 1));
        let (tx, rx) = tokio::sync::oneshot::channel::<tokio::task::JoinHandle<&'static str>>();
        let (gate_tx, gate_rx) = tokio::sync::oneshot::channel::<()>();
        let outcome = runtime.spawn(
            test_grant(32, "sbx-standing-spawn"),
            AttemptLoans::empty(),
            move |_g, _l, handle| async move {
                let join = handle
                    .spawn_standing_service(
                        StandingServiceRecord {
                            kind: StandingServiceKind::Bridge,
                            incarnation_id: "inc-32".to_owned(),
                            service_id: "bridge-32".to_owned(),
                        },
                        async move {
                            let _ = gate_rx.await;
                            "alive-after-attempt"
                        },
                    )
                    .expect("spawn standing service");
                let _ = tx.send(join);
                AttemptWorkResult::simple(
                    ExecutorOutcome::Succeeded { result: json!({}) },
                    AttemptResidue::None,
                )
            },
        );
        assert!(matches!(outcome, SpawnOutcome::Registered { .. }));
        let standing_join = rx.await.expect("standing join handle");
        let _notice = done_rx
            .recv()
            .await
            .expect("attempt exited while standing service runs");
        assert_eq!(runtime.standing_services_for_incarnation("inc-32").len(), 1);
        let _ = gate_tx.send(());
        assert_eq!(standing_join.await.unwrap(), "alive-after-attempt");
    }
}
