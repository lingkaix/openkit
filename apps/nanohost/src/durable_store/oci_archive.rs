//! Pure local OCI archive verification, digest checks, and error types (Rank 3 `durable_store`).
//!
//! Zero network, zero Docker, zero `image_store` imports (strictly below `image_store`).

// Owner of bounded OCI archive deadline reads.
#![allow(clippy::disallowed_methods)]

use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path};
use std::time::{Duration, Instant};

use oci_client::Reference;
use oci_client::manifest::{
    IMAGE_MANIFEST_LIST_MEDIA_TYPE, IMAGE_MANIFEST_MEDIA_TYPE, OCI_IMAGE_INDEX_MEDIA_TYPE,
    OCI_IMAGE_MEDIA_TYPE, OciImageManifest, OciManifest,
};
use sha2::{Digest, Sha256};

use crate::exec_core::ExecDeadline;

pub(super) const BUILD_MAX_LAYERS: u32 = 128;
pub const OCI_DOCUMENT_MAX_BYTES: usize = 512 * 1024;
pub const ARCHIVE_CHUNK_BYTES: usize = 64 * 1024;
pub const RETAINED_PARENT_ALIAS_REPOSITORY: &str = "openkit.invalid/retained-parent";

/// Domain namespace for pure local OCI archive verification and tar/manifest helpers.
pub struct OciArchive;

impl OciArchive {
    pub const CHUNK_BYTES: usize = ARCHIVE_CHUNK_BYTES;
    pub const DOCUMENT_MAX_BYTES: usize = OCI_DOCUMENT_MAX_BYTES;
    pub const RETAINED_PARENT_ALIAS_REPOSITORY: &str = RETAINED_PARENT_ALIAS_REPOSITORY;

    pub fn copy_reader<R: Read, W: Write>(
        source: &mut R,
        destination: &mut W,
        size: u64,
    ) -> Result<u64, AcquisitionError> {
        copy_reader(source, destination, size)
    }

    pub fn digest_hex(digest: &str) -> Result<&str, AcquisitionError> {
        digest_hex(digest)
    }

    pub fn ensure_before(deadline: Instant) -> Result<(), AcquisitionError> {
        ensure_before(deadline)
    }

    pub fn host_oci_platform() -> Result<(&'static str, &'static str), AcquisitionError> {
        host_oci_platform()
    }

    pub fn manifest_matches_descriptor(
        manifest_bytes: &[u8],
        media_type: &str,
        declared_size: u64,
    ) -> Result<OciImageManifest, AcquisitionError> {
        manifest_matches_descriptor(manifest_bytes, media_type, declared_size)
    }

    pub fn next_tar_header<R: Read>(
        archive: &mut R,
    ) -> Result<Option<TarHeader>, AcquisitionError> {
        next_tar_header(archive)
    }

    pub fn parse_image_manifest(raw_manifest: &[u8]) -> Result<OciImageManifest, AcquisitionError> {
        parse_image_manifest(raw_manifest)
    }

    pub fn read_member_stream<R: Read>(
        reader: &mut R,
        size: u64,
        consume: impl FnMut(&[u8]) -> Result<(), AcquisitionError>,
    ) -> Result<(), AcquisitionError> {
        read_member_stream(reader, size, consume)
    }

    pub fn retained_parent_alias(digest: &str) -> Result<String, AcquisitionError> {
        retained_parent_alias(digest)
    }

    pub fn seek_tar_padding<R: Read>(reader: &mut R, size: u64) -> Result<(), AcquisitionError> {
        seek_tar_padding(reader, size)
    }

    pub fn select_host_platform_manifest(
        index_bytes: &[u8],
        os: &str,
        architecture: &str,
    ) -> Result<SelectedPlatformManifest, AcquisitionError> {
        select_host_platform_manifest(index_bytes, os, architecture)
    }

    pub fn validate_digest(value: &str) -> Result<(), AcquisitionError> {
        validate_digest(value)
    }

    pub fn validated_descriptor_sizes(
        manifest: &OciImageManifest,
        manifest_size: u64,
    ) -> Result<BTreeMap<String, u64>, AcquisitionError> {
        validated_descriptor_sizes(manifest, manifest_size)
    }

    pub fn verify_oci_archive<R: Read + Seek>(
        archive: &mut R,
        expected_digest: Option<&str>,
    ) -> Result<VerifiedArchive, AcquisitionError> {
        verify_oci_archive(archive, expected_digest)
    }

    pub fn verify_oci_archive_before<R: Read + Seek>(
        archive: &mut R,
        expected_digest: Option<&str>,
        deadline: Instant,
    ) -> Result<VerifiedArchive, AcquisitionError> {
        verify_oci_archive_before(archive, expected_digest, deadline)
    }

    pub fn verify_oci_archive_with_deadline<R: Read + Seek>(
        archive: &mut R,
        expected_digest: Option<&str>,
        deadline: &ExecDeadline,
    ) -> Result<VerifiedArchive, AcquisitionError> {
        verify_oci_archive_with_deadline(archive, expected_digest, deadline)
    }

    pub fn verify_raw_import_names_before<R: Read + Seek>(
        archive: &mut R,
        deadline: Instant,
    ) -> Result<(), AcquisitionError> {
        verify_raw_import_names_before(archive, deadline)
    }
}

/// Host-local stages in which an image filesystem error can occur.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageIoStage {
    Staging,
    BlobOpen,
    BlobWrite,
    BlobRename,
    Archive,
    Cleanup,
    StoreRead,
    StoreAdmit,
    Other,
}

impl ImageIoStage {
    fn journal_label(self) -> &'static str {
        match self {
            Self::Staging => "staging",
            Self::BlobOpen => "blob_open",
            Self::BlobWrite => "blob_write",
            Self::BlobRename => "blob_rename",
            Self::Archive => "archive",
            Self::Cleanup => "cleanup",
            Self::StoreRead => "store_read",
            Self::StoreAdmit => "store_admit",
            Self::Other => "other",
        }
    }
}

/// Filesystem error facts retained without an error message, path, or source.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ImageIoFailure {
    stage: ImageIoStage,
    kind: io::ErrorKind,
}

impl ImageIoFailure {
    pub fn new(stage: ImageIoStage, kind: io::ErrorKind) -> Self {
        Self { stage, kind }
    }

    pub fn at_stage(self, stage: ImageIoStage) -> Self {
        Self { stage, ..self }
    }

    pub(crate) fn timed_out(self) -> bool {
        self.kind == io::ErrorKind::TimedOut
    }

