//! Test-only fixtures for `epoch_runtime::fault`.

use std::time::Duration;

use super::{CreateCertaintyLossPoint, CreateUncertainty, MemberFailureSignal};

impl CreateUncertainty {
    pub(crate) fn new(
        certainty_loss: CreateCertaintyLossPoint,
        sandbox_lineage: &str,
        attempt_lineage: &str,
        elapsed: Duration,
    ) -> Self {
        Self {
            certainty_loss,
            sandbox_lineage: sandbox_lineage.to_string(),
            attempt_lineage: attempt_lineage.to_string(),
            elapsed_ms: u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX),
        }
    }
    pub(crate) fn fixture_certainty_loss(&self) -> &CreateCertaintyLossPoint {
        &self.certainty_loss
    }
}

impl MemberFailureSignal {
    pub(crate) fn new() -> Self {
        Self::with_cancel_token(crate::exec_core::EpochCancelToken::new())
    }

    pub(crate) fn fixture_fail(&self) {
        self.fail();
    }
}
