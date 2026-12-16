//! Rank 0 (`contract`): pure wire types, constants, address/policy projections, and validators.
//!
//! Zero I/O, zero async, zero upward dependencies. All child modules are private.

mod api;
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

pub(crate) use api::Contract;

#[cfg(test)]
pub(crate) use filesystem_capacity::inode_reserve_available;

pub(crate) use object_contract::{
    FailureResidue, HostDesiredSet, HostHealth, HostHealthStatus, HostImageObjectSpec,
    HostInventorySession, HostObjectAbsenceProof, HostObjectInventory, HostObjectKind,
    HostObjectStatus, HostObjectWant, HostSandboxObjectSpec, HostStorageOperation,
    HostTransferCollectMode, HostTransferEntryKind, HostTransferExportPresence,
    HostTransferExportPurpose, HostTransferObjectSpec,
};
#[allow(unused_imports)]
pub(crate) use object_contract::HostDesiredObject;
#[cfg(test)]
pub(crate) use object_contract::{
    CANCEL_JOIN_GRACE_MS, DEADLINE_IMAGE_ACQUIRE_MS, DEADLINE_IMAGE_BUILD_MS,
    DEADLINE_IMAGE_INSPECT_MS, DEADLINE_SANDBOX_RELEASE_MS, EXCHANGE_INTERVAL_MS,
    HostSessionRef, MAX_OBJECTS, MAX_SNAPSHOT_BYTES, OBJECT_SCHEMA_VERSION,
    canonical_json_string, parse_image_spec, parse_sandbox_spec, parse_storage_spec,
    parse_transfer_spec,
};

pub(crate) use openshell_address::{AddressError, BoundAddress, IncarnationRow, ProviderScope};
#[cfg(test)]
pub(crate) use openshell_address::{
    EPOCH_LABEL, GATEWAY_WORKSPACE, INCARNATION_LABEL, command_address, receipt_binding,
    sandbox_name,
};

#[cfg(test)]
pub(crate) use openshell_policy::render_sandbox_policy;

pub(crate) use openshell_provider::ProviderProjection;

pub(crate) use openshell_provider_delivery::StaticProviderBinding;
#[cfg(test)]
pub(crate) use openshell_provider_delivery::prepare_static_binding;

#[cfg(test)]
pub(crate) use openshell_provider_evidence::normalize_provider;

pub(crate) use openshell_provider_policy::ProviderRefusal;
#[cfg(test)]
pub(crate) use openshell_provider_policy::verify_effective_policy;

pub(crate) use openshell_provider_refresh::ProviderFacilities;
#[cfg(test)]
pub(crate) use openshell_provider_refresh::require_facilities;

#[cfg(test)]
pub(crate) use openshell_release::{sandbox_runtime_image, supervisor_image, version};

pub(crate) use shared_values::{
    CollectHeader, CollectMode, CredentialBinding, MemberFailure, MemberFailureSubject,
    MemberObservation, MemberProofKind, RouteFamily, RuntimeEffectKind, SnapshotPair,
    StorageAttachmentRequest, StorageTargetBinding, VolumeMount,
};
#[cfg(test)]
pub(crate) use shared_values::{
    BRIDGE_REESTABLISH_HARD_BOUND, BRIDGE_REESTABLISH_TARGET, CAPABILITY_IN_FLIGHT_BYTES,
    CHUNK_BYTES, COLLECT_CANDIDATE_MAX_BYTES, CONNECTION_RECEIVE_WINDOW_BYTES,
    EFFECT_POLL_IDLE_DELAY, FILE_BYTES, HTTP2_PRIORITY_ENABLED, IMAGE_ARCHIVE_MAX_BYTES,
    INFERENCE_IN_FLIGHT_BYTES, MAX_INFERENCE_WRITE_BYTES, NANOHOST_CONTROL_IN_FLIGHT_BYTES,
    NANOHOST_TRANSPORT_REVISION, NANOHOST_TRANSPORT_REVISION_HEADER, NESTED_MAX_CONCURRENT_STREAMS,
    OUTER_MAX_CONCURRENT_STREAMS, PERSISTENT_VOLUME_ROOT, PER_STREAM_RECEIVE_WINDOW_BYTES,
    SANDBOX_INTEGRATION_TARGET, WORKER_CONTROL_IN_FLIGHT_BYTES, WORKSPACE_SCAN_ROOT,
    collect_result_is_admissible, hex_id, is_physical_epoch, parse_bindings, route_family,
    route_stream_limit, validate_digest, validate_opaque_ref,
};