    fn journal_kind(self) -> &'static str {
        match self.kind {
            io::ErrorKind::StorageFull => "storage_full",
            io::ErrorKind::QuotaExceeded => "quota_exceeded",
            io::ErrorKind::CrossesDevices => "crosses_devices",
            io::ErrorKind::FileTooLarge => "file_too_large",
            io::ErrorKind::PermissionDenied => "permission_denied",
            io::ErrorKind::ReadOnlyFilesystem => "read_only_filesystem",
            io::ErrorKind::NotFound => "not_found",
            io::ErrorKind::AlreadyExists => "already_exists",
            io::ErrorKind::Interrupted => "interrupted",
            io::ErrorKind::WouldBlock => "would_block",
            io::ErrorKind::TimedOut => "timed_out",
            io::ErrorKind::UnexpectedEof => "unexpected_eof",
            io::ErrorKind::WriteZero => "write_zero",
            _ => "other",
        }
    }
}

/// Fail-closed acquisition and build error classes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcquisitionError {
    /// The caller is outside the two accepted acquisition classes.
    UnauthorizedTrigger,
    /// A registry reference is mutable, malformed, private, or undeclared.
    InvalidRegistryReference,
    /// Returned content does not match the exact requested digest.
    DigestMismatch,
    /// A build definition or owned path is malformed or exceeds its bounds.
    InvalidBuildDefinition,
    /// The private builder cannot prove strict proxy-policy and OCI capability.
    UnsupportedBuildCapability,
    /// A direct backend command failed or exceeded its bound.
    Backend,
    /// An OCI result is malformed, oversized, over-layered, or unverifiable.
    InvalidOciResult,
    /// A tar archive contains a PAX, GNU, or other unsupported extended header.
    UnsupportedArchiveHeader,
    /// A private filesystem operation failed.
    Io(ImageIoFailure),
    /// The manifest content type is outside the closed image and index set.
    UnsupportedManifest,
    /// An image index has no descriptor for the requested host platform.
    NoHostPlatform,
    /// An image index has more than one descriptor for the requested host platform.
    AmbiguousHostPlatform,
}

impl AcquisitionError {
    /// Returns the closed journal and CLI reason for this failure.
    ///
    /// The text is static. It contains no reference, header, path, body, or credential.
    pub fn static_reason(self) -> &'static str {
        match self {
            Self::UnauthorizedTrigger
            | Self::InvalidRegistryReference
            | Self::InvalidBuildDefinition => "image.acquire rejected",
            Self::UnsupportedBuildCapability | Self::Backend | Self::Io(_) => {
                "image.acquire failed"
            }
            Self::DigestMismatch => "image.acquire digest mismatch",
            Self::InvalidOciResult => "image.acquire invalid OCI result",
            Self::UnsupportedArchiveHeader => "unsupported archive header",
            Self::UnsupportedManifest => "unsupported manifest media type",
            Self::NoHostPlatform => "image index has no host platform",
            Self::AmbiguousHostPlatform => "image index host platform is ambiguous",
        }
    }

    pub fn io_at(stage: ImageIoStage, error: io::Error) -> Self {
        Self::Io(ImageIoFailure::new(stage, error.kind()))
    }

    pub fn at_io_stage(self, stage: ImageIoStage) -> Self {
        match self {
            Self::Io(error) => Self::Io(error.at_stage(stage)),
            other => other,
        }
    }

    /// Reports safe host-local evidence and preserves the existing effect failure reason.
    ///
    /// Diagnostic output cannot change the result if the journal writer fails.
    pub fn report_effect_failure(self, journal: &mut impl Write) -> &'static str {
        if let Self::Io(error) = self {
            let _ = writeln!(
                journal,
                "nanohost_image_acquisition_failed cause=filesystem_io stage={} kind={}",
                error.stage.journal_label(),
                error.journal_kind()
            );
        }
        self.static_reason()
    }
}

impl From<io::Error> for AcquisitionError {
    fn from(error: io::Error) -> Self {
        Self::io_at(ImageIoStage::Other, error)
    }
}

/// Parses and restricts raw registry bytes to one concrete image manifest.
pub fn parse_image_manifest(raw_manifest: &[u8]) -> Result<OciImageManifest, AcquisitionError> {
    if raw_manifest.is_empty() || raw_manifest.len() > OCI_DOCUMENT_MAX_BYTES {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let manifest: OciManifest =
        serde_json::from_slice(raw_manifest).map_err(|_| AcquisitionError::InvalidOciResult)?;
    let OciManifest::Image(manifest) = manifest else {
        return Err(AcquisitionError::InvalidOciResult);
    };
    if manifest.schema_version != 2
        || !matches!(
            manifest.media_type.as_deref(),
            Some(OCI_IMAGE_MEDIA_TYPE | IMAGE_MANIFEST_MEDIA_TYPE)
        )
        || manifest.artifact_type.is_some()
        || manifest.subject.is_some()
    {
        return Err(AcquisitionError::InvalidOciResult);
    }
    Ok(manifest)
}

/// Requires the fetched manifest bytes to match one descriptor's media type and length.
pub fn manifest_matches_descriptor(
    manifest_bytes: &[u8],
    media_type: &str,
    declared_size: u64,
) -> Result<OciImageManifest, AcquisitionError> {
    let manifest = parse_image_manifest(manifest_bytes)?;
    if manifest_bytes.len() as u64 != declared_size
        || manifest.media_type.as_deref() != Some(media_type)
    {
        return Err(AcquisitionError::InvalidOciResult);
    }
    Ok(manifest)
}

/// Returns the index or manifest-list media type declared by one document.
pub fn indexed_document_media_type(bytes: &[u8]) -> Result<String, AcquisitionError> {
    let document: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|_| AcquisitionError::InvalidOciResult)?;
    match document
        .get("mediaType")
        .and_then(serde_json::Value::as_str)
    {
        Some(media_type)
            if matches!(
                media_type,
                OCI_IMAGE_INDEX_MEDIA_TYPE | IMAGE_MANIFEST_LIST_MEDIA_TYPE
            ) =>
        {
            Ok(media_type.to_string())
        }
        _ => Err(AcquisitionError::InvalidOciResult),
    }
}

/// Closed kind of one fetched registry document.
///
/// # Errors
///
/// Returns [`AcquisitionError::NoHostPlatform`] for any other operating system or architecture.
pub fn host_oci_platform() -> Result<(&'static str, &'static str), AcquisitionError> {
    let architecture = match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        _ => return Err(AcquisitionError::NoHostPlatform),
    };
    if std::env::consts::OS != "linux" {
        return Err(AcquisitionError::NoHostPlatform);
    }
    Ok(("linux", architecture))
}

