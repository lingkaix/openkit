//! Rank 3 (`durable_store`): cross-Epoch persistent image and volume stores, OCI archive
//! verification, and staged collect command/delivery types.
//!
//! Depends ONLY on `crate::contract` (Rank 0) and `crate::exec_core` (Rank 1).

mod collect_staging;
mod image_backend;
mod image_store;
mod oci_archive;
mod persistent_volume;

#[allow(unused_imports)]
pub(crate) use collect_staging::{
    required_pair, store_directory,
    CandidateBody, CollectCommand, StagedCandidate, WorkspaceCandidate, WorkspaceCollectDelivery,
    delivery_headers, is_base64url, is_identifier, is_lowercase_hex, is_request_id,
    validate_collect_command, validate_collect_value,
};

#[allow(unused_imports)]
pub(crate) use image_backend::{
    ImageBackendImportError, ImageBackendImportOutcome, ImageBackendOps,
};

#[allow(unused_imports)]
pub(crate) use image_store::{
    IMAGE_STORE_ROOT, ImageStore, LocalArchiveError, StoreEntryStatus, StoreError, StoreLineage,
    open_archive_nofollow,
};

#[cfg(test)]
#[allow(unused_imports)]
pub(crate) use oci_archive::test_oci_archive;
#[allow(unused_imports)]
pub(crate) use oci_archive::{
    ResolvedImport, SelectedPlatformManifest, import_projection_size, resolve_import_archive, select_host_platform_manifest, write_import_projection,
    ARCHIVE_CHUNK_BYTES, AcquisitionError, DeadlineReader, ExecDeadlineReader, ImageIoFailure,
    ImageIoStage, OCI_DOCUMENT_MAX_BYTES, RETAINED_PARENT_ALIAS_REPOSITORY, TarHeader,
    VerifiedArchive, VerifiedArchiveMember, copy_reader, digest_hex, ensure_before,
    host_oci_platform, indexed_document_media_type, manifest_matches_descriptor, next_tar_header,
    parse_image_manifest, read_archive_exact, read_bounded_tar_member,
    read_member_stream, remaining_before, retained_parent_alias, seek_tar_padding, tar_octal,
    tar_text, validate_digest, validated_descriptor_sizes, verify_descriptor_members,
    verify_oci_archive, verify_oci_archive_before, verify_oci_archive_with_deadline,
    verify_raw_import_names, verify_raw_import_names_before,
};

#[allow(unused_imports)]
pub(crate) use persistent_volume::{
    CollectionWorktree, IMAGE_SEED_COPY_FAILED, IMAGE_SEED_EXTRACTION_FAILED, IMAGE_SEED_REJECTED,
    ImageStorageLayout, PersistentVolumeStore, StorageWorkerDeps, run_storage_attempt,
    run_storage_inspect_attempt, run_storage_purge_attempt,
};
#[cfg(test)]
#[allow(unused_imports)]
pub(crate) use persistent_volume::tests as persistent_volume_tests;

#[cfg(test)]
pub(crate) use oci_archive::oci_manifest_digest;

#[cfg(test)]
pub(crate) use oci_archive::{append_test_tar_directory, append_test_tar_entry, append_test_tar_member};
#[cfg(test)]
pub(crate) use persistent_volume::tests;
