//! Witness harness interfaces (`Harness`, `BarrierPoint`, `WitnessBackend`, `WitnessReceiptIo`,
//! `TraceObservation`) for W1..W8 and the two-Sandbox wedge probe (D10 + Delta 1).
//!
//! Provides deterministic pause/resume barriers at `FirstReceiptSync`, `Issue`, `Publication`,
//! and `Exit`, plus independent observations of held claims, wiped secrets, receipt writes,
//! and owner step-queue loop delays.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tokio::sync::{Notify, mpsc};

use crate::attempt_runtime::{AttemptExitNotice, AttemptRuntime, LaneConfig, ReapSignal};
use crate::exec_ctx::{EpochCancelToken, ExecCtx, ManualClock};
use crate::guarded_mutation::{
    GuardedReceiptAdmission, GuardedReceiptSettlement, ReadbackEvidence, ReceiptKey,
    ReceiptStoreAccess,
};
use crate::host_control::{AttemptGrant, AttemptKey, HostControl};
use crate::staging::SecretWipeObserver;

/// Synchronized witness pause/resume points mandated by Delta 1.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub(crate) enum BarrierPoint {
    /// Inside the first receipt sync (`Admitted` write) — used by W6.
    FirstReceiptSync,
    /// Immediately before external backend issue — used by W2/W5/W6.
    Issue,
    /// Immediately before `HostControl::publish` — used by W4.
    Publication,
    /// Immediately before `AttemptExited` delivery — used by W2/W3/W7.
    Exit,
}

struct BarrierSlot {
    paused: AtomicBool,
    reached_count: AtomicUsize,
    entered: Notify,
    released: Notify,
}

impl BarrierSlot {
    fn new() -> Self {
        Self {
            paused: AtomicBool::new(false),
            reached_count: AtomicUsize::new(0),
            entered: Notify::new(),
            released: Notify::new(),
        }
    }
}

/// Thread-safe pause/resume barrier controller shared between a witness and its workers.
#[derive(Clone)]
pub(crate) struct BarrierController {
    slots: Arc<BTreeMap<BarrierPoint, BarrierSlot>>,
}

impl BarrierController {
    /// Creates a `BarrierController` with all four Delta 1 barrier points initially unpaused.
    pub(crate) fn new() -> Self {
        let mut map = BTreeMap::new();
        map.insert(BarrierPoint::FirstReceiptSync, BarrierSlot::new());
        map.insert(BarrierPoint::Issue, BarrierSlot::new());
        map.insert(BarrierPoint::Publication, BarrierSlot::new());
        map.insert(BarrierPoint::Exit, BarrierSlot::new());
        Self {
            slots: Arc::new(map),
        }
    }

    /// Arms a pause at `point`; any worker hitting `checkpoint(point)` blocks until `resume(point)`.
    pub(crate) fn pause(&self, point: BarrierPoint) {
        if let Some(slot) = self.slots.get(&point) {
            slot.paused.store(true, Ordering::SeqCst);
        }
    }

    /// Releases any worker paused at `point`.
    pub(crate) fn resume(&self, point: BarrierPoint) {
        if let Some(slot) = self.slots.get(&point) {
            slot.paused.store(false, Ordering::SeqCst);
            slot.released.notify_waiters();
        }
    }

    /// Returns how many times workers have reached `point`.
    pub(crate) fn reached_count(&self, point: BarrierPoint) -> usize {
        self.slots
            .get(&point)
            .map_or(0, |slot| slot.reached_count.load(Ordering::SeqCst))
    }

    /// Waits asynchronously until at least `target_count` workers have reached `point`.
    pub(crate) async fn wait_reached(&self, point: BarrierPoint, target_count: usize) {
        let Some(slot) = self.slots.get(&point) else {
            return;
        };
        loop {
            let notified = slot.entered.notified();
            if slot.reached_count.load(Ordering::SeqCst) >= target_count {
                return;
            }
            notified.await;
        }
    }

    /// Worker-side async checkpoint: records arrival and waits while `point` is paused.
    pub(crate) async fn checkpoint(&self, point: BarrierPoint) {
        let Some(slot) = self.slots.get(&point) else {
            return;
        };
        slot.reached_count.fetch_add(1, Ordering::SeqCst);
        slot.entered.notify_waiters();
        loop {
            let notified = slot.released.notified();
            if !slot.paused.load(Ordering::SeqCst) {
                return;
            }
            notified.await;
        }
    }
}

