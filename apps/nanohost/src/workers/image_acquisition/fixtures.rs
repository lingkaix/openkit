//! Test-only fixtures for `workers::image_acquisition`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::path::Path;
use std::sync::Arc;

use crate::durable_store::{AcquisitionError, ImageStore};
use crate::exec_core::{EpochCancelToken, ExecDeadline, OwnerBudget, SystemClock};

impl super::RegistryAcquisition {
    pub(crate) async fn acquire(
        &self,
        staging_root: &Path,
        store: &ImageStore,
        acquired_at: u64,
    ) -> Result<String, AcquisitionError> {
        let deadline = ExecDeadline::from_budget(
            OwnerBudget::new(super::REGISTRY_MAX_TIME.as_millis() as u64, None, None),
            Arc::new(SystemClock::new()),
            EpochCancelToken::new(),
        );
        self.acquire_with_deadline(&deadline, staging_root, store, acquired_at)
            .await
    }

    #[cfg(target_os = "linux")]
    pub(crate) async fn session_registry(
        delay: std::time::Duration,
        entered: tokio::sync::oneshot::Sender<()>,
        release: tokio::sync::oneshot::Receiver<()>,
    ) -> (String, impl Drop, impl Drop) {
        super::tests::session_registry(delay, entered, release).await
    }
}
