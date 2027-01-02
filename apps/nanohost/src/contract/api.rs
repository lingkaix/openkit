//! Consolidated facade entry for Rank 0 (`contract`) constants and pure functions.

use std::time::Duration;

use openshell_sdk::raw::proto::{Provider, ProviderProfile, SandboxPolicy};
use serde_json::Value;

use super::object_contract::{
    HostImageObjectSpec, HostObjectKind, HostSandboxObjectSpec, HostStorageObjectSpec,
    HostTransferObjectSpec, ObjectContract,
};
use super::openshell_address::AddressError;
use super::openshell_provider::ProviderProjection;
use super::openshell_provider_delivery::StaticProviderBinding;
use super::openshell_provider_policy::ProviderRefusal;
use super::openshell_provider_refresh::ProviderFacilities;
use super::shared_values::{CredentialBinding, RouteFamily};

/// Namespace for Rank 0 contract constants and pure validation/projection functions.
pub struct Contract;

impl Contract {
    pub const OBJECT_SCHEMA_VERSION: u32 = super::object_contract::OBJECT_SCHEMA_VERSION;
    pub const GATEWAY_WORKSPACE: &str = super::openshell_address::GATEWAY_WORKSPACE;
    pub const INCARNATION_LABEL: &str = super::openshell_address::INCARNATION_LABEL;
    pub const NANOHOST_TRANSPORT_REVISION: &str = super::shared_values::NANOHOST_TRANSPORT_REVISION;
    pub const NANOHOST_TRANSPORT_REVISION_HEADER: &str =
        super::shared_values::NANOHOST_TRANSPORT_REVISION_HEADER;
    pub const OUTER_SESSION_RECONNECT_DELAY: Duration =
        super::shared_values::OUTER_SESSION_RECONNECT_DELAY;
    pub const SANDBOX_INTEGRATION_HTTP_AUTHORITY: &str =
        super::shared_values::SANDBOX_INTEGRATION_HTTP_AUTHORITY;
    pub const SANDBOX_INTEGRATION_TARGET: &str = super::shared_values::SANDBOX_INTEGRATION_TARGET;
    pub const CONNECTION_RECEIVE_WINDOW_BYTES: usize =
        super::shared_values::CONNECTION_RECEIVE_WINDOW_BYTES;
    pub const PER_STREAM_RECEIVE_WINDOW_BYTES: usize =
        super::shared_values::PER_STREAM_RECEIVE_WINDOW_BYTES;
    pub const NESTED_MAX_CONCURRENT_STREAMS: u32 =
        super::shared_values::NESTED_MAX_CONCURRENT_STREAMS;
    pub const OUTER_MAX_CONCURRENT_STREAMS: u32 =
        super::shared_values::OUTER_MAX_CONCURRENT_STREAMS;
    pub const WORKER_CONTROL_IN_FLIGHT_BYTES: usize =
        super::shared_values::WORKER_CONTROL_IN_FLIGHT_BYTES;
    pub const INFERENCE_IN_FLIGHT_BYTES: usize = super::shared_values::INFERENCE_IN_FLIGHT_BYTES;
    pub const NANOHOST_CONTROL_IN_FLIGHT_BYTES: usize =
        super::shared_values::NANOHOST_CONTROL_IN_FLIGHT_BYTES;
    pub const MAX_INFERENCE_WRITE_BYTES: usize = super::shared_values::MAX_INFERENCE_WRITE_BYTES;
    pub const CHUNK_BYTES: usize = super::shared_values::CHUNK_BYTES;
    pub const FILE_BYTES: u64 = super::shared_values::FILE_BYTES;
    pub const EVIDENCE_BYTES: u64 = super::shared_values::EVIDENCE_BYTES;
    pub const PERSISTENT_VOLUME_ROOT: &str = super::shared_values::PERSISTENT_VOLUME_ROOT;
    #[allow(dead_code)]
    pub const WORKSPACE_SCAN_ROOT: &str = super::shared_values::WORKSPACE_SCAN_ROOT;
    pub const COLLECT_CANDIDATE_MAX_BYTES: u64 = super::shared_values::COLLECT_CANDIDATE_MAX_BYTES;
    pub const IMAGE_ARCHIVE_MAX_BYTES: u64 = super::shared_values::IMAGE_ARCHIVE_MAX_BYTES;

    pub fn inode_reserve_available(facts: &libc::statvfs, growth: u64, reserve: u64) -> bool {
        super::filesystem_capacity::inode_reserve_available(facts, growth, reserve)
    }

    pub fn canonical_json_string(value: &Value) -> String {
        super::object_contract::canonical_json_string(value)
    }

