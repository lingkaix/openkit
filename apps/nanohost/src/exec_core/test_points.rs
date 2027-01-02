//! Test-only pause points and read-only observers inside the sealed `exec_core` boundary.
//!
//! These hooks NEVER change production state and NEVER replace a production step.
//! Each pause point uses an RAII `PauseGuard` so dropping the guard clears the hook and
//! releases any waiting worker thread or async task.

#![allow(clippy::disallowed_methods, clippy::disallowed_types, dead_code)]

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::Duration;

use tokio::sync::Notify;

use super::attempt_runtime::AttemptLoans;
use super::capabilities::{
    AttemptOp, SandboxStorageTuple, StandingCustodyHandle, StandingCustodyId,
};
use super::host_control::HostControl;
use super::staging::{SecretBuf, SecretWipeObserver};
use crate::contract::{HostObjectKind, StaticProviderBinding};

/// Shared pause barrier usable from both async tasks and blocking OS threads.
#[derive(Clone)]
pub(crate) struct PauseController {
    inner: Arc<PauseInner>,
}

struct PauseInner {
    arrived: AtomicUsize,
    released: AtomicBool,
    async_arrived: Notify,
    async_released: Notify,
    sync_lock: Mutex<bool>,
    sync_cv: Condvar,
    sync_arrived_lock: Mutex<usize>,
    sync_arrived_cv: Condvar,
}

impl PauseInner {
    fn new() -> Self {
        Self {
            arrived: AtomicUsize::new(0),
            released: AtomicBool::new(false),
            async_arrived: Notify::new(),
            async_released: Notify::new(),
            sync_lock: Mutex::new(false),
            sync_cv: Condvar::new(),
            sync_arrived_lock: Mutex::new(0),
            sync_arrived_cv: Condvar::new(),
        }
    }

    fn arrive_and_wait_blocking(&self) {
        self.arrived.fetch_add(1, Ordering::SeqCst);
        {
            let mut count = self
                .sync_arrived_lock
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            *count += 1;
            self.sync_arrived_cv.notify_all();
        }
        self.async_arrived.notify_waiters();

        let mut released = self.sync_lock.lock().unwrap_or_else(|e| e.into_inner());
        while !*released && !self.released.load(Ordering::SeqCst) {
            released = self
                .sync_cv
                .wait(released)
                .unwrap_or_else(|e| e.into_inner());
        }
    }

    async fn arrive_and_wait_async(&self) {
        let notified = self.async_released.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();

        self.arrived.fetch_add(1, Ordering::SeqCst);
        {
            let mut count = self
                .sync_arrived_lock
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            *count += 1;
            self.sync_arrived_cv.notify_all();
        }
        self.async_arrived.notify_waiters();

        if self.released.load(Ordering::SeqCst) {
            return;
        }
        notified.await;
    }

    fn release(&self) {
        self.released.store(true, Ordering::SeqCst);
        {
            let mut released = self.sync_lock.lock().unwrap_or_else(|e| e.into_inner());
            *released = true;
            self.sync_cv.notify_all();
        }
        self.async_released.notify_waiters();
    }
}

impl PauseController {

    /// Waits asynchronously until at least one caller arrives at this pause point.
    pub(crate) async fn wait_arrived(&self) {
        self.wait_arrived_n(1).await;
    }

    /// Waits asynchronously until at least `target` callers have arrived at this pause point.
    pub(crate) async fn wait_arrived_n(&self, target: usize) {
        loop {
            let notified = self.inner.async_arrived.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.inner.arrived.load(Ordering::SeqCst) >= target {
                return;
            }
            notified.await;
        }
    }

    /// Waits synchronously up to `timeout` until at least one caller arrives.
    pub(crate) fn wait_arrived_blocking(&self, timeout: Duration) -> bool {
        self.wait_arrived_n_blocking(1, timeout)
    }

    /// Waits synchronously up to `timeout` until at least `target` callers have arrived.
    pub(crate) fn wait_arrived_n_blocking(&self, target: usize, timeout: Duration) -> bool {
        let mut count = self
            .inner
            .sync_arrived_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if *count >= target {
            return true;
        }
        let (guard, _) = self
            .inner
            .sync_arrived_cv
            .wait_timeout_while(count, timeout, |c| *c < target)
            .unwrap_or_else(|e| e.into_inner());
        count = guard;
        *count >= target
    }

    /// Releases all callers blocked at this pause point.
    pub(crate) fn release(&self) {
        self.inner.release();
    }
}

/// RAII guard that disarms a pause point and releases any parked waiters on drop.
pub(crate) struct PauseGuard {
    slot: &'static Mutex<Option<Arc<PauseInner>>>,
    inner: Arc<PauseInner>,
}

impl Drop for PauseGuard {
    fn drop(&mut self) {
        self.inner.release();
        let mut guard = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .as_ref()
            .is_some_and(|cur| Arc::ptr_eq(cur, &self.inner))
        {
            *guard = None;
        }
    }
}

fn arm_slot(slot: &'static Mutex<Option<Arc<PauseInner>>>) -> (PauseGuard, PauseController) {
    let inner = Arc::new(PauseInner::new());
    {
        let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = guard.take() {
            prev.release();
        }
        *guard = Some(Arc::clone(&inner));
    }
    let controller = PauseController {
        inner: Arc::clone(&inner),
    };
    let guard = PauseGuard { slot, inner };
    (guard, controller)
}

fn current_slot(slot: &'static Mutex<Option<Arc<PauseInner>>>) -> Option<Arc<PauseInner>> {
    slot.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

fn take_slot(slot: &'static Mutex<Option<Arc<PauseInner>>>) -> Option<Arc<PauseInner>> {
    slot.lock().unwrap_or_else(|e| e.into_inner()).take()
}

// --- Static pause slots (one per boundary point) ---

static WORKER_METADATA_DISPATCH_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static MATERIAL_FIRST_CHUNK_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static MATERIAL_CONVERSION_OUTPUT_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static MATERIAL_QUEUED_PUBLICATION_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static MATERIAL_REGISTRATION_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static MATERIAL_CONTROLLED_READ_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static STANDING_MONITOR_CUSTODY_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static WRITER_BEFORE_ADMISSION_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static WRITER_BEFORE_INDEX_PUBLISH_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static WRITER_INDEX_BEFORE_DRIVER_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static WRITER_BEFORE_STOPPED_PUBLISH_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> =
    OnceLock::new();
static WRITER_AFTER_STOPPED_PUBLISH_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> =
    OnceLock::new();
static EPOCH_CLOSE_NOTIFICATION_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static INGRESS_BEFORE_CONNECT_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();

fn slot(
    cell: &'static OnceLock<Mutex<Option<Arc<PauseInner>>>>,
) -> &'static Mutex<Option<Arc<PauseInner>>> {
    cell.get_or_init(|| Mutex::new(None))
}

// --- Read-only observer logs ---

/// Kind of revocable material unit observed by `observe_material_units()` (12:14Z SUP-ANSWER).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MaterialUnitKind {
    ReceivedChunk,
    ConversionOutput,
    QueuedPublication,
}

/// Live read-only snapshot of one tracked revocable material unit (12:14Z SUP-ANSWER).
/// No staged bytes are exposed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct MaterialUnitSnapshot {
    pub id: u64,
    pub label: String,
    pub kind: MaterialUnitKind,
    pub revoked: bool,
    pub scrubbed: bool,
    /// Computed by the exact same lock-free read gate a real controlled read uses (12:39Z SUP-ANSWER).
    pub read_denied: bool,
    /// `Some(length)` once `VerifiedFile::from_secret` completed after digest check (15:00Z SUP-ANSWER).
    pub complete_len: Option<u64>,
    /// Live worker owner refcount (`MaterialUnit` + `SecretBuf` + `RevocableView`); `0` after join (15:00Z SUP-ANSWER).
    pub live_worker_refs: usize,
}

struct LiveMaterialUnitEntry {
    id: u64,
    label: String,
    kind: MaterialUnitKind,
    observer: SecretWipeObserver,
}

/// Snapshot of one Epoch close notification observation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct EpochCloseObservation {
    pub cause: String,
    pub permit_closed_before_notify: bool,
    pub material_revoked_before_notify: bool,
}

/// Snapshot of Tokio task IDs observed on driver vs session I/O tasks (U8).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct DriverTaskIdSnapshot {
    pub driver_task_id: Option<String>,
    pub connect_task_id: Option<String>,
    pub handshake_task_id: Option<String>,
    pub exchange_task_id: Option<String>,
}

static WORKER_METADATA_STARTED: AtomicUsize = AtomicUsize::new(0);
static NEXT_MATERIAL_UNIT_ID: AtomicU64 = AtomicU64::new(1);
static LIVE_MATERIAL_UNITS: OnceLock<Mutex<Vec<LiveMaterialUnitEntry>>> = OnceLock::new();
static EPOCH_CLOSE_OBSERVATIONS: OnceLock<Mutex<Vec<EpochCloseObservation>>> = OnceLock::new();
static FIRST_PASS_DISPATCHES: OnceLock<Mutex<Vec<(String, HostObjectKind, AttemptOp)>>> =
    OnceLock::new();