/// Validates every unique config and layer descriptor and the whole graph bound.
pub fn validated_descriptor_sizes(
    manifest: &OciImageManifest,
    manifest_size: u64,
) -> Result<BTreeMap<String, u64>, AcquisitionError> {
    if manifest.layers.len() > BUILD_MAX_LAYERS as usize
        || manifest.config.size < 0
        || manifest.config.size as usize > OCI_DOCUMENT_MAX_BYTES
    {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let mut total = manifest_size;
    let mut descriptors = BTreeMap::new();
    for descriptor in std::iter::once(&manifest.config).chain(manifest.layers.iter()) {
        if descriptor.urls.is_some() || descriptor.size < 0 {
            return Err(AcquisitionError::InvalidOciResult);
        }
        validate_digest(&descriptor.digest).map_err(|_| AcquisitionError::InvalidOciResult)?;
        let size = descriptor.size as u64;
        if let Some(existing) = descriptors.insert(descriptor.digest.clone(), size) {
            if existing != size {
                return Err(AcquisitionError::InvalidOciResult);
            }
            continue;
        }
        total = total
            .checked_add(size)
            .ok_or(AcquisitionError::InvalidOciResult)?;
        if total > crate::contract::Contract::IMAGE_ARCHIVE_MAX_BYTES {
            return Err(AcquisitionError::InvalidOciResult);
        }
    }
    Ok(descriptors)
}

/// Returns the canonical hex path component for one SHA-256 digest.
pub fn digest_hex(digest: &str) -> Result<&str, AcquisitionError> {
    validate_digest(digest).map_err(|_| AcquisitionError::InvalidOciResult)?;
    digest
        .strip_prefix("sha256:")
        .ok_or(AcquisitionError::InvalidOciResult)
}

/// # Errors
///
/// Rejects a non-canonical digest before forming a Docker reference.
pub fn retained_parent_alias(digest: &str) -> Result<String, AcquisitionError> {
    Ok(format!(
        "{RETAINED_PARENT_ALIAS_REPOSITORY}:{}",
        digest_hex(digest)?
    ))
}

/// One exact immutable parent reference, preserving both source spelling and identity.
/// Validates a canonical lowercase SHA-256 digest.
pub fn validate_digest(value: &str) -> Result<(), AcquisitionError> {
    let Some(hex) = value.strip_prefix("sha256:") else {
        return Err(AcquisitionError::InvalidBuildDefinition);
    };
    if hex.len() == 64
        && hex
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        Ok(())
    } else {
        Err(AcquisitionError::InvalidBuildDefinition)
    }
}

/// Returns the positive duration remaining in one whole-build deadline.
pub fn remaining_before(deadline: Instant) -> Result<Duration, AcquisitionError> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|remaining| !remaining.is_zero())
        .ok_or(AcquisitionError::Backend)
}

/// Fails when local preparation consumed the complete build deadline.
pub fn ensure_before(deadline: Instant) -> Result<(), AcquisitionError> {
    remaining_before(deadline).map(|_| ())
}

/// Read-and-seek view that enforces an `ExecDeadline` (cancel + Epoch + virtual clock) around every bounded operation.
pub struct ExecDeadlineReader<'a, R> {
    inner: &'a mut R,
    deadline: &'a ExecDeadline,
}

impl<'a, R> ExecDeadlineReader<'a, R> {
    pub fn new(inner: &'a mut R, deadline: &'a ExecDeadline) -> Self {
        Self { inner, deadline }
    }

    fn check(&self) -> io::Result<()> {
        self.deadline.check().map_err(|_| {
            io::Error::new(
                io::ErrorKind::TimedOut,
                "archive operation exceeded its deadline or was cancelled",
            )
        })
    }
}

impl<R: Read> Read for ExecDeadlineReader<'_, R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.check()?;
        let bounded = buffer.len().min(ARCHIVE_CHUNK_BYTES);
        let read = self.inner.read(&mut buffer[..bounded])?;
        self.check()?;
        Ok(read)
    }
}

impl<R: Seek> Seek for ExecDeadlineReader<'_, R> {
    fn seek(&mut self, position: SeekFrom) -> io::Result<u64> {
        self.check()?;
        let offset = self.inner.seek(position)?;
        self.check()?;
        Ok(offset)
    }
}

/// Read-and-seek view that checks one absolute deadline around every bounded operation.
pub struct DeadlineReader<'a, R> {
    inner: &'a mut R,
    deadline: Instant,
}

impl<'a, R> DeadlineReader<'a, R> {
    pub fn new(inner: &'a mut R, deadline: Instant) -> Self {
        Self { inner, deadline }
    }

    fn check(&self) -> io::Result<()> {
        if Instant::now() < self.deadline {
            Ok(())
        } else {
            Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "archive operation exceeded its deadline",
            ))
        }
    }
}

impl<R: Read> Read for DeadlineReader<'_, R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.check()?;
        let bounded = buffer.len().min(ARCHIVE_CHUNK_BYTES);
        let read = self.inner.read(&mut buffer[..bounded])?;
        self.check()?;
        Ok(read)
    }
}

impl<R: Seek> Seek for DeadlineReader<'_, R> {
    fn seek(&mut self, position: SeekFrom) -> io::Result<u64> {
        self.check()?;
        let offset = self.inner.seek(position)?;
        self.check()?;
        Ok(offset)
    }
}

