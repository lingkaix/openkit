//! Rank 2 (`observe`): read-only live inspection and content-free OpenTelemetry helpers.
//!
//! Depends ONLY on `crate::contract` (Rank 0) and `crate::exec_core` (Rank 1).

mod live_inspection;
mod resource_summary;
mod telemetry;
#[cfg(test)]
mod fixtures;

pub(crate) use live_inspection::{
    ConnectionObservation, InspectionServer, InspectionState, ReadinessInventory,
};
#[cfg(test)]
pub(crate) use live_inspection::Failure;
#[cfg(test)]
pub(crate) use resource_summary::{
    observe_credential_mounts, observe_from_sources_with_ctx, observe_from_sources_with_handle,
};
pub(crate) use telemetry::{Observation, shutdown};
#[cfg(test)]
pub(crate) use fixtures::{collector_tests, extract, inject, provider_for_endpoint, test_support};