    /// Routes, bounds and deadlines that Core and this Host share.
    pub fn exchange() -> &'static ObjectContract {
        super::object_contract::object_contract()
    }

    /// How long a cancelled task may take to join before its outcome counts as unknown.
    pub fn cancel_join_grace_ms() -> u64 {
        Self::exchange().bounds.cancel_join_grace_ms
    }

    /// How long the release of one Sandbox may take.
    pub fn sandbox_release_deadline_ms() -> u64 {
        Self::exchange().deadlines_ms.sandbox_release
    }

    pub fn class_deadline_ms(kind: HostObjectKind, spec: &Value) -> u64 {
        super::object_contract::class_deadline_ms(kind, spec)
    }

    pub fn parse_image_spec(value: &Value) -> Result<HostImageObjectSpec, &'static str> {
        super::object_contract::parse_image_spec(value)
    }

    pub fn parse_sandbox_spec(value: &Value) -> Result<HostSandboxObjectSpec, &'static str> {
        super::object_contract::parse_sandbox_spec(value)
    }

    pub fn parse_storage_spec(value: &Value) -> Result<HostStorageObjectSpec, &'static str> {
        super::object_contract::parse_storage_spec(value)
    }

    pub fn parse_transfer_spec(value: &Value) -> Result<HostTransferObjectSpec, &'static str> {
        super::object_contract::parse_transfer_spec(value)
    }

    pub fn required_pools_for_object(id: &str, kind: HostObjectKind, spec: &Value) -> Vec<String> {
        super::object_contract::required_pools_for_object(id, kind, spec)
    }

    pub fn spec_operation_tag(kind: HostObjectKind, spec: &Value) -> &'static str {
        super::object_contract::spec_operation_tag(kind, spec)
    }

    pub fn command_address(input: &Value) -> Option<(&str, String)> {
        super::openshell_address::command_address(input)
    }

    pub fn is_incarnation(value: &str) -> bool {
        super::openshell_address::is_incarnation(value)
    }

    pub fn sandbox_name(incarnation: &str) -> Result<String, AddressError> {
        super::openshell_address::sandbox_name(incarnation)
    }

    pub fn render_sandbox_policy(intent: &Value) -> Result<SandboxPolicy, &'static str> {
        super::openshell_policy::render_sandbox_policy(intent)
    }

    pub fn identity_part(value: &str) -> bool {
        super::openshell_provider::identity_part(value)
    }

    pub fn profile_digest(profile: &ProviderProfile) -> Result<String, ProviderRefusal> {
        super::openshell_provider::profile_digest(profile)
    }

    pub fn project_instance(
        deployment: &str,
        workspace: &str,
        grant: &str,
        projection: &ProviderProjection,
        env: &str,
        material: impl Into<String>,
        expires_at_ms: Option<i64>,
    ) -> Result<Provider, ProviderRefusal> {
        super::openshell_provider::project_instance(
            deployment,
            workspace,
            grant,
            projection,
            env,
            material,
            expires_at_ms,
        )
    }

    pub fn expected_static_policy(
        base: &SandboxPolicy,
        bindings: &[StaticProviderBinding],
    ) -> Result<SandboxPolicy, ProviderRefusal> {
        super::openshell_provider_delivery::expected_static_policy(base, bindings)
    }

    pub fn prepare_static_binding(value: &Value) -> Result<StaticProviderBinding, ProviderRefusal> {
        super::openshell_provider_delivery::prepare_static_binding(value)
    }

    pub fn static_protection_proof(
        binding: &StaticProviderBinding,
        policy_digest: &str,
        openshell_release: &str,
    ) -> Result<Value, ProviderRefusal> {
        super::openshell_provider_delivery::static_protection_proof(
            binding,
            policy_digest,
            openshell_release,
        )
    }

    pub fn normalize_provider(provider: &Provider) -> Result<Value, ProviderRefusal> {
        super::openshell_provider_evidence::normalize_provider(provider)
    }

    pub fn verify_effective_policy(
        expected: &SandboxPolicy,
        observed: &SandboxPolicy,
    ) -> Result<String, ProviderRefusal> {
        super::openshell_provider_policy::verify_effective_policy(expected, observed)
    }

    pub fn require_facilities(
        facilities: &ProviderFacilities,
        delegated: bool,
    ) -> Result<(), ProviderRefusal> {
        super::openshell_provider_refresh::require_facilities(facilities, delegated)
    }

    pub fn sandbox_runtime_image() -> Option<String> {
        super::openshell_release::sandbox_runtime_image()
    }

    pub fn supervisor_image() -> Option<String> {
        super::openshell_release::supervisor_image()
    }

    pub fn version() -> Option<String> {
        super::openshell_release::version()
    }

    pub fn canonical_v7(value: &str, prefix: &str) -> bool {
        super::runtime_identity::canonical_v7(value, prefix)
    }

    pub fn collect_result_is_admissible(len: u64) -> bool {
        super::shared_values::collect_result_is_admissible(len)
    }

    pub fn hex_id(value: &str) -> bool {
        super::shared_values::hex_id(value)
    }

    pub fn is_physical_epoch(value: &str) -> bool {
        super::shared_values::is_physical_epoch(value)
    }

    pub fn parse_bindings(value: Option<&Value>) -> Result<Vec<CredentialBinding>, &'static str> {
        super::shared_values::parse_bindings(value)
    }

    pub fn route_family(path: &str) -> Result<RouteFamily, &'static str> {
        super::shared_values::route_family(path)
    }

    pub const fn route_stream_limit(family: RouteFamily) -> usize {
        super::shared_values::route_stream_limit(family)
    }

    pub fn valid_collection_identity(
        storage_ref: &str,
        scope_digest: &str,
        sandbox_id: &str,
    ) -> bool {
        super::shared_values::valid_collection_identity(storage_ref, scope_digest, sandbox_id)
    }

    pub fn valid_sandbox_bridge_binding(value: &str) -> bool {
        super::shared_values::valid_sandbox_bridge_binding(value)
    }

    pub fn validate_credential_target(target: &str) -> Result<(), &'static str> {
        super::shared_values::validate_credential_target(target)
    }

    pub fn validate_digest(value: &str) -> Result<(), &'static str> {
        super::shared_values::validate_digest(value)
    }

    pub fn validate_opaque_ref(value: &str) -> Result<(), &'static str> {
        super::shared_values::validate_opaque_ref(value)
    }
}