impl Default for BarrierController {
    fn default() -> Self {
        Self::new()
    }
}

/// Pluggable backend seam for W1..W8 and wedge-probe witnesses.
pub(crate) trait WitnessBackend: Send + Sync {
    /// Executes one backend operation bounded by `&ExecCtx` under the given `AttemptGrant`.
    fn execute_attempt(&self, grant: &AttemptGrant, ctx: &ExecCtx) -> Result<serde_json::Value, String>;
}

/// Pluggable receipt I/O seam for witnesses (extends `ReceiptStoreAccess` with observation).
pub(crate) trait WitnessReceiptIo: ReceiptStoreAccess {
    /// Returns a snapshot of all recorded durable receipt states for independent `observe()`.
    fn snapshot_receipts(&self) -> Vec<ReceiptTraceEntry>;
}

/// One receipt entry captured in `TraceObservation`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct ReceiptTraceEntry {
    pub key: ReceiptKey,
    pub state: ReadbackEvidence,
}

/// Independent observation snapshot returned by `Harness::observe() -> TraceObservation` (Delta 1).
#[derive(Clone, Debug)]
pub(crate) struct TraceObservation {
    /// Active attempts currently registered in `AttemptRuntime`.
    pub active_attempts: usize,
    /// Barrier arrival counts by `BarrierPoint`.
    pub barrier_hits: BTreeMap<BarrierPoint, usize>,
    /// Independent secret wipe status per registered `AttemptKey` (no secret bytes exposed).
    pub secret_wipes: Vec<(AttemptKey, bool)>,
    /// Independent receipt store snapshot.
    pub receipts: Vec<ReceiptTraceEntry>,
    /// Owner step queue / service latencies in microseconds (for W1 `<= 20 ms` p99 check).
    pub loop_delays_us: Vec<u64>,
    /// Chronological diagnostic events recorded by the harness.
    pub events: Vec<String>,
}

impl TraceObservation {
    /// Computes p99 owner loop service delay in milliseconds (0.0 if empty).
    pub(crate) fn p99_loop_delay_ms(&self) -> f64 {
        if self.loop_delays_us.is_empty() {
            return 0.0;
        }
        let mut sorted = self.loop_delays_us.clone();
        sorted.sort_unstable();
        let idx = (((sorted.len() as f64) * 0.99).ceil() as usize).saturating_sub(1);
        let clamped = idx.min(sorted.len() - 1);
        (sorted[clamped] as f64) / 1_000.0
    }
}

/// Default in-memory `WitnessReceiptIo` with optional `FirstReceiptSync` pause barrier support.
#[derive(Default)]
pub(crate) struct InMemoryWitnessReceiptIo {
    entries: Mutex<Vec<(ReceiptKey, ReadbackEvidence)>>,
}

impl InMemoryWitnessReceiptIo {
    /// Creates an empty in-memory witness receipt store.
    pub(crate) fn new() -> Self {
        Self::default()
    }

    fn write_admitted_inner(&self, key: &ReceiptKey) -> Result<GuardedReceiptAdmission, String> {
        let mut guard = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((_, existing)) = guard.iter().find(|(k, _)| k == key) {
            return Ok(match existing {
                ReadbackEvidence::PendingAdmitted => GuardedReceiptAdmission::PendingInFlight,
                ReadbackEvidence::Settled(ev) => GuardedReceiptAdmission::Replay(ev.clone()),
                ReadbackEvidence::Absent => GuardedReceiptAdmission::First,
            });
        }
        guard.push((key.clone(), ReadbackEvidence::PendingAdmitted));
        Ok(GuardedReceiptAdmission::First)
    }

    fn write_settled_inner(
        &self,
        key: &ReceiptKey,
        settlement: GuardedReceiptSettlement,
    ) -> Result<(), String> {
        let mut guard = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let ev = match settlement {
            GuardedReceiptSettlement::CreateCreated { outcome_digest } => {
                crate::guarded_mutation::SettledReceiptEvidence::Create(
                    crate::receipt_store::CreateOutcome::Created { outcome_digest },
                )
            }
            GuardedReceiptSettlement::CreatePreDispatchFailed {
                storage_evidence,
                outcome_digest,
            } => crate::guarded_mutation::SettledReceiptEvidence::Create(
                crate::receipt_store::CreateOutcome::EffectFailed {
                    storage_evidence,
                    outcome_digest,
                },
            ),
            GuardedReceiptSettlement::StopDeleted {
                storage_ref,
                scope_digest,
                attachment_generation,
                outcome_digest,
            } => crate::guarded_mutation::SettledReceiptEvidence::StopDeleted {
                storage_ref,
                scope_digest,
                attachment_generation,
                outcome_digest,
            },
        };
        if let Some((_, slot)) = guard.iter_mut().find(|(k, _)| k == key) {
            *slot = ReadbackEvidence::Settled(ev);
        } else {
            guard.push((key.clone(), ReadbackEvidence::Settled(ev)));
        }
        Ok(())
    }
}