static DRIVER_TASK_IDS: OnceLock<Mutex<DriverTaskIdSnapshot>> = OnceLock::new();

// === 1. Worker metadata dispatch (after enqueue, before start) ===


pub(crate) fn hit_worker_metadata_dispatch_blocking() {
    if let Some(p) = current_slot(slot(&WORKER_METADATA_DISPATCH_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}

pub(crate) fn record_worker_metadata_started() {
    WORKER_METADATA_STARTED.fetch_add(1, Ordering::SeqCst);
}


// === 2. Material unit (first chunk, conversion output, queued publication, registration) ===


pub(crate) async fn hit_material_first_chunk_async() {
    if let Some(p) = current_slot(slot(&MATERIAL_FIRST_CHUNK_SLOT)) {
        p.arrive_and_wait_async().await;
    }
}


pub(crate) async fn hit_material_conversion_output_async() {
    if let Some(p) = current_slot(slot(&MATERIAL_CONVERSION_OUTPUT_SLOT)) {
        p.arrive_and_wait_async().await;
    }
}


pub(crate) async fn hit_material_queued_publication_async() {
    if let Some(p) = current_slot(slot(&MATERIAL_QUEUED_PUBLICATION_SLOT)) {
        p.arrive_and_wait_async().await;
    }
}


pub(crate) fn hit_material_registration_blocking() {
    if let Some(p) = current_slot(slot(&MATERIAL_REGISTRATION_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}


pub(super) fn hit_material_controlled_read_blocking() {
    if let Some(p) = current_slot(slot(&MATERIAL_CONTROLLED_READ_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}

pub(crate) fn register_live_material_unit(
    label: String,
    kind: MaterialUnitKind,
    observer: SecretWipeObserver,
) -> u64 {
    let id = NEXT_MATERIAL_UNIT_ID.fetch_add(1, Ordering::SeqCst);
    let lock = LIVE_MATERIAL_UNITS.get_or_init(|| Mutex::new(Vec::new()));
    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    guard.push(LiveMaterialUnitEntry {
        id,
        label,
        kind,
        observer,
    });
    id
}

/// Live read-only observer of all tracked material units (12:14Z SUP-ANSWER): queries current
/// `revoked` and `scrubbed` flags live even while a worker is paused, and after join.
pub(crate) fn observe_material_units() -> Vec<MaterialUnitSnapshot> {
    let lock = LIVE_MATERIAL_UNITS.get_or_init(|| Mutex::new(Vec::new()));
    let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .iter()
        .map(|entry| MaterialUnitSnapshot {
            id: entry.id,
            label: entry.label.clone(),
            kind: entry.kind,
            revoked: entry.observer.is_revoked(),
            scrubbed: entry.observer.is_wiped(),
            read_denied: entry.observer.is_read_denied(),
            complete_len: entry.observer.complete_len(),
            live_worker_refs: entry.observer.live_worker_refs(),
        })
        .collect()
}


// === 10. Before-scenario standing resident seed helper (12:07Z + 12:08Z SUP-ANSWER) ===

/// Seeds one initial standing resident Sandbox BEFORE a scenario starts (cases 2, 12, 14):
/// optionally attaches a standing `WorkerBootstrapMonitor`, one static provider binding, and/or
/// an initial empty `CredentialCarrier`. Never runs inside a scenario under test.
#[allow(clippy::too_many_arguments)]
pub(crate) fn seed_standing_resident_for_test(
    control: &mut HostControl,
    object_id: &str,
    sandbox_id: &str,
    incarnation_id: &str,
    origin_physical_epoch: &str,
    storage: SandboxStorageTuple,
    monitor: Option<StandingCustodyHandle>,
    binding: Option<(StaticProviderBinding, SecretBuf)>,
    carrier: Option<(StandingCustodyHandle, Option<StandingCustodyId>)>,
) {
    control.seed_standing_resident_for_test(
        object_id,
        sandbox_id,
        incarnation_id,
        origin_physical_epoch,
        storage,
        monitor,
        binding,
        carrier,
    );
}

// === 3. Standing monitor custody ===


pub(crate) fn hit_standing_monitor_custody_blocking() {
    if let Some(p) = current_slot(slot(&STANDING_MONITOR_CUSTODY_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}


// === 4. Writer index (before admission, before index publish, before driver copy) ===


#[allow(dead_code)]
pub(crate) fn hit_writer_before_admission_blocking() {
    if let Some(p) = current_slot(slot(&WRITER_BEFORE_ADMISSION_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}


#[allow(dead_code)]
pub(crate) fn hit_writer_before_index_publish_blocking() {
    if let Some(p) = current_slot(slot(&WRITER_BEFORE_INDEX_PUBLISH_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}


pub(crate) fn hit_writer_index_before_driver_copy_blocking() {
    if let Some(p) = current_slot(slot(&WRITER_INDEX_BEFORE_DRIVER_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}


#[allow(dead_code)]
pub(super) fn hit_writer_before_stopped_publish_blocking() {
    if let Some(p) = take_slot(slot(&WRITER_BEFORE_STOPPED_PUBLISH_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}


#[allow(dead_code)]
pub(super) fn hit_writer_after_stopped_publish_blocking() {
    if let Some(p) = take_slot(slot(&WRITER_AFTER_STOPPED_PUBLISH_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}


// === 5. Standing bindings at admission & first-pass dispatch ===


pub(crate) fn record_first_pass_dispatches(items: &[(String, HostObjectKind, AttemptOp)]) {
    let lock = FIRST_PASS_DISPATCHES.get_or_init(|| Mutex::new(Vec::new()));
    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    guard.extend_from_slice(items);
}


// === 6. Epoch close notification ===


pub(crate) fn hit_epoch_close_notification_blocking() {
    if let Some(p) = current_slot(slot(&EPOCH_CLOSE_NOTIFICATION_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}

pub(crate) fn record_epoch_close_observation(obs: EpochCloseObservation) {
    let lock = EPOCH_CLOSE_OBSERVATIONS.get_or_init(|| Mutex::new(Vec::new()));
    lock.lock().unwrap_or_else(|e| e.into_inner()).push(obs);
}


// === 7. Driver vs session I/O task IDs (U8, case 25) ===

fn current_task_id_string() -> Option<String> {
    tokio::task::try_id().map(|id| id.to_string())
}

pub(crate) fn record_driver_task_id() {
    let lock = DRIVER_TASK_IDS.get_or_init(|| Mutex::new(DriverTaskIdSnapshot::default()));
    lock.lock()
        .unwrap_or_else(|e| e.into_inner())
        .driver_task_id = current_task_id_string();
}

pub(crate) fn record_connect_task_id() {
    let lock = DRIVER_TASK_IDS.get_or_init(|| Mutex::new(DriverTaskIdSnapshot::default()));
    lock.lock()
        .unwrap_or_else(|e| e.into_inner())
        .connect_task_id = current_task_id_string();
}

pub(crate) fn record_handshake_task_id() {
    let lock = DRIVER_TASK_IDS.get_or_init(|| Mutex::new(DriverTaskIdSnapshot::default()));
    lock.lock()
        .unwrap_or_else(|e| e.into_inner())
        .handshake_task_id = current_task_id_string();
}

pub(crate) fn record_exchange_task_id() {
    let lock = DRIVER_TASK_IDS.get_or_init(|| Mutex::new(DriverTaskIdSnapshot::default()));
    lock.lock()
        .unwrap_or_else(|e| e.into_inner())
        .exchange_task_id = current_task_id_string();
}


// === 8. Docker ingress before upstream connect (U5, R1 B overlapping refusals) ===


pub(crate) async fn hit_ingress_before_connect_async() {
    if let Some(p) = current_slot(slot(&INGRESS_BEFORE_CONNECT_SLOT)) {
        p.arrive_and_wait_async().await;
    }
}

// === 9. H2 poll-send timestamp observer (for slow_pull_tests, replaces prod->test edge) ===

static POLL_SENDS: OnceLock<Mutex<Option<(tokio::time::Instant, std::time::Duration)>>> =
    OnceLock::new();

fn poll_sends_slot() -> &'static Mutex<Option<(tokio::time::Instant, std::time::Duration)>> {
    POLL_SENDS.get_or_init(|| Mutex::new(None))
}

tokio::task_local! {
    /// Read the session owner's live index only on a kernel-accepted withdrawal.
    pub(crate) static ON_WITHDRAWAL: Box<dyn Fn(&str, &super::ReceiptIndexSnapshot) + Send + Sync>;
}

pub(crate) fn note_poll_send() {
    let mut guard = poll_sends_slot().lock().unwrap_or_else(|e| e.into_inner());
    let now = tokio::time::Instant::now();
    let gap = guard.map_or(std::time::Duration::ZERO, |(last, max)| {
        max.max(now.saturating_duration_since(last))
    });
    *guard = Some((now, gap));
}

pub(crate) async fn scope_poll_sends<F: std::future::Future>(f: F) -> F::Output {
    *poll_sends_slot().lock().unwrap_or_else(|e| e.into_inner()) = None;
    f.await
}

pub(crate) fn read_poll_sends() -> Option<(tokio::time::Instant, std::time::Duration)> {
    *poll_sends_slot().lock().unwrap_or_else(|e| e.into_inner())
}

// === 11. Test-only empty AttemptLoans constructor (U4: rights types have no Default) ===

pub(crate) fn empty_loans_for_test() -> AttemptLoans {
    AttemptLoans::empty()
}

/// Test-only fallback mint key for unit tests that call `StopContainers::mint_exact_stop_proof`
/// directly before any `SessionControlLoop::new` has run (H9).
pub(crate) fn stop_verifier_key_for_test() -> super::kernel::StopVerifierMintKey {
    super::kernel::StopVerifierMintKey::take_once()
        .expect("stop verifier mint key must be installed once per process")
}

// === 12. Completed session-loop handle_tick counter (U8 long-held vault witness) ===

static COMPLETED_TICKS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

pub(crate) fn record_completed_tick() {
    COMPLETED_TICKS.fetch_add(1, Ordering::SeqCst);
}


// === 13. R1 points: H7 queued ordinary blocking job, H11 sealed-before-drop, H13 post-layout-refusal ===

static ORDINARY_BLOCKING_QUEUED: AtomicUsize = AtomicUsize::new(0);
static SEALED_BEFORE_DELIVERY_DROP_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static AFTER_LAYOUT_REFUSAL_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();

pub(crate) fn record_blocking_job_queued() {
    ORDINARY_BLOCKING_QUEUED.fetch_add(1, Ordering::SeqCst);
}


pub(crate) fn hit_sealed_before_delivery_drop_blocking() {
    if let Some(p) = current_slot(slot(&SEALED_BEFORE_DELIVERY_DROP_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}


pub(crate) async fn hit_after_layout_refusal_async() {
    if let Some(p) = current_slot(slot(&AFTER_LAYOUT_REFUSAL_SLOT)) {
        p.arrive_and_wait_async().await;
    }
}

// === 14. R2 points: R2-2 after-disk-commit pause, R2-3 image inspect callback counter, R2-7 ExactStopProof counters ===

static WRITER_AFTER_DISK_COMMIT_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static IMAGE_INSPECT_CALLBACK_ENTERED: AtomicUsize = AtomicUsize::new(0);
static EXACT_STOP_PROOF_CONSTRUCTED: AtomicUsize = AtomicUsize::new(0);
static EXACT_STOP_PROOF_KEYED_VERIFIED: AtomicUsize = AtomicUsize::new(0);


pub(super) fn hit_writer_after_disk_commit_blocking() {
    if let Some(p) = current_slot(slot(&WRITER_AFTER_DISK_COMMIT_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}

pub(crate) fn record_image_inspect_callback_entered() {
    IMAGE_INSPECT_CALLBACK_ENTERED.fetch_add(1, Ordering::SeqCst);
}


pub(super) fn record_exact_stop_proof_constructed() {
    EXACT_STOP_PROOF_CONSTRUCTED.fetch_add(1, Ordering::SeqCst);
}

pub(super) fn record_exact_stop_proof_keyed_verified() {
    EXACT_STOP_PROOF_KEYED_VERIFIED.fetch_add(1, Ordering::SeqCst);
}


// === 15. R2-4 / R2-5 B follow-up observation & pause points ===

static OUTER_SESSION_CLOSE_SENT: AtomicUsize = AtomicUsize::new(0);
static OUTER_SESSION_RECONNECT_DECISIONS: AtomicUsize = AtomicUsize::new(0);
static SESSION_CONNECTED_GENERATIONS: OnceLock<Mutex<Vec<u64>>> = OnceLock::new();
static PRE_CONNECT_DRAIN_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();

thread_local! {
    static SECRET_ZERO_NOW_TRY_LOCKS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

pub(crate) fn record_outer_session_close_sent() {
    OUTER_SESSION_CLOSE_SENT.fetch_add(1, Ordering::SeqCst);
}


pub(crate) fn record_outer_session_reconnect_decision() {
    OUTER_SESSION_RECONNECT_DECISIONS.fetch_add(1, Ordering::SeqCst);
}


pub(crate) fn record_session_connected_generation(generation: u64) {
    let lock = SESSION_CONNECTED_GENERATIONS.get_or_init(|| Mutex::new(Vec::new()));
    lock.lock()
        .unwrap_or_else(|e| e.into_inner())
        .push(generation);
}


pub(crate) fn hit_pre_connect_drain_blocking() {
    if let Some(p) = current_slot(slot(&PRE_CONNECT_DRAIN_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}

pub(super) fn record_secret_zero_now_try_lock() {
    SECRET_ZERO_NOW_TRY_LOCKS.with(|c| c.set(c.get().saturating_add(1)));
}


// === 16. R2-3 claim-gate observation & pause points ===

static RELEASE_WORKER_STARTUP_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static BLOCKING_WORKER_BEFORE_CLAIM_SLOTS: OnceLock<Mutex<BTreeMap<String, Arc<PauseInner>>>> =
    OnceLock::new();
static MOUNT_SOURCE_CHECK_SLOTS: OnceLock<Mutex<BTreeMap<String, Arc<PauseInner>>>> =
    OnceLock::new();
static BLOCKING_CALLBACK_ENTRY_SLOTS: OnceLock<Mutex<BTreeMap<String, Arc<PauseInner>>>> =
    OnceLock::new();

struct LabelCounterTable {
    counts: Mutex<BTreeMap<String, usize>>,
    cv: Condvar,
    notify: Notify,
}

impl LabelCounterTable {
    fn new() -> Self {
        Self {
            counts: Mutex::new(BTreeMap::new()),
            cv: Condvar::new(),
            notify: Notify::new(),
        }
    }

    fn increment(&self, label: &str) {
        {
            let mut counts = self.counts.lock().unwrap_or_else(|e| e.into_inner());
            *counts.entry(label.to_owned()).or_insert(0) += 1;
            self.cv.notify_all();
        }
        self.notify.notify_waiters();
    }

    fn count(&self, label: &str) -> usize {
        self.counts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(label)
            .copied()
            .unwrap_or(0)
    }

    fn reset(&self) {
        self.counts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }

    fn reset_label(&self, label: &str) {
        self.counts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
    }

    async fn wait_async(&self, label: &str, min_count: usize) {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.count(label) >= min_count {
                return;
            }
            notified.await;
        }
    }

    fn wait_blocking(&self, label: &str, min_count: usize, timeout: Duration) -> bool {
        let counts = self.counts.lock().unwrap_or_else(|e| e.into_inner());
        if counts.get(label).copied().unwrap_or(0) >= min_count {
            return true;
        }
        let (guard, _) = self
            .cv
            .wait_timeout_while(counts, timeout, |c| {
                c.get(label).copied().unwrap_or(0) < min_count
            })
            .unwrap_or_else(|e| e.into_inner());
        guard.get(label).copied().unwrap_or(0) >= min_count
    }
}

static BLOCKING_LABEL_QUEUED: OnceLock<LabelCounterTable> = OnceLock::new();
static BLOCKING_LABEL_WORKER_RETURNED: OnceLock<LabelCounterTable> = OnceLock::new();
static BLOCKING_LABEL_CALLBACK_ENTERED: OnceLock<LabelCounterTable> = OnceLock::new();

fn label_table(cell: &'static OnceLock<LabelCounterTable>) -> &'static LabelCounterTable {
    cell.get_or_init(LabelCounterTable::new)
}

fn label_pause_map(
    cell: &'static OnceLock<Mutex<BTreeMap<String, Arc<PauseInner>>>>,
) -> &'static Mutex<BTreeMap<String, Arc<PauseInner>>> {
    cell.get_or_init(|| Mutex::new(BTreeMap::new()))
}

/// RAII guard that disarms a label-keyed pause point and releases parked waiters on drop.
pub(crate) struct LabelPauseGuard {
    map: &'static Mutex<BTreeMap<String, Arc<PauseInner>>>,
    label: String,
    inner: Arc<PauseInner>,
}

impl Drop for LabelPauseGuard {
    fn drop(&mut self) {
        self.inner.release();
        let mut guard = self.map.lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .get(&self.label)
            .is_some_and(|cur| Arc::ptr_eq(cur, &self.inner))
        {
            guard.remove(&self.label);
        }
    }
}

fn arm_label_slot(
    map: &'static Mutex<BTreeMap<String, Arc<PauseInner>>>,
    label: &str,
) -> (LabelPauseGuard, PauseController) {
    let inner = Arc::new(PauseInner::new());
    {
        let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = guard.insert(label.to_owned(), Arc::clone(&inner)) {
            prev.release();
        }
    }
    let controller = PauseController {
        inner: Arc::clone(&inner),
    };
    let guard = LabelPauseGuard {
        map,
        label: label.to_owned(),
        inner,
    };
    (guard, controller)
}

fn current_label_slot(
    map: &'static Mutex<BTreeMap<String, Arc<PauseInner>>>,
    label: &str,
) -> Option<Arc<PauseInner>> {
    map.lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(label)
        .cloned()
}


pub(super) fn hit_release_worker_startup_blocking() {
    if let Some(p) = current_slot(slot(&RELEASE_WORKER_STARTUP_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}


pub(super) fn record_blocking_label_queued(label: &str) {
    label_table(&BLOCKING_LABEL_QUEUED).increment(label);
}


pub(super) fn hit_blocking_worker_before_claim(label: &str) {
    if let Some(p) = current_label_slot(label_pause_map(&BLOCKING_WORKER_BEFORE_CLAIM_SLOTS), label)
    {
        p.arrive_and_wait_blocking();
    }
}

/// Pauses the check of one credential source file, by its path, while the file is open.
pub(crate) fn arm_mount_source_check(
    source: &std::path::Path,
) -> (LabelPauseGuard, PauseController) {
    arm_label_slot(
        label_pause_map(&MOUNT_SOURCE_CHECK_SLOTS),
        &source.to_string_lossy(),
    )
}

pub(crate) fn hit_mount_source_check_blocking(source: &std::path::Path) {
    if let Some(p) = current_label_slot(
        label_pause_map(&MOUNT_SOURCE_CHECK_SLOTS),
        &source.to_string_lossy(),
    ) {
        p.arrive_and_wait_blocking();
    }
}

/// Drop guard created at worker entry so every exit path (including abort/revoked/panic) records return.
pub(super) struct BlockingWorkerReturnGuard {
    label: String,
}

impl BlockingWorkerReturnGuard {
    pub(super) fn new(label: String) -> Self {
        Self { label }
    }
}

impl Drop for BlockingWorkerReturnGuard {
    fn drop(&mut self) {
        label_table(&BLOCKING_LABEL_WORKER_RETURNED).increment(&self.label);
    }
}


pub(super) fn hit_blocking_callback_entry(label: &str) {
    label_table(&BLOCKING_LABEL_CALLBACK_ENTERED).increment(label);
    if let Some(p) = current_label_slot(label_pause_map(&BLOCKING_CALLBACK_ENTRY_SLOTS), label) {
        p.arrive_and_wait_blocking();
    }
}


/// Observed disposition kind immediately after `GuardedMutation::guarded_without_receipt`
/// in `run_image_acquire_attempt` (before `grant.ctx.check()`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ImageAcquireDispositionKind {
    ProvedAbort(super::exec_ctx::ExecAbortReason),
    PendingRecovery,
    Other,
}

static IMAGE_ACQUIRE_DISPOSITIONS: OnceLock<Mutex<Vec<ImageAcquireDispositionKind>>> =
    OnceLock::new();

pub(crate) fn record_image_acquire_disposition(kind: ImageAcquireDispositionKind) {
    IMAGE_ACQUIRE_DISPOSITIONS
        .get_or_init(|| Mutex::new(Vec::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push(kind);
}


// === 17. R2-3 follow-up metadata cap handoff & waiter pause points ===

static METADATA_CAP_HANDOFF_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static METADATA_WAITER_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();


pub(super) fn hit_metadata_cap_handoff_blocking() {
    if let Some(p) = current_slot(slot(&METADATA_CAP_HANDOFF_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}


pub(super) fn hit_metadata_waiter_blocking() {
    if let Some(p) = current_slot(slot(&METADATA_WAITER_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}

// === 18. One-shot receipt-store fault points (R2-2 Part A) ===

struct OneShotFaultInner {
    armed: AtomicBool,
    hits: AtomicUsize,
}

impl OneShotFaultInner {
    fn new() -> Self {
        Self {
            armed: AtomicBool::new(true),
            hits: AtomicUsize::new(0),
        }
    }

    fn try_consume(&self) -> bool {
        if self.armed.swap(false, Ordering::SeqCst) {
            self.hits.fetch_add(1, Ordering::SeqCst);
            true
        } else {
            false
        }
    }
}

/// Read-only hit observer for an armed one-shot receipt-store fault.
#[derive(Clone)]
pub(crate) struct ReceiptFaultHandle {
    inner: Arc<OneShotFaultInner>,
}

impl ReceiptFaultHandle {
    /// Returns how many times the armed one-shot fault fired (0 or 1).
    pub(crate) fn hits(&self) -> usize {
        self.inner.hits.load(Ordering::SeqCst)
    }

    /// Returns `true` once the armed one-shot fault has fired.
    pub(crate) fn triggered(&self) -> bool {
        self.hits() > 0
    }
}

/// RAII guard that disarms a one-shot receipt-store fault on drop.
pub(crate) struct ReceiptFaultGuard {
    slot: &'static Mutex<Option<Arc<OneShotFaultInner>>>,
    inner: Arc<OneShotFaultInner>,
}

impl Drop for ReceiptFaultGuard {
    fn drop(&mut self) {
        self.inner.armed.store(false, Ordering::SeqCst);
        let mut guard = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .as_ref()
            .is_some_and(|cur| Arc::ptr_eq(cur, &self.inner))
        {
            *guard = None;
        }
    }
}

static FAIL_RECEIPT_RENAME_ONCE_SLOT: OnceLock<Mutex<Option<Arc<OneShotFaultInner>>>> =
    OnceLock::new();
static FAIL_ACK_DIR_SYNC_ONCE_SLOT: OnceLock<Mutex<Option<Arc<OneShotFaultInner>>>> =
    OnceLock::new();
static FAIL_SETTLEMENT_DIR_SYNC_ONCE_SLOT: OnceLock<Mutex<Option<Arc<OneShotFaultInner>>>> =
    OnceLock::new();
static STOP_WRITER_AFTER_ADMIT_ONCE_SLOT: OnceLock<Mutex<Option<Arc<OneShotFaultInner>>>> =
    OnceLock::new();

fn fault_slot(
    cell: &'static OnceLock<Mutex<Option<Arc<OneShotFaultInner>>>>,
) -> &'static Mutex<Option<Arc<OneShotFaultInner>>> {
    cell.get_or_init(|| Mutex::new(None))
}

fn arm_fault_slot(
    slot: &'static Mutex<Option<Arc<OneShotFaultInner>>>,
) -> (ReceiptFaultGuard, ReceiptFaultHandle) {
    let inner = Arc::new(OneShotFaultInner::new());
    {
        let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = guard.take() {
            prev.armed.store(false, Ordering::SeqCst);
        }
        *guard = Some(Arc::clone(&inner));
    }
    let handle = ReceiptFaultHandle {
        inner: Arc::clone(&inner),
    };
    let guard = ReceiptFaultGuard { slot, inner };
    (guard, handle)
}

fn consume_fault_slot(slot: &'static Mutex<Option<Arc<OneShotFaultInner>>>) -> bool {
    let entry = slot.lock().unwrap_or_else(|e| e.into_inner()).clone();
    entry.is_some_and(|inner| inner.try_consume())
}


pub(super) fn consume_fail_receipt_rename_once() -> bool {
    consume_fault_slot(fault_slot(&FAIL_RECEIPT_RENAME_ONCE_SLOT))
}

pub(super) fn consume_fail_ack_dir_sync_once() -> bool {
    consume_fault_slot(fault_slot(&FAIL_ACK_DIR_SYNC_ONCE_SLOT))
}

pub(super) fn consume_fail_settlement_dir_sync_once() -> bool {
    consume_fault_slot(fault_slot(&FAIL_SETTLEMENT_DIR_SYNC_ONCE_SLOT))
}

pub(super) fn consume_stop_writer_after_admit_once() -> bool {
    consume_fault_slot(fault_slot(&STOP_WRITER_AFTER_ADMIT_ONCE_SLOT))
}

// --- Scoped identity-read fault point (R2-2 S-2 round 2) ---

struct IdentityReadFaultInner {
    target_identity: std::path::PathBuf,
    fail_from: usize,
    attempts: AtomicUsize,
    failures: AtomicUsize,
    active: AtomicBool,
}

/// Read-only observer for an armed scoped `.store-identity.json` read fault.
#[derive(Clone)]
pub(crate) struct IdentityReadFaultHandle {
    inner: Arc<IdentityReadFaultInner>,
}

impl IdentityReadFaultHandle {
    /// Returns the number of identity read attempts observed for the armed store root.
    pub(crate) fn hits(&self) -> usize {
        self.inner.attempts.load(Ordering::SeqCst)
    }

    /// Returns how many identity reads were failed by this arm.
    pub(crate) fn failures(&self) -> usize {
        self.inner.failures.load(Ordering::SeqCst)
    }

    /// Returns `true` once at least one identity read was failed by this arm.
    pub(crate) fn triggered(&self) -> bool {
        self.failures() > 0
    }
}

/// RAII guard that disarms a scoped identity-read fault on drop.
pub(crate) struct IdentityReadFaultGuard {
    slot: &'static Mutex<Option<Arc<IdentityReadFaultInner>>>,
    inner: Arc<IdentityReadFaultInner>,
}

impl Drop for IdentityReadFaultGuard {
    fn drop(&mut self) {
        self.inner.active.store(false, Ordering::SeqCst);
        let mut guard = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .as_ref()
            .is_some_and(|cur| Arc::ptr_eq(cur, &self.inner))
        {
            *guard = None;
        }
    }
}

static FAIL_IDENTITY_READ_FROM_SLOT: OnceLock<Mutex<Option<Arc<IdentityReadFaultInner>>>> =
    OnceLock::new();

fn identity_fault_slot() -> &'static Mutex<Option<Arc<IdentityReadFaultInner>>> {
    FAIL_IDENTITY_READ_FROM_SLOT.get_or_init(|| Mutex::new(None))
}


pub(super) fn consume_fail_identity_read_for(path: &std::path::Path) -> bool {
    let entry = identity_fault_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let Some(inner) = entry else {
        return false;
    };
    if !inner.active.load(Ordering::SeqCst) || inner.target_identity != path {
        return false;
    }
    let attempt = inner.attempts.fetch_add(1, Ordering::SeqCst) + 1;
    if inner.fail_from > 0 && attempt >= inner.fail_from {
        inner.failures.fetch_add(1, Ordering::SeqCst);
        true
    } else {
        false
    }
}

struct StagingStatFaultInner {
    target_path: std::path::PathBuf,
    hits: AtomicUsize,
    active: AtomicBool,
}

/// Read-only hit handle for `arm_fail_staging_stat_once`.
#[derive(Clone)]
pub(crate) struct StagingStatFaultHandle {
    inner: Arc<StagingStatFaultInner>,
}

impl StagingStatFaultHandle {
    /// Returns how many times the armed `is_missing` fault fired for the target `.tmp` path.
    pub(crate) fn hits(&self) -> usize {
        self.inner.hits.load(Ordering::SeqCst)
    }

    /// Returns `true` once the armed `is_missing` EIO fault has fired.
    pub(crate) fn triggered(&self) -> bool {
        self.hits() > 0
    }
}

/// RAII guard that disarms a scoped `is_missing` EIO fault on drop.
pub(crate) struct StagingStatFaultGuard {
    slot: &'static Mutex<Option<Arc<StagingStatFaultInner>>>,
    inner: Arc<StagingStatFaultInner>,
}

impl Drop for StagingStatFaultGuard {
    fn drop(&mut self) {
        self.inner.active.store(false, Ordering::SeqCst);
        let mut guard = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .as_ref()
            .is_some_and(|cur| Arc::ptr_eq(cur, &self.inner))
        {
            *guard = None;
        }
    }
}

static FAIL_STAGING_STAT_ONCE_SLOT: OnceLock<Mutex<Option<Arc<StagingStatFaultInner>>>> =
    OnceLock::new();

fn staging_stat_fault_slot() -> &'static Mutex<Option<Arc<StagingStatFaultInner>>> {
    FAIL_STAGING_STAT_ONCE_SLOT.get_or_init(|| Mutex::new(None))
}

/// Arms a one-shot `EIO` failure on the next `is_missing` call for the exact `path`
/// (e.g. `.<q>.tmp`), recording hit evidence on the returned handle.
pub(crate) fn arm_fail_staging_stat_once(
    path: &std::path::Path,
) -> (StagingStatFaultGuard, StagingStatFaultHandle) {
    let inner = Arc::new(StagingStatFaultInner {
        target_path: path.to_path_buf(),
        hits: AtomicUsize::new(0),
        active: AtomicBool::new(true),
    });
    let slot = staging_stat_fault_slot();
    {
        let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = guard.take() {
            prev.active.store(false, Ordering::SeqCst);
        }
        *guard = Some(Arc::clone(&inner));
    }
    let handle = StagingStatFaultHandle {
        inner: Arc::clone(&inner),
    };
    let guard = StagingStatFaultGuard { slot, inner };
    (guard, handle)
}

pub(super) fn consume_fail_staging_stat_for(path: &std::path::Path) -> bool {
    let entry = staging_stat_fault_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let Some(inner) = entry else {
        return false;
    };
    if inner.target_path != path {
        return false;
    }
    if inner.active.swap(false, Ordering::SeqCst) {
        inner.hits.fetch_add(1, Ordering::SeqCst);
        true
    } else {
        false
    }
}

struct RecordReadPauseInner {
    target_path: std::path::PathBuf,
    hits: AtomicUsize,
    active: AtomicBool,
    pause: PauseController,
}

/// Handle for `arm_pause_before_second_record_read`: observes read attempts and controls the
/// pause immediately before the second `read_json` of the armed `<q>.json` path.
#[derive(Clone)]
pub(crate) struct RecordReadPauseHandle {
    inner: Arc<RecordReadPauseInner>,
}

impl RecordReadPauseHandle {
    /// Returns how many `read_json` calls matched the armed `<q>.json` path since arming.
    pub(crate) fn hits(&self) -> usize {
        self.inner.hits.load(Ordering::SeqCst)
    }

    /// Waits asynchronously until the second matching `read_json` pauses before reading the file.
    pub(crate) async fn wait_arrived(&self) {
        self.inner.pause.wait_arrived().await;
    }

    /// Releases the paused second `read_json` so it proceeds with reading from disk.
    pub(crate) fn release(&self) {
        self.inner.pause.release();
    }
}

/// RAII guard that disarms and releases a scoped record-read pause on drop.
pub(crate) struct RecordReadPauseGuard {
    slot: &'static Mutex<Option<Arc<RecordReadPauseInner>>>,
    inner: Arc<RecordReadPauseInner>,
}

impl Drop for RecordReadPauseGuard {
    fn drop(&mut self) {
        self.inner.active.store(false, Ordering::SeqCst);
        self.inner.pause.release();
        let mut guard = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .as_ref()
            .is_some_and(|cur| Arc::ptr_eq(cur, &self.inner))
        {
            *guard = None;
        }
    }
}

static PAUSE_SECOND_RECORD_READ_SLOT: OnceLock<Mutex<Option<Arc<RecordReadPauseInner>>>> =
    OnceLock::new();

fn record_read_pause_slot() -> &'static Mutex<Option<Arc<RecordReadPauseInner>>> {
    PAUSE_SECOND_RECORD_READ_SLOT.get_or_init(|| Mutex::new(None))
}

/// Arms a pause immediately before the second `read_json` call for the exact `path`
/// (e.g. `<q>.json`) after arming. `handle.hits()` counts matching reads since arming;
/// `handle.wait_arrived()` resolves once the 2nd read pauses; `handle.release()` resumes it.
pub(crate) fn arm_pause_before_second_record_read(
    path: &std::path::Path,
) -> (RecordReadPauseGuard, RecordReadPauseHandle) {
    let inner = Arc::new(RecordReadPauseInner {
        target_path: path.to_path_buf(),
        hits: AtomicUsize::new(0),
        active: AtomicBool::new(true),
        pause: PauseController {
            inner: Arc::new(PauseInner::new()),
        },
    });
    let slot = record_read_pause_slot();
    {
        let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = guard.take() {
            prev.active.store(false, Ordering::SeqCst);
            prev.pause.release();
        }
        *guard = Some(Arc::clone(&inner));
    }
    let handle = RecordReadPauseHandle {
        inner: Arc::clone(&inner),
    };
    let guard = RecordReadPauseGuard { slot, inner };
    (guard, handle)
}

pub(super) fn hit_record_read_pause_blocking(path: &std::path::Path) {
    let entry = record_read_pause_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let Some(inner) = entry else {
        return;
    };
    if !inner.active.load(Ordering::SeqCst) || inner.target_path != path {
        return;
    }
    let attempt = inner.hits.fetch_add(1, Ordering::SeqCst) + 1;
    if attempt == 2 {
        inner.pause.inner.arrive_and_wait_blocking();
    }
}

/// Filesystem primitive categories routed through `ReceiptFs` (Clean Room 3 fault sweep).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ReceiptFsOp {
    IsMissing,
    ReadFile,
    WriteStagingFile,
    Rename,
    RemoveFile,
    SyncDir,
    ReadDirNames,
}

/// One recorded `ReceiptFs` call observed by `arm_receipt_fs_sweep`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct ReceiptFsCall {
    /// 1-based sequence number of this call under the armed store root.
    pub(crate) seq: usize,
    pub(crate) op: ReceiptFsOp,
    pub(crate) path: std::path::PathBuf,
}

/// Disposition returned by a `ReceiptFs` sweep hook before the OS call executes.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum ReceiptFsAction {
    /// Proceed with the normal OS operation.
    Proceed,
    /// Fail this call immediately with `libc::EIO`.
    FailEio,
    /// For `IsMissing` only: report the path as present (`Ok(false)`), simulating a staging file.
    ReturnPresent,
    /// For `ReadFile` only: return these replacement bytes instead of reading from disk.
    ReturnBytes(Vec<u8>),
}

type ReceiptFsHookFn = Box<dyn Fn(&ReceiptFsCall) -> ReceiptFsAction + Send + Sync>;

struct ReceiptFsSweepInner {
    root: std::path::PathBuf,
    calls: Mutex<Vec<ReceiptFsCall>>,
    seq: AtomicUsize,
    fault_hits: AtomicUsize,
    active: AtomicBool,
    hook: ReceiptFsHookFn,
}

/// Read-only observer handle returned by `arm_receipt_fs_sweep`.
#[derive(Clone)]
pub(crate) struct ReceiptFsSweepHandle {
    inner: Arc<ReceiptFsSweepInner>,
}

impl ReceiptFsSweepHandle {
    /// Returns all `ReceiptFs` calls observed under the armed root since arming, in call order.
    pub(crate) fn calls(&self) -> Vec<ReceiptFsCall> {
        self.inner
            .calls
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Returns the total number of `ReceiptFs` calls observed under the armed root since arming.
    pub(crate) fn call_count(&self) -> usize {
        self.inner.seq.load(Ordering::SeqCst)
    }

    /// Returns how many calls returned a non-`Proceed` action from the sweep hook.
    pub(crate) fn fault_hits(&self) -> usize {
        self.inner.fault_hits.load(Ordering::SeqCst)
    }
}

/// RAII guard that disarms a `ReceiptFs` fault-sweep hook on drop.
pub(crate) struct ReceiptFsSweepGuard {
    slot: &'static Mutex<Option<Arc<ReceiptFsSweepInner>>>,
    inner: Arc<ReceiptFsSweepInner>,
}

impl Drop for ReceiptFsSweepGuard {
    fn drop(&mut self) {
        self.inner.active.store(false, Ordering::SeqCst);
        let mut guard = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .as_ref()
            .is_some_and(|cur| Arc::ptr_eq(cur, &self.inner))
        {
            *guard = None;
        }
    }
}

static RECEIPT_FS_SWEEP_SLOT: OnceLock<Mutex<Option<Arc<ReceiptFsSweepInner>>>> = OnceLock::new();

fn receipt_fs_sweep_slot() -> &'static Mutex<Option<Arc<ReceiptFsSweepInner>>> {
    RECEIPT_FS_SWEEP_SLOT.get_or_init(|| Mutex::new(None))
}

/// Arms a scoped `ReceiptFs` call counter and fault/mutation hook for all disk operations under
/// `root`. Use `|_| ReceiptFsAction::Proceed` on a clean run to record every call `(seq, op, path)`,
/// then sweep `seq = 1..=call_count()` with `FailEio`, `ReturnPresent`, or `ReturnBytes`.
pub(crate) fn arm_receipt_fs_sweep(
    root: &std::path::Path,
    hook: impl Fn(&ReceiptFsCall) -> ReceiptFsAction + Send + Sync + 'static,
) -> (ReceiptFsSweepGuard, ReceiptFsSweepHandle) {
    let inner = Arc::new(ReceiptFsSweepInner {
        root: root.to_path_buf(),
        calls: Mutex::new(Vec::new()),
        seq: AtomicUsize::new(0),
        fault_hits: AtomicUsize::new(0),
        active: AtomicBool::new(true),
        hook: Box::new(hook),
    });
    let slot = receipt_fs_sweep_slot();
    {
        let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = guard.take() {
            prev.active.store(false, Ordering::SeqCst);
        }
        *guard = Some(Arc::clone(&inner));
    }
    let handle = ReceiptFsSweepHandle {
        inner: Arc::clone(&inner),
    };
    let guard = ReceiptFsSweepGuard { slot, inner };
    (guard, handle)
}

pub(super) fn intercept_receipt_fs_call(
    op: ReceiptFsOp,
    path: &std::path::Path,
) -> ReceiptFsAction {
    let entry = receipt_fs_sweep_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let Some(inner) = entry else {
        return ReceiptFsAction::Proceed;
    };
    if !inner.active.load(Ordering::SeqCst) || !path.starts_with(&inner.root) {
        return ReceiptFsAction::Proceed;
    }
    let seq = inner.seq.fetch_add(1, Ordering::SeqCst) + 1;
    let call = ReceiptFsCall {
        seq,
        op,
        path: path.to_path_buf(),
    };
    inner
        .calls
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push(call.clone());
    let action = (inner.hook)(&call);
    if !matches!(action, ReceiptFsAction::Proceed) {
        inner.fault_hits.fetch_add(1, Ordering::SeqCst);
    }
    action
}

pub(super) fn intercept_fs_is_missing(path: &std::path::Path) -> Option<std::io::Result<bool>> {
    match intercept_receipt_fs_call(ReceiptFsOp::IsMissing, path) {
        ReceiptFsAction::FailEio => Some(Err(std::io::Error::from_raw_os_error(libc::EIO))),
        ReceiptFsAction::ReturnPresent => Some(Ok(false)),
        ReceiptFsAction::Proceed | ReceiptFsAction::ReturnBytes(_) => None,
    }
}

pub(super) fn intercept_fs_read_file(path: &std::path::Path) -> Option<std::io::Result<Vec<u8>>> {
    match intercept_receipt_fs_call(ReceiptFsOp::ReadFile, path) {
        ReceiptFsAction::FailEio => Some(Err(std::io::Error::from_raw_os_error(libc::EIO))),
        ReceiptFsAction::ReturnBytes(bytes) => Some(Ok(bytes)),
        ReceiptFsAction::Proceed | ReceiptFsAction::ReturnPresent => None,
    }
}

pub(super) fn intercept_fs_write_staging(path: &std::path::Path) -> Option<std::io::Result<()>> {
    match intercept_receipt_fs_call(ReceiptFsOp::WriteStagingFile, path) {
        ReceiptFsAction::FailEio => Some(Err(std::io::Error::from_raw_os_error(libc::EIO))),
        _ => None,
    }
}

pub(super) fn intercept_fs_rename(to: &std::path::Path) -> Option<std::io::Result<()>> {
    match intercept_receipt_fs_call(ReceiptFsOp::Rename, to) {
        ReceiptFsAction::FailEio => Some(Err(std::io::Error::from_raw_os_error(libc::EIO))),
        _ => None,
    }
}

pub(super) fn intercept_fs_remove(path: &std::path::Path) -> Option<std::io::Result<()>> {
    match intercept_receipt_fs_call(ReceiptFsOp::RemoveFile, path) {
        ReceiptFsAction::FailEio => Some(Err(std::io::Error::from_raw_os_error(libc::EIO))),
        _ => None,
    }
}

pub(super) fn intercept_fs_sync_dir(root: &std::path::Path) -> Option<std::io::Result<()>> {
    match intercept_receipt_fs_call(ReceiptFsOp::SyncDir, root) {
        ReceiptFsAction::FailEio => Some(Err(std::io::Error::from_raw_os_error(libc::EIO))),
        _ => None,
    }
}

pub(super) fn intercept_fs_read_dir(dir: &std::path::Path) -> Option<std::io::Result<Vec<String>>> {
    match intercept_receipt_fs_call(ReceiptFsOp::ReadDirNames, dir) {
        ReceiptFsAction::FailEio => Some(Err(std::io::Error::from_raw_os_error(libc::EIO))),
        _ => None,
    }
}

// === 19. R2-4 session observation, fault, diagnostic, and pre-send points ===

struct AtomicCounterGate {
    count: AtomicUsize,
    sync_lock: Mutex<usize>,
    sync_cv: Condvar,
    async_notify: Notify,
}

impl AtomicCounterGate {
    fn new() -> Self {
        Self {
            count: AtomicUsize::new(0),
            sync_lock: Mutex::new(0),
            sync_cv: Condvar::new(),
            async_notify: Notify::new(),
        }
    }

    fn increment(&self) {
        let next = self.count.fetch_add(1, Ordering::SeqCst) + 1;
        let mut guard = self.sync_lock.lock().unwrap_or_else(|e| e.into_inner());
        *guard = next;
        self.sync_cv.notify_all();
        drop(guard);
        self.async_notify.notify_waiters();
    }

    fn count(&self) -> usize {
        self.count.load(Ordering::SeqCst)
    }

    fn reset(&self) {
        self.count.store(0, Ordering::SeqCst);
        let mut guard = self.sync_lock.lock().unwrap_or_else(|e| e.into_inner());
        *guard = 0;
    }

    fn wait_blocking(&self, min_count: usize, timeout: Duration) -> bool {
        let deadline = std::time::Instant::now() + timeout;
        let mut guard = self.sync_lock.lock().unwrap_or_else(|e| e.into_inner());
        while self.count.load(Ordering::SeqCst) < min_count {
            let Some(rem) = deadline.checked_duration_since(std::time::Instant::now()) else {
                return false;
            };
            let (next, res) = self
                .sync_cv
                .wait_timeout(guard, rem)
                .unwrap_or_else(|e| e.into_inner());
            guard = next;
            if res.timed_out() && self.count.load(Ordering::SeqCst) < min_count {
                return false;
            }
        }
        true
    }

    async fn wait_async(&self, min_count: usize) {
        loop {
            let notified = self.async_notify.notified();
            if self.count.load(Ordering::SeqCst) >= min_count {
                return;
            }
            notified.await;
        }
    }
}

static H2_DRIVER_EXIT_GATE: OnceLock<AtomicCounterGate> = OnceLock::new();

fn h2_driver_exit_gate() -> &'static AtomicCounterGate {
    H2_DRIVER_EXIT_GATE.get_or_init(AtomicCounterGate::new)
}

/// Records H2 driver exit immediately after `connection.await` (and after latch trip in R2-4).
pub(crate) fn record_h2_driver_exit() {
    h2_driver_exit_gate().increment();
}


/// Ordered session connection/disconnection transitions observed at `HostControl::step`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SessionTransitionEvent {
    Connected(u64),
    Disconnected(u64),
}

static SESSION_TRANSITIONS: OnceLock<Mutex<Vec<SessionTransitionEvent>>> = OnceLock::new();

pub(crate) fn record_session_transition_connected(generation: u64) {
    SESSION_TRANSITIONS
        .get_or_init(|| Mutex::new(Vec::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push(SessionTransitionEvent::Connected(generation));
}

pub(crate) fn record_session_transition_disconnected(generation: u64) {
    SESSION_TRANSITIONS
        .get_or_init(|| Mutex::new(Vec::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push(SessionTransitionEvent::Disconnected(generation));
}


/// Readiness-commit proof-bearing enable attempt counter, one-shot release fault, and return counter.
static READINESS_ENABLE_ATTEMPTS: AtomicUsize = AtomicUsize::new(0);
static FAIL_READINESS_WRITER_RELEASE_ONCE_SLOT: OnceLock<Mutex<Option<Arc<OneShotFaultInner>>>> =
    OnceLock::new();
static READINESS_COMMIT_RETURN_GATE: OnceLock<AtomicCounterGate> = OnceLock::new();

fn readiness_commit_return_gate() -> &'static AtomicCounterGate {
    READINESS_COMMIT_RETURN_GATE.get_or_init(AtomicCounterGate::new)
}

pub(crate) type ReadinessFaultGuard = ReceiptFaultGuard;
pub(crate) type ReadinessFaultHandle = ReceiptFaultHandle;

pub(crate) fn record_readiness_enable_attempt() {
    READINESS_ENABLE_ATTEMPTS.fetch_add(1, Ordering::SeqCst);
}


pub(crate) fn consume_fail_readiness_writer_release_once() -> bool {
    consume_fault_slot(fault_slot(&FAIL_READINESS_WRITER_RELEASE_ONCE_SLOT))
}

/// RAII drop guard placed at entry of the `commit-readiness` closure so every return path
/// (success, error, panic, or dropped receiver) increments `readiness_commit_return_count`.
pub(crate) struct ReadinessCommitReturnGuard;

impl ReadinessCommitReturnGuard {
    pub(crate) fn new() -> Self {
        Self
    }
}

impl Drop for ReadinessCommitReturnGuard {
    fn drop(&mut self) {
        readiness_commit_return_gate().increment();
    }
}

pub(crate) fn readiness_commit_return_count() -> usize {
    readiness_commit_return_gate().count()
}


/// Actual T24 queued-deadline expiry observation emitted inside `HostKernel::expire_queued_deadlines`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct T24ExpiryObservation {
    pub object_id: String,
    pub deadline_ms: u64,
    pub now_ms: u64,
}

static T24_EXPIRIES: OnceLock<Mutex<Vec<T24ExpiryObservation>>> = OnceLock::new();

pub(super) fn record_t24_expiry(object_id: String, deadline_ms: u64, now_ms: u64) {
    T24_EXPIRIES
        .get_or_init(|| Mutex::new(Vec::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push(T24ExpiryObservation {
            object_id,
            deadline_ms,
            now_ms,
        });
}


/// Diagnostic queue observations and test-only bounded capacity override (R2-4 C3).
pub(crate) const DEFAULT_DIAGNOSTIC_QUEUE_CAPACITY: usize = 64;
static DIAGNOSTIC_QUEUE_CAPACITY_OVERRIDE: AtomicUsize = AtomicUsize::new(0);
static DIAGNOSTIC_DROPPED_COUNT: AtomicUsize = AtomicUsize::new(0);
static DIAGNOSTIC_WRITER_ENTRY_GATE: OnceLock<AtomicCounterGate> = OnceLock::new();

fn diagnostic_writer_entry_gate() -> &'static AtomicCounterGate {
    DIAGNOSTIC_WRITER_ENTRY_GATE.get_or_init(AtomicCounterGate::new)
}

pub(crate) fn diagnostic_queue_capacity() -> usize {
    let custom = DIAGNOSTIC_QUEUE_CAPACITY_OVERRIDE.load(Ordering::SeqCst);
    if custom > 0 {
        custom
    } else {
        DEFAULT_DIAGNOSTIC_QUEUE_CAPACITY
    }
}


pub(crate) fn record_diagnostic_dropped() {
    DIAGNOSTIC_DROPPED_COUNT.fetch_add(1, Ordering::SeqCst);
}


pub(crate) fn record_diagnostic_writer_entry() {
    diagnostic_writer_entry_gate().increment();
}


/// Async pause point immediately before `sender.clone().ready()` in `fetch_object_build_input`
/// (R2-4 C2).
static BUILD_INPUT_BEFORE_SEND_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static BUILD_INPUT_BEFORE_SEND_HITS: AtomicUsize = AtomicUsize::new(0);


pub(crate) async fn hit_build_input_before_send_async() {
    BUILD_INPUT_BEFORE_SEND_HITS.fetch_add(1, Ordering::SeqCst);
    if let Some(p) = current_slot(slot(&BUILD_INPUT_BEFORE_SEND_SLOT)) {
        p.arrive_and_wait_async().await;
    }
}


// === 19. R2-4 B review follow-up observation & pause points ===

static READINESS_WRITE_BEFORE_RECORD_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> =
    OnceLock::new();
static READINESS_WRITE_BEFORE_RECORD_HITS: AtomicUsize = AtomicUsize::new(0);


pub(crate) async fn hit_readiness_write_before_record_async() {
    READINESS_WRITE_BEFORE_RECORD_HITS.fetch_add(1, Ordering::SeqCst);
    if let Some(p) = current_slot(slot(&READINESS_WRITE_BEFORE_RECORD_SLOT)) {
        p.arrive_and_wait_async().await;
    }
}


static READINESS_WRITE_BEFORE_WAIT_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static READINESS_WRITE_BEFORE_WAIT_HITS: AtomicUsize = AtomicUsize::new(0);


pub(crate) async fn hit_readiness_write_before_wait_async() {
    READINESS_WRITE_BEFORE_WAIT_HITS.fetch_add(1, Ordering::SeqCst);
    if let Some(p) = current_slot(slot(&READINESS_WRITE_BEFORE_WAIT_SLOT)) {
        p.arrive_and_wait_async().await;
    }
}


static MEMBER_MONITOR_AFTER_FAIL_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static MEMBER_MONITOR_AFTER_FAIL_HITS: AtomicUsize = AtomicUsize::new(0);


pub(crate) fn hit_member_monitor_after_fail_blocking() {
    MEMBER_MONITOR_AFTER_FAIL_HITS.fetch_add(1, Ordering::SeqCst);
    if let Some(p) = current_slot(slot(&MEMBER_MONITOR_AFTER_FAIL_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}


/// Read-only view over `SessionLiveness`'s single atomic `AtomicU64` state word (`u64::MAX` = ended).
#[derive(Clone)]
pub(crate) struct SessionLivenessClosedView(Arc<std::sync::atomic::AtomicU64>);

impl SessionLivenessClosedView {
    pub(crate) fn load(&self, ordering: Ordering) -> bool {
        self.0.load(ordering) == u64::MAX
    }
}

static SESSION_LIVENESS_CLOSED_FLAGS: OnceLock<Mutex<Vec<SessionLivenessClosedView>>> =
    OnceLock::new();

pub(crate) fn record_session_liveness_closed_flag(state: Arc<std::sync::atomic::AtomicU64>) {
    SESSION_LIVENESS_CLOSED_FLAGS
        .get_or_init(|| Mutex::new(Vec::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push(SessionLivenessClosedView(state));
}


static MEMBER_FAILURE_COORDINATOR_WAIT_ENTRIES: AtomicUsize = AtomicUsize::new(0);

pub(crate) fn record_member_failure_coordinator_wait_entry() {
    MEMBER_FAILURE_COORDINATOR_WAIT_ENTRIES.fetch_add(1, Ordering::SeqCst);
}


// === 20. R2-4 round 2 handshake-handoff observation & pause points ===

static HANDSHAKE_BEFORE_RECV_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static HANDSHAKE_BEFORE_RECV_HITS: AtomicUsize = AtomicUsize::new(0);


pub(crate) async fn hit_handshake_before_recv_async() {
    HANDSHAKE_BEFORE_RECV_HITS.fetch_add(1, Ordering::SeqCst);
    if let Some(p) = current_slot(slot(&HANDSHAKE_BEFORE_RECV_SLOT)) {
        p.arrive_and_wait_async().await;
    }
}


static HANDSHAKE_AFTER_RECV_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static HANDSHAKE_AFTER_RECV_HITS: AtomicUsize = AtomicUsize::new(0);


pub(crate) async fn hit_handshake_after_recv_async() {
    HANDSHAKE_AFTER_RECV_HITS.fetch_add(1, Ordering::SeqCst);
    if let Some(p) = current_slot(slot(&HANDSHAKE_AFTER_RECV_SLOT)) {
        p.arrive_and_wait_async().await;
    }
}


static HANDSHAKE_RESULTS_SENT_OK: AtomicUsize = AtomicUsize::new(0);

pub(crate) fn record_handshake_result_sent_ok() {
    HANDSHAKE_RESULTS_SENT_OK.fetch_add(1, Ordering::SeqCst);
}


// === 21. R2-4 R3 stage-named observation & pause points ===

static MEMBER_EXIT_OBSERVED: AtomicUsize = AtomicUsize::new(0);

pub(crate) fn record_member_exit_observed() {
    if let Some(probe) = CR2.get() {
        let _ = probe.member.set(std::time::Instant::now());
    }
    MEMBER_EXIT_OBSERVED.fetch_add(1, Ordering::SeqCst);
}


static READINESS_RESULT_SENT_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static READINESS_RESULT_SENT_HITS: AtomicUsize = AtomicUsize::new(0);


pub(crate) async fn hit_readiness_result_sent_async() {
    if let Some(probe) = CR2.get() {
        let _ = probe.writer.set(std::time::Instant::now());
    }
    READINESS_RESULT_SENT_HITS.fetch_add(1, Ordering::SeqCst);
    if let Some(p) = current_slot(slot(&READINESS_RESULT_SENT_SLOT)) {
        p.arrive_and_wait_async().await;
    }
}


static READINESS_ERROR_RECEIVED: AtomicUsize = AtomicUsize::new(0);

pub(crate) fn record_readiness_error_received() {
    READINESS_ERROR_RECEIVED.fetch_add(1, Ordering::SeqCst);
}


static READINESS_BEFORE_SEND_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static READINESS_BEFORE_SEND_HITS: AtomicUsize = AtomicUsize::new(0);


pub(crate) async fn hit_readiness_before_send_async() {
    READINESS_BEFORE_SEND_HITS.fetch_add(1, Ordering::SeqCst);
    if let Some(p) = current_slot(slot(&READINESS_BEFORE_SEND_SLOT)) {
        p.arrive_and_wait_async().await;
    }
}


static ACK_HOOK_CONSUMED_GENERATIONS: OnceLock<Mutex<Vec<u64>>> = OnceLock::new();

pub(crate) fn record_ack_hook_consumed(generation: u64) {
    ACK_HOOK_CONSUMED_GENERATIONS
        .get_or_init(|| Mutex::new(Vec::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push(generation);
}


// One matrix cell per process. Only the selected attempt can release the
// observer or contribute an end timestamp; unrelated tasks are never paused.
static CR2_ID: AtomicUsize = AtomicUsize::new(0);
static CR2_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static CR2: OnceLock<Cr2> = OnceLock::new();

#[derive(Default)]
struct Cr2 {
    key: (usize, u8, bool),
    closed: OnceLock<Arc<std::sync::atomic::AtomicU64>>,
    verified: AtomicBool,
    detected: OnceLock<std::time::Instant>,
    member: OnceLock<std::time::Instant>,
    writer: OnceLock<std::time::Instant>,
    ended: OnceLock<std::time::Instant>,
}


pub(crate) fn cr2_next_attempt() -> usize {
    CR2_ID.fetch_add(1, Ordering::SeqCst) + 1
}

fn cr2_target(id: usize) -> Option<&'static Cr2> {
    CR2.get().filter(|probe| probe.key.0 == id)
}

pub(crate) fn cr2_attach(id: usize, state: Arc<std::sync::atomic::AtomicU64>) {
    if let Some(probe) = cr2_target(id) {
        assert!(probe.closed.set(state).is_ok());
    }
}

pub(crate) fn cr2_id(state: &Arc<std::sync::atomic::AtomicU64>) -> usize {
    CR2.get()
        .filter(|probe| probe.closed.get().is_some_and(|s| Arc::ptr_eq(s, state)))
        .map_or(0, |probe| probe.key.0)
}

fn cr2_pause(id: usize, p: u8, after: bool) -> Option<Arc<PauseInner>> {
    let probe = cr2_target(id)?;
    if p == 6 && !after {
        probe.verified.store(true, Ordering::SeqCst);
    }
    if probe.key == (id, p, after) {
        current_slot(slot(&CR2_SLOT))
    } else {
        None
    }
}

pub(crate) async fn cr2_hit(id: usize, p: u8, after: bool) {
    if let Some(gate) = cr2_pause(id, p, after) {
        gate.arrive_and_wait_async().await;
    }
}

pub(crate) fn cr2_hit_sync(id: usize, p: u8, after: bool) {
    if let Some(gate) = cr2_pause(id, p, after) {
        // Keep the synchronous handshake parked, not its Tokio worker:
        // after P6 the newly registered writer may still be in its local queue.
        tokio::task::block_in_place(|| gate.arrive_and_wait_blocking());
    }
}

pub(crate) fn cr2_detect(id: usize) {
    if let Some(probe) = cr2_target(id) {
        let _ = probe.detected.set(std::time::Instant::now());
    }
}

pub(crate) fn cr2_end(id: usize) {
    if let Some(probe) = cr2_target(id) {
        let _ = probe.ended.set(std::time::Instant::now());
    }
}


static FIRST_SESSION_END: OnceLock<(&'static str, bool)> = OnceLock::new();
static SESSION_END_PUBLISH_BEFORE_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static SESSION_END_PUBLISH_AFTER_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();

pub(crate) fn record_first_session_end(reason: &'static str, is_terminal: bool) {
    let _ = FIRST_SESSION_END.set((reason, is_terminal));
}

pub(crate) fn first_session_end() -> Option<(&'static str, bool)> {
    FIRST_SESSION_END.get().copied()
}


pub(crate) fn hit_session_end_publish(after: bool, reason: &'static str) {
    if reason != "object exchange rejected" {
        return;
    }
    let gate = if after {
        current_slot(slot(&SESSION_END_PUBLISH_AFTER_SLOT))
    } else {
        current_slot(slot(&SESSION_END_PUBLISH_BEFORE_SLOT))
    };
    if let Some(gate) = gate {
        if tokio::runtime::Handle::try_current()
            .is_ok_and(|h| h.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread)
        {
            tokio::task::block_in_place(|| gate.arrive_and_wait_blocking());
        } else {
            gate.arrive_and_wait_blocking();
        }
    }
}

static SESSION_END_STEP_SLOTS: [OnceLock<Mutex<Option<Arc<PauseInner>>>>; 3] =
    [OnceLock::new(), OnceLock::new(), OnceLock::new()];

pub(crate) fn arm_session_end_step(step: u8) -> (PauseGuard, PauseController) {
    let idx = usize::from(step);
    assert!(
        idx < SESSION_END_STEP_SLOTS.len(),
        "unknown session end step {step}"
    );
    arm_slot(slot(&SESSION_END_STEP_SLOTS[idx]))
}

pub(crate) fn hit_session_end_step(step: u8, check: impl FnOnce()) {
    let idx = usize::from(step);
    if let Some(gate) = SESSION_END_STEP_SLOTS
        .get(idx)
        .and_then(|s| current_slot(slot(s)))
    {
        check();
        if tokio::runtime::Handle::try_current()
            .is_ok_and(|h| h.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread)
        {
            tokio::task::block_in_place(|| gate.arrive_and_wait_blocking());
        } else {
            gate.arrive_and_wait_blocking();
        }
    }
}
