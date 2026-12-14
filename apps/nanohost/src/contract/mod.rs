//! Rank 0 (`contract`): pure wire types, constants, address/policy projections, and validators.
//!
//! Zero I/O, zero async, zero upward dependencies. All child modules are private.

mod filesystem_capacity;
mod object_contract;
mod openshell_address;
mod openshell_policy;
#[allow(dead_code)]
mod openshell_provider;
mod openshell_provider_delivery;
#[allow(dead_code)]
mod openshell_provider_evidence;
#[allow(dead_code)]
mod openshell_provider_policy;
#[allow(dead_code)]
mod openshell_provider_refresh;
mod openshell_release;
mod runtime_identity;
mod shared_values;

#[allow(unused_imports)]
pub(crate) use filesystem_capacity::inode_reserve_available;

#[allow(unused_imports)]
pub(crate) use object_contract::{
    CANCEL_JOIN_GRACE_MS, DEADLINE_IMAGE_ACQUIRE_MS, DEADLINE_IMAGE_BUILD_MS,
    DEADLINE_IMAGE_INSPECT_MS, DEADLINE_SANDBOX_RELEASE_MS, DEADLINE_SANDBOX_RUN_MS,
    DEADLINE_STORAGE_INSPECT_MS, DEADLINE_STORAGE_PURGE_MS, DEADLINE_TRANSFER_COLLECT_MS,
    DEADLINE_TRANSFER_EXPORT_MS, DEADLINE_TRANSFER_IMPORT_MS, EXCHANGE_INTERVAL_MS,
    FailureResidue, HostDesiredObject, HostDesiredSet, HostHealth, HostHealthStatus,
    HostImageBuildEgress, HostImageObjectSpec, HostInventorySession, HostObjectAbsenceProof,
    HostObjectInventory, HostObjectKind, HostObjectStatus, HostObjectWant, HostSandboxObjectSpec,
    HostSandboxStorageSpec, HostSandboxStorageTargetSpec, HostSessionRef, HostStorageObjectSpec,
    HostStorageOperation, HostTransferCollectMode, HostTransferEntryKind,
    HostTransferExportPresence, HostTransferExportPurpose, HostTransferObjectSpec, MAX_OBJECTS,
    MAX_SNAPSHOT_BYTES, OBJECT_SCHEMA_VERSION,
    canonical_json_string, class_deadline_ms, is_sha256_digest, parse_image_spec,
    parse_sandbox_spec, parse_storage_spec, parse_transfer_spec, required_pools_for_object,
    spec_operation_tag,
};

#[allow(unused_imports)]
pub(crate) use openshell_address::{
    AddressError, BoundAddress, EPOCH_LABEL, GATEWAY_WORKSPACE, INCARNATION_LABEL, IncarnationRow,
    ProviderScope, command_address, is_incarnation, receipt_binding, sandbox_name,
};

#[allow(unused_imports)]
pub(crate) use openshell_policy::render_sandbox_policy;

#[allow(unused_imports)]
pub(crate) use openshell_provider::{
    ProviderProjection, identity_part, profile_digest, project_instance, project_profile,
};

#[allow(unused_imports)]
pub(crate) use openshell_provider_delivery::{
    StaticProviderBinding, expected_static_policy, prepare_static_binding, static_protection_proof,
};

#[allow(unused_imports)]
pub(crate) use openshell_provider_evidence::normalize_provider;

#[allow(unused_imports)]
pub(crate) use openshell_provider_policy::{
    ProviderRefusal, absolute_path, endpoint_document, verify_effective_policy,
};

#[allow(unused_imports)]
pub(crate) use openshell_provider_refresh::{ProviderFacilities, require_facilities, strategy_name};

#[allow(unused_imports)]
pub(crate) use openshell_release::{sandbox_runtime_image, supervisor_image, version};

#[allow(unused_imports)]
pub(crate) use runtime_identity::canonical_v7;

#[allow(unused_imports)]
pub(crate) use shared_values::{
    BRIDGE_REESTABLISH_HARD_BOUND, BRIDGE_REESTABLISH_TARGET, CAPABILITY_IN_FLIGHT_BYTES,
    CHUNK_BYTES, COLLECT_CANDIDATE_MAX_BYTES, CONNECTION_RECEIVE_WINDOW_BYTES, CollectHeader,
    CollectMode, CredentialBinding, EFFECT_POLL_IDLE_DELAY, EVIDENCE_BYTES, FILE_BYTES,
    HTTP2_PRIORITY_ENABLED, IMAGE_ARCHIVE_MAX_BYTES, INFERENCE_IN_FLIGHT_BYTES, MAX_INFERENCE_WRITE_BYTES, MemberFailure,
    MemberFailureSubject, MemberObservation, MemberProofKind, NANOHOST_CONTROL_IN_FLIGHT_BYTES,
    NANOHOST_TRANSPORT_REVISION, NANOHOST_TRANSPORT_REVISION_HEADER, NESTED_MAX_CONCURRENT_STREAMS,
    OUTER_MAX_CONCURRENT_STREAMS, OUTER_SESSION_RECONNECT_DELAY, PER_STREAM_RECEIVE_WINDOW_BYTES,
    PERSISTENT_VOLUME_ROOT, RouteFamily, RuntimeEffectKind, SANDBOX_INTEGRATION_HTTP_AUTHORITY, SANDBOX_INTEGRATION_TARGET,
    SnapshotPair, StorageAttachmentRequest, StorageTargetBinding, VolumeMount,
    WORKER_CONTROL_IN_FLIGHT_BYTES, WORKSPACE_SCAN_ROOT, collect_result_is_admissible, hex_id,
    host_oci_platform_tuple, is_physical_epoch, parse_bindings, route_family, route_stream_limit,
    valid_collection_identity, valid_sandbox_bridge_binding, validate_digest, validate_opaque_ref,
    validate_credential_target,
};

#[cfg(test)]
pub(crate) use object_contract::NANOHOST_OBJECT_CONTRACT_JSON;