impl ReceiptStoreAccess for InMemoryWitnessReceiptIo {
    #[cfg(test)]
    fn write_admitted(&self, key: &ReceiptKey) -> Result<GuardedReceiptAdmission, String> {
        self.write_admitted_inner(key)
    }

    #[cfg(test)]
    fn write_settled(
        &self,
        key: &ReceiptKey,
        settlement: GuardedReceiptSettlement,
    ) -> Result<(), String> {
        self.write_settled_inner(key, settlement)
    }

    fn write_admitted_async<'a>(
        &'a self,
        ctx: &'a crate::exec_ctx::ExecCtx,
        key: &'a ReceiptKey,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<
                    Output = Result<
                        Result<GuardedReceiptAdmission, crate::exec_ctx::ExecAbortReason>,
                        String,
                    >,
                > + Send
                + 'a,
        >,
    > {
        Box::pin(async move {
            if let Err(reason) = ctx.check() {
                return Ok(Err(reason));
            }
            self.write_admitted_inner(key).map(Ok)
        })
    }

    fn write_settled_async<'a>(
        &'a self,
        key: &'a ReceiptKey,
        settlement: GuardedReceiptSettlement,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
        Box::pin(async move { self.write_settled_inner(key, settlement) })
    }

    fn readback(&self, key: &ReceiptKey) -> Result<ReadbackEvidence, String> {
        let guard = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Ok(guard
            .iter()
            .find(|(k, _)| k == key)
            .map_or(ReadbackEvidence::Absent, |(_, v)| v.clone()))
    }
}

impl WitnessReceiptIo for InMemoryWitnessReceiptIo {
    fn snapshot_receipts(&self) -> Vec<ReceiptTraceEntry> {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .iter()
            .map(|(key, state)| ReceiptTraceEntry {
                key: key.clone(),
                state: state.clone(),
            })
            .collect()
    }
}

/// Deterministic witness harness (`Harness::new(Clock, Backend, ReceiptIo, Lanes)`) (Delta 1).
pub(crate) struct Harness<B: WitnessBackend, R: WitnessReceiptIo> {
    clock: Arc<ManualClock>,
    backend: Arc<B>,
    receipt_io: Arc<R>,
    control: HostControl,
    runtime: AttemptRuntime,
    done_rx: mpsc::UnboundedReceiver<AttemptExitNotice>,
    reaper_rx: mpsc::UnboundedReceiver<ReapSignal>,
    barriers: BarrierController,
    wipe_observers: Vec<(AttemptKey, SecretWipeObserver)>,
    loop_delays_us: Vec<u64>,
    events: Vec<String>,
}

impl<B: WitnessBackend, R: WitnessReceiptIo> Harness<B, R> {
    /// Constructs a new `Harness` binding `(Clock, Backend, ReceiptIo, Lanes)`.
    pub(crate) fn new(
        clock: Arc<ManualClock>,
        backend: B,
        receipt_io: R,
        lanes: LaneConfig,
    ) -> Self {
        let epoch_cancel = EpochCancelToken::new();
        let control = HostControl::new(lanes.configured_slots, clock.clone(), epoch_cancel);
        let (runtime, done_rx, reaper_rx) = AttemptRuntime::new(lanes);
        Self {
            clock,
            backend: Arc::new(backend),
            receipt_io: Arc::new(receipt_io),
            control,
            runtime,
            done_rx,
            reaper_rx,
            barriers: BarrierController::new(),
            wipe_observers: Vec::new(),
            loop_delays_us: Vec::new(),
            events: Vec::new(),
        }
    }

    /// Pauses execution at `point` (`pause(Point)`).
    pub(crate) fn pause(&self, point: BarrierPoint) {
        self.barriers.pause(point);
    }

    /// Resumes execution paused at `point` (`resume(Point)`).
    pub(crate) fn resume(&self, point: BarrierPoint) {
        self.barriers.resume(point);
    }

