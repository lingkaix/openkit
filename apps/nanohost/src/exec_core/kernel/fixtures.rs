//! Test-only fixtures for `exec_core::kernel`.

use super::{EmptySettledStopLookup, HostKernel, KernelAction, KernelEvent};

impl HostKernel {
    pub(crate) fn applied_revision(&self) -> u64 {
        self.applied_revision
    }

    pub(crate) fn decide(&mut self, event: KernelEvent, now_ms: u64) -> Vec<KernelAction> {
        let empty = EmptySettledStopLookup;
        self.decide_with_index(event, now_ms, &empty)
    }
}
