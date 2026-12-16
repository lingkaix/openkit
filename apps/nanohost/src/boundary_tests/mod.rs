//! Host boundary tests and their shared fixtures.

#[path = "../app_replacement_tests.rs"]
pub(crate) mod app_replacement_tests;
#[path = "../create_receipt_witness_tests.rs"]
pub(crate) mod create_receipt_witness_tests;
#[path = "../credential_carrier_acceptance_tests.rs"]
pub(crate) mod credential_carrier_acceptance_tests;
#[path = "../environment_provider_tests.rs"]
pub(crate) mod environment_provider_tests;
#[path = "../epoch_rebuild_tests.rs"]
pub(crate) mod epoch_rebuild_tests;
mod epoch_scenario_tests;
#[path = "../filesystem_capacity_tests.rs"]
pub(crate) mod filesystem_capacity_tests;
#[path = "../host_acceptance_a_tests.rs"]
pub(crate) mod host_acceptance_a_tests;
#[path = "../host_acceptance_b_tests.rs"]
pub(crate) mod host_acceptance_b_tests;
#[path = "../host_fix_delta_a_tests.rs"]
pub(crate) mod host_fix_delta_a_tests;
#[path = "../host_fix_delta_b_tests.rs"]
pub(crate) mod host_fix_delta_b_tests;
#[path = "../host_u3_cases_a_tests.rs"]
pub(crate) mod host_u3_cases_a_tests;
#[path = "../host_u3_cases_b_tests.rs"]
pub(crate) mod host_u3_cases_b_tests;
mod host_u3_claim_tests;
#[path = "../image_import_tests.rs"]
pub(crate) mod image_import_tests;
#[path = "../live_inspection_tests.rs"]
pub(crate) mod live_inspection_tests;
#[path = "../nanocore_connection_tests.rs"]
pub(crate) mod nanocore_connection_tests;
#[path = "../nanocore_fixture_contract_tests.rs"]
pub(crate) mod nanocore_fixture_contract_tests;
#[path = "../nanocore_tls_io_tests.rs"]
pub(crate) mod nanocore_tls_io_tests;
#[path = "../nanocore_tls_tests.rs"]
pub(crate) mod nanocore_tls_tests;
#[path = "../openshell_provider_tests.rs"]
pub(crate) mod openshell_provider_tests;
#[path = "../openshell_upgrade_tests.rs"]
pub(crate) mod openshell_upgrade_tests;
#[cfg(target_os = "linux")]
mod p29_native_inspection;
#[path = "../recut_witness_tests.rs"]
pub(crate) mod recut_witness_tests;
#[path = "../release_recut_tests.rs"]
pub(crate) mod release_recut_tests;
#[path = "../s5_h2_fixture_witness_tests.rs"]
pub(crate) mod s5_h2_fixture_witness_tests;
#[path = "../session_test_peer.rs"]
pub(crate) mod session_test_peer;
#[cfg(target_os = "linux")]
#[path = "../slow_pull_tests.rs"]
pub(crate) mod slow_pull_tests;
#[path = "../startup_tls_tests.rs"]
pub(crate) mod startup_tls_tests;
mod test_support;
#[path = "../transfer_export_tests.rs"]
pub(crate) mod transfer_export_tests;
mod u3_collect_port_tests;
mod u3_slot_port_tests;
mod u3_telemetry_port_tests;
#[allow(dead_code)]
#[path = "../witness_harness.rs"]
pub(crate) mod witness_harness;