/// # Errors
///
/// Rejects malformed archives, missing index/blob members, and blob mismatch.
pub fn verify_oci_archive<R: Read + Seek>(
    archive: &mut R,
    expected_digest: Option<&str>,
) -> Result<VerifiedArchive, AcquisitionError> {
    let archive_size = archive.seek(SeekFrom::End(0))?;
    if archive_size == 0 || archive_size > crate::contract::Contract::IMAGE_ARCHIVE_MAX_BYTES {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let layout_bytes = read_bounded_tar_member(archive, "oci-layout", OCI_DOCUMENT_MAX_BYTES)?
        .ok_or(AcquisitionError::InvalidOciResult)?;
    let layout: serde_json::Value =
        serde_json::from_slice(&layout_bytes).map_err(|_| AcquisitionError::InvalidOciResult)?;
    let layout = layout
        .as_object()
        .ok_or(AcquisitionError::InvalidOciResult)?;
    if layout.len() != 1
        || layout
            .get("imageLayoutVersion")
            .and_then(serde_json::Value::as_str)
            != Some("1.0.0")
    {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let descriptor = read_layout_descriptor(archive)?;
    if !matches!(
        descriptor.media_type.as_str(),
        OCI_IMAGE_MEDIA_TYPE | IMAGE_MANIFEST_MEDIA_TYPE
    ) {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let media_type = descriptor.media_type;
    let digest = descriptor.digest;
    let declared_size = descriptor.size;
    if expected_digest.is_some_and(|expected| expected != digest) {
        return Err(AcquisitionError::DigestMismatch);
    }
    let manifest_name = format!("blobs/sha256/{}", digest_hex(&digest)?);
    let manifest_bytes = read_bounded_tar_member(archive, &manifest_name, OCI_DOCUMENT_MAX_BYTES)?
        .ok_or(AcquisitionError::InvalidOciResult)?;
    if format!("sha256:{:x}", Sha256::digest(&manifest_bytes)) != digest {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let manifest = manifest_matches_descriptor(&manifest_bytes, &media_type, declared_size)?;
    let descriptors = validated_descriptor_sizes(&manifest, manifest_bytes.len() as u64)?;
    verify_descriptor_members(archive, &manifest.config.digest, &descriptors)?;
    let mut members = BTreeMap::from([(
        manifest_name,
        VerifiedArchiveMember::from_bytes(&manifest_bytes),
    )]);
    for (descriptor_digest, size) in descriptors {
        let name = format!("blobs/sha256/{}", digest_hex(&descriptor_digest)?);
        if members
            .insert(
                name,
                VerifiedArchiveMember {
                    size,
                    sha256: descriptor_digest,
                },
            )
            .is_some()
        {
            return Err(AcquisitionError::InvalidOciResult);
        }
    }
    archive.seek(SeekFrom::Start(0))?;
    Ok(VerifiedArchive {
        digest,
        layers: manifest.layers.len() as u32,
        manifest_media_type: media_type.to_string(),
        config_digest: manifest.config.digest,
        members,
    })
}

/// Verifies one OCI archive while enforcing an `ExecDeadline` (cancel + Epoch + virtual clock).
pub fn verify_oci_archive_with_deadline<R: Read + Seek>(
    archive: &mut R,
    expected_digest: Option<&str>,
    deadline: &ExecDeadline,
) -> Result<VerifiedArchive, AcquisitionError> {
    let mut bounded = ExecDeadlineReader::new(archive, deadline);
    verify_oci_archive(&mut bounded, expected_digest)
}

/// Verifies one OCI archive while enforcing an absolute caller deadline.
pub fn verify_oci_archive_before<R: Read + Seek>(
    archive: &mut R,
    expected_digest: Option<&str>,
    deadline: Instant,
) -> Result<VerifiedArchive, AcquisitionError> {
    let mut bounded = DeadlineReader::new(archive, deadline);
    verify_oci_archive(&mut bounded, expected_digest)
}

/// A start pin must also be importable. Keep a reserved name distinct from
/// damage so the store preserves the archive on a policy refusal.
pub(super) fn verify_start_archive_before<R: Read + Seek>(
    archive: &mut R,
    digest: &str,
    deadline: Instant,
) -> Result<(), AcquisitionError> {
    let mut bounded = DeadlineReader::new(archive, deadline);
    verify_oci_archive(&mut bounded, Some(digest))?;
    if import_uses_reserved_alias(&mut bounded)? {
        return Err(AcquisitionError::InvalidRegistryReference);
    }
    Ok(())
}

/// Rejects archive-carried names that could mutate the retained-parent alias namespace.
///
/// # Errors
///
/// Rejects malformed or ambiguous naming metadata and any normalized name in the
/// fixed private retained-parent repository. The reader is rewound on success.
pub fn verify_raw_import_names<R: Read + Seek>(archive: &mut R) -> Result<(), AcquisitionError> {
    if import_uses_reserved_alias(archive)? {
        return Err(AcquisitionError::InvalidOciResult);
    }
    Ok(())
}

fn import_uses_reserved_alias<R: Read + Seek>(archive: &mut R) -> Result<bool, AcquisitionError> {
    let index_bytes = read_bounded_tar_member(archive, "index.json", OCI_DOCUMENT_MAX_BYTES)?
        .ok_or(AcquisitionError::InvalidOciResult)?;
    let index: serde_json::Value =
        serde_json::from_slice(&index_bytes).map_err(|_| AcquisitionError::InvalidOciResult)?;
    let manifests = index
        .as_object()
        .and_then(|index| index.get("manifests"))
        .and_then(serde_json::Value::as_array)
        .ok_or(AcquisitionError::InvalidOciResult)?;
    let [descriptor] = manifests.as_slice() else {
        return Err(AcquisitionError::InvalidOciResult);
    };
    if let Some(annotations) = descriptor
        .as_object()
        .ok_or(AcquisitionError::InvalidOciResult)?
        .get("annotations")
    {
        let annotations = annotations
            .as_object()
            .ok_or(AcquisitionError::InvalidOciResult)?;
        for key in [
            "io.containerd.image.name",
            "org.opencontainers.image.ref.name",
        ] {
            if let Some(value) = annotations.get(key) {
                let value = value.as_str().ok_or(AcquisitionError::InvalidOciResult)?;
                if image_name_uses_reserved_alias(value)? {
                    return Ok(true);
                }
            }
        }
    }

    if let Some(compatibility_bytes) =
        read_bounded_tar_member(archive, "manifest.json", OCI_DOCUMENT_MAX_BYTES)?
    {
        let compatibility: serde_json::Value = serde_json::from_slice(&compatibility_bytes)
            .map_err(|_| AcquisitionError::InvalidOciResult)?;
        let entries = compatibility
            .as_array()
            .ok_or(AcquisitionError::InvalidOciResult)?;
        let [entry] = entries.as_slice() else {
            return Err(AcquisitionError::InvalidOciResult);
        };
        let entry = entry
            .as_object()
            .ok_or(AcquisitionError::InvalidOciResult)?;
        if let Some(repo_tags) = entry.get("RepoTags")
            && !repo_tags.is_null()
        {
            let repo_tags = repo_tags
                .as_array()
                .ok_or(AcquisitionError::InvalidOciResult)?;
            for repo_tag in repo_tags {
                let repo_tag = repo_tag
                    .as_str()
                    .ok_or(AcquisitionError::InvalidOciResult)?;
                if image_name_uses_reserved_alias(repo_tag)? {
                    return Ok(true);
                }
            }
        }
    }
    archive.seek(SeekFrom::Start(0))?;
    Ok(false)
}

/// Verifies raw import names while enforcing an absolute caller deadline.
pub fn verify_raw_import_names_before<R: Read + Seek>(
    archive: &mut R,
    deadline: Instant,
) -> Result<(), AcquisitionError> {
    let mut bounded = DeadlineReader::new(archive, deadline);
    verify_raw_import_names(&mut bounded)
}

/// Normalizes one Docker image name before comparing the reserved repository.
fn image_name_uses_reserved_alias(value: &str) -> Result<bool, AcquisitionError> {
    if value.is_empty() || value.contains(['\r', '\n', '\0']) {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let reference = Reference::try_from(value).map_err(|_| AcquisitionError::InvalidOciResult)?;
    Ok(reference.registry().eq_ignore_ascii_case("openkit.invalid")
        && reference.repository() == "retained-parent")
}

/// Bounded verification result needed by store and build admission.
pub struct VerifiedArchive {
    pub digest: String,
    pub layers: u32,
    pub manifest_media_type: String,
    pub config_digest: String,
    pub members: BTreeMap<String, VerifiedArchiveMember>,
}

/// Exact member identity for one verified OCI image graph projection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedArchiveMember {
    pub size: u64,
    pub sha256: String,
}

impl VerifiedArchiveMember {
    /// Captures the exact hash and bounded size of one verified metadata member.
    fn from_bytes(contents: &[u8]) -> Self {
        Self {
            size: contents.len() as u64,
            sha256: format!("sha256:{:x}", Sha256::digest(contents)),
        }
    }
}

/// Verifies all referenced blobs in one streaming archive pass.
pub fn verify_descriptor_members<R: Read + Seek>(
    archive: &mut R,
    config_digest: &str,
    descriptors: &BTreeMap<String, u64>,
) -> Result<(), AcquisitionError> {
    let mut remaining = descriptors.clone();
    let mut observed = BTreeSet::new();
    archive.seek(SeekFrom::Start(0))?;
    while let Some(header) = next_tar_header(archive)? {
        let wanted_digest = header
            .name
            .strip_prefix("blobs/sha256/")
            .map(|stem| format!("sha256:{stem}"));
        if let Some(digest) = wanted_digest
            .as_ref()
            .filter(|digest| descriptors.contains_key(*digest))
        {
            if !header.regular {
                return Err(AcquisitionError::InvalidOciResult);
            }
            if !observed.insert(digest.clone()) {
                return Err(AcquisitionError::InvalidOciResult);
            }
            let expected_size = *remaining
                .get(digest)
                .ok_or(AcquisitionError::InvalidOciResult)?;
            if header.size != expected_size {
                return Err(AcquisitionError::InvalidOciResult);
            }
            let capture_config = digest == config_digest;
            if capture_config && header.size > OCI_DOCUMENT_MAX_BYTES as u64 {
                return Err(AcquisitionError::InvalidOciResult);
            }
            let mut hasher = Sha256::new();
            let mut captured = if capture_config {
                Vec::with_capacity(header.size as usize)
            } else {
                Vec::new()
            };
            read_member_stream(archive, header.size, |chunk| {
                hasher.update(chunk);
                if capture_config {
                    captured.extend_from_slice(chunk);
                }
                Ok(())
            })?;
            if format!("sha256:{:x}", hasher.finalize()) != *digest {
                return Err(AcquisitionError::InvalidOciResult);
            }
            if capture_config {
                serde_json::from_slice::<serde_json::Value>(&captured)
                    .map_err(|_| AcquisitionError::InvalidOciResult)?;
            }
            remaining.remove(digest);
        } else {
            read_member_stream(archive, header.size, |_| Ok(()))?;
        }
        seek_tar_padding(archive, header.size)?;
    }
    if remaining.is_empty() {
        Ok(())
    } else {
        Err(AcquisitionError::InvalidOciResult)
    }
}

pub struct TarHeader {
    pub name: String,
    pub size: u64,
    pub regular: bool,
}

/// Reads one bounded regular member while seeking past all unrelated payloads.
pub fn read_bounded_tar_member<R: Read + Seek>(
    archive: &mut R,
    wanted: &str,
    limit: usize,
) -> Result<Option<Vec<u8>>, AcquisitionError> {
    archive.seek(SeekFrom::Start(0))?;
    let mut found = None;
    while let Some(header) = next_tar_header(archive)? {
        if header.name == wanted {
            if found.is_some() || !header.regular || header.size > limit as u64 {
                return Err(AcquisitionError::InvalidOciResult);
            }
            let capacity =
                usize::try_from(header.size).map_err(|_| AcquisitionError::InvalidOciResult)?;
            let mut contents = Vec::with_capacity(capacity);
            read_member_stream(archive, header.size, |chunk| {
                contents.extend_from_slice(chunk);
                Ok(())
            })?;
            found = Some(contents);
        } else {
            read_member_stream(archive, header.size, |_| Ok(()))?;
        }
        seek_tar_padding(archive, header.size)?;
    }
    Ok(found)
}

/// Parses one validated ustar header and leaves the reader at member data.
pub fn next_tar_header<R: Read>(archive: &mut R) -> Result<Option<TarHeader>, AcquisitionError> {
    let mut header = [0_u8; 512];
    let first = archive.read(&mut header[..1])?;
    if first == 0 {
        return Err(AcquisitionError::InvalidOciResult);
    }
    read_archive_exact(archive, &mut header[1..])?;
    if header.iter().all(|byte| *byte == 0) {
        let mut second = [0_u8; 512];
        read_archive_exact(archive, &mut second)?;
        if second.iter().any(|byte| *byte != 0) {
            return Err(AcquisitionError::InvalidOciResult);
        }
        let mut trailing = [0_u8; ARCHIVE_CHUNK_BYTES];
        loop {
            let read = archive.read(&mut trailing)?;
            if read == 0 {
                break;
            }
            if trailing[..read].iter().any(|byte| *byte != 0) {
                return Err(AcquisitionError::InvalidOciResult);
            }
        }
        return Ok(None);
    }
    let stored_checksum = tar_octal(&header[148..156])?;
    let mut checksum_header = header;
    checksum_header[148..156].fill(b' ');
    let actual_checksum: u64 = checksum_header.iter().map(|byte| u64::from(*byte)).sum();
    if stored_checksum != actual_checksum {
        return Err(AcquisitionError::InvalidOciResult);
    }
    if matches!(header[156], b'x' | b'g' | b'L' | b'K' | b'S' | b'V' | b'X') {
        return Err(AcquisitionError::UnsupportedArchiveHeader);
    }
    let name = tar_text(&header[0..100])?;
    let prefix = tar_text(&header[345..500])?;
    let name = if prefix.is_empty() {
        name
    } else {
        format!("{prefix}/{name}")
    };
    if name.is_empty()
        || Path::new(&name).is_absolute()
        || Path::new(&name)
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let size = tar_octal(&header[124..136])?;
    if size > crate::contract::Contract::IMAGE_ARCHIVE_MAX_BYTES {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let regular = matches!(header[156], 0 | b'0');
    if !regular && header[156] != b'5' {
        return Err(AcquisitionError::InvalidOciResult);
    }
    Ok(Some(TarHeader {
        name,
        size,
        regular,
    }))
}

pub fn tar_octal(bytes: &[u8]) -> Result<u64, AcquisitionError> {
    let value = tar_text(bytes)?;
    let value = value.trim();
    if value.is_empty() || !value.bytes().all(|byte| matches!(byte, b'0'..=b'7')) {
        return Err(AcquisitionError::InvalidOciResult);
    }
    u64::from_str_radix(value, 8).map_err(|_| AcquisitionError::InvalidOciResult)
}

pub fn read_member_stream<R: Read>(
    reader: &mut R,
    size: u64,
    mut consume: impl FnMut(&[u8]) -> Result<(), AcquisitionError>,
) -> Result<(), AcquisitionError> {
    let mut remaining = size;
    let mut buffer = [0_u8; ARCHIVE_CHUNK_BYTES];
    while remaining > 0 {
        let chunk = usize::try_from(remaining.min(ARCHIVE_CHUNK_BYTES as u64))
            .map_err(|_| AcquisitionError::InvalidOciResult)?;
        read_archive_exact(reader, &mut buffer[..chunk])?;
        consume(&buffer[..chunk])?;
        remaining -= chunk as u64;
    }
    Ok(())
}

pub fn read_archive_exact<R: Read>(
    reader: &mut R,
    buffer: &mut [u8],
) -> Result<(), AcquisitionError> {
    reader.read_exact(buffer).map_err(|error| {
        if error.kind() == io::ErrorKind::UnexpectedEof {
            AcquisitionError::InvalidOciResult
        } else {
            AcquisitionError::from(error)
        }
    })
}

pub fn seek_tar_padding<R: Read>(reader: &mut R, size: u64) -> Result<(), AcquisitionError> {
    let padding = (512 - size % 512) % 512;
    read_member_stream(reader, padding, |_| Ok(()))
}

pub fn copy_reader<R: Read, W: Write>(
    source: &mut R,
    destination: &mut W,
    size: u64,
) -> Result<u64, AcquisitionError> {
    let mut copied = 0_u64;
    let mut buffer = [0_u8; ARCHIVE_CHUNK_BYTES];
    while copied < size {
        let chunk = usize::try_from((size - copied).min(ARCHIVE_CHUNK_BYTES as u64))
            .map_err(|_| AcquisitionError::InvalidOciResult)?;
        let read = source.read(&mut buffer[..chunk])?;
        if read == 0 {
            return Err(AcquisitionError::InvalidOciResult);
        }
        destination.write_all(&buffer[..read])?;
        copied += read as u64;
    }
    let mut extra = [0_u8; 1];
    if source.read(&mut extra)? != 0 {
        return Err(AcquisitionError::InvalidOciResult);
    }
    Ok(copied)
}

/// Parses a NUL-terminated UTF-8 tar header field.
pub fn tar_text(bytes: &[u8]) -> Result<String, AcquisitionError> {
    let end = bytes
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(bytes.len());
    String::from_utf8(bytes[..end].to_vec()).map_err(|_| AcquisitionError::InvalidOciResult)
}

/// Import resolution for one local archive.
pub enum ResolvedImport {
    /// The archive's single descriptor is already the expected image manifest.
    Original,
    /// A projected single-manifest archive for the selected host platform.
    Projected {
        digest: String,
        manifest: Vec<u8>,
        descriptor_sizes: BTreeMap<String, u64>,
    },
}

/// One host-platform image manifest named by an index descriptor.
#[derive(Debug)]
pub struct SelectedPlatformManifest {
    pub digest: String,
    pub media_type: String,
    pub size: u64,
}

/// Returns the image-manifest descriptor for one host platform inside an index.
///
/// # Errors
///
/// Returns a named selection error when the platform is missing or repeated, and
/// [`AcquisitionError::InvalidOciResult`] when the index is malformed. A nested
/// index is not walked.
pub fn select_host_platform_manifest(
    index_bytes: &[u8],
    os: &str,
    architecture: &str,
) -> Result<SelectedPlatformManifest, AcquisitionError> {
    if index_bytes.is_empty() || index_bytes.len() > OCI_DOCUMENT_MAX_BYTES {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let index: serde_json::Value =
        serde_json::from_slice(index_bytes).map_err(|_| AcquisitionError::InvalidOciResult)?;
    let index = index
        .as_object()
        .ok_or(AcquisitionError::InvalidOciResult)?;
    if index
        .keys()
        .any(|key| !matches!(key.as_str(), "schemaVersion" | "mediaType" | "manifests"))
        || index
            .get("schemaVersion")
            .and_then(serde_json::Value::as_u64)
            != Some(2)
    {
        return Err(AcquisitionError::InvalidOciResult);
    }
    if let Some(media_type) = index.get("mediaType") {
        let media_type = media_type
            .as_str()
            .ok_or(AcquisitionError::InvalidOciResult)?;
        if !matches!(
            media_type,
            OCI_IMAGE_INDEX_MEDIA_TYPE | IMAGE_MANIFEST_LIST_MEDIA_TYPE
        ) {
            return Err(AcquisitionError::InvalidOciResult);
        }
    }
    let manifests = index
        .get("manifests")
        .and_then(serde_json::Value::as_array)
        .ok_or(AcquisitionError::InvalidOciResult)?;
    let mut selected = Vec::new();
    for descriptor in manifests {
        let descriptor = descriptor
            .as_object()
            .ok_or(AcquisitionError::InvalidOciResult)?;
        if descriptor.keys().any(|key| {
            !matches!(
                key.as_str(),
                "mediaType" | "digest" | "size" | "annotations" | "platform"
            )
        }) {
            return Err(AcquisitionError::InvalidOciResult);
        }
        let media_type = descriptor
            .get("mediaType")
            .and_then(serde_json::Value::as_str)
            .ok_or(AcquisitionError::InvalidOciResult)?;
        let digest = descriptor
            .get("digest")
            .and_then(serde_json::Value::as_str)
            .ok_or(AcquisitionError::InvalidOciResult)?;
        validate_digest(digest).map_err(|_| AcquisitionError::InvalidOciResult)?;
        let size = descriptor
            .get("size")
            .and_then(serde_json::Value::as_u64)
            .ok_or(AcquisitionError::InvalidOciResult)?;
        if size == 0 || size > OCI_DOCUMENT_MAX_BYTES as u64 {
            return Err(AcquisitionError::InvalidOciResult);
        }
        if let Some(annotations) = descriptor.get("annotations") {
            let annotations = annotations
                .as_object()
                .ok_or(AcquisitionError::InvalidOciResult)?;
            if annotations
                .iter()
                .any(|(key, value)| key.is_empty() || !value.is_string())
            {
                return Err(AcquisitionError::InvalidOciResult);
            }
        }
        let Some(platform) = descriptor.get("platform") else {
            continue;
        };
        let platform = platform
            .as_object()
            .ok_or(AcquisitionError::InvalidOciResult)?;
        if platform.keys().any(|key| {
            !matches!(
                key.as_str(),
                "architecture" | "os" | "os.version" | "os.features" | "variant"
            )
        }) {
            return Err(AcquisitionError::InvalidOciResult);
        }
        let platform_os = platform
            .get("os")
            .and_then(serde_json::Value::as_str)
            .ok_or(AcquisitionError::InvalidOciResult)?;
        let platform_architecture = platform
            .get("architecture")
            .and_then(serde_json::Value::as_str)
            .ok_or(AcquisitionError::InvalidOciResult)?;
        if platform_os.is_empty() || platform_architecture.is_empty() {
            return Err(AcquisitionError::InvalidOciResult);
        }
        if platform_os != os || platform_architecture != architecture {
            continue;
        }
        if !matches!(media_type, OCI_IMAGE_MEDIA_TYPE | IMAGE_MANIFEST_MEDIA_TYPE) {
            return Err(AcquisitionError::InvalidOciResult);
        }
        selected.push(SelectedPlatformManifest {
            digest: digest.to_string(),
            media_type: media_type.to_string(),
            size,
        });
    }
    match selected.len() {
        1 => Ok(selected.remove(0)),
        0 => Err(AcquisitionError::NoHostPlatform),
        _ => Err(AcquisitionError::AmbiguousHostPlatform),
    }
}

/// the existing digest or OCI errors for a malformed archive.
pub fn resolve_import_archive<R: Read + Seek>(
    archive: &mut R,
    expected_digest: &str,
) -> Result<ResolvedImport, AcquisitionError> {
    let layout_bytes = read_bounded_tar_member(archive, "oci-layout", OCI_DOCUMENT_MAX_BYTES)?
        .ok_or(AcquisitionError::InvalidOciResult)?;
    let layout: serde_json::Value =
        serde_json::from_slice(&layout_bytes).map_err(|_| AcquisitionError::InvalidOciResult)?;
    let layout = layout
        .as_object()
        .ok_or(AcquisitionError::InvalidOciResult)?;
    if layout.len() != 1
        || layout
            .get("imageLayoutVersion")
            .and_then(serde_json::Value::as_str)
            != Some("1.0.0")
    {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let descriptor = read_layout_descriptor(archive)?;
    if descriptor.digest != expected_digest {
        return Err(AcquisitionError::DigestMismatch);
    }
    if matches!(
        descriptor.media_type.as_str(),
        OCI_IMAGE_MEDIA_TYPE | IMAGE_MANIFEST_MEDIA_TYPE
    ) {
        archive.seek(SeekFrom::Start(0))?;
        return Ok(ResolvedImport::Original);
    }
    if !matches!(
        descriptor.media_type.as_str(),
        OCI_IMAGE_INDEX_MEDIA_TYPE | IMAGE_MANIFEST_LIST_MEDIA_TYPE
    ) {
        return Err(AcquisitionError::UnsupportedManifest);
    }
    let (os, architecture) = host_oci_platform()?;
    let index_name = format!("blobs/sha256/{}", digest_hex(&descriptor.digest)?);
    let index_bytes = read_bounded_tar_member(archive, &index_name, OCI_DOCUMENT_MAX_BYTES)?
        .ok_or(AcquisitionError::InvalidOciResult)?;
    if index_bytes.len() as u64 != descriptor.size
        || format!("sha256:{:x}", Sha256::digest(&index_bytes)) != descriptor.digest
    {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let selected = select_host_platform_manifest(&index_bytes, os, architecture)?;
    let document_media_type = indexed_document_media_type(&index_bytes)?;
    if document_media_type != descriptor.media_type {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let manifest_digest = selected.digest;
    let manifest_name = format!("blobs/sha256/{}", digest_hex(&manifest_digest)?);
    let manifest_bytes = read_bounded_tar_member(archive, &manifest_name, OCI_DOCUMENT_MAX_BYTES)?
        .ok_or(AcquisitionError::InvalidOciResult)?;
    if format!("sha256:{:x}", Sha256::digest(&manifest_bytes)) != manifest_digest {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let manifest =
        manifest_matches_descriptor(&manifest_bytes, &selected.media_type, selected.size)?;
    let descriptor_sizes = validated_descriptor_sizes(&manifest, manifest_bytes.len() as u64)?;
    if descriptor_sizes.contains_key(&manifest_digest) {
        return Err(AcquisitionError::InvalidOciResult);
    }
    verify_descriptor_members(archive, &manifest.config.digest, &descriptor_sizes)?;
    Ok(ResolvedImport::Projected {
        digest: manifest_digest,
        manifest: manifest_bytes,
        descriptor_sizes,
    })
}

/// Reads the single OCI layout descriptor.
fn read_layout_descriptor<R: Read + Seek>(
    archive: &mut R,
) -> Result<LayoutDescriptor, AcquisitionError> {
    let index_bytes = read_bounded_tar_member(archive, "index.json", OCI_DOCUMENT_MAX_BYTES)?
        .ok_or(AcquisitionError::InvalidOciResult)?;
    let index: serde_json::Value =
        serde_json::from_slice(&index_bytes).map_err(|_| AcquisitionError::InvalidOciResult)?;
    let index = index
        .as_object()
        .ok_or(AcquisitionError::InvalidOciResult)?;
    if index
        .keys()
        .any(|key| !matches!(key.as_str(), "schemaVersion" | "mediaType" | "manifests"))
        || index
            .get("schemaVersion")
            .and_then(serde_json::Value::as_u64)
            != Some(2)
        || index
            .get("mediaType")
            .is_some_and(|media_type| media_type.as_str() != Some(OCI_IMAGE_INDEX_MEDIA_TYPE))
    {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let manifests = index
        .get("manifests")
        .and_then(serde_json::Value::as_array)
        .ok_or(AcquisitionError::InvalidOciResult)?;
    let [descriptor] = manifests.as_slice() else {
        return Err(AcquisitionError::InvalidOciResult);
    };
    let descriptor = descriptor
        .as_object()
        .ok_or(AcquisitionError::InvalidOciResult)?;
    if descriptor.keys().any(|key| {
        !matches!(
            key.as_str(),
            "mediaType" | "digest" | "size" | "annotations" | "platform"
        )
    }) {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let media_type = descriptor
        .get("mediaType")
        .and_then(serde_json::Value::as_str)
        .ok_or(AcquisitionError::InvalidOciResult)?
        .to_string();
    let digest = descriptor
        .get("digest")
        .and_then(serde_json::Value::as_str)
        .ok_or(AcquisitionError::InvalidOciResult)?
        .to_string();
    let size = descriptor
        .get("size")
        .and_then(serde_json::Value::as_u64)
        .ok_or(AcquisitionError::InvalidOciResult)?;
    if let Some(annotations) = descriptor.get("annotations") {
        let annotations = annotations
            .as_object()
            .ok_or(AcquisitionError::InvalidOciResult)?;
        if annotations
            .iter()
            .any(|(key, value)| key.is_empty() || !value.is_string())
        {
            return Err(AcquisitionError::InvalidOciResult);
        }
    }
    if let Some(platform) = descriptor.get("platform") {
        let platform = platform
            .as_object()
            .ok_or(AcquisitionError::InvalidOciResult)?;
        if platform.keys().any(|key| {
            !matches!(
                key.as_str(),
                "architecture" | "os" | "os.version" | "os.features" | "variant"
            )
        }) || platform
            .get("architecture")
            .and_then(serde_json::Value::as_str)
            .is_none_or(|value| value.is_empty())
            || platform
                .get("os")
                .and_then(serde_json::Value::as_str)
                .is_none_or(|value| value.is_empty())
            || platform
                .get("os.version")
                .is_some_and(|value| value.as_str().is_none_or(|value| value.is_empty()))
            || platform
                .get("variant")
                .is_some_and(|value| value.as_str().is_none_or(|value| value.is_empty()))
            || platform.get("os.features").is_some_and(|value| {
                !value.as_array().is_some_and(|features| {
                    features
                        .iter()
                        .all(|feature| feature.as_str().is_some_and(|feature| !feature.is_empty()))
                })
            })
        {
            return Err(AcquisitionError::InvalidOciResult);
        }
    }
    validate_digest(&digest).map_err(|_| AcquisitionError::InvalidOciResult)?;
    Ok(LayoutDescriptor {
        media_type,
        digest,
        size,
    })
}

/// One descriptor from an OCI layout `index.json`.
struct LayoutDescriptor {
    media_type: String,
    digest: String,
    size: u64,
}

/// Builds the bounded metadata members for the selected manifest archive.
fn import_metadata(
    digest: &str,
    manifest: &[u8],
) -> Result<Vec<(String, Vec<u8>)>, AcquisitionError> {
    let parsed: OciImageManifest =
        serde_json::from_slice(manifest).map_err(|_| AcquisitionError::InvalidOciResult)?;
    let index = serde_json::to_vec(&serde_json::json!({
        "schemaVersion": 2,
        "manifests": [{
            "mediaType": parsed.media_type.ok_or(AcquisitionError::InvalidOciResult)?,
            "digest": digest,
            "size": manifest.len(),
        }],
    }))
    .map_err(|_| AcquisitionError::InvalidOciResult)?;
    Ok(vec![
        (
            "oci-layout".into(),
            b"{\"imageLayoutVersion\":\"1.0.0\"}\n".to_vec(),
        ),
        ("index.json".into(), index),
        (
            format!("blobs/sha256/{}", digest_hex(digest)?),
            manifest.to_vec(),
        ),
    ])
}

/// Computes the exact uncompressed projection size before any staging write.
pub fn import_projection_size(
    digest: &str,
    manifest: &[u8],
    descriptor_sizes: &BTreeMap<String, u64>,
) -> Result<u64, AcquisitionError> {
    let metadata = import_metadata(digest, manifest)?;
    metadata
        .iter()
        .map(|(_, bytes)| bytes.len() as u64)
        .chain(descriptor_sizes.values().copied())
        .try_fold(1024_u64, |total, size| {
            total
                .checked_add(512)
                .and_then(|total| total.checked_add(size))
                .and_then(|total| total.checked_add((512 - size % 512) % 512))
                .filter(|total| *total <= crate::contract::Contract::IMAGE_ARCHIVE_MAX_BYTES)
                .ok_or(AcquisitionError::InvalidOciResult)
        })
}

/// Streams one selected archive directly into the store's already attributed staging file.
///
/// Rechecks referenced bytes while copying so a changed source cannot be published.
pub fn write_import_projection<R: Read + Seek, W: Write>(
    source: &mut R,
    output: &mut W,
    digest: &str,
    manifest: &[u8],
    descriptor_sizes: &BTreeMap<String, u64>,
) -> Result<(), AcquisitionError> {
    for (name, bytes) in import_metadata(digest, manifest)? {
        output.write_all(&regular_tar_header(&name, bytes.len() as u64)?)?;
        for chunk in bytes.chunks(ARCHIVE_CHUNK_BYTES) {
            output.write_all(chunk)?;
        }
        output.write_all(&[0_u8; 512][..(512 - bytes.len() % 512) % 512])?;
    }
    source.seek(SeekFrom::Start(0))?;
    let mut remaining = descriptor_sizes.clone();
    while let Some(header) = next_tar_header(source)? {
        let wanted = header.name.strip_prefix("blobs/sha256/").and_then(|stem| {
            let digest = format!("sha256:{stem}");
            descriptor_sizes.contains_key(&digest).then_some(digest)
        });
        if let Some(digest) = wanted {
            if !header.regular || remaining.remove(&digest) != Some(header.size) {
                return Err(AcquisitionError::InvalidOciResult);
            }
            output.write_all(&regular_tar_header(&header.name, header.size)?)?;
            let mut hasher = Sha256::new();
            read_member_stream(source, header.size, |chunk| {
                hasher.update(chunk);
                output.write_all(chunk)?;
                Ok(())
            })?;
            if format!("sha256:{:x}", hasher.finalize()) != digest {
                return Err(AcquisitionError::InvalidOciResult);
            }
            output.write_all(&[0_u8; 512][..((512 - header.size % 512) % 512) as usize])?;
        } else {
            read_member_stream(source, header.size, |_| Ok(()))?;
        }
        seek_tar_padding(source, header.size)?;
    }
    if !remaining.is_empty() {
        return Err(AcquisitionError::InvalidOciResult);
    }
    output.write_all(&[0_u8; 1024])?;
    Ok(())
}

/// Encodes one deterministic regular-file ustar header.
pub(super) fn regular_tar_header(
    name: &str,
    contents_len: u64,
) -> Result<[u8; 512], AcquisitionError> {
    if !name.is_ascii() || name.len() > 100 {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let mut header = [0_u8; 512];
    header[..name.len()].copy_from_slice(name.as_bytes());
    write_tar_octal(&mut header[100..108], 0o600)?;
    write_tar_octal(&mut header[108..116], 0)?;
    write_tar_octal(&mut header[116..124], 0)?;
    write_tar_octal(&mut header[124..136], contents_len)?;
    write_tar_octal(&mut header[136..148], 0)?;
    header[148..156].fill(b' ');
    header[156] = b'0';
    header[257..263].copy_from_slice(b"ustar\0");
    header[263..265].copy_from_slice(b"00");
    let checksum = header.iter().map(|byte| u64::from(*byte)).sum::<u64>();
    let checksum = format!("{checksum:06o}\0 ");
    if checksum.len() != 8 {
        return Err(AcquisitionError::InvalidOciResult);
    }
    header[148..156].copy_from_slice(checksum.as_bytes());
    Ok(header)
}

pub(super) fn write_tar_octal(field: &mut [u8], value: u64) -> Result<(), AcquisitionError> {
    let encoded = format!("{value:0width$o}\0", width = field.len() - 1);
    if encoded.len() != field.len() {
        return Err(AcquisitionError::InvalidOciResult);
    }
    field.copy_from_slice(encoded.as_bytes());
    Ok(())
}
