//! Test-only fixtures for `epoch_runtime::stop_verifier`.

use std::borrow::Cow;
use std::time::Instant;

use super::StopContainers;

impl StopContainers {
    pub(crate) async fn remove_and_prove(
        &self,
        deadline: Instant,
    ) -> Result<(), Cow<'static, str>> {
        let bound = crate::exec_core::ExecDeadline::from_std_deadline(deadline);
        self.remove_and_prove_bound(&bound).await
    }
}
