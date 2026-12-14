//! Pure synchronous NanoHost control driver (`Driver::step(&mut self, DriverEvent, Instant) -> Vec<DriverCommand>`) (U8 / U10 Ruling 2).
//!
//! Strictly non-`async`, zero locks, zero I/O, zero `tokio` runtime dependencies (MG4).
//! Root (`main.rs`) feeds bounded events (session I/O results tagged with `connection_generation`,
//! joined attempt results, clock ticks, accepted snapshots, and writer-published immutable receipt
//! index snapshots) and dispatches the closed `DriverCommand` values to off-loop tasks and workers.

use std::sync::Arc;
use std::time::Instant;

use super::host_control::{ControlAction, ControlEvent, HostControl};
use super::receipt_store::ReceiptIndexSnapshot;

/// Bounded events delivered to the synchronous `Driver` state machine (U8).
#[allow(dead_code)]
pub(crate) enum DriverEvent {
    /// Control-plane event (session lifecycle, desired snapshot, tick, attempt progress/exit, standing health).
    Control(ControlEvent),
    /// Writer-published immutable receipt index snapshot replacing the driver-owned copy (U8).
    ReceiptIndexUpdated(Arc<ReceiptIndexSnapshot>),
    /// Bounded result of an off-loop exchange task tagged with its `connection_generation` (U8).
    ExchangeCompleted {
        generation: u64,
        control_event: Option<ControlEvent>,
    },
    /// Monotonic Epoch close request (U6).
    CloseEpoch {
        reason: String,
    },
}

/// Closed data commands emitted by `Driver::step` for root dispatch (U10 Ruling 2).
#[allow(dead_code)]
pub(crate) enum DriverCommand {
    /// Control action dispatched by root (`SendExchange`, `SpawnAttempt`, `EscalateExpiredQueuedStop`,
    /// `RetireSandboxReceipts`, `EpochInvalidated`, `RetireStandingCustody`).
    Control(ControlAction),
    /// Requests root to schedule an off-loop exchange task on `generation`.
    ScheduleExchange {
        generation: u64,
    },
}

/// Pure synchronous driver owning `HostControl` and active `connection_generation` (U8 / MG4).
#[allow(dead_code)]
pub(crate) struct Driver {
    control: HostControl,
    active_generation: Option<u64>,
}

#[allow(dead_code)]
impl Driver {
    /// Creates a new pure `Driver` wrapping the sole `HostControl` owner.
    pub(crate) fn new(control: HostControl) -> Self {
        Self {
            control,
            active_generation: None,
        }
    }

    /// Read-only access to the underlying `HostControl`.
    pub(crate) fn control(&self) -> &HostControl {
        &self.control
    }

    /// Mutable access to the underlying `HostControl` on the owner loop.
    pub(crate) fn control_mut(&mut self) -> &mut HostControl {
        &mut self.control
    }

    /// Returns the currently active `connection_generation`, if connected.
    pub(crate) const fn active_generation(&self) -> Option<u64> {
        self.active_generation
    }

    /// Advances the driver by one bounded event without async, I/O, or locks (U8 / U10 Ruling 2).
    pub(crate) fn step(&mut self, event: DriverEvent, now: Instant) -> Vec<DriverCommand> {
        match event {
            DriverEvent::ReceiptIndexUpdated(snapshot) => {
                self.control.update_receipt_index(snapshot);
                Vec::new()
            }
            DriverEvent::CloseEpoch { reason } => self
                .control
                .close_epoch(reason)
                .into_iter()
                .map(DriverCommand::Control)
                .collect(),
            DriverEvent::Control(ctrl_event) => {
                match &ctrl_event {
                    ControlEvent::SessionConnected {
                        connection_generation,
                        ..
                    } => {
                        self.active_generation = Some(*connection_generation);
                    }
                    ControlEvent::SessionDisconnected => {
                        self.active_generation = None;
                    }
                    _ => {}
                }
                self.control
                    .step(ctrl_event, now)
                    .into_iter()
                    .map(DriverCommand::Control)
                    .collect()
            }
            DriverEvent::ExchangeCompleted {
                generation,
                control_event,
            } => {
                // Ignore stale exchange completions from a prior connection generation (U8).
                if self.active_generation != Some(generation) {
                    return Vec::new();
                }
                let mut cmds = Vec::new();
                if let Some(ev) = control_event {
                    for action in self.control.step(ev, now) {
                        cmds.push(DriverCommand::Control(action));
                    }
                }
                if self.control.is_dirty() {
                    cmds.push(DriverCommand::ScheduleExchange { generation });
                }
                cmds
            }
        }
    }
}