    /// Returns the shared `BarrierController` for injecting checkpoints into witness workers.
    pub(crate) fn barriers(&self) -> BarrierController {
        self.barriers.clone()
    }

    /// Registers an independent secret wipe observer for `observe()`.
    pub(crate) fn track_secret_wipe(&mut self, key: AttemptKey, observer: SecretWipeObserver) {
        self.wipe_observers.push((key, observer));
    }

    /// Records one measured owner step queue delay in microseconds (W1).
    pub(crate) fn record_loop_delay_us(&mut self, delay_us: u64) {
        self.loop_delays_us.push(delay_us);
    }

    /// Appends a diagnostic event string to the harness trace.
    pub(crate) fn record_event(&mut self, event: impl Into<String>) {
        self.events.push(event.into());
    }

    /// Captures an independent observation snapshot (`observe() -> TraceObservation`).
    pub(crate) fn observe(&self) -> TraceObservation {
        let mut barrier_hits = BTreeMap::new();
        for point in [
            BarrierPoint::FirstReceiptSync,
            BarrierPoint::Issue,
            BarrierPoint::Publication,
            BarrierPoint::Exit,
        ] {
            barrier_hits.insert(point, self.barriers.reached_count(point));
        }
        TraceObservation {
            active_attempts: self.runtime.active_attempt_count(),
            barrier_hits,
            secret_wipes: self
                .wipe_observers
                .iter()
                .map(|(k, obs)| (k.clone(), obs.is_wiped()))
                .collect(),
            receipts: self.receipt_io.snapshot_receipts(),
            loop_delays_us: self.loop_delays_us.clone(),
            events: self.events.clone(),
        }
    }

    /// Accesses the controllable `ManualClock`.
    pub(crate) fn clock(&self) -> &Arc<ManualClock> {
        &self.clock
    }

    /// Accesses the plugged `WitnessBackend`.
    pub(crate) fn backend(&self) -> &Arc<B> {
        &self.backend
    }

    /// Accesses the plugged `WitnessReceiptIo`.
    pub(crate) fn receipt_io(&self) -> &Arc<R> {
        &self.receipt_io
    }

    /// Accesses `HostControl` immutably.
    pub(crate) fn control(&self) -> &HostControl {
        &self.control
    }

    /// Accesses `HostControl` mutably to drive `step`, `publish`, and `exited`.
    pub(crate) fn control_mut(&mut self) -> &mut HostControl {
        &mut self.control
    }

    /// Accesses `AttemptRuntime`.
    pub(crate) fn runtime(&self) -> &AttemptRuntime {
        &self.runtime
    }

    /// Accesses the `AttemptExited` receiver.
    pub(crate) fn done_rx_mut(&mut self) -> &mut mpsc::UnboundedReceiver<AttemptExitNotice> {
        &mut self.done_rx
    }

    /// Accesses the off-loop `ReapSignal` receiver.
    pub(crate) fn reaper_rx_mut(&mut self) -> &mut mpsc::UnboundedReceiver<ReapSignal> {
        &mut self.reaper_rx
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct NoopBackend;
    impl WitnessBackend for NoopBackend {
        fn execute_attempt(
            &self,
            _grant: &AttemptGrant,
            _ctx: &ExecCtx,
        ) -> Result<serde_json::Value, String> {
            Ok(serde_json::json!({}))
        }
    }

    #[tokio::test]
    async fn harness_pause_resume_barriers_and_independent_observations_work() {
        let clock = Arc::new(ManualClock::new(0));
        let mut harness = Harness::new(
            clock,
            NoopBackend,
            InMemoryWitnessReceiptIo::new(),
            LaneConfig::new(2, 1),
        );
        harness.pause(BarrierPoint::FirstReceiptSync);
        let barriers = harness.barriers();
        let worker = tokio::spawn(async move {
            barriers.checkpoint(BarrierPoint::FirstReceiptSync).await;
            42u32
        });

        harness
            .barriers()
            .wait_reached(BarrierPoint::FirstReceiptSync, 1)
            .await;
        harness.record_loop_delay_us(1_500);
        harness.record_loop_delay_us(3_200);
        let obs = harness.observe();
        assert_eq!(obs.barrier_hits.get(&BarrierPoint::FirstReceiptSync), Some(&1));
        assert!(obs.p99_loop_delay_ms() < 20.0);

        harness.resume(BarrierPoint::FirstReceiptSync);
        assert_eq!(worker.await.unwrap(), 42);
    }
}
