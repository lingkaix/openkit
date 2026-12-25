//! Rank 3 (`durable_store`): cross-Epoch persistent image and volume stores, OCI archive
//! verification, and staged collect command/delivery types.
//!
//! Depends ONLY on `crate::contract` (Rank 0) and `crate::exec_core` (Rank 1).

mod collect_staging;
#[cfg(test)]
mod fixtures;
mod image_backend;
mod image_store;
mod oci_archive;
mod persistent_volume;

#[cfg(test)]
pub(crate) use collect_staging::{
    CandidateBody, WorkspaceCandidate, delivery_headers, required_pair, store_directory,
    validate_collect_command, validate_collect_value,
};
pub(crate) use collect_staging::{CollectCommand, WorkspaceCollectDelivery};

pub(crate) use image_backend::{
    ImageBackendImportError, ImageBackendImportOutcome, ImageBackendOps,
};

pub(crate) use image_store::{
    ImageStore, LocalArchiveError, StoreEntryStatus, StoreError, StoreLineage, WritebackPacer,
    evict_read_cache,
};

#[cfg(test)]
pub(crate) use oci_archive::{
    ARCHIVE_CHUNK_BYTES, OCI_DOCUMENT_MAX_BYTES, ResolvedImport, host_oci_platform,
    next_tar_header, parse_image_manifest, read_bounded_tar_member, read_member_stream,
    resolve_import_archive, retained_parent_alias, seek_tar_padding, select_host_platform_manifest,
    verify_oci_archive, verify_oci_archive_before, verify_raw_import_names,
    verify_raw_import_names_before,
};
pub(crate) use oci_archive::{AcquisitionError, DeadlineReader, ImageIoStage, OciArchive};

#[cfg(test)]
pub(crate) use persistent_volume::{CollectionWorktree, IMAGE_SEED_REJECTED, ImageStorageLayout};
pub(crate) use persistent_volume::{PersistentVolumeStore, StorageWorkerDeps};

#[cfg(test)]
pub(crate) use fixtures::{
    append_test_tar_directory, append_test_tar_entry, append_test_tar_member, oci_manifest_digest,
    test_oci_archive, tests,
};
