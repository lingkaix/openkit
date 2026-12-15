//! Test-only pause points and read-only observers inside the sealed `exec_core` boundary.
//!
//! These hooks NEVER change production state and NEVER replace a production step.
//! Each pause point uses an RAII `PauseGuard` so dropping the guard clears the hook and
//! releases any waiting worker thread or async task.

#![allow(clippy::disallowed_methods, clippy::disallowed_types, dead_code)]

use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::Duration;

use tokio::sync::Notify;

use super::attempt_runtime::AttemptLoans;
use super::capabilities::{
    AttemptOp, SandboxStorageTuple, StandingCustodyHandle, StandingCustodyId,
};
use super::host_control::HostControl;
use super::receipt_store::SharedReceiptStore;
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
    /// Returns how many times production code has reached this pause point.
    pub(crate) fn arrived_count(&self) -> usize {
        self.inner.arrived.load(Ordering::SeqCst)
    }

    /// Waits synchronously until at least `count` callers have arrived, or `timeout` elapses.
    pub(crate) fn wait_arrived_count_blocking(&self, count: usize, timeout: Duration) -> bool {
        let mut arrived = self
            .inner
            .sync_arrived_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let deadline = std::time::Instant::now() + timeout;
        while *arrived < count {
            let Some(rem) = deadline.checked_duration_since(std::time::Instant::now()) else {
                return false;
            };
            let (next, res) = self
                .inner
                .sync_arrived_cv
                .wait_timeout(arrived, rem)
                .unwrap_or_else(|e| e.into_inner());
            arrived = next;
            if res.timed_out() && *arrived < count {
                return false;
            }
        }
        true
    }

    /// Waits asynchronously until at least `count` callers arrive at this pause point.
    pub(crate) async fn wait_arrived_count(&self, count: usize) {
        loop {
            let notified = self.inner.async_arrived.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.inner.arrived.load(Ordering::SeqCst) >= count {
                return;
            }
            notified.await;
        }
    }

    /// Waits asynchronously until at least one caller arrives at this pause point.
    pub(crate) async fn wait_arrived(&self) {
        loop {
            let notified = self.inner.async_arrived.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.inner.arrived.load(Ordering::SeqCst) > 0 {
                return;
            }
            notified.await;
        }
    }

    /// Waits synchronously up to `timeout` until at least one caller arrives.
    pub(crate) fn wait_arrived_blocking(&self, timeout: Duration) -> bool {
        let mut count = self
            .inner
            .sync_arrived_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if *count > 0 {
            return true;
        }
        let (guard, _) = self
            .inner
            .sync_arrived_cv
            .wait_timeout_while(count, timeout, |c| *c == 0)
            .unwrap_or_else(|e| e.into_inner());
        count = guard;
        *count > 0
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
static MATERIAL_QUEUED_PUBLICATION_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> =
    OnceLock::new();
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

fn slot(cell: &'static OnceLock<Mutex<Option<Arc<PauseInner>>>>) -> &'static Mutex<Option<Arc<PauseInner>>> {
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

pub(crate) fn arm_worker_metadata_dispatch() -> (PauseGuard, PauseController) {
    arm_slot(slot(&WORKER_METADATA_DISPATCH_SLOT))
}

pub(crate) fn hit_worker_metadata_dispatch_blocking() {
    if let Some(p) = current_slot(slot(&WORKER_METADATA_DISPATCH_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}

pub(crate) fn record_worker_metadata_started() {
    WORKER_METADATA_STARTED.fetch_add(1, Ordering::SeqCst);
}

pub(crate) fn observe_worker_metadata_started() -> usize {
    WORKER_METADATA_STARTED.load(Ordering::SeqCst)
}

pub(crate) fn reset_worker_metadata_started() {
    WORKER_METADATA_STARTED.store(0, Ordering::SeqCst);
}

// === 2. Material unit (first chunk, conversion output, queued publication, registration) ===

pub(crate) fn arm_material_first_chunk() -> (PauseGuard, PauseController) {
    arm_slot(slot(&MATERIAL_FIRST_CHUNK_SLOT))
}

pub(crate) async fn hit_material_first_chunk_async() {
    if let Some(p) = current_slot(slot(&MATERIAL_FIRST_CHUNK_SLOT)) {
        p.arrive_and_wait_async().await;
    }
}

pub(crate) fn arm_material_conversion_output() -> (PauseGuard, PauseController) {
    arm_slot(slot(&MATERIAL_CONVERSION_OUTPUT_SLOT))
}

pub(crate) async fn hit_material_conversion_output_async() {
    if let Some(p) = current_slot(slot(&MATERIAL_CONVERSION_OUTPUT_SLOT)) {
        p.arrive_and_wait_async().await;
    }
}

pub(crate) fn arm_material_queued_publication() -> (PauseGuard, PauseController) {
    arm_slot(slot(&MATERIAL_QUEUED_PUBLICATION_SLOT))
}

pub(crate) async fn hit_material_queued_publication_async() {
    if let Some(p) = current_slot(slot(&MATERIAL_QUEUED_PUBLICATION_SLOT)) {
        p.arrive_and_wait_async().await;
    }
}

pub(crate) fn arm_material_registration() -> (PauseGuard, PauseController) {
    arm_slot(slot(&MATERIAL_REGISTRATION_SLOT))
}

pub(crate) fn hit_material_registration_blocking() {
    if let Some(p) = current_slot(slot(&MATERIAL_REGISTRATION_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}

/// Point 16 (13:11Z SUP-ANSWER): pause inside a real controlled material read (after the read
/// has begun and acquired the slot lock, before it returns).
pub(crate) fn arm_material_controlled_read() -> (PauseGuard, PauseController) {
    arm_slot(slot(&MATERIAL_CONTROLLED_READ_SLOT))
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

pub(crate) fn clear_material_unit_observations() {
    let lock = LIVE_MATERIAL_UNITS.get_or_init(|| Mutex::new(Vec::new()));
    lock.lock().unwrap_or_else(|e| e.into_inner()).clear();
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

pub(crate) fn arm_standing_monitor_custody() -> (PauseGuard, PauseController) {
    arm_slot(slot(&STANDING_MONITOR_CUSTODY_SLOT))
}

pub(crate) fn hit_standing_monitor_custody_blocking() {
    if let Some(p) = current_slot(slot(&STANDING_MONITOR_CUSTODY_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}

pub(crate) fn observe_standing_monitor_count(control: &HostControl) -> usize {
    control.standing_bootstrap_count_for_test()
}

pub(crate) fn observe_standing_monitor_alive(control: &HostControl, sandbox_id: &str) -> bool {
    control.has_standing_bootstrap_for_test(sandbox_id)
}

// === 4. Writer index (before admission, before index publish, before driver copy) ===

/// Point 12: pause before the receipt writer rechecks the permit on admission (wired in U9).
pub(crate) fn arm_writer_before_admission() -> (PauseGuard, PauseController) {
    arm_slot(slot(&WRITER_BEFORE_ADMISSION_SLOT))
}

#[allow(dead_code)]
pub(crate) fn hit_writer_before_admission_blocking() {
    if let Some(p) = current_slot(slot(&WRITER_BEFORE_ADMISSION_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}

/// Point 13: pause after durable commit, before index publication send (wired in U9).
pub(crate) fn arm_writer_before_index_publish() -> (PauseGuard, PauseController) {
    arm_slot(slot(&WRITER_BEFORE_INDEX_PUBLISH_SLOT))
}

#[allow(dead_code)]
pub(crate) fn hit_writer_before_index_publish_blocking() {
    if let Some(p) = current_slot(slot(&WRITER_BEFORE_INDEX_PUBLISH_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}

pub(crate) fn arm_writer_index_before_driver_copy() -> (PauseGuard, PauseController) {
    arm_slot(slot(&WRITER_INDEX_BEFORE_DRIVER_SLOT))
}

pub(crate) fn hit_writer_index_before_driver_copy_blocking() {
    if let Some(p) = current_slot(slot(&WRITER_INDEX_BEFORE_DRIVER_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}

/// One-shot pause immediately BEFORE `snapshot_view::publish_writer_stopped` in `WriterExitGuard::drop`.
pub(crate) fn arm_writer_before_stopped_publish() -> (PauseGuard, PauseController) {
    arm_slot(slot(&WRITER_BEFORE_STOPPED_PUBLISH_SLOT))
}

#[allow(dead_code)]
pub(super) fn hit_writer_before_stopped_publish_blocking() {
    if let Some(p) = take_slot(slot(&WRITER_BEFORE_STOPPED_PUBLISH_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}

/// One-shot pause immediately AFTER `snapshot_view::publish_writer_stopped` in `WriterExitGuard::drop`
/// (and before releasing the store lock).
pub(crate) fn arm_writer_after_stopped_publish() -> (PauseGuard, PauseController) {
    arm_slot(slot(&WRITER_AFTER_STOPPED_PUBLISH_SLOT))
}

#[allow(dead_code)]
pub(super) fn hit_writer_after_stopped_publish_blocking() {
    if let Some(p) = take_slot(slot(&WRITER_AFTER_STOPPED_PUBLISH_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}

pub(crate) fn observe_writer_commit_version(store: &SharedReceiptStore) -> u64 {
    store.committed_version_for_test()
}

pub(crate) fn observe_driver_index_version(control: &HostControl) -> u64 {
    control.driver_index_version_for_test()
}

// === 5. Standing bindings at admission & first-pass dispatch ===

pub(crate) fn observe_admitted_bindings_for_object(
    control: &HostControl,
    object_id: &str,
) -> Option<usize> {
    control.last_admitted_binding_count_for_test(object_id)
}

pub(crate) fn record_first_pass_dispatches(items: &[(String, HostObjectKind, AttemptOp)]) {
    let lock = FIRST_PASS_DISPATCHES.get_or_init(|| Mutex::new(Vec::new()));
    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    guard.extend_from_slice(items);
}

pub(crate) fn observe_first_pass_dispatches() -> Vec<(String, HostObjectKind, AttemptOp)> {
    let lock = FIRST_PASS_DISPATCHES.get_or_init(|| Mutex::new(Vec::new()));
    lock.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

pub(crate) fn clear_first_pass_dispatches() {
    let lock = FIRST_PASS_DISPATCHES.get_or_init(|| Mutex::new(Vec::new()));
    lock.lock().unwrap_or_else(|e| e.into_inner()).clear();
}

// === 6. Epoch close notification ===

pub(crate) fn arm_epoch_close_notification() -> (PauseGuard, PauseController) {
    arm_slot(slot(&EPOCH_CLOSE_NOTIFICATION_SLOT))
}

pub(crate) fn hit_epoch_close_notification_blocking() {
    if let Some(p) = current_slot(slot(&EPOCH_CLOSE_NOTIFICATION_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}

pub(crate) fn record_epoch_close_observation(obs: EpochCloseObservation) {
    let lock = EPOCH_CLOSE_OBSERVATIONS.get_or_init(|| Mutex::new(Vec::new()));
    lock.lock().unwrap_or_else(|e| e.into_inner()).push(obs);
}

pub(crate) fn observe_epoch_close_events() -> Vec<EpochCloseObservation> {
    let lock = EPOCH_CLOSE_OBSERVATIONS.get_or_init(|| Mutex::new(Vec::new()));
    lock.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

pub(crate) fn clear_epoch_close_observations() {
    let lock = EPOCH_CLOSE_OBSERVATIONS.get_or_init(|| Mutex::new(Vec::new()));
    lock.lock().unwrap_or_else(|e| e.into_inner()).clear();
}

// === 7. Driver vs session I/O task IDs (U8, case 25) ===

fn current_task_id_string() -> Option<String> {
    tokio::task::try_id().map(|id| id.to_string())
}

pub(crate) fn record_driver_task_id() {
    let lock = DRIVER_TASK_IDS.get_or_init(|| Mutex::new(DriverTaskIdSnapshot::default()));
    lock.lock().unwrap_or_else(|e| e.into_inner()).driver_task_id = current_task_id_string();
}

pub(crate) fn record_connect_task_id() {
    let lock = DRIVER_TASK_IDS.get_or_init(|| Mutex::new(DriverTaskIdSnapshot::default()));
    lock.lock().unwrap_or_else(|e| e.into_inner()).connect_task_id = current_task_id_string();
}

pub(crate) fn record_handshake_task_id() {
    let lock = DRIVER_TASK_IDS.get_or_init(|| Mutex::new(DriverTaskIdSnapshot::default()));
    lock.lock().unwrap_or_else(|e| e.into_inner()).handshake_task_id = current_task_id_string();
}

pub(crate) fn record_exchange_task_id() {
    let lock = DRIVER_TASK_IDS.get_or_init(|| Mutex::new(DriverTaskIdSnapshot::default()));
    lock.lock().unwrap_or_else(|e| e.into_inner()).exchange_task_id = current_task_id_string();
}

pub(crate) fn observe_driver_and_io_task_ids() -> DriverTaskIdSnapshot {
    let lock = DRIVER_TASK_IDS.get_or_init(|| Mutex::new(DriverTaskIdSnapshot::default()));
    lock.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

pub(crate) fn clear_driver_task_ids() {
    let lock = DRIVER_TASK_IDS.get_or_init(|| Mutex::new(DriverTaskIdSnapshot::default()));
    *lock.lock().unwrap_or_else(|e| e.into_inner()) = DriverTaskIdSnapshot::default();
}

// === 8. Docker ingress before upstream connect (U5, R1 B overlapping refusals) ===

pub(crate) fn arm_ingress_before_connect() -> (PauseGuard, PauseController) {
    arm_slot(slot(&INGRESS_BEFORE_CONNECT_SLOT))
}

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

pub(crate) fn note_poll_send() {
    let mut guard = poll_sends_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let now = tokio::time::Instant::now();
    let gap = guard.map_or(std::time::Duration::ZERO, |(last, max)| {
        max.max(now.saturating_duration_since(last))
    });
    *guard = Some((now, gap));
}

pub(crate) async fn scope_poll_sends<F: std::future::Future>(f: F) -> F::Output {
    *poll_sends_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = None;
    f.await
}

pub(crate) fn read_poll_sends() -> Option<(tokio::time::Instant, std::time::Duration)> {
    *poll_sends_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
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

pub(crate) fn completed_ticks() -> usize {
    COMPLETED_TICKS.load(Ordering::SeqCst)
}

// === 13. R1 points: H7 queued ordinary blocking job, H11 sealed-before-drop, H13 post-layout-refusal ===

static ORDINARY_BLOCKING_QUEUED: AtomicUsize = AtomicUsize::new(0);
static SEALED_BEFORE_DELIVERY_DROP_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static AFTER_LAYOUT_REFUSAL_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();

pub(crate) fn record_blocking_job_queued() {
    ORDINARY_BLOCKING_QUEUED.fetch_add(1, Ordering::SeqCst);
}

pub(crate) fn blocking_jobs_queued() -> usize {
    ORDINARY_BLOCKING_QUEUED.load(Ordering::SeqCst)
}

pub(crate) fn arm_sealed_before_delivery_drop() -> (PauseGuard, PauseController) {
    arm_slot(slot(&SEALED_BEFORE_DELIVERY_DROP_SLOT))
}

pub(crate) fn hit_sealed_before_delivery_drop_blocking() {
    if let Some(p) = current_slot(slot(&SEALED_BEFORE_DELIVERY_DROP_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}

pub(crate) fn arm_after_layout_refusal() -> (PauseGuard, PauseController) {
    arm_slot(slot(&AFTER_LAYOUT_REFUSAL_SLOT))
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

pub(crate) fn arm_writer_after_disk_commit() -> (PauseGuard, PauseController) {
    arm_slot(slot(&WRITER_AFTER_DISK_COMMIT_SLOT))
}

pub(super) fn hit_writer_after_disk_commit_blocking() {
    if let Some(p) = current_slot(slot(&WRITER_AFTER_DISK_COMMIT_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}

pub(crate) fn record_image_inspect_callback_entered() {
    IMAGE_INSPECT_CALLBACK_ENTERED.fetch_add(1, Ordering::SeqCst);
}

pub(crate) fn image_inspect_callback_entered_count() -> usize {
    IMAGE_INSPECT_CALLBACK_ENTERED.load(Ordering::SeqCst)
}

pub(crate) fn reset_image_inspect_callback_entered_count() {
    IMAGE_INSPECT_CALLBACK_ENTERED.store(0, Ordering::SeqCst);
}

pub(super) fn record_exact_stop_proof_constructed() {
    EXACT_STOP_PROOF_CONSTRUCTED.fetch_add(1, Ordering::SeqCst);
}

pub(super) fn record_exact_stop_proof_keyed_verified() {
    EXACT_STOP_PROOF_KEYED_VERIFIED.fetch_add(1, Ordering::SeqCst);
}

pub(crate) fn exact_stop_proof_counts() -> (usize, usize) {
    (
        EXACT_STOP_PROOF_CONSTRUCTED.load(Ordering::SeqCst),
        EXACT_STOP_PROOF_KEYED_VERIFIED.load(Ordering::SeqCst),
    )
}

pub(crate) fn reset_exact_stop_proof_counts() {
    EXACT_STOP_PROOF_CONSTRUCTED.store(0, Ordering::SeqCst);
    EXACT_STOP_PROOF_KEYED_VERIFIED.store(0, Ordering::SeqCst);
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

pub(crate) fn outer_session_close_sent_count() -> usize {
    OUTER_SESSION_CLOSE_SENT.load(Ordering::SeqCst)
}

pub(crate) fn reset_outer_session_close_sent_count() {
    OUTER_SESSION_CLOSE_SENT.store(0, Ordering::SeqCst);
}

pub(crate) fn record_outer_session_reconnect_decision() {
    OUTER_SESSION_RECONNECT_DECISIONS.fetch_add(1, Ordering::SeqCst);
}

pub(crate) fn outer_session_reconnect_decision_count() -> usize {
    OUTER_SESSION_RECONNECT_DECISIONS.load(Ordering::SeqCst)
}

pub(crate) fn reset_outer_session_reconnect_decision_count() {
    OUTER_SESSION_RECONNECT_DECISIONS.store(0, Ordering::SeqCst);
}

pub(crate) fn record_session_connected_generation(generation: u64) {
    let lock = SESSION_CONNECTED_GENERATIONS.get_or_init(|| Mutex::new(Vec::new()));
    lock.lock()
        .unwrap_or_else(|e| e.into_inner())
        .push(generation);
}

pub(crate) fn observed_session_connected_generations() -> Vec<u64> {
    let lock = SESSION_CONNECTED_GENERATIONS.get_or_init(|| Mutex::new(Vec::new()));
    lock.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

pub(crate) fn clear_session_connected_generations() {
    let lock = SESSION_CONNECTED_GENERATIONS.get_or_init(|| Mutex::new(Vec::new()));
    lock.lock().unwrap_or_else(|e| e.into_inner()).clear();
}

pub(crate) fn arm_pre_connect_drain() -> (PauseGuard, PauseController) {
    arm_slot(slot(&PRE_CONNECT_DRAIN_SLOT))
}

pub(crate) fn hit_pre_connect_drain_blocking() {
    if let Some(p) = current_slot(slot(&PRE_CONNECT_DRAIN_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}

pub(super) fn record_secret_zero_now_try_lock() {
    SECRET_ZERO_NOW_TRY_LOCKS.with(|c| c.set(c.get().saturating_add(1)));
}

pub(crate) fn secret_zero_now_try_lock_count() -> usize {
    SECRET_ZERO_NOW_TRY_LOCKS.with(std::cell::Cell::get)
}

pub(crate) fn reset_secret_zero_now_try_lock_count() {
    SECRET_ZERO_NOW_TRY_LOCKS.with(|c| c.set(0));
}

// === 16. R2-3 claim-vs-withdrawal points (release worker startup + per-label blocking lifecycle) ===

static RELEASE_WORKER_STARTUP_SLOT: OnceLock<Mutex<Option<Arc<PauseInner>>>> = OnceLock::new();
static BLOCKING_LABEL_BEFORE_CLAIM_SLOTS: OnceLock<
    Mutex<std::collections::BTreeMap<String, Arc<PauseInner>>>,
> = OnceLock::new();
static BLOCKING_LABEL_CALLBACK_ENTRY_SLOTS: OnceLock<
    Mutex<std::collections::BTreeMap<String, Arc<PauseInner>>>,
> = OnceLock::new();

#[derive(Default)]
struct BlockingLabelCounters {
    queued: std::collections::BTreeMap<String, usize>,
    returned: std::collections::BTreeMap<String, usize>,
    callback_entered: std::collections::BTreeMap<String, usize>,
}

static BLOCKING_LABEL_COUNTERS: OnceLock<(Mutex<BlockingLabelCounters>, Condvar)> = OnceLock::new();

fn blocking_label_counters() -> &'static (Mutex<BlockingLabelCounters>, Condvar) {
    BLOCKING_LABEL_COUNTERS.get_or_init(|| (Mutex::new(BlockingLabelCounters::default()), Condvar::new()))
}

pub(crate) struct LabelPauseGuard {
    map: &'static OnceLock<Mutex<std::collections::BTreeMap<String, Arc<PauseInner>>>>,
    label: String,
    inner: Arc<PauseInner>,
}

impl Drop for LabelPauseGuard {
    fn drop(&mut self) {
        if let Some(lock) = self.map.get() {
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            if guard
                .get(&self.label)
                .is_some_and(|cur| Arc::ptr_eq(cur, &self.inner))
            {
                guard.remove(&self.label);
            }
        }
        self.inner.release();
    }
}

fn arm_label_slot(
    map: &'static OnceLock<Mutex<std::collections::BTreeMap<String, Arc<PauseInner>>>>,
    label: String,
) -> (LabelPauseGuard, PauseController) {
    let inner = Arc::new(PauseInner::new());
    let lock = map.get_or_init(|| Mutex::new(std::collections::BTreeMap::new()));
    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(prev) = guard.insert(label.clone(), Arc::clone(&inner)) {
        prev.release();
    }
    (
        LabelPauseGuard {
            map,
            label,
            inner: Arc::clone(&inner),
        },
        PauseController { inner },
    )
}

fn current_label_slot(
    map: &'static OnceLock<Mutex<std::collections::BTreeMap<String, Arc<PauseInner>>>>,
    label: &str,
) -> Option<Arc<PauseInner>> {
    map.get()?
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(label)
        .cloned()
}

/// Number of release worker threads spawned by `AttemptRuntime::dispatch_release_blocking` for
/// `configured_slots` (`configured_slots.max(2)`).
pub(crate) const fn release_worker_count_for_slots(configured_slots: usize) -> usize {
    if configured_slots > 2 {
        configured_slots
    } else {
        2
    }
}

/// Arms a startup barrier hit by every release worker thread before its first `recv()`.
pub(crate) fn arm_release_worker_startup() -> (PauseGuard, PauseController) {
    arm_slot(slot(&RELEASE_WORKER_STARTUP_SLOT))
}

pub(super) fn hit_release_worker_startup_blocking() {
    if let Some(p) = current_slot(slot(&RELEASE_WORKER_STARTUP_SLOT)) {
        p.arrive_and_wait_blocking();
    }
}

/// Arms a per-label pause inside `run_blocking_cancellable`'s worker closure before permission/claim.
pub(crate) fn arm_blocking_label_before_claim(
    label: impl Into<String>,
) -> (LabelPauseGuard, PauseController) {
    arm_label_slot(&BLOCKING_LABEL_BEFORE_CLAIM_SLOTS, label.into())
}

pub(super) fn hit_blocking_label_before_claim_blocking(label: &str) {
    if let Some(p) = current_label_slot(&BLOCKING_LABEL_BEFORE_CLAIM_SLOTS, label) {
        p.arrive_and_wait_blocking();
    }
}

/// Arms a per-label pause at the first line inside `catch_unwind` before calling `f()`.
pub(crate) fn arm_blocking_label_callback_entry(
    label: impl Into<String>,
) -> (LabelPauseGuard, PauseController) {
    arm_label_slot(&BLOCKING_LABEL_CALLBACK_ENTRY_SLOTS, label.into())
}

pub(super) fn hit_blocking_label_callback_entry_blocking(label: &str) {
    let (lock, cv) = blocking_label_counters();
    {
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        *guard.callback_entered.entry(label.to_owned()).or_insert(0) += 1;
        cv.notify_all();
    }
    if let Some(p) = current_label_slot(&BLOCKING_LABEL_CALLBACK_ENTRY_SLOTS, label) {
        p.arrive_and_wait_blocking();
    }
}

pub(super) fn record_blocking_label_queued(label: &str) {
    let (lock, cv) = blocking_label_counters();
    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    *guard.queued.entry(label.to_owned()).or_insert(0) += 1;
    cv.notify_all();
}

pub(super) struct BlockingLabelReturnGuard {
    label: String,
}

impl BlockingLabelReturnGuard {
    pub(super) fn new(label: String) -> Self {
        Self { label }
    }
}

impl Drop for BlockingLabelReturnGuard {
    fn drop(&mut self) {
        let (lock, cv) = blocking_label_counters();
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        *guard.returned.entry(self.label.clone()).or_insert(0) += 1;
        cv.notify_all();
    }
}

pub(crate) fn reset_blocking_label_observations() {
    let (lock, cv) = blocking_label_counters();
    *lock.lock().unwrap_or_else(|e| e.into_inner()) = BlockingLabelCounters::default();
    cv.notify_all();
}

pub(crate) fn blocking_label_queued_count(label: &str) -> usize {
    let (lock, _) = blocking_label_counters();
    lock.lock()
        .unwrap_or_else(|e| e.into_inner())
        .queued
        .get(label)
        .copied()
        .unwrap_or(0)
}

pub(crate) fn blocking_label_returned_count(label: &str) -> usize {
    let (lock, _) = blocking_label_counters();
    lock.lock()
        .unwrap_or_else(|e| e.into_inner())
        .returned
        .get(label)
        .copied()
        .unwrap_or(0)
}

pub(crate) fn blocking_label_callback_entered_count(label: &str) -> usize {
    let (lock, _) = blocking_label_counters();
    lock.lock()
        .unwrap_or_else(|e| e.into_inner())
        .callback_entered
        .get(label)
        .copied()
        .unwrap_or(0)
}

pub(crate) fn wait_blocking_label_queued_blocking(
    label: &str,
    min_count: usize,
    timeout: Duration,
) -> bool {
    let (lock, cv) = blocking_label_counters();
    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let deadline = std::time::Instant::now() + timeout;
    while guard.queued.get(label).copied().unwrap_or(0) < min_count {
        let Some(rem) = deadline.checked_duration_since(std::time::Instant::now()) else {
            return false;
        };
        let (next, res) = cv
            .wait_timeout(guard, rem)
            .unwrap_or_else(|e| e.into_inner());
        guard = next;
        if res.timed_out() && guard.queued.get(label).copied().unwrap_or(0) < min_count {
            return false;
        }
    }
    true
}

pub(crate) fn wait_blocking_label_returned_blocking(
    label: &str,
    min_count: usize,
    timeout: Duration,
) -> bool {
    let (lock, cv) = blocking_label_counters();
    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let deadline = std::time::Instant::now() + timeout;
    while guard.returned.get(label).copied().unwrap_or(0) < min_count {
        let Some(rem) = deadline.checked_duration_since(std::time::Instant::now()) else {
            return false;
        };
        let (next, res) = cv
            .wait_timeout(guard, rem)
            .unwrap_or_else(|e| e.into_inner());
        guard = next;
        if res.timed_out() && guard.returned.get(label).copied().unwrap_or(0) < min_count {
            return false;
        }
    }
    true
}

// --- One-shot receipt-store fault points (R2-2 Part A) ---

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

/// Arms a one-shot I/O error in `ReceiptStore::write_atomic` right before `fs::rename`
/// of a receipt file (after staging write + `sync_all`, leaving `.<q>.tmp` on disk).
pub(crate) fn arm_fail_receipt_rename_once() -> (ReceiptFaultGuard, ReceiptFaultHandle) {
    arm_fault_slot(fault_slot(&FAIL_RECEIPT_RENAME_ONCE_SLOT))
}

/// Arms a one-shot I/O error right after receipt unlink (and identity retirement update)
/// and before directory `sync_all` during ACK/retire.
pub(crate) fn arm_fail_ack_dir_sync_once() -> (ReceiptFaultGuard, ReceiptFaultHandle) {
    arm_fault_slot(fault_slot(&FAIL_ACK_DIR_SYNC_ONCE_SLOT))
}

/// Arms a one-shot I/O error right after a settled receipt file `fs::rename` and before
/// directory `sync_all` in `ReceiptStore::write_atomic` (R2-2 fix round 1).
pub(crate) fn arm_fail_settlement_dir_sync_once() -> (ReceiptFaultGuard, ReceiptFaultHandle) {
    arm_fault_slot(fault_slot(&FAIL_SETTLEMENT_DIR_SYNC_ONCE_SLOT))
}

/// Arms a one-shot exit of the receipt writer thread immediately after a successful
/// `First` admission disk write and before snapshot publication.
pub(crate) fn arm_stop_writer_after_admit_once() -> (ReceiptFaultGuard, ReceiptFaultHandle) {
    arm_fault_slot(fault_slot(&STOP_WRITER_AFTER_ADMIT_ONCE_SLOT))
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

/// Arms an identity-read observer/fault scoped strictly to `root` (`.store-identity.json` inside
/// `root`, or `root` itself if it already ends with `.store-identity.json`).
///
/// `nth == 0` is a clean control that counts reads without failing; `nth >= 1` returns an I/O
/// error from the `nth`-th identity read onward until the guard is dropped.
pub(crate) fn arm_fail_identity_read_from(
    root: &std::path::Path,
    nth: usize,
) -> (IdentityReadFaultGuard, IdentityReadFaultHandle) {
    let target_identity = if root.ends_with(".store-identity.json") {
        root.to_path_buf()
    } else {
        root.join(".store-identity.json")
    };
    let inner = Arc::new(IdentityReadFaultInner {
        target_identity,
        fail_from: nth,
        attempts: AtomicUsize::new(0),
        failures: AtomicUsize::new(0),
        active: AtomicBool::new(true),
    });
    let slot = identity_fault_slot();
    {
        let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(prev) = guard.take() {
            prev.active.store(false, Ordering::SeqCst);
        }
        *guard = Some(Arc::clone(&inner));
    }
    let handle = IdentityReadFaultHandle {
        inner: Arc::clone(&inner),
    };
    let guard = IdentityReadFaultGuard { slot, inner };
    (guard, handle)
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
