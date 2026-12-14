//! Rank 2 (`observe`): read-only live inspection and content-free OpenTelemetry helpers.
//!
//! Depends ONLY on `crate::contract` (Rank 0) and `crate::exec_core` (Rank 1).

mod live_inspection;
mod resource_summary;
mod telemetry;
#[cfg(test)]
mod fixtures;

#[allow(unused_imports)]
pub(crate) use live_inspection::{
    ConnectionObservation, Failure, InspectionServer, InspectionState, ReadinessInventory, cli,
};
#[cfg(test)]
#[allow(unused_imports)]
pub(crate) use live_inspection::test_support as live_inspection_test_support;

#[cfg(test)]
#[allow(unused_imports)]
pub(crate) use resource_summary::collector_tests as resource_summary_collector_tests;
#[allow(unused_imports)]
pub(crate) use resource_summary::{
    observe_before_delete, observe_credential_mounts, observe_from_sources_with_ctx,
    observe_from_sources_with_handle,
};

#[allow(unused_imports)]
pub(crate) use telemetry::{Observation, initialize, shutdown};
#[cfg(test)]
pub(crate) use telemetry::{extract, inject};

#[cfg(test)]
pub(crate) use fixtures::provider_for_endpoint;
#[cfg(test)]
pub(crate) use live_inspection::test_support;
#[cfg(test)]
pub(crate) use resource_summary::collector_tests;
