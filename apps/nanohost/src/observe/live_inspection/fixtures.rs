//! Test-only fixtures for `observe::live_inspection`.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;

use super::{Binding, CLI_LIMIT, Failure, InspectionServer, InspectionState, Sources};

impl InspectionState {
    pub(crate) fn admit(&self, identity: &str, deployment: &str, generation: u64) {
        if let Ok(mut current) = self.current.lock() {
            Self::advance(&mut current);
            if current.alive
                && !identity.is_empty()
                && !deployment.is_empty()
                && generation > 0
                && generation <= 9_007_199_254_740_991
            {
                current.binding = Some(Binding {
                    identity: identity.into(),
                    deployment: deployment.into(),
                    generation,
                });
            }
        }
    }
}

impl InspectionServer {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn start_fixture_parts(
        state: Arc<InspectionState>,
        endpoint: &[u8],
        allowed_uid: u32,
        machine: PathBuf,
        unit: PathBuf,
        observer: Arc<dyn Fn() -> Result<String, Failure> + Send + Sync>,
        after_pin: Option<Arc<dyn Fn() + Send + Sync>>,
    ) -> Result<Self, Failure> {
        Self::bind(
            state,
            endpoint,
            allowed_uid,
            Sources {
                machine,
                unit,
                observer: Some(observer),
                after_pin,
            },
        )
    }

    pub(crate) async fn inspect_at_fixture(
        nonce: &str,
        endpoint: &[u8],
        allowed_uid: u32,
    ) -> Result<Value, Failure> {
        tokio::time::timeout(CLI_LIMIT, super::inspect_at(nonce, endpoint, allowed_uid))
            .await
            .map_err(|_| Failure::MeasurementUnavailable)?
    }
}
