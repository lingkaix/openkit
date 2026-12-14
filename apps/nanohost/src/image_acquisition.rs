//! Closed NanoHost-local image acquisition and bounded build execution.

#![allow(dead_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::future::Future;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::{Context, Poll};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use oci_client::client::{ClientConfig, ClientProtocol};
use oci_client::errors::OciDistributionError;
use oci_client::manifest::{
    IMAGE_MANIFEST_LIST_MEDIA_TYPE, IMAGE_MANIFEST_MEDIA_TYPE, OCI_IMAGE_INDEX_MEDIA_TYPE,
    OCI_IMAGE_MEDIA_TYPE, OciImageManifest, OciManifest,
};
use oci_client::secrets::RegistryAuth;
use oci_client::{Client, Reference, RegistryOperation};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWrite;

use crate::attempt_runtime::{AttemptHandle, AttemptWorkResult};
use crate::exec_ctx::{
    EpochCancelToken, ExecAbortReason, ExecCtx, ExecDeadline, OwnerBudget, SystemClock,
};
use crate::guarded_mutation::{DispositionKind, GuardedMutation, IssueResult, ValidateDecision};
use crate::host_control::{AttemptGrant, AttemptLoans, AttemptResidue, AttemptReturns};
use crate::host_kernel::ExecutorOutcome;
use crate::image_store::{IMAGE_ARCHIVE_MAX_BYTES, ImageStore, StoreError, StoreLineage};
use crate::object_contract::{FailureResidue, HostImageObjectSpec, parse_image_spec};
use crate::persistent_volume::PersistentVolumeStore;
use crate::staging::StagedTempDir;

/// Hard build wall-clock ceiling.
pub const BUILD_MAX_TIME: Duration = Duration::from_secs(30 * 60);

/// Hard build OCI-output ceiling.
pub const BUILD_MAX_OUTPUT_BYTES: u64 = 20 * 1024 * 1024 * 1024;

/// Hard V1 ceiling for the independently carried inline Dockerfile bytes.
const DOCKERFILE_INPUT_MAX_BYTES: usize = 256 * 1024 * 1024;

/// Hard V1 ceiling for one produced OCI manifest's layer count.
pub const BUILD_MAX_LAYERS: u32 = 128;

/// Sole V1 build-context reference accepted by NanoHost.
pub const EMPTY_BUILD_CONTEXT_REF: &str = "build-context://empty/v1";

/// SHA-256 of the sole V1 context's zero-entry empty-byte sequence.
pub const EMPTY_BUILD_CONTEXT_DIGEST: &str =
    "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/// Hard wall-clock bound for one anonymous public-registry acquisition.
const REGISTRY_MAX_TIME: Duration = Duration::from_secs(15 * 60);

/// Hard in-memory raw-manifest bound before descriptor parsing.
const OCI_DOCUMENT_MAX_BYTES: usize = 512 * 1024;

/// Maximum transfer and hashing chunk retained in memory.
const ARCHIVE_CHUNK_BYTES: usize = 64 * 1024;

/// Fixed private Docker repository reserved for retained-parent resolver aliases.
const RETAINED_PARENT_ALIAS_REPOSITORY: &str = "openkit.invalid/retained-parent";

/// The only callers authorized to initiate acquisition.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AcquisitionTrigger {
    /// Explicit server-admin installation or maintenance action.
    DeploymentMaintenance,
    /// One already-authorized attempt carried by the control session.
    AuthorizedAttempt,
}

impl AcquisitionTrigger {
    /// Parses the closed acquisition trigger vocabulary.
    ///
    /// # Errors
    ///
    /// Returns an error for sandbox, worker, Gateway, backend, readiness, or
    /// any other caller class.
    pub fn parse(value: &str) -> Result<Self, AcquisitionError> {
        match value {
            "deployment-maintenance" => Ok(Self::DeploymentMaintenance),
            "authorized-attempt" => Ok(Self::AuthorizedAttempt),
            _ => Err(AcquisitionError::UnauthorizedTrigger),
        }
    }
}

/// Host-local stages in which an image filesystem error can occur.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImageIoStage {
    Staging,
    BlobOpen,
    BlobWrite,
    BlobSync,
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
            Self::BlobSync => "blob_sync",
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
    pub(crate) fn new(stage: ImageIoStage, kind: io::ErrorKind) -> Self {
        Self { stage, kind }
    }

    fn at_stage(self, stage: ImageIoStage) -> Self {
        Self { stage, ..self }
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
    pub(crate) fn static_reason(self) -> &'static str {
        match self {
            Self::UnauthorizedTrigger
            | Self::InvalidRegistryReference
            | Self::InvalidBuildDefinition => "image.acquire rejected",
            Self::UnsupportedBuildCapability | Self::Backend | Self::Io(_) => {
                "image.acquire failed"
            }
            Self::DigestMismatch => "image.acquire digest mismatch",
            Self::InvalidOciResult => "image.acquire invalid OCI result",
            Self::UnsupportedManifest => "unsupported manifest media type",
            Self::NoHostPlatform => "image index has no host platform",
            Self::AmbiguousHostPlatform => "image index host platform is ambiguous",
        }
    }

    fn io_at(stage: ImageIoStage, error: io::Error) -> Self {
        Self::Io(ImageIoFailure::new(stage, error.kind()))
    }

    fn at_io_stage(self, stage: ImageIoStage) -> Self {
        match self {
            Self::Io(error) => Self::Io(error.at_stage(stage)),
            other => other,
        }
    }

    /// Reports safe host-local evidence and preserves the existing effect failure reason.
    ///
    /// Diagnostic output cannot change the result if the journal writer fails.
    pub(crate) fn report_effect_failure(self, journal: &mut impl Write) -> &'static str {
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

/// Continues a registry fetch after a missing or evicted corrupt cache entry.
fn retained_store_read(error: StoreError) -> Result<(), AcquisitionError> {
    match error {
        StoreError::Missing | StoreError::Corrupt => Ok(()),
        StoreError::Io(error) => Err(AcquisitionError::Io(
            error.at_stage(ImageIoStage::StoreRead),
        )),
        _ => Err(AcquisitionError::InvalidOciResult),
    }
}

/// Preserves filesystem I/O from store admission instead of an OCI classification.
fn acquisition_error_for_store(error: StoreError) -> AcquisitionError {
    match error {
        StoreError::Io(error) => AcquisitionError::Io(error.at_stage(ImageIoStage::StoreAdmit)),
        _ => AcquisitionError::InvalidOciResult,
    }
}

/// One exact image-effect input admitted from the outer session.
#[derive(Debug, Clone, PartialEq, Eq)]
enum ImageEffectInput {
    /// Exact immutable public-registry reference.
    Reference(String),
    /// Immutable build-definition lineage carried without build bytes.
    Build {
        context_digest: String,
        dockerfile_digest: String,
        arguments_digest: String,
    },
}

/// Bounded image-effect request that carries reference or build lineage, never image bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageEffectRequest {
    request_id: String,
    input: ImageEffectInput,
}

impl ImageEffectRequest {
    /// Creates one exact-reference acquisition request.
    pub fn reference(request_id: &str, reference: &str) -> Self {
        Self {
            request_id: request_id.to_string(),
            input: ImageEffectInput::Reference(reference.to_string()),
        }
    }

    /// Creates one immutable build-lineage request.
    pub fn build(
        request_id: &str,
        context_digest: &str,
        dockerfile_digest: &str,
        arguments_digest: &str,
    ) -> Self {
        Self {
            request_id: request_id.to_string(),
            input: ImageEffectInput::Build {
                context_digest: context_digest.to_string(),
                dockerfile_digest: dockerfile_digest.to_string(),
                arguments_digest: arguments_digest.to_string(),
            },
        }
    }

    /// Validates exact reference identity or complete immutable build lineage.
    ///
    /// # Errors
    ///
    /// Rejects empty request identity, mutable references, and incomplete lineage.
    pub fn validate(&self) -> Result<(), AcquisitionError> {
        if self.request_id.is_empty() || self.request_id.contains(['\r', '\n', '\0']) {
            return Err(AcquisitionError::InvalidBuildDefinition);
        }
        match &self.input {
            ImageEffectInput::Reference(reference) => {
                if validate_digest(reference).is_ok() {
                    return Ok(());
                }
                let parsed = Reference::try_from(reference.as_str())
                    .map_err(|_| AcquisitionError::InvalidRegistryReference)?;
                let digest = parsed
                    .digest()
                    .ok_or(AcquisitionError::InvalidRegistryReference)?;
                if parsed.tag().is_some() {
                    return Err(AcquisitionError::InvalidRegistryReference);
                }
                validate_digest(digest).map_err(|_| AcquisitionError::InvalidRegistryReference)
            }
            ImageEffectInput::Build {
                context_digest,
                dockerfile_digest,
                arguments_digest,
            } => {
                if valid_effect_lineage(context_digest)
                    && valid_effect_lineage(dockerfile_digest)
                    && valid_effect_lineage(arguments_digest)
                {
                    Ok(())
                } else {
                    Err(AcquisitionError::InvalidBuildDefinition)
                }
            }
        }
    }

    /// Returns the exact request identity carried by this image effect.
    pub fn request_id(&self) -> &str {
        &self.request_id
    }
}

/// Result evidence for one image effect, containing only identity and resulting digest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageEffectEvidence {
    request_id: String,
    resulting_digest: String,
}

impl ImageEffectEvidence {
    /// Creates non-authoritative digest evidence for one exact request.
    pub fn new(request_id: &str, resulting_digest: &str) -> Self {
        Self {
            request_id: request_id.to_string(),
            resulting_digest: resulting_digest.to_string(),
        }
    }

    /// Validates request identity and digest-shaped result evidence.
    ///
    /// # Errors
    ///
    /// Rejects empty request identity and mutable or non-digest result labels.
    pub fn validate(&self) -> Result<(), AcquisitionError> {
        if self.request_id.is_empty() || !valid_effect_lineage(&self.resulting_digest) {
            return Err(AcquisitionError::InvalidOciResult);
        }
        Ok(())
    }

    /// Returns the exact request identity for result correlation.
    pub fn request_id(&self) -> &str {
        &self.request_id
    }

    /// Returns the resulting content digest without image bytes.
    pub fn resulting_digest(&self) -> &str {
        &self.resulting_digest
    }

    /// Verifies exact request/result correlation.
    ///
    /// # Errors
    ///
    /// Rejects evidence produced for another request identity.
    pub fn validate_result_identity(&self, request_id: &str) -> Result<(), AcquisitionError> {
        if self.request_id != request_id {
            return Err(AcquisitionError::InvalidOciResult);
        }
        self.validate()
    }
}

/// Returns whether bounded image-effect lineage carries a non-empty digest label.
fn valid_effect_lineage(value: &str) -> bool {
    value
        .strip_prefix("sha256:")
        .is_some_and(|digest| !digest.is_empty() && !digest.contains(['\r', '\n', '\0']))
}

/// Validated exact public-registry acquisition request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegistryAcquisition {
    reference: Reference,
    digest: String,
}

impl RegistryAcquisition {
    /// Validates one exact Docker Hub or GHCR digest reference.
    ///
    /// # Errors
    ///
    /// Rejects mutable, private, malformed, or undeclared references.
    pub fn validate(
        _trigger: AcquisitionTrigger,
        reference: &str,
        declared_registries: &BTreeSet<String>,
    ) -> Result<Self, AcquisitionError> {
        let parsed = Reference::try_from(reference)
            .map_err(|_| AcquisitionError::InvalidRegistryReference)?;
        let digest = parsed
            .digest()
            .ok_or(AcquisitionError::InvalidRegistryReference)?
            .to_string();
        validate_digest(&digest)?;
        let host = parsed.registry();
        if reference.contains(['\r', '\n', '\0', '?', '#'])
            || parsed.tag().is_some()
            || !matches!(host, "docker.io" | "ghcr.io")
            || !declared_registries.contains(host)
            || declared_registries
                .iter()
                .any(|registry| !matches!(registry.as_str(), "docker.io" | "ghcr.io"))
        {
            return Err(AcquisitionError::InvalidRegistryReference);
        }
        Ok(Self {
            reference: parsed,
            digest,
        })
    }

    /// Re-verifies returned registry bytes against the exact requested digest.
    ///
    /// # Errors
    ///
    /// Returns [`AcquisitionError::DigestMismatch`] on any mismatch.
    pub fn verify_content(&self, content: &[u8]) -> Result<String, AcquisitionError> {
        let actual = format!("sha256:{:x}", Sha256::digest(content));
        if actual == self.digest {
            Ok(actual)
        } else {
            Err(AcquisitionError::DigestMismatch)
        }
    }

    /// Retrieves one anonymous exact-digest image graph and admits its verified OCI archive
    /// bounded exclusively by `ExecCtx` (D5).
    pub(crate) async fn acquire_with_ctx(
        &self,
        ctx: &ExecCtx,
        staging_root: &Path,
        store: &ImageStore,
        acquired_at: u64,
    ) -> Result<String, AcquisitionError> {
        self.acquire_with_deadline(ctx.as_deadline(), staging_root, store, acquired_at)
            .await
    }

    /// Retrieves one anonymous exact-digest image graph and admits its verified OCI archive.
    ///
    /// # Errors
    ///
    /// Fails closed on client construction, authentication, retrieval, descriptor,
    /// bound, staging, archive, cleanup, or store-admission failure.
    // L4-DELETE: replace callers with `acquire_with_ctx`.
    pub async fn acquire(
        &self,
        staging_root: &Path,
        store: &ImageStore,
        acquired_at: u64,
    ) -> Result<String, AcquisitionError> {
        let deadline = ExecDeadline::from_budget(
            OwnerBudget::new(REGISTRY_MAX_TIME.as_millis() as u64, None, None),
            Arc::new(SystemClock::new()),
            EpochCancelToken::new(),
        );
        self.acquire_with_deadline(&deadline, staging_root, store, acquired_at)
            .await
    }

    async fn acquire_with_deadline(
        &self,
        deadline: &ExecDeadline,
        staging_root: &Path,
        store: &ImageStore,
        acquired_at: u64,
    ) -> Result<String, AcquisitionError> {
        deadline.check().map_err(|_| AcquisitionError::Backend)?;
        match store.read_verified(&self.digest) {
            Ok(_) => return Ok(self.digest.clone()),
            Err(error) => retained_store_read(error)?,
        }
        validate_owned_path(staging_root)?;
        if staging_root.exists() {
            return Err(AcquisitionError::InvalidRegistryReference);
        }
        let staged = deadline
            .run_cancellable(self.stage_verified_archive(deadline, staging_root, store))
            .await
            .map_err(|_| AcquisitionError::Backend)
            .and_then(|result| result);
        let cleanup_result = match fs::remove_dir_all(staging_root) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(AcquisitionError::io_at(ImageIoStage::Cleanup, error)),
        };
        let staged = staged?;
        deadline.check().map_err(|_| AcquisitionError::Backend)?;
        let digest = match staged {
            StagedArchive::Retained(digest) => digest,
            StagedArchive::Fresh { digest, archive } => {
                store
                    .admit_oci_file(
                        &digest,
                        archive,
                        StoreLineage::Registry(self.reference.whole()),
                        acquired_at,
                    )
                    .map_err(acquisition_error_for_store)?;
                digest
            }
        };
        cleanup_result?;
        Ok(digest)
    }

    /// Returns one registry reference for the same repository at `digest`.
    fn with_digest(&self, digest: &str) -> Result<Self, AcquisitionError> {
        validate_digest(digest).map_err(|_| AcquisitionError::InvalidOciResult)?;
        let reference = format!(
            "{}/{}@{digest}",
            self.reference.registry(),
            self.reference.repository()
        );
        let parsed = Reference::try_from(reference.as_str())
            .map_err(|_| AcquisitionError::InvalidOciResult)?;
        Ok(Self {
            reference: parsed,
            digest: digest.to_string(),
        })
    }

    /// Fetches the verified manifest, and stages an image manifest or a selected child.
    async fn stage_verified_archive(
        &self,
        deadline: &ExecDeadline,
        staging_root: &Path,
        store: &ImageStore,
    ) -> Result<StagedArchive, AcquisitionError> {
        #[cfg(test)]
        if fixture_active() {
            return self
                .stage_authenticated_archive(deadline, staging_root, store, None, None)
                .await;
        }
        let client = registry_client()?;
        let bearer_token = deadline
            .run_cancellable(client.auth(
                &self.reference,
                &RegistryAuth::Anonymous,
                RegistryOperation::Pull,
            ))
            .await
            .map_err(|_| AcquisitionError::Backend)?
            .map_err(|_| AcquisitionError::Backend)?;
        self.stage_authenticated_archive(
            deadline,
            staging_root,
            store,
            Some(&client),
            bearer_token.as_deref(),
        )
        .await
    }

    /// Stages from one already authenticated registry client.
    async fn stage_authenticated_archive(
        &self,
        deadline: &ExecDeadline,
        staging_root: &Path,
        store: &ImageStore,
        client: Option<&Client>,
        bearer_token: Option<&str>,
    ) -> Result<StagedArchive, AcquisitionError> {
        let raw_manifest = self.fetch_verified_manifest(deadline, bearer_token).await?;
        if pulled_document_kind(&raw_manifest)? == DocumentKind::Image {
            let archive = self
                .retrieve_registry_archive(deadline, staging_root, &raw_manifest, client)
                .await?;
            return Ok(StagedArchive::Fresh {
                digest: self.digest.clone(),
                archive,
            });
        }
        let (os, architecture) = host_oci_platform()?;
        let selected = select_host_platform_manifest(&raw_manifest, os, architecture)?;
        if selected.digest == self.digest {
            return Err(AcquisitionError::InvalidOciResult);
        }
        match store.read_verified(&selected.digest) {
            Ok(mut retained) => {
                let verified = match verify_oci_archive(&mut retained, Some(&selected.digest)) {
                    Ok(verified) => verified,
                    Err(error @ AcquisitionError::Io(_)) => {
                        return Err(error.at_io_stage(ImageIoStage::StoreRead));
                    }
                    Err(_) => return Err(AcquisitionError::InvalidOciResult),
                };
                let manifest_name = format!("blobs/sha256/{}", digest_hex(&selected.digest)?);
                let retained_size = verified
                    .members
                    .get(&manifest_name)
                    .map(|member| member.size)
                    .ok_or(AcquisitionError::InvalidOciResult)?;
                if retained_size != selected.size
                    || verified.manifest_media_type != selected.media_type
                {
                    return Err(AcquisitionError::InvalidOciResult);
                }
                return Ok(StagedArchive::Retained(selected.digest));
            }
            Err(error) => retained_store_read(error)?,
        }
        let child = self.with_digest(&selected.digest)?;
        let child_manifest = child
            .fetch_verified_manifest(deadline, bearer_token)
            .await?;
        manifest_matches_descriptor(&child_manifest, &selected.media_type, selected.size)?;
        if pulled_document_kind(&child_manifest)? != DocumentKind::Image {
            return Err(AcquisitionError::InvalidOciResult);
        }
        let archive = child
            .retrieve_registry_archive(deadline, staging_root, &child_manifest, client)
            .await?;
        Ok(StagedArchive::Fresh {
            digest: selected.digest,
            archive,
        })
    }

    /// Retrieves one verified manifest document without downloading blobs.
    async fn fetch_verified_manifest(
        &self,
        deadline: &ExecDeadline,
        bearer_token: Option<&str>,
    ) -> Result<Vec<u8>, AcquisitionError> {
        #[cfg(test)]
        if fixture_active() {
            let digest = self
                .reference
                .digest()
                .ok_or(AcquisitionError::InvalidRegistryReference)?;
            let (raw_manifest, delay) = fixture_manifest(digest)?;
            if !delay.is_zero() {
                deadline
                    .sleep_bounded(delay)
                    .await
                    .map_err(|_| AcquisitionError::Backend)?;
            }
            self.verify_content(&raw_manifest)?;
            return Ok(raw_manifest);
        }
        let raw_manifest =
            pull_manifest_bounded(deadline, &self.reference, bearer_token).await?;
        self.verify_content(&raw_manifest)?;
        Ok(raw_manifest)
    }

    /// Retrieves and stages the exact graph without touching the store or backend.
    async fn retrieve_registry_archive(
        &self,
        deadline: &ExecDeadline,
        staging_root: &Path,
        raw_manifest: &[u8],
        client: Option<&Client>,
    ) -> Result<File, AcquisitionError> {
        deadline.check().map_err(|_| AcquisitionError::Backend)?;
        self.verify_content(raw_manifest)?;
        let manifest = parse_image_manifest(raw_manifest)?;
        let descriptor_sizes = prepare_registry_layout(self, raw_manifest, &manifest, staging_root)
            .map_err(|error| error.at_io_stage(ImageIoStage::Staging))?;
        let mut downloaded = BTreeSet::new();
        for descriptor in std::iter::once(&manifest.config).chain(manifest.layers.iter()) {
            deadline.check().map_err(|_| AcquisitionError::Backend)?;
            if !downloaded.insert(descriptor.digest.clone()) {
                continue;
            }
            let stem = digest_hex(&descriptor.digest)?;
            let final_path = staging_root.join("blobs/sha256").join(stem);
            let partial_path = staging_root
                .join("blobs/sha256")
                .join(format!(".{stem}.part"));
            let declared_size = *descriptor_sizes
                .get(&descriptor.digest)
                .ok_or(AcquisitionError::InvalidOciResult)?;
            let file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(&partial_path)
                .map_err(|error| AcquisitionError::io_at(ImageIoStage::BlobOpen, error))?;
            let mut writer = BoundedBlobWriter::new(tokio::fs::File::from_std(file), declared_size);
            self.pull_registry_blob(deadline, client, descriptor, &mut writer)
                .await?;
            writer.sync_all().await?;
            if writer.written() != declared_size {
                return Err(AcquisitionError::InvalidOciResult);
            }
            fs::rename(partial_path, final_path)
                .map_err(|error| AcquisitionError::io_at(ImageIoStage::BlobRename, error))?;
        }
        deadline.check().map_err(|_| AcquisitionError::Backend)?;
        archive_registry_layout(staging_root, &self.digest, &descriptor_sizes)
            .map_err(|error| error.at_io_stage(ImageIoStage::Archive))
    }

    /// Transfers one size-bounded blob and preserves local writer failures.
    async fn pull_registry_blob(
        &self,
        deadline: &ExecDeadline,
        client: Option<&Client>,
        descriptor: &oci_client::manifest::OciDescriptor,
        writer: &mut BoundedBlobWriter,
    ) -> Result<(), AcquisitionError> {
        #[cfg(test)]
        if fixture_active() {
            use tokio::io::AsyncWriteExt;
            deadline.check().map_err(|_| AcquisitionError::Backend)?;
            let bytes = fixture_blob(&descriptor.digest, writer.limit)?;
            return writer
                .write_all(&bytes)
                .await
                .map_err(|error| AcquisitionError::io_at(ImageIoStage::BlobWrite, error));
        }

        let client = client.ok_or(AcquisitionError::Backend)?;
        deadline
            .run_cancellable(client.pull_blob(&self.reference, descriptor, &mut *writer))
            .await
            .map_err(|_| AcquisitionError::Backend)?
            .map_err(|error| match error {
                // The client wraps local writer errors here. HTTP body failures are RequestError.
                OciDistributionError::IoError(error) if !writer.limit_exceeded => {
                    AcquisitionError::io_at(ImageIoStage::BlobWrite, error)
                }
                _ => AcquisitionError::Backend,
            })
    }
}

/// Builds the anonymous HTTPS registry client used for blob transfer (D5: no client-local timers).
fn registry_client() -> Result<Client, AcquisitionError> {
    Client::try_from(ClientConfig {
        protocol: ClientProtocol::Https,
        accept_invalid_certificates: false,
        platform_resolver: None,
        max_concurrent_download: 1,
        connect_timeout: None,
        read_timeout: None,
        ..Default::default()
    })
    .map_err(|_| AcquisitionError::Backend)
}

/// Retrieves one raw manifest with a pre-allocation and running byte ceiling under `ExecDeadline`.
async fn pull_manifest_bounded(
    deadline: &ExecDeadline,
    reference: &Reference,
    bearer_token: Option<&str>,
) -> Result<Vec<u8>, AcquisitionError> {
    deadline.check().map_err(|_| AcquisitionError::Backend)?;
    // D5: no client-local connect/read/request timeouts; every await is bounded by `deadline`.
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| AcquisitionError::Backend)?;
    let digest = reference
        .digest()
        .ok_or(AcquisitionError::InvalidRegistryReference)?;
    let url = format!(
        "https://{}/v2/{}/manifests/{digest}",
        reference.resolve_registry(),
        reference.repository(),
    );
    let mut request = client.get(url).header(
        reqwest::header::ACCEPT,
        format!(
            "{OCI_IMAGE_MEDIA_TYPE}, {IMAGE_MANIFEST_MEDIA_TYPE}, {OCI_IMAGE_INDEX_MEDIA_TYPE}, {IMAGE_MANIFEST_LIST_MEDIA_TYPE}"
        ),
    );
    if let Some(token) = bearer_token {
        request = request.bearer_auth(token);
    }
    let mut response = deadline
        .run_cancellable(request.send())
        .await
        .map_err(|_| AcquisitionError::Backend)?
        .map_err(|_| AcquisitionError::Backend)?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(AcquisitionError::Backend);
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .map(str::trim)
        .ok_or(AcquisitionError::InvalidOciResult)?;
    if !matches!(
        content_type,
        OCI_IMAGE_MEDIA_TYPE
            | IMAGE_MANIFEST_MEDIA_TYPE
            | OCI_IMAGE_INDEX_MEDIA_TYPE
            | IMAGE_MANIFEST_LIST_MEDIA_TYPE
    ) {
        return Err(AcquisitionError::UnsupportedManifest);
    }
    if let Some(length) = response.content_length()
        && length > OCI_DOCUMENT_MAX_BYTES as u64
    {
        return Err(AcquisitionError::InvalidOciResult);
    }
    if let Some(header_digest) = response.headers().get("docker-content-digest") {
        let header_digest = header_digest
            .to_str()
            .map_err(|_| AcquisitionError::InvalidOciResult)?;
        if header_digest != digest {
            return Err(AcquisitionError::DigestMismatch);
        }
    }
    let mut raw_manifest = Vec::with_capacity(OCI_DOCUMENT_MAX_BYTES);
    while let Some(chunk) = deadline
        .run_cancellable(response.chunk())
        .await
        .map_err(|_| AcquisitionError::Backend)?
        .map_err(|_| AcquisitionError::Backend)?
    {
        extend_manifest_bounded(&mut raw_manifest, &chunk)?;
    }
    if raw_manifest.is_empty() || format!("sha256:{:x}", Sha256::digest(&raw_manifest)) != digest {
        return Err(AcquisitionError::DigestMismatch);
    }
    Ok(raw_manifest)
}

fn extend_manifest_bounded(
    manifest: &mut Vec<u8>,
    response_chunk: &[u8],
) -> Result<(), AcquisitionError> {
    for chunk in response_chunk.chunks(ARCHIVE_CHUNK_BYTES) {
        if manifest
            .len()
            .checked_add(chunk.len())
            .is_none_or(|length| length > OCI_DOCUMENT_MAX_BYTES)
        {
            return Err(AcquisitionError::InvalidOciResult);
        }
        manifest.extend_from_slice(chunk);
    }
    Ok(())
}

/// Stages already retrieved manifest and blob bytes as one minimal verified OCI layout.
///
/// # Errors
///
/// Rejects non-image manifests, missing or extra blobs, digest or size mismatch,
/// unsafe paths, bounds overflow, and every partial filesystem result. A failure
/// removes the staging root created by this call.
pub(crate) fn stage_registry_layout(
    acquisition: &RegistryAcquisition,
    raw_manifest: &[u8],
    blobs: &[(&str, &[u8])],
    staging_root: &Path,
) -> Result<(), AcquisitionError> {
    validate_owned_path(staging_root)?;
    if staging_root.exists() {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let result = (|| {
        let manifest = parse_image_manifest(raw_manifest)?;
        let expected = prepare_registry_layout(acquisition, raw_manifest, &manifest, staging_root)?;
        let mut supplied = BTreeMap::new();
        for (digest, bytes) in blobs {
            if supplied.insert(*digest, *bytes).is_some() {
                return Err(AcquisitionError::InvalidOciResult);
            }
        }
        if supplied.len() != expected.len() {
            return Err(AcquisitionError::InvalidOciResult);
        }
        for (digest, declared_size) in expected {
            let bytes = supplied
                .get(digest.as_str())
                .ok_or(AcquisitionError::InvalidOciResult)?;
            if bytes.len() as u64 != declared_size
                || format!("sha256:{:x}", Sha256::digest(bytes)) != digest
            {
                return Err(AcquisitionError::InvalidOciResult);
            }
            write_new_private_file(
                &staging_root.join("blobs/sha256").join(digest_hex(&digest)?),
                bytes,
            )?;
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(staging_root);
    }
    result
}

/// Parses and restricts raw registry bytes to one concrete image manifest.
fn parse_image_manifest(raw_manifest: &[u8]) -> Result<OciImageManifest, AcquisitionError> {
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
fn manifest_matches_descriptor(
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
fn indexed_document_media_type(bytes: &[u8]) -> Result<String, AcquisitionError> {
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
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DocumentKind {
    /// One image manifest.
    Image,
    /// One image index or manifest list.
    Index,
}

/// Archive produced for store admission, or a digest already retained.
enum StagedArchive {
    /// The selected manifest digest is already in the store.
    Retained(String),
    /// A new single-manifest archive to admit under `digest`.
    Fresh { digest: String, archive: File },
}

/// Import resolution for one local archive.
pub(crate) enum ResolvedImport {
    /// The archive's single descriptor is already the expected image manifest.
    Original,
    /// A projected single-manifest archive for the selected host platform.
    Projected {
        digest: String,
        manifest: Vec<u8>,
        descriptor_sizes: BTreeMap<String, u64>,
    },
}

/// Returns the host OCI platform for a supported NanoHost target.
///
/// # Errors
///
/// Returns [`AcquisitionError::NoHostPlatform`] for any other operating system or architecture.
pub(crate) fn host_oci_platform() -> Result<(&'static str, &'static str), AcquisitionError> {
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

/// Classifies a fetched document from its declared media type.
fn pulled_document_kind(bytes: &[u8]) -> Result<DocumentKind, AcquisitionError> {
    if bytes.is_empty() || bytes.len() > OCI_DOCUMENT_MAX_BYTES {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let document: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|_| AcquisitionError::InvalidOciResult)?;
    let media_type = document
        .get("mediaType")
        .and_then(serde_json::Value::as_str)
        .ok_or(AcquisitionError::InvalidOciResult)?;
    if matches!(media_type, OCI_IMAGE_MEDIA_TYPE | IMAGE_MANIFEST_MEDIA_TYPE) {
        Ok(DocumentKind::Image)
    } else if matches!(
        media_type,
        OCI_IMAGE_INDEX_MEDIA_TYPE | IMAGE_MANIFEST_LIST_MEDIA_TYPE
    ) {
        Ok(DocumentKind::Index)
    } else {
        Err(AcquisitionError::UnsupportedManifest)
    }
}

/// One host-platform image manifest named by an index descriptor.
#[derive(Debug)]
pub(crate) struct SelectedPlatformManifest {
    pub(crate) digest: String,
    pub(crate) media_type: String,
    pub(crate) size: u64,
}

/// Returns the image-manifest descriptor for one host platform inside an index.
///
/// # Errors
///
/// Returns a named selection error when the platform is missing or repeated, and
/// [`AcquisitionError::InvalidOciResult`] when the index is malformed. A nested
/// index is not walked.
pub(crate) fn select_host_platform_manifest(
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

/// Creates the fixed metadata and raw-manifest portion of one fresh OCI layout.
fn prepare_registry_layout(
    acquisition: &RegistryAcquisition,
    raw_manifest: &[u8],
    manifest: &OciImageManifest,
    staging_root: &Path,
) -> Result<BTreeMap<String, u64>, AcquisitionError> {
    acquisition.verify_content(raw_manifest)?;
    let descriptor_sizes = validated_descriptor_sizes(manifest, raw_manifest.len() as u64)?;
    if descriptor_sizes.contains_key(&acquisition.digest) {
        return Err(AcquisitionError::InvalidOciResult);
    }
    write_image_layout(staging_root, &acquisition.digest, raw_manifest, manifest)?;
    Ok(descriptor_sizes)
}

/// Writes one minimal OCI layout in fresh private staging, creating missing parents.
///
/// Refuses an existing staging leaf or a symlinked or non-directory parent.
fn write_image_layout(
    staging_root: &Path,
    manifest_digest: &str,
    raw_manifest: &[u8],
    manifest: &OciImageManifest,
) -> Result<(), AcquisitionError> {
    create_private_dir(staging_root)?;
    create_private_dir(&staging_root.join("blobs"))?;
    create_private_dir(&staging_root.join("blobs/sha256"))?;
    write_new_private_file(
        &staging_root.join("oci-layout"),
        b"{\"imageLayoutVersion\":\"1.0.0\"}\n",
    )?;
    let index = format!(
        "{{\"schemaVersion\":2,\"manifests\":[{{\"mediaType\":{},\"digest\":{},\"size\":{}}}]}}\n",
        serde_json::to_string(
            manifest
                .media_type
                .as_deref()
                .ok_or(AcquisitionError::InvalidOciResult)?
        )
        .map_err(|_| AcquisitionError::InvalidOciResult)?,
        serde_json::to_string(manifest_digest).map_err(|_| AcquisitionError::InvalidOciResult)?,
        raw_manifest.len()
    );
    write_new_private_file(&staging_root.join("index.json"), index.as_bytes())?;
    write_new_private_file(
        &staging_root
            .join("blobs/sha256")
            .join(digest_hex(manifest_digest)?),
        raw_manifest,
    )?;
    Ok(())
}

/// Validates every unique config and layer descriptor and the whole graph bound.
fn validated_descriptor_sizes(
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
        if total > IMAGE_ARCHIVE_MAX_BYTES {
            return Err(AcquisitionError::InvalidOciResult);
        }
    }
    Ok(descriptors)
}

/// Returns the canonical hex path component for one SHA-256 digest.
fn digest_hex(digest: &str) -> Result<&str, AcquisitionError> {
    validate_digest(digest).map_err(|_| AcquisitionError::InvalidOciResult)?;
    digest
        .strip_prefix("sha256:")
        .ok_or(AcquisitionError::InvalidOciResult)
}

/// Writes one new private staging file without following an existing path.
fn write_new_private_file(path: &Path, contents: &[u8]) -> Result<(), AcquisitionError> {
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(contents)?;
    file.sync_all()?;
    Ok(())
}

/// Async file writer that rejects a registry response beyond its descriptor size.
struct BoundedBlobWriter {
    file: tokio::fs::File,
    written: u64,
    limit: u64,
    limit_exceeded: bool,
}

impl BoundedBlobWriter {
    /// Wraps one fresh partial blob file with its exact descriptor ceiling.
    fn new(file: tokio::fs::File, limit: u64) -> Self {
        Self {
            file,
            written: 0,
            limit,
            limit_exceeded: false,
        }
    }

    /// Returns the successfully written byte count.
    fn written(&self) -> u64 {
        self.written
    }

    /// Flushes blob bytes and metadata to stable storage.
    async fn sync_all(&self) -> Result<(), AcquisitionError> {
        self.file
            .sync_all()
            .await
            .map_err(|error| AcquisitionError::io_at(ImageIoStage::BlobSync, error))
    }
}

impl AsyncWrite for BoundedBlobWriter {
    /// Writes one response chunk without crossing the descriptor ceiling.
    fn poll_write(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &[u8],
    ) -> Poll<io::Result<usize>> {
        let remaining = self.limit.saturating_sub(self.written);
        if remaining == 0 && !buffer.is_empty() {
            self.limit_exceeded = true;
            return Poll::Ready(Err(io::Error::other(
                "registry blob exceeded descriptor size",
            )));
        }
        let chunk = buffer
            .len()
            .min(ARCHIVE_CHUNK_BYTES)
            .min(usize::try_from(remaining).unwrap_or(usize::MAX));
        match Pin::new(&mut self.file).poll_write(context, &buffer[..chunk]) {
            Poll::Ready(Ok(written)) => {
                self.written += written as u64;
                Poll::Ready(Ok(written))
            }
            result => result,
        }
    }

    /// Flushes the underlying partial blob file.
    fn poll_flush(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.file).poll_flush(context)
    }

    /// Shuts down the underlying partial blob file.
    fn poll_shutdown(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.file).poll_shutdown(context)
    }
}

/// Accepted immutable build-definition projection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildDefinition {
    /// Exact singleton context reference preserved from the resolved AEP.
    pub context_ref: String,
    /// Digest of the separately accepted local build context.
    pub context_digest: String,
    /// Dockerfile data consumed only by the backend build operation.
    pub dockerfile: String,
    /// Declared non-secret build arguments.
    pub arguments: Vec<(String, String)>,
    /// Exact hostname or HTTPS endpoint build-only grants.
    pub egress_grants: BTreeSet<String>,
    /// Declared wall-clock bound.
    pub time_limit: Duration,
    /// Declared OCI output-size bound.
    pub output_limit_bytes: u64,
    /// Declared maximum manifest layer count.
    pub layer_limit: u32,
}

impl BuildDefinition {
    /// Returns deterministic non-secret build-definition lineage.
    pub fn lineage(&self) -> String {
        let mut hasher = Sha256::new();
        hash_field(&mut hasher, self.context_ref.as_bytes());
        hash_field(&mut hasher, self.context_digest.as_bytes());
        hash_field(&mut hasher, self.dockerfile.as_bytes());
        for (key, value) in &self.arguments {
            hash_field(&mut hasher, key.as_bytes());
            hash_field(&mut hasher, value.as_bytes());
        }
        for grant in &self.egress_grants {
            hash_field(&mut hasher, grant.as_bytes());
        }
        hash_field(&mut hasher, &self.time_limit.as_secs().to_be_bytes());
        hash_field(&mut hasher, &self.output_limit_bytes.to_be_bytes());
        hash_field(&mut hasher, &self.layer_limit.to_be_bytes());
        format!("sha256:{:x}", hasher.finalize())
    }
}

/// Exact private-builder capability snapshot proved before a build effect.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildCapabilities {
    /// Embedded BuildKit semantic version.
    pub buildkit_version: String,
    /// Buildx semantic version.
    pub buildx_version: String,
    /// Whether the versioned strict policy path supplies `exec.proxy`.
    pub exec_proxy: bool,
}

impl BuildCapabilities {
    /// Proves the minimum versioned strict proxy-network tuple.
    ///
    /// # Errors
    ///
    /// Fails before build execution when any required capability is absent.
    pub fn preflight(&self) -> Result<(), AcquisitionError> {
        if version_at_least(&self.buildkit_version, (0, 31, 0))
            && version_at_least(&self.buildx_version, (0, 35, 0))
            && self.exec_proxy
        {
            Ok(())
        } else {
            Err(AcquisitionError::UnsupportedBuildCapability)
        }
    }

    /// Probes the exact epoch-private Docker driver bounded by `ExecCtx` (D5).
    pub(crate) fn probe_with_ctx(
        docker_socket: &Path,
        build_root: &Path,
        ctx: &ExecCtx,
    ) -> Result<Self, AcquisitionError> {
        Self::probe_with_deadline(docker_socket, build_root, ctx.as_deadline())
    }

    fn probe_with_deadline(
        docker_socket: &Path,
        build_root: &Path,
        deadline: &ExecDeadline,
    ) -> Result<Self, AcquisitionError> {
        validate_owned_path(docker_socket)?;
        let mut buildx = Command::new("/usr/bin/docker");
        buildx
            .args(["buildx", "version"])
            .env("DOCKER_HOST", format!("unix://{}", docker_socket.display()))
            .env_remove("BUILDX_BUILDER");
        let buildx_output = bounded_command_output_with_deadline(
            &mut buildx,
            &build_root.join("buildx-version.txt"),
            deadline,
        )?;
        let buildx_version =
            first_semver(&buildx_output).ok_or(AcquisitionError::UnsupportedBuildCapability)?;

        let mut inspect = Command::new("/usr/bin/docker");
        inspect
            .args(["buildx", "inspect", "--bootstrap"])
            .env("DOCKER_HOST", format!("unix://{}", docker_socket.display()))
            .env_remove("BUILDX_BUILDER");
        let inspect_output = bounded_command_output_with_deadline(
            &mut inspect,
            &build_root.join("buildx-inspect.txt"),
            deadline,
        )?;
        let buildkit_version = inspect_output
            .lines()
            .find_map(|line| line.trim().strip_prefix("BuildKit version:").map(str::trim))
            .and_then(first_semver)
            .or_else(|| {
                inspect_output
                    .lines()
                    .find_map(|line| line.trim().strip_prefix("Version:").map(str::trim))
                    .and_then(first_semver)
            })
            .ok_or(AcquisitionError::UnsupportedBuildCapability)?;
        let capabilities = Self {
            exec_proxy: version_at_least(&buildkit_version, (0, 31, 0)),
            buildkit_version,
            buildx_version,
        };
        capabilities.preflight()?;
        Ok(capabilities)
    }
}

/// Direct, fixed Buildx execution plan for one accepted build definition.
#[derive(Debug, Clone)]
pub struct BuildPlan {
    definition: BuildDefinition,
    from_references: BTreeSet<ExactFromReference>,
    program: PathBuf,
    env: Vec<(String, String)>,
    args: Vec<String>,
    policy_contents: String,
    allowed_egress: BTreeSet<String>,
    build_root: PathBuf,
    docker_socket: PathBuf,
}

impl BuildPlan {
    /// Validates and compiles one fixed private-backend build plan.
    ///
    /// # Errors
    ///
    /// Rejects unbounded, secret-bearing, host-authority-widening, or unsafe input.
    pub fn validate(
        definition: BuildDefinition,
        declared_registries: &BTreeSet<String>,
        docker_socket: &Path,
        build_root: &Path,
    ) -> Result<Self, AcquisitionError> {
        validate_build_definition(&definition, declared_registries)?;
        validate_owned_path(docker_socket)?;
        validate_owned_path(build_root)?;
        let allowed_egress = declared_registries
            .iter()
            .chain(definition.egress_grants.iter())
            .cloned()
            .collect::<BTreeSet<_>>();
        let from_references = exact_from_references(&definition.dockerfile, declared_registries)?;
        let image_refs = from_references
            .iter()
            .map(|reference| reference.canonical.clone())
            .collect();
        let retained_parent_aliases = from_references
            .iter()
            .map(|reference| {
                Ok((
                    retained_parent_alias(&reference.digest)?,
                    reference.digest.clone(),
                ))
            })
            .collect::<Result<BTreeMap<_, _>, AcquisitionError>>()?;
        let policy_contents = render_policy(
            declared_registries,
            &definition.egress_grants,
            &image_refs,
            &retained_parent_aliases,
        );
        let context_root = build_root.join("context");
        let output_path = build_root.join("result.oci.tar");
        let metadata_path = build_root.join("metadata.json");
        let mut args = vec![
            "buildx".into(),
            "build".into(),
            "--policy".into(),
            "filename=cwd://policy.rego,reset=true,strict=true".into(),
            "--network".into(),
            "default".into(),
            "--output".into(),
            format!("type=oci,dest={}", output_path.display()),
            "--metadata-file".into(),
            metadata_path.display().to_string(),
            "--progress".into(),
            "plain".into(),
            "--file".into(),
            build_root.join("Dockerfile").display().to_string(),
        ];
        for (key, value) in &definition.arguments {
            args.push("--build-arg".into());
            args.push(format!("{key}={value}"));
        }
        args.push(context_root.display().to_string());
        Ok(Self {
            definition,
            from_references,
            program: PathBuf::from("/usr/bin/docker"),
            env: vec![(
                "DOCKER_HOST".into(),
                format!("unix://{}", docker_socket.display()),
            )],
            args,
            policy_contents,
            allowed_egress,
            build_root: build_root.to_path_buf(),
            docker_socket: docker_socket.to_path_buf(),
        })
    }

    /// Executes and atomically admits one verified attempt image under `ExecCtx` (D5).
    /// Child processes run in their own process group and are registered with `ExecCtx::register_child`.
    pub(crate) fn execute_and_admit_with_ctx<F>(
        &self,
        ctx: &ExecCtx,
        store: &ImageStore,
        acquired_at: u64,
        mutated: &std::sync::atomic::AtomicBool,
        mut bind_retained_parent: F,
    ) -> Result<String, AcquisitionError>
    where
        F: FnMut(
            &str,
            &str,
            File,
            &ExecCtx,
            &std::sync::atomic::AtomicBool,
        ) -> Result<(), AcquisitionError>,
    {
        let result = self.execute_with_ctx(ctx, store, mutated, &mut bind_retained_parent)?;
        ctx.check().map_err(|_| AcquisitionError::Backend)?;
        mutated.store(true, std::sync::atomic::Ordering::SeqCst);
        store
            .admit_oci_file(
                &result.digest,
                result.archive,
                StoreLineage::Build(self.lineage()),
                acquired_at,
            )
            .map_err(|_| AcquisitionError::InvalidOciResult)?;
        Ok(result.digest)
    }

    /// Executes the direct bounded build under `ExecCtx`, registering all child processes
    /// as process groups with `ExecCtx::register_child` (D5).
    pub(crate) fn execute_with_ctx<F>(
        &self,
        ctx: &ExecCtx,
        store: &ImageStore,
        mutated: &std::sync::atomic::AtomicBool,
        bind_retained_parent: &mut F,
    ) -> Result<VerifiedOciImage, AcquisitionError>
    where
        F: FnMut(
            &str,
            &str,
            File,
            &ExecCtx,
            &std::sync::atomic::AtomicBool,
        ) -> Result<(), AcquisitionError>,
    {
        let mut owns_build_root = false;
        let result = (|| {
            ctx.check().map_err(|_| AcquisitionError::Backend)?;
            create_private_dir(&self.build_root)?;
            owns_build_root = true;
            let context_root = self.build_root.join("context");
            create_private_dir(&context_root)?;
            if fs::read_dir(&context_root)?.next().transpose()?.is_some() {
                return Err(AcquisitionError::InvalidBuildDefinition);
            }
            ctx.check().map_err(|_| AcquisitionError::Backend)?;
            BuildCapabilities::probe_with_ctx(&self.docker_socket, &self.build_root, ctx)?;
            ctx.check().map_err(|_| AcquisitionError::Backend)?;
            let args = self.prepare_build_args_with_ctx(
                ctx,
                store,
                IMAGE_ARCHIVE_MAX_BYTES,
                mutated,
                bind_retained_parent,
            )?;
            ctx.check().map_err(|_| AcquisitionError::Backend)?;
            write_private_file(
                &self.build_root.join("Dockerfile"),
                self.definition.dockerfile.as_bytes(),
            )?;
            write_private_file(
                &self.build_root.join("policy.rego"),
                self.policy_contents.as_bytes(),
            )?;
            ctx.check().map_err(|_| AcquisitionError::Backend)?;
            let mut cmd = Command::new(&self.program);
            cmd.args(&args)
                .envs(self.env.iter().cloned())
                .env_remove("BUILDX_BUILDER")
                .current_dir(&self.build_root)
                .stdin(Stdio::null())
                .stdout(Stdio::inherit())
                .stderr(Stdio::inherit())
                .process_group(0);
            let child = cmd.spawn().map_err(|_| AcquisitionError::Backend)?;
            mutated.store(true, std::sync::atomic::Ordering::SeqCst);
            let registered = ctx
                .register_child(child, true)
                .map_err(|_| AcquisitionError::Backend)?;
            let status = registered
                .wait_blocking()
                .map_err(|_| AcquisitionError::Backend)?;
            if !status.success() {
                return Err(AcquisitionError::Backend);
            }
            ctx.check().map_err(|_| AcquisitionError::Backend)?;
            verify_oci_result_with_deadline(
                &self.build_root.join("result.oci.tar"),
                &self.build_root.join("metadata.json"),
                self.definition.output_limit_bytes,
                self.definition.layer_limit,
                ctx.as_deadline(),
            )
        })();
        if owns_build_root {
            match fs::remove_dir_all(&self.build_root) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(AcquisitionError::io_at(ImageIoStage::Cleanup, error)),
            }
        }
        result
    }

    fn prepare_build_args_with_ctx<F>(
        &self,
        ctx: &ExecCtx,
        store: &ImageStore,
        max_bytes: u64,
        mutated: &std::sync::atomic::AtomicBool,
        bind_retained_parent: &mut F,
    ) -> Result<Vec<String>, AcquisitionError>
    where
        F: FnMut(
            &str,
            &str,
            File,
            &ExecCtx,
            &std::sync::atomic::AtomicBool,
        ) -> Result<(), AcquisitionError>,
    {
        if max_bytes > IMAGE_ARCHIVE_MAX_BYTES {
            return Err(AcquisitionError::InvalidBuildDefinition);
        }
        let deadline = ctx.deadline_at();
        let mut retained_archives = BTreeMap::<String, Option<File>>::new();
        let mut retained_archive_bytes = 0_u64;
        for reference in &self.from_references {
            if retained_archives.contains_key(&reference.digest) {
                continue;
            }
            ctx.check().map_err(|_| AcquisitionError::Backend)?;
            match store.read_verified_with_ctx(&reference.digest, ctx) {
                Ok(archive) => {
                    retained_archive_bytes = retained_archive_bytes
                        .checked_add(archive.metadata()?.len())
                        .filter(|total| *total <= max_bytes)
                        .ok_or(AcquisitionError::InvalidOciResult)?;
                    retained_archives.insert(reference.digest.clone(), Some(archive));
                }
                Err(StoreError::Missing) => {
                    retained_archives.insert(reference.digest.clone(), None);
                }
                Err(_) => return Err(AcquisitionError::InvalidOciResult),
            }
        }

        let mut retained = BTreeMap::<String, Option<String>>::new();
        let mut projected_bytes = 0_u64;
        for (digest, archive) in retained_archives {
            ctx.check().map_err(|_| AcquisitionError::Backend)?;
            match archive {
                Some(mut archive) => {
                    ctx.check().map_err(|_| AcquisitionError::Backend)?;
                    let parents_root = self.build_root.join("parents");
                    if !parents_root.exists() {
                        create_private_dir(&parents_root)?;
                    }
                    let archive_path =
                        parents_root.join(format!("{}.oci.tar", digest_hex(&digest)?));
                    let normalized = create_naming_neutral_oci_archive(
                        &mut archive,
                        &digest,
                        &archive_path,
                        &mut projected_bytes,
                        max_bytes,
                        deadline,
                    )?;
                    let alias = retained_parent_alias(&digest)?;
                    ctx.check().map_err(|_| AcquisitionError::Backend)?;
                    bind_retained_parent(&digest, &alias, normalized, ctx, mutated)?;
                    retained.insert(digest, Some(alias));
                }
                None => {
                    retained.insert(digest, None);
                }
            }
        }

        let context = self
            .args
            .last()
            .cloned()
            .ok_or(AcquisitionError::InvalidBuildDefinition)?;
        let mut args = self.args[..self.args.len() - 1].to_vec();
        for reference in &self.from_references {
            if let Some(alias) = retained
                .get(&reference.digest)
                .ok_or(AcquisitionError::InvalidOciResult)?
            {
                args.push("--build-context".into());
                args.push(format!("{}=docker-image://{}", reference.authored, alias));
            }
        }
        args.push(context);
        Ok(args)
    }

    /// Executes and atomically admits one verified attempt image under a single propagated
    /// `ExecutionContext`, setting `mutated = true` only at the first call that can write (C7, A9, A10).
    // L4-DELETE: replace callers with `execute_and_admit_with_ctx`.
    pub(crate) fn execute_and_admit_cancellable<F>(
        &self,
        store: &ImageStore,
        acquired_at: u64,
        ctx: &crate::epoch_coordinator::ExecutionContext,
        mutated: &std::sync::atomic::AtomicBool,
        mut bind_retained_parent: F,
    ) -> Result<String, AcquisitionError>
    where
        F: FnMut(
            &str,
            &str,
            File,
            &crate::epoch_coordinator::ExecutionContext,
            &std::sync::atomic::AtomicBool,
        ) -> Result<(), AcquisitionError>,
    {
        let result = self.execute_cancellable(store, ctx, mutated, &mut bind_retained_parent)?;
        ctx.check_gate().map_err(|_| AcquisitionError::Backend)?;
        mutated.store(true, std::sync::atomic::Ordering::SeqCst);
        store
            .admit_oci_file(
                &result.digest,
                result.archive,
                StoreLineage::Build(self.lineage()),
                acquired_at,
            )
            .map_err(|_| AcquisitionError::InvalidOciResult)?;
        Ok(result.digest)
    }

    fn execute_cancellable<F>(
        &self,
        store: &ImageStore,
        ctx: &crate::epoch_coordinator::ExecutionContext,
        mutated: &std::sync::atomic::AtomicBool,
        bind_retained_parent: &mut F,
    ) -> Result<VerifiedOciImage, AcquisitionError>
    where
        F: FnMut(
            &str,
            &str,
            File,
            &crate::epoch_coordinator::ExecutionContext,
            &std::sync::atomic::AtomicBool,
        ) -> Result<(), AcquisitionError>,
    {
        let mut owns_build_root = false;
        let result = (|| {
            ctx.check_gate().map_err(|_| AcquisitionError::Backend)?;
            create_private_dir(&self.build_root)?;
            owns_build_root = true;
            let context_root = self.build_root.join("context");
            create_private_dir(&context_root)?;
            if fs::read_dir(&context_root)?.next().transpose()?.is_some() {
                return Err(AcquisitionError::InvalidBuildDefinition);
            }
            ctx.check_gate().map_err(|_| AcquisitionError::Backend)?;
            probe_build_capabilities_cancellable(&self.docker_socket, &self.build_root, ctx)?;
            ctx.check_gate().map_err(|_| AcquisitionError::Backend)?;
            let args = self.prepare_build_args_cancellable(
                store,
                IMAGE_ARCHIVE_MAX_BYTES,
                ctx,
                mutated,
                bind_retained_parent,
            )?;
            ctx.check_gate().map_err(|_| AcquisitionError::Backend)?;
            write_private_file(
                &self.build_root.join("Dockerfile"),
                self.definition.dockerfile.as_bytes(),
            )?;
            write_private_file(
                &self.build_root.join("policy.rego"),
                self.policy_contents.as_bytes(),
            )?;
            // Contact point right before spawning the mutating buildx process (G2, A9, A10).
            ctx.check_gate().map_err(|_| AcquisitionError::Backend)?;
            let mut child = Command::new(&self.program)
                .args(&args)
                .envs(self.env.iter().cloned())
                .env_remove("BUILDX_BUILDER")
                .current_dir(&self.build_root)
                .stdin(Stdio::null())
                .stdout(Stdio::inherit())
                .stderr(Stdio::inherit())
                .process_group(0)
                .spawn()
                .map_err(|_| AcquisitionError::Backend)?;
            // Only after spawn succeeded can buildx write to Docker/buildkit state (A9).
            mutated.store(true, std::sync::atomic::Ordering::SeqCst);
            if !wait_for_child_cancellable(&mut child, ctx)? {
                return Err(AcquisitionError::Backend);
            }
            ctx.check_gate().map_err(|_| AcquisitionError::Backend)?;
            verify_oci_result_cancellable(
                &self.build_root.join("result.oci.tar"),
                &self.build_root.join("metadata.json"),
                self.definition.output_limit_bytes,
                self.definition.layer_limit,
                ctx,
            )
        })();
        if owns_build_root {
            match fs::remove_dir_all(&self.build_root) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(AcquisitionError::io_at(ImageIoStage::Cleanup, error)),
            }
        }
        result
    }

    fn prepare_build_args_cancellable<F>(
        &self,
        store: &ImageStore,
        max_bytes: u64,
        ctx: &crate::epoch_coordinator::ExecutionContext,
        mutated: &std::sync::atomic::AtomicBool,
        bind_retained_parent: &mut F,
    ) -> Result<Vec<String>, AcquisitionError>
    where
        F: FnMut(
            &str,
            &str,
            File,
            &crate::epoch_coordinator::ExecutionContext,
            &std::sync::atomic::AtomicBool,
        ) -> Result<(), AcquisitionError>,
    {
        if max_bytes > IMAGE_ARCHIVE_MAX_BYTES {
            return Err(AcquisitionError::InvalidBuildDefinition);
        }
        let deadline = ctx.deadline_at;
        let mut retained_archives = BTreeMap::<String, Option<File>>::new();
        let mut retained_archive_bytes = 0_u64;
        for reference in &self.from_references {
            if retained_archives.contains_key(&reference.digest) {
                continue;
            }
            ctx.check_gate().map_err(|_| AcquisitionError::Backend)?;
            match store.read_verified_before(&reference.digest, deadline) {
                Ok(archive) => {
                    retained_archive_bytes = retained_archive_bytes
                        .checked_add(archive.metadata()?.len())
                        .filter(|total| *total <= max_bytes)
                        .ok_or(AcquisitionError::InvalidOciResult)?;
                    retained_archives.insert(reference.digest.clone(), Some(archive));
                }
                Err(StoreError::Missing) => {
                    retained_archives.insert(reference.digest.clone(), None);
                }
                Err(_) => return Err(AcquisitionError::InvalidOciResult),
            }
        }

        let mut retained = BTreeMap::<String, Option<String>>::new();
        let mut projected_bytes = 0_u64;
        for (digest, archive) in retained_archives {
            ctx.check_gate().map_err(|_| AcquisitionError::Backend)?;
            match archive {
                Some(mut archive) => {
                    ctx.check_gate().map_err(|_| AcquisitionError::Backend)?;
                    let parents_root = self.build_root.join("parents");
                    if !parents_root.exists() {
                        create_private_dir(&parents_root)?;
                    }
                    let archive_path =
                        parents_root.join(format!("{}.oci.tar", digest_hex(&digest)?));
                    let normalized = create_naming_neutral_oci_archive(
                        &mut archive,
                        &digest,
                        &archive_path,
                        &mut projected_bytes,
                        max_bytes,
                        deadline,
                    )?;
                    let alias = retained_parent_alias(&digest)?;
                    ctx.check_gate().map_err(|_| AcquisitionError::Backend)?;
                    bind_retained_parent(&digest, &alias, normalized, ctx, mutated)?;
                    retained.insert(digest, Some(alias));
                }
                None => {
                    retained.insert(digest, None);
                }
            }
        }

        let context = self
            .args
            .last()
            .cloned()
            .ok_or(AcquisitionError::InvalidBuildDefinition)?;
        let mut args = self.args[..self.args.len() - 1].to_vec();
        for reference in &self.from_references {
            if let Some(alias) = retained
                .get(&reference.digest)
                .ok_or(AcquisitionError::InvalidOciResult)?
            {
                args.push("--build-context".into());
                args.push(format!("{}=docker-image://{}", reference.authored, alias));
            }
        }
        args.push(context);
        Ok(args)
    }

    /// Returns the direct Docker executable.
    pub fn program(&self) -> &Path {
        &self.program
    }

    /// Returns the exact private-socket environment.
    pub fn env(&self) -> &[(String, String)] {
        &self.env
    }

    /// Returns the fixed Buildx argument vector.
    pub fn args(&self) -> &[String] {
        &self.args
    }

    /// Prepares exact private aliases for retained parent images.
    #[cfg(test)]
    fn prepare_build_args<F>(
        &self,
        store: &ImageStore,
        retained_parent_limit: u64,
        deadline: Instant,
        bind_retained_parent: &mut F,
    ) -> Result<Vec<String>, AcquisitionError>
    where
        F: FnMut(&str, &str, File, Instant) -> Result<(), AcquisitionError>,
    {
        if retained_parent_limit > IMAGE_ARCHIVE_MAX_BYTES {
            return Err(AcquisitionError::InvalidBuildDefinition);
        }
        let mut retained_archives = BTreeMap::<String, Option<File>>::new();
        let mut retained_archive_bytes = 0_u64;
        for reference in &self.from_references {
            if retained_archives.contains_key(&reference.digest) {
                continue;
            }
            ensure_before(deadline)?;
            match store.read_verified_before(&reference.digest, deadline) {
                Ok(archive) => {
                    retained_archive_bytes = retained_archive_bytes
                        .checked_add(archive.metadata()?.len())
                        .filter(|total| *total <= retained_parent_limit)
                        .ok_or(AcquisitionError::InvalidOciResult)?;
                    retained_archives.insert(reference.digest.clone(), Some(archive));
                }
                Err(StoreError::Missing) => {
                    retained_archives.insert(reference.digest.clone(), None);
                }
                Err(_) => return Err(AcquisitionError::InvalidOciResult),
            }
        }

        let mut retained = BTreeMap::<String, Option<String>>::new();
        let mut projected_bytes = 0_u64;
        for (digest, archive) in retained_archives {
            ensure_before(deadline)?;
            match archive {
                Some(mut archive) => {
                    ensure_before(deadline)?;
                    let parents_root = self.build_root.join("parents");
                    if !parents_root.exists() {
                        create_private_dir(&parents_root)?;
                    }
                    let archive_path =
                        parents_root.join(format!("{}.oci.tar", digest_hex(&digest)?));
                    let normalized = create_naming_neutral_oci_archive(
                        &mut archive,
                        &digest,
                        &archive_path,
                        &mut projected_bytes,
                        retained_parent_limit,
                        deadline,
                    )?;
                    let alias = retained_parent_alias(&digest)?;
                    bind_retained_parent(&digest, &alias, normalized, deadline)?;
                    retained.insert(digest, Some(alias));
                }
                None => {
                    retained.insert(digest, None);
                }
            }
        }

        let context = self
            .args
            .last()
            .cloned()
            .ok_or(AcquisitionError::InvalidBuildDefinition)?;
        let mut args = self.args[..self.args.len() - 1].to_vec();
        for reference in &self.from_references {
            if let Some(alias) = retained
                .get(&reference.digest)
                .ok_or(AcquisitionError::InvalidOciResult)?
            {
                args.push("--build-context".into());
                args.push(format!("{}=docker-image://{}", reference.authored, alias));
            }
        }
        args.push(context);
        Ok(args)
    }

    /// Returns the generated strict deny-by-default Rego policy.
    pub fn policy_contents(&self) -> &str {
        &self.policy_contents
    }

    /// Returns the exact union of declared registries and build-only grants.
    pub fn allowed_egress(&self) -> &BTreeSet<String> {
        &self.allowed_egress
    }

    /// Returns no runtime sandbox egress because build authority is not projected.
    pub fn sandbox_egress_projection(&self) -> BTreeSet<String> {
        BTreeSet::new()
    }

    /// Returns deterministic build-definition lineage.
    pub fn lineage(&self) -> String {
        self.definition.lineage()
    }

    /// Returns whether the direct plan uses a shell.
    pub fn uses_shell(&self) -> bool {
        false
    }

    /// Returns whether the plan requests the host network namespace.
    pub fn uses_host_network(&self) -> bool {
        false
    }

    /// Returns whether the plan requests a host mount.
    pub fn uses_host_mount(&self) -> bool {
        false
    }

    /// Returns whether the plan loads, tags, pushes, or publishes its result.
    pub fn publishes(&self) -> bool {
        false
    }
}

/// Verified OCI-only build output retained outside runtime state.
#[derive(Debug)]
pub struct VerifiedOciImage {
    /// Exact OCI manifest digest reported and re-verified from the archive.
    pub digest: String,
    /// Rewound verified archive descriptor retained across build-root cleanup.
    pub archive: File,
    /// Verified archive byte size.
    pub size: u64,
    /// Verified manifest layer count.
    pub layers: u32,
}

/// Validates the immutable bounded build definition.
#[allow(clippy::needless_as_bytes)]
fn validate_build_definition(
    definition: &BuildDefinition,
    declared_registries: &BTreeSet<String>,
) -> Result<(), AcquisitionError> {
    if definition.context_ref != EMPTY_BUILD_CONTEXT_REF
        || definition.context_digest != EMPTY_BUILD_CONTEXT_DIGEST
        || definition.dockerfile.is_empty()
        || definition.dockerfile.as_bytes().len() > DOCKERFILE_INPUT_MAX_BYTES
        || definition.dockerfile.contains('\0')
        || definition.time_limit.is_zero()
        || definition.time_limit > BUILD_MAX_TIME
        || definition.output_limit_bytes == 0
        || definition.output_limit_bytes > BUILD_MAX_OUTPUT_BYTES
        || definition.layer_limit == 0
        || definition.layer_limit > BUILD_MAX_LAYERS
        || definition.egress_grants.is_empty()
        || declared_registries.is_empty()
        || declared_registries
            .iter()
            .any(|host| !matches!(host.as_str(), "docker.io" | "ghcr.io"))
    {
        return Err(AcquisitionError::InvalidBuildDefinition);
    }
    let dockerfile_lower = definition.dockerfile.to_ascii_lowercase();
    // The private resolver namespace is never authored Dockerfile content, including comments.
    if dockerfile_lower.contains(RETAINED_PARENT_ALIAS_REPOSITORY) {
        return Err(AcquisitionError::InvalidBuildDefinition);
    }
    for forbidden in [
        "--mount=type=bind",
        "--network=host",
        "--mount=type=secret",
        "--mount=type=ssh",
    ] {
        if dockerfile_lower.contains(forbidden) {
            return Err(AcquisitionError::InvalidBuildDefinition);
        }
    }
    for line in definition.dockerfile.lines() {
        let line = line.trim();
        let lower = line.to_ascii_lowercase();
        if (lower.starts_with("add ") || lower.starts_with("copy --from="))
            && (lower.contains("http://") || lower.contains("https://") || lower.contains("git://"))
        {
            return Err(AcquisitionError::InvalidBuildDefinition);
        }
    }
    for (key, value) in &definition.arguments {
        if !valid_argument_name(key)
            || value.contains(['\0', '\r', '\n'])
            || secret_bearing_name(key)
        {
            return Err(AcquisitionError::InvalidBuildDefinition);
        }
    }
    for grant in &definition.egress_grants {
        validate_egress_grant(grant)?;
    }
    Ok(())
}

/// Renders the closed strict Buildx policy from already validated values.
fn render_policy(
    registries: &BTreeSet<String>,
    grants: &BTreeSet<String>,
    image_refs: &BTreeSet<String>,
    retained_parent_aliases: &BTreeMap<String, String>,
) -> String {
    let mut lines = vec![
        "package docker".to_string(),
        String::new(),
        "default allow := false".into(),
        "default deny_msg := []".into(),
        "default caps := {}".into(),
        String::new(),
        "caps := {\"exec.proxy\": true} if input.env.capsRequest".into(),
        "allow if input.env.capsRequest".into(),
        "allow if input.local".into(),
    ];
    for host in grants.iter().filter(|grant| !grant.starts_with("https://")) {
        let authority = if host.contains(':') {
            host.clone()
        } else {
            format!("{host}:443")
        };
        lines.extend([
            String::new(),
            "allow if {".into(),
            "\tinput.http.schema == \"https\"".into(),
            format!("\tinput.http.host == \"{authority}\""),
            "}".into(),
        ]);
    }
    for host in registries {
        lines.extend([
            String::new(),
            "allow if {".into(),
            format!("\tinput.image.host == \"{host}:443\""),
            "}".into(),
        ]);
    }
    for url in grants.iter().filter(|grant| grant.starts_with("https://")) {
        let endpoint = url
            .strip_prefix("https://")
            .expect("validated HTTPS endpoint");
        let (authority, path) = endpoint
            .split_once('/')
            .expect("validated complete HTTPS endpoint");
        let policy_url = if authority.contains(':') {
            url.clone()
        } else {
            format!("https://{authority}:443/{path}")
        };
        lines.extend([
            String::new(),
            "allow if {".into(),
            format!("\tinput.http.url == \"{policy_url}\""),
            "}".into(),
        ]);
    }
    for reference in image_refs {
        lines.extend([
            String::new(),
            "allow if {".into(),
            format!("\tinput.image.ref == \"{reference}\""),
            "}".into(),
        ]);
    }
    for (alias, digest) in retained_parent_aliases {
        lines.extend([
            String::new(),
            "allow if {".into(),
            format!("\tinput.image.ref == \"{alias}\""),
            format!("\tinput.image.checksum == \"{digest}\""),
            "}".into(),
        ]);
    }
    lines.extend([
        String::new(),
        "deny_msg := [\"source or build egress endpoint is outside the declared ceiling\"] if not allow".into(),
        "decision := {\"allow\": allow, \"deny_msg\": deny_msg, \"caps\": caps}".into(),
        String::new(),
    ]);
    lines.join("\n")
}

/// Returns the deterministic epoch-private resolver alias for one manifest digest.
///
/// # Errors
///
/// Rejects a non-canonical digest before forming a Docker reference.
pub(crate) fn retained_parent_alias(digest: &str) -> Result<String, AcquisitionError> {
    Ok(format!(
        "{RETAINED_PARENT_ALIAS_REPOSITORY}:{}",
        digest_hex(digest)?
    ))
}

/// One exact immutable parent reference, preserving both source spelling and identity.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct ExactFromReference {
    authored: String,
    canonical: String,
    digest: String,
}

/// Extracts exact immutable non-scratch `FROM` references from Dockerfile data.
fn exact_from_references(
    dockerfile: &str,
    declared_registries: &BTreeSet<String>,
) -> Result<BTreeSet<ExactFromReference>, AcquisitionError> {
    let mut references = BTreeSet::new();
    for line in dockerfile.lines() {
        let mut words = line.split_whitespace();
        if !words
            .next()
            .is_some_and(|word| word.eq_ignore_ascii_case("FROM"))
        {
            continue;
        }
        let reference = words
            .find(|word| !word.starts_with("--"))
            .ok_or(AcquisitionError::InvalidBuildDefinition)?;
        if reference.eq_ignore_ascii_case("scratch") {
            continue;
        }
        let parsed =
            Reference::try_from(reference).map_err(|_| AcquisitionError::InvalidBuildDefinition)?;
        let digest = parsed
            .digest()
            .ok_or(AcquisitionError::InvalidBuildDefinition)?;
        validate_digest(digest)?;
        if reference.contains(['\r', '\n', '"']) || !declared_registries.contains(parsed.registry())
        {
            return Err(AcquisitionError::InvalidBuildDefinition);
        }
        references.insert(ExactFromReference {
            authored: reference.to_string(),
            canonical: parsed.whole(),
            digest: digest.to_string(),
        });
    }
    Ok(references)
}

/// Validates an exact hostname or complete HTTPS endpoint grant.
fn validate_egress_grant(value: &str) -> Result<(), AcquisitionError> {
    if value.is_empty()
        || value.contains(['*', '"', '\'', '\\', '\r', '\n', '\0'])
        || value.starts_with('.')
    {
        return Err(AcquisitionError::InvalidBuildDefinition);
    }
    if let Some(endpoint) = value.strip_prefix("https://") {
        let (authority, path) = endpoint
            .split_once('/')
            .ok_or(AcquisitionError::InvalidBuildDefinition)?;
        let host = authority
            .split_once(':')
            .map_or(authority, |(host, _)| host);
        if !valid_hostname(host) || path.is_empty() || path.contains('*') {
            return Err(AcquisitionError::InvalidBuildDefinition);
        }
        if let Some((_, port)) = authority.split_once(':') {
            let port = port
                .parse::<u16>()
                .map_err(|_| AcquisitionError::InvalidBuildDefinition)?;
            if port == 0 {
                return Err(AcquisitionError::InvalidBuildDefinition);
            }
        }
        return Ok(());
    }
    let (host, port) = value
        .split_once(':')
        .map_or((value, None), |(host, port)| (host, Some(port)));
    if value.contains("://")
        || value.contains('/')
        || !valid_hostname(host)
        || port.is_some_and(|port| port.parse::<u16>().ok().is_none_or(|port| port == 0))
    {
        return Err(AcquisitionError::InvalidBuildDefinition);
    }
    Ok(())
}

/// Returns whether a hostname is exact ASCII DNS syntax without suffix shorthand.
fn valid_hostname(value: &str) -> bool {
    value.len() <= 253
        && value.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        })
}

/// Returns whether a build argument name has closed environment-key syntax.
fn valid_argument_name(value: &str) -> bool {
    let mut bytes = value.bytes();
    bytes
        .next()
        .is_some_and(|byte| byte.is_ascii_uppercase() || byte == b'_')
        && bytes.all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
}

/// Rejects build argument names likely to carry credentials.
fn secret_bearing_name(value: &str) -> bool {
    [
        "TOKEN",
        "SECRET",
        "PASSWORD",
        "PASSWD",
        "CREDENTIAL",
        "PRIVATE_KEY",
        "API_KEY",
    ]
    .iter()
    .any(|marker| value.contains(marker))
}

/// Adds a length-delimited field to deterministic lineage hashing.
fn hash_field(hasher: &mut Sha256, value: &[u8]) {
    hasher.update((value.len() as u64).to_be_bytes());
    hasher.update(value);
}

/// Validates a canonical lowercase SHA-256 digest.
fn validate_digest(value: &str) -> Result<(), AcquisitionError> {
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

/// Validates one absolute, traversal-free owner path.
fn validate_owned_path(path: &Path) -> Result<(), AcquisitionError> {
    if path.is_absolute()
        && path.components().all(|component| {
            matches!(
                component,
                Component::RootDir | Component::Normal(_) | Component::Prefix(_)
            )
        })
    {
        Ok(())
    } else {
        Err(AcquisitionError::InvalidBuildDefinition)
    }
}

/// Parses the first numeric semantic version from command output.
fn first_semver(value: &str) -> Option<String> {
    value.split_whitespace().find_map(|word| {
        let candidate = word
            .trim_matches(|character: char| !character.is_ascii_alphanumeric() && character != '.');
        let candidate = candidate.strip_prefix('v').unwrap_or(candidate);
        parse_version(candidate).map(|version| format!("{}.{}.{}", version.0, version.1, version.2))
    })
}

/// Returns whether a semantic version meets a minimum tuple.
fn version_at_least(value: &str, minimum: (u64, u64, u64)) -> bool {
    parse_version(value).is_some_and(|version| version >= minimum)
}

/// Parses the numeric major, minor, and patch prefix.
fn parse_version(value: &str) -> Option<(u64, u64, u64)> {
    let value = value.trim().trim_start_matches('v');
    let mut parts = value.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts
        .next()?
        .split(|character: char| !character.is_ascii_digit())
        .next()?
        .parse()
        .ok()?;
    Some((major, minor, patch))
}

/// Creates a new private directory and missing parents, refusing an unsafe parent.
fn create_private_dir(path: &Path) -> Result<(), AcquisitionError> {
    validate_owned_path(path)?;
    let parent = path
        .parent()
        .filter(|parent| *parent != path)
        .ok_or(AcquisitionError::InvalidBuildDefinition)?;
    if parent.exists() {
        let metadata = fs::symlink_metadata(parent)?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(AcquisitionError::InvalidBuildDefinition);
        }
    } else {
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)?;
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700))?;
    }
    DirBuilder::new().mode(0o700).create(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    Ok(())
}

/// Writes one private generated build input without following an existing path.
fn write_private_file(path: &Path, contents: &[u8]) -> Result<(), AcquisitionError> {
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(contents)?;
    file.sync_all()?;
    Ok(())
}

/// Runs Buildx capability probing bounded by `ExecutionContext` (C7, A10).
fn probe_build_capabilities_cancellable(
    docker_socket: &Path,
    build_root: &Path,
    ctx: &crate::epoch_coordinator::ExecutionContext,
) -> Result<BuildCapabilities, AcquisitionError> {
    validate_owned_path(docker_socket)?;
    let mut buildx = Command::new("/usr/bin/docker");
    buildx
        .args(["buildx", "version"])
        .env("DOCKER_HOST", format!("unix://{}", docker_socket.display()))
        .env_remove("BUILDX_BUILDER");
    let buildx_output = bounded_command_output_cancellable(
        &mut buildx,
        &build_root.join("buildx-version.txt"),
        ctx,
    )?;
    let buildx_version =
        first_semver(&buildx_output).ok_or(AcquisitionError::UnsupportedBuildCapability)?;

    let mut inspect = Command::new("/usr/bin/docker");
    inspect
        .args(["buildx", "inspect", "--bootstrap"])
        .env("DOCKER_HOST", format!("unix://{}", docker_socket.display()))
        .env_remove("BUILDX_BUILDER");
    let inspect_output = bounded_command_output_cancellable(
        &mut inspect,
        &build_root.join("buildx-inspect.txt"),
        ctx,
    )?;
    let buildkit_version = inspect_output
        .lines()
        .find_map(|line| line.trim().strip_prefix("BuildKit version:").map(str::trim))
        .and_then(first_semver)
        .or_else(|| {
            inspect_output
                .lines()
                .find_map(|line| line.trim().strip_prefix("Version:").map(str::trim))
                .and_then(first_semver)
        })
        .ok_or(AcquisitionError::UnsupportedBuildCapability)?;

    let capabilities = BuildCapabilities {
        exec_proxy: version_at_least(&buildkit_version, (0, 31, 0)),
        buildx_version,
        buildkit_version,
    };
    capabilities.preflight()?;
    Ok(capabilities)
}

fn bounded_command_output_cancellable(
    command: &mut Command,
    output_path: &Path,
    ctx: &crate::epoch_coordinator::ExecutionContext,
) -> Result<String, AcquisitionError> {
    ctx.check_gate()
        .map_err(|_| AcquisitionError::UnsupportedBuildCapability)?;
    let output = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(output_path)?;
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::from(output))
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|_| AcquisitionError::UnsupportedBuildCapability)?;
    if !wait_for_child_cancellable(&mut child, ctx)
        .map_err(|_| AcquisitionError::UnsupportedBuildCapability)?
    {
        return Err(AcquisitionError::UnsupportedBuildCapability);
    }
    ctx.check_gate()
        .map_err(|_| AcquisitionError::UnsupportedBuildCapability)?;
    let output = read_bounded_regular_utf8(output_path, OCI_DOCUMENT_MAX_BYTES)
        .map_err(|_| AcquisitionError::UnsupportedBuildCapability)?;
    ctx.check_gate()
        .map_err(|_| AcquisitionError::UnsupportedBuildCapability)?;
    Ok(output)
}

fn kill_child_process_group(child: &mut Child) {
    let pid = child.id() as libc::pid_t;
    if pid > 1 {
        // SAFETY: child was spawned with `.process_group(0)` so its PGID equals its PID.
        let _ = unsafe { libc::kill(-pid, libc::SIGKILL) };
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn wait_for_child_cancellable(
    child: &mut Child,
    ctx: &crate::epoch_coordinator::ExecutionContext,
) -> Result<bool, AcquisitionError> {
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status.success()),
            Ok(None) => {
                if ctx.check_gate().is_err() {
                    kill_child_process_group(child);
                    return Err(AcquisitionError::Backend);
                }
                let rem = ctx.remaining();
                if rem.is_zero() {
                    kill_child_process_group(child);
                    return Err(AcquisitionError::Backend);
                }
                thread::sleep(rem.min(Duration::from_millis(50)));
            }
            Err(_) => {
                kill_child_process_group(child);
                return Err(AcquisitionError::Backend);
            }
        }
    }
}

fn verify_oci_result_cancellable(
    archive_path: &Path,
    metadata_path: &Path,
    output_limit: u64,
    layer_limit: u32,
    ctx: &crate::epoch_coordinator::ExecutionContext,
) -> Result<VerifiedOciImage, AcquisitionError> {
    ctx.check_gate().map_err(|_| AcquisitionError::Backend)?;
    verify_oci_result(archive_path, metadata_path, output_limit, layer_limit, ctx.deadline_at)
}

/// Runs one fixed Docker capability command inside `ExecDeadline`, registering the child process group (D5).
fn bounded_command_output_with_deadline(
    command: &mut Command,
    output_path: &Path,
    deadline: &ExecDeadline,
) -> Result<String, AcquisitionError> {
    deadline
        .check()
        .map_err(|_| AcquisitionError::UnsupportedBuildCapability)?;
    let output = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(output_path)?;
    let child = command
        .stdin(Stdio::null())
        .stdout(Stdio::from(output))
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|_| AcquisitionError::UnsupportedBuildCapability)?;
    let registered = deadline
        .register_child(child, true)
        .map_err(|_| AcquisitionError::UnsupportedBuildCapability)?;
    let status = registered
        .wait_blocking()
        .map_err(|_| AcquisitionError::UnsupportedBuildCapability)?;
    if !status.success() {
        return Err(AcquisitionError::UnsupportedBuildCapability);
    }
    deadline
        .check()
        .map_err(|_| AcquisitionError::UnsupportedBuildCapability)?;
    let output = read_bounded_regular_utf8(output_path, OCI_DOCUMENT_MAX_BYTES)
        .map_err(|_| AcquisitionError::UnsupportedBuildCapability)?;
    deadline
        .check()
        .map_err(|_| AcquisitionError::UnsupportedBuildCapability)?;
    Ok(output)
}

/// Returns the positive duration remaining in one whole-build deadline.
fn remaining_before(deadline: Instant) -> Result<Duration, AcquisitionError> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|remaining| !remaining.is_zero())
        .ok_or(AcquisitionError::Backend)
}

/// Fails when local preparation consumed the complete build deadline.
fn ensure_before(deadline: Instant) -> Result<(), AcquisitionError> {
    remaining_before(deadline).map(|_| ())
}

/// Read-and-seek view that enforces an `ExecDeadline` (cancel + Epoch + virtual clock) around every bounded operation.
struct ExecDeadlineReader<'a, R> {
    inner: &'a mut R,
    deadline: &'a ExecDeadline,
}

impl<'a, R> ExecDeadlineReader<'a, R> {
    fn new(inner: &'a mut R, deadline: &'a ExecDeadline) -> Self {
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
struct DeadlineReader<'a, R> {
    inner: &'a mut R,
    deadline: Instant,
}

impl<'a, R> DeadlineReader<'a, R> {
    fn new(inner: &'a mut R, deadline: Instant) -> Self {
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

/// Verifies one OCI archive, its metadata digest, size, and layer bound under `ExecDeadline`.
fn verify_oci_result_with_deadline(
    archive_path: &Path,
    metadata_path: &Path,
    output_limit: u64,
    layer_limit: u32,
    deadline: &ExecDeadline,
) -> Result<VerifiedOciImage, AcquisitionError> {
    deadline.check().map_err(|_| AcquisitionError::Backend)?;
    let size = fs::metadata(archive_path)?.len();
    if size == 0 || size > output_limit || size > BUILD_MAX_OUTPUT_BYTES {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let metadata = read_bounded_regular_utf8(metadata_path, OCI_DOCUMENT_MAX_BYTES)?;
    let metadata_digest = json_string(&metadata, "containerimage.digest")
        .ok_or(AcquisitionError::InvalidOciResult)?;
    validate_digest(&metadata_digest).map_err(|_| AcquisitionError::InvalidOciResult)?;
    deadline.check().map_err(|_| AcquisitionError::Backend)?;
    let mut archive = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(archive_path)?;
    if !archive.metadata()?.is_file() {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let verified =
        verify_oci_archive_with_deadline(&mut archive, Some(&metadata_digest), deadline)?;
    let digest = verified.digest;
    if digest != metadata_digest {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let layers = verified.layers;
    if layers > layer_limit {
        return Err(AcquisitionError::InvalidOciResult);
    }
    deadline.check().map_err(|_| AcquisitionError::Backend)?;
    Ok(VerifiedOciImage {
        digest,
        archive,
        size,
        layers,
    })
}

/// Verifies one OCI archive, its metadata digest, size, and layer bound.
fn verify_oci_result(
    archive_path: &Path,
    metadata_path: &Path,
    output_limit: u64,
    layer_limit: u32,
    deadline: Instant,
) -> Result<VerifiedOciImage, AcquisitionError> {
    ensure_before(deadline)?;
    let size = fs::metadata(archive_path)?.len();
    if size == 0 || size > output_limit || size > BUILD_MAX_OUTPUT_BYTES {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let metadata =
        read_bounded_regular_utf8_before(metadata_path, OCI_DOCUMENT_MAX_BYTES, deadline)?;
    let metadata_digest = json_string(&metadata, "containerimage.digest")
        .ok_or(AcquisitionError::InvalidOciResult)?;
    validate_digest(&metadata_digest).map_err(|_| AcquisitionError::InvalidOciResult)?;
    let mut archive = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(archive_path)?;
    if !archive.metadata()?.is_file() {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let verified = verify_oci_archive_before(&mut archive, Some(&metadata_digest), deadline)?;
    let digest = verified.digest;
    if digest != metadata_digest {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let layers = verified.layers;
    if layers > layer_limit {
        return Err(AcquisitionError::InvalidOciResult);
    }
    ensure_before(deadline)?;
    Ok(VerifiedOciImage {
        digest,
        archive,
        size,
        layers,
    })
}

/// Returns the verified top-level OCI manifest digest from an archive.
///
/// # Errors
///
/// Rejects malformed archives, missing index/blob members, and blob mismatch.
pub(crate) fn verify_oci_archive<R: Read + Seek>(
    archive: &mut R,
    expected_digest: Option<&str>,
) -> Result<VerifiedArchive, AcquisitionError> {
    let archive_size = archive.seek(SeekFrom::End(0))?;
    if archive_size == 0 || archive_size > IMAGE_ARCHIVE_MAX_BYTES {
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
pub(crate) fn verify_oci_archive_with_deadline<R: Read + Seek>(
    archive: &mut R,
    expected_digest: Option<&str>,
    deadline: &ExecDeadline,
) -> Result<VerifiedArchive, AcquisitionError> {
    let mut bounded = ExecDeadlineReader::new(archive, deadline);
    verify_oci_archive(&mut bounded, expected_digest)
}

/// Verifies one OCI archive while enforcing an absolute caller deadline.
pub(crate) fn verify_oci_archive_before<R: Read + Seek>(
    archive: &mut R,
    expected_digest: Option<&str>,
    deadline: Instant,
) -> Result<VerifiedArchive, AcquisitionError> {
    let mut bounded = DeadlineReader::new(archive, deadline);
    verify_oci_archive(&mut bounded, expected_digest)
}

/// Rejects archive-carried names that could mutate the retained-parent alias namespace.
///
/// # Errors
///
/// Rejects malformed or ambiguous naming metadata and any normalized name in the
/// fixed private retained-parent repository. The reader is rewound on success.
pub(crate) fn verify_raw_import_names<R: Read + Seek>(
    archive: &mut R,
) -> Result<(), AcquisitionError> {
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
                    return Err(AcquisitionError::InvalidOciResult);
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
                    return Err(AcquisitionError::InvalidOciResult);
                }
            }
        }
    }
    archive.seek(SeekFrom::Start(0))?;
    Ok(())
}

/// Verifies raw import names while enforcing an absolute caller deadline.
pub(crate) fn verify_raw_import_names_before<R: Read + Seek>(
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
pub(crate) struct VerifiedArchive {
    digest: String,
    layers: u32,
    manifest_media_type: String,
    config_digest: String,
    members: BTreeMap<String, VerifiedArchiveMember>,
}

/// Exact member identity for one verified OCI image graph projection.
#[derive(Debug, Clone, PartialEq, Eq)]
struct VerifiedArchiveMember {
    size: u64,
    sha256: String,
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

/// Creates one naming-neutral retained-parent archive under the owned build root.
fn create_naming_neutral_oci_archive<R: Read + Seek>(
    archive: &mut R,
    expected_digest: &str,
    output_path: &Path,
    projected_bytes: &mut u64,
    aggregate_limit: u64,
    deadline: Instant,
) -> Result<File, AcquisitionError> {
    if aggregate_limit > IMAGE_ARCHIVE_MAX_BYTES {
        return Err(AcquisitionError::InvalidBuildDefinition);
    }
    let verified = verify_oci_archive_before(archive, Some(expected_digest), deadline)?;
    ensure_before(deadline)?;
    let mut output = OpenOptions::new()
        .create_new(true)
        .read(true)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(output_path)?;
    let layout_bytes = b"{\"imageLayoutVersion\":\"1.0.0\"}\n";
    let manifest = verified
        .members
        .get(&format!("blobs/sha256/{}", digest_hex(&verified.digest)?))
        .ok_or(AcquisitionError::InvalidOciResult)?;
    let index = format!(
        "{{\"schemaVersion\":2,\"manifests\":[{{\"mediaType\":{},\"digest\":{},\"size\":{}}}]}}\n",
        serde_json::to_string(&verified.manifest_media_type)
            .map_err(|_| AcquisitionError::InvalidOciResult)?,
        serde_json::to_string(&verified.digest).map_err(|_| AcquisitionError::InvalidOciResult)?,
        manifest.size,
    );
    append_projected_tar_bytes(
        &mut output,
        "oci-layout",
        layout_bytes,
        projected_bytes,
        aggregate_limit,
        deadline,
    )?;
    append_projected_tar_bytes(
        &mut output,
        "index.json",
        index.as_bytes(),
        projected_bytes,
        aggregate_limit,
        deadline,
    )?;

    let mut remaining = verified.members.keys().cloned().collect::<BTreeSet<_>>();
    let mut layout_seen = false;
    let mut index_seen = false;
    let mut blobs_directory_seen = false;
    let mut sha256_directory_seen = false;
    let mut compatibility_manifest_seen = false;
    let mut bounded_archive = DeadlineReader::new(archive, deadline);
    bounded_archive.seek(SeekFrom::Start(0))?;
    while let Some(header) = next_tar_header(&mut bounded_archive)? {
        if let Some(expected) = verified.members.get(&header.name) {
            if !remaining.remove(&header.name) || !header.regular || header.size != expected.size {
                return Err(AcquisitionError::InvalidOciResult);
            }
            append_projected_tar_header(
                &mut output,
                &header.name,
                header.size,
                projected_bytes,
                aggregate_limit,
                deadline,
            )?;
            let mut hasher = Sha256::new();
            read_member_stream(&mut bounded_archive, header.size, |chunk| {
                hasher.update(chunk);
                write_projected_bytes(
                    &mut output,
                    chunk,
                    projected_bytes,
                    aggregate_limit,
                    deadline,
                )
            })?;
            if format!("sha256:{:x}", hasher.finalize()) != expected.sha256 {
                return Err(AcquisitionError::InvalidOciResult);
            }
            append_projected_tar_padding(
                &mut output,
                header.size,
                projected_bytes,
                aggregate_limit,
                deadline,
            )?;
        } else {
            match header.name.as_str() {
                "oci-layout" => {
                    if layout_seen || !header.regular || header.size > OCI_DOCUMENT_MAX_BYTES as u64
                    {
                        return Err(AcquisitionError::InvalidOciResult);
                    }
                    layout_seen = true;
                }
                "index.json" => {
                    if index_seen || !header.regular || header.size > OCI_DOCUMENT_MAX_BYTES as u64
                    {
                        return Err(AcquisitionError::InvalidOciResult);
                    }
                    index_seen = true;
                }
                "blobs" | "blobs/" => {
                    if blobs_directory_seen || header.regular || header.size != 0 {
                        return Err(AcquisitionError::InvalidOciResult);
                    }
                    blobs_directory_seen = true;
                }
                "blobs/sha256" | "blobs/sha256/" => {
                    if sha256_directory_seen || header.regular || header.size != 0 {
                        return Err(AcquisitionError::InvalidOciResult);
                    }
                    sha256_directory_seen = true;
                }
                "manifest.json" => {
                    if compatibility_manifest_seen
                        || !header.regular
                        || header.size > OCI_DOCUMENT_MAX_BYTES as u64
                    {
                        return Err(AcquisitionError::InvalidOciResult);
                    }
                    compatibility_manifest_seen = true;
                }
                _ => return Err(AcquisitionError::InvalidOciResult),
            }
            read_member_stream(&mut bounded_archive, header.size, |_| Ok(()))?;
        }
        seek_tar_padding(&mut bounded_archive, header.size)?;
    }
    if !layout_seen || !index_seen || !remaining.is_empty() {
        return Err(AcquisitionError::InvalidOciResult);
    }
    write_projected_bytes(
        &mut output,
        &[0_u8; 1024],
        projected_bytes,
        aggregate_limit,
        deadline,
    )?;
    output.sync_all()?;
    output.seek(SeekFrom::Start(0))?;
    let normalized = verify_oci_archive_before(&mut output, Some(expected_digest), deadline)?;
    if normalized.manifest_media_type != verified.manifest_media_type
        || normalized.config_digest != verified.config_digest
        || normalized.members != verified.members
        || normalized.layers != verified.layers
    {
        return Err(AcquisitionError::InvalidOciResult);
    }
    verify_raw_import_names_before(&mut output, deadline)?;
    bounded_archive.seek(SeekFrom::Start(0))?;
    output.seek(SeekFrom::Start(0))?;
    Ok(output)
}

/// Appends one bounded generated tar member to the normalized parent archive.
fn append_projected_tar_bytes(
    output: &mut File,
    name: &str,
    contents: &[u8],
    projected_bytes: &mut u64,
    aggregate_limit: u64,
    deadline: Instant,
) -> Result<(), AcquisitionError> {
    append_projected_tar_header(
        output,
        name,
        contents.len() as u64,
        projected_bytes,
        aggregate_limit,
        deadline,
    )?;
    write_projected_bytes(output, contents, projected_bytes, aggregate_limit, deadline)?;
    append_projected_tar_padding(
        output,
        contents.len() as u64,
        projected_bytes,
        aggregate_limit,
        deadline,
    )
}

/// Appends one deterministic regular-file ustar header under the shared bound.
fn append_projected_tar_header(
    output: &mut File,
    name: &str,
    size: u64,
    projected_bytes: &mut u64,
    aggregate_limit: u64,
    deadline: Instant,
) -> Result<(), AcquisitionError> {
    let header = regular_tar_header(name, size)?;
    write_projected_bytes(output, &header, projected_bytes, aggregate_limit, deadline)
}

/// Appends deterministic zero padding for one generated tar member.
fn append_projected_tar_padding(
    output: &mut File,
    size: u64,
    projected_bytes: &mut u64,
    aggregate_limit: u64,
    deadline: Instant,
) -> Result<(), AcquisitionError> {
    let padding = ((512 - size % 512) % 512) as usize;
    write_projected_bytes(
        output,
        &[0_u8; 512][..padding],
        projected_bytes,
        aggregate_limit,
        deadline,
    )
}

/// Writes one archive slice while enforcing aggregate bytes and the whole deadline.
fn write_projected_bytes(
    output: &mut File,
    contents: &[u8],
    projected_bytes: &mut u64,
    aggregate_limit: u64,
    deadline: Instant,
) -> Result<(), AcquisitionError> {
    ensure_before(deadline)?;
    *projected_bytes = projected_bytes
        .checked_add(contents.len() as u64)
        .filter(|total| *total <= aggregate_limit)
        .ok_or(AcquisitionError::InvalidOciResult)?;
    output.write_all(contents)?;
    Ok(())
}

/// Outcome of importing one verified attempt image into the private Docker backend.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImageBackendImportOutcome {
    AlreadyPresent,
    Imported,
}

/// Classified error from importing one verified attempt image into the private Docker backend.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImageBackendImportError {
    CancelledBeforeContact,
    DeadlineBeforeContact,
    EpochFailedBeforeContact,
    FailedBeforeContact,
    ImportAfterContact,
}

/// Backend contract implemented by L4a's `DockerImageBackend` for `image.acquire` and `image.build` workers.
pub(crate) trait ImageBackendOps: Send + Sync {
    /// Returns the epoch-private Docker socket path bound to this backend.
    fn docker_socket(&self) -> &Path;

    /// Verifies and imports one retained digest into the private daemon under `ExecCtx`.
    /// Implementations must set `backend_contacted = true` immediately before any Docker write.
    fn import_attempt_image_with_ctx(
        &self,
        store: &ImageStore,
        digest: &str,
        ctx: &ExecCtx,
        backend_contacted: &AtomicBool,
    ) -> Result<ImageBackendImportOutcome, ImageBackendImportError>;

    /// Binds one retained parent archive under its private alias in the daemon under `ExecCtx`.
    /// Implementations must set `mutated = true` immediately before any Docker write.
    fn bind_retained_parent_with_ctx(
        &self,
        digest: &str,
        alias: &str,
        content: File,
        ctx: &ExecCtx,
        mutated: &AtomicBool,
    ) -> Result<(), AcquisitionError>;
}

/// Async transport hook that fetches verified inline Dockerfile bytes for `image.build`.
pub(crate) trait BuildInputFetcher: Send + Sync {
    fn fetch_build_input<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        object_id: &'a str,
        dockerfile_digest: &'a str,
        dockerfile_byte_length: u64,
    ) -> Pin<Box<dyn Future<Output = Result<String, &'static str>> + Send + 'a>>;
}

/// Production H2 implementation of `BuildInputFetcher` backed by `nanocore_session::fetch_object_build_input_with_ctx`.
#[derive(Clone)]
pub(crate) struct H2BuildInputFetcher {
    pub authority: String,
    pub sender: h2::client::SendRequest<Bytes>,
}

impl BuildInputFetcher for H2BuildInputFetcher {
    fn fetch_build_input<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        object_id: &'a str,
        dockerfile_digest: &'a str,
        dockerfile_byte_length: u64,
    ) -> Pin<Box<dyn Future<Output = Result<String, &'static str>> + Send + 'a>> {
        let authority = self.authority.clone();
        let mut sender = self.sender.clone();
        Box::pin(async move {
            crate::nanocore_session::fetch_object_build_input_with_ctx(
                ctx,
                &authority,
                &mut sender,
                object_id,
                dockerfile_digest,
                dockerfile_byte_length,
            )
            .await
        })
    }
}

/// Cloneable dependency bundle passed to image attempt workers (D2).
#[derive(Clone)]
pub(crate) struct ImageWorkerDeps {
    pub image_store: ImageStore,
    pub image_backend: Arc<dyn ImageBackendOps>,
    pub persistent_volumes: PersistentVolumeStore,
    pub epoch_root: PathBuf,
    pub run_root: PathBuf,
    pub build_input_fetcher: Option<Arc<dyn BuildInputFetcher>>,
}

fn image_returns_from_loans(loans: AttemptLoans) -> AttemptReturns {
    AttemptReturns {
        sandbox_id: loans.sandbox_id,
        carrier: loans.carrier,
        bridge: loans.bridge,
        late_native_id: None,
        cleanup_facts: None,
    }
}

fn is_canonical_local_image_digest(reference: &str) -> bool {
    reference.strip_prefix("sha256:").is_some_and(|hash| {
        hash.len() == 64
            && hash
                .bytes()
                .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    })
}

fn image_abort_result(
    op: &'static str,
    contacted: bool,
    reason: ExecAbortReason,
    returns: AttemptReturns,
) -> AttemptWorkResult {
    if contacted {
        let what = match (op, reason) {
            ("image.acquire", ExecAbortReason::Cancelled) => {
                "image.acquire cancelled after backend contact"
            }
            ("image.acquire", ExecAbortReason::DeadlineExceeded) => {
                "image.acquire deadline exceeded after backend contact"
            }
            ("image.acquire", ExecAbortReason::EpochFailed) => {
                "image.acquire epoch failed after backend contact"
            }
            ("image.build", ExecAbortReason::Cancelled) => {
                "image.build cancelled during execution"
            }
            ("image.build", ExecAbortReason::DeadlineExceeded) => {
                "image.build deadline exceeded during execution"
            }
            ("image.build", ExecAbortReason::EpochFailed) => {
                "image.build epoch failed during execution"
            }
            (_, ExecAbortReason::Cancelled) => "cancelled_after_contact",
            (_, ExecAbortReason::DeadlineExceeded) => "deadline_exceeded_after_contact",
            (_, ExecAbortReason::EpochFailed) => "epoch_failed_after_contact",
        };
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Unknown {
                what: what.to_string(),
                inspection: "inspect_local_image_store".to_string(),
                detail: None,
            },
            returns,
            residue: AttemptResidue::Unknown,
            proof: None,
        };
    }
    let cause = match (op, reason) {
        ("image.acquire", ExecAbortReason::Cancelled) => "image.acquire cancelled",
        ("image.acquire", ExecAbortReason::DeadlineExceeded) => "image.acquire deadline exceeded",
        ("image.acquire", ExecAbortReason::EpochFailed) => "image.acquire epoch failed",
        ("image.build", ExecAbortReason::Cancelled) => "image.build cancelled",
        ("image.build", ExecAbortReason::DeadlineExceeded) => "image.build deadline exceeded",
        ("image.build", ExecAbortReason::EpochFailed) => "image.build epoch failed",
        (_, ExecAbortReason::Cancelled) => "cancelled",
        (_, ExecAbortReason::DeadlineExceeded) => "deadline_exceeded",
        (_, ExecAbortReason::EpochFailed) => "epoch_failed",
    };
    AttemptWorkResult {
        outcome: ExecutorOutcome::Failed {
            cause: cause.to_string(),
            residue: FailureResidue::None,
            detail: None,
        },
        returns,
        residue: AttemptResidue::None,
        proof: None,
    }
}

/// Attempt worker for `image.acquire` matching frozen L0 `AttemptRuntime::spawn` shape (D2, D5, D6, D8).
pub(crate) async fn run_image_acquire_attempt(
    deps: ImageWorkerDeps,
    grant: AttemptGrant,
    loans: AttemptLoans,
    handle: AttemptHandle,
) -> AttemptWorkResult {
    let returns = image_returns_from_loans(loans);
    let image_reference = match parse_image_spec(&grant.spec) {
        Ok(HostImageObjectSpec::Acquire { image_reference }) => image_reference,
        Ok(_) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "image.acquire worker received non-acquire spec".to_string(),
                    residue: FailureResidue::None,
                    detail: None,
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            };
        }
        Err(reason) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: reason.to_string(),
                    residue: FailureResidue::None,
                    detail: None,
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            };
        }
    };
    if let Err(reason) = grant.ctx.check() {
        return image_abort_result("image.acquire", false, reason, returns);
    }
    let request_id = grant.key.object_id.clone();
    let request = ImageEffectRequest::reference(&request_id, &image_reference);
    if request.validate().is_err() {
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: "image.acquire rejected".to_string(),
                residue: FailureResidue::None,
                detail: None,
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        };
    }
    let acquired_at = match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_secs(),
        Err(_) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "image.acquire clock unavailable".to_string(),
                    residue: FailureResidue::None,
                    detail: None,
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            };
        }
    };
    let digest = if is_canonical_local_image_digest(&image_reference) {
        image_reference
    } else {
        let registries = BTreeSet::from(["docker.io".to_string(), "ghcr.io".to_string()]);
        let acquisition = match RegistryAcquisition::validate(
            AcquisitionTrigger::AuthorizedAttempt,
            &image_reference,
            &registries,
        ) {
            Ok(acquisition) => acquisition,
            Err(_) => {
                return AttemptWorkResult {
                    outcome: ExecutorOutcome::Failed {
                        cause: "image.acquire rejected".to_string(),
                        residue: FailureResidue::None,
                        detail: None,
                    },
                    returns,
                    residue: AttemptResidue::None,
                    proof: None,
                };
            }
        };
        let staging_parent = deps.epoch_root.join("acquisitions");
        let staged_dir = match StagedTempDir::create(&staging_parent, "acquire") {
            Ok(dir) => dir,
            Err(_) => {
                return AttemptWorkResult {
                    outcome: ExecutorOutcome::Failed {
                        cause: "image.acquire staging unavailable".to_string(),
                        residue: FailureResidue::None,
                        detail: None,
                    },
                    returns,
                    residue: AttemptResidue::None,
                    proof: None,
                };
            }
        };
        let staging_path = staged_dir.path().to_path_buf();
        let acquired = acquisition
            .acquire_with_ctx(&grant.ctx, &staging_path, &deps.image_store, acquired_at)
            .await;
        let _ = handle.cleanup(staged_dir);
        if let Err(reason) = grant.ctx.check() {
            return image_abort_result("image.acquire", false, reason, returns);
        }
        match acquired {
            Ok(digest) => digest,
            Err(error) => {
                let reason = error.report_effect_failure(&mut io::stderr().lock());
                return AttemptWorkResult {
                    outcome: ExecutorOutcome::Failed {
                        cause: reason.to_string(),
                        residue: FailureResidue::None,
                        detail: None,
                    },
                    returns,
                    residue: AttemptResidue::None,
                    proof: None,
                };
            }
        }
    };

    let backend_contacted = Arc::new(AtomicBool::new(false));
    let contacted_for_issue = Arc::clone(&backend_contacted);
    let store = deps.image_store.clone();
    let backend = Arc::clone(&deps.image_backend);
    let digest_for_import = digest.clone();
    let ctx_for_import = grant.ctx.clone();
    let disposition = match handle
        .run_blocking("image.acquire.import", move || {
            GuardedMutation::guarded::<std::sync::Mutex<crate::receipt_store::ReceiptStore>, _, _, _, _>(
                &ctx_for_import,
                None,
                None,
                |_ctx| ValidateDecision::Proceed(()),
                move |ctx, ()| {
                    match backend.import_attempt_image_with_ctx(
                        &store,
                        &digest_for_import,
                        ctx,
                        &contacted_for_issue,
                    ) {
                        Ok(_) => IssueResult::Proved {
                            value: Ok(()),
                            settlement: None,
                        },
                        Err(ImageBackendImportError::CancelledBeforeContact) => {
                            IssueResult::Proved {
                                value: Err(Err(ExecAbortReason::Cancelled)),
                                settlement: None,
                            }
                        }
                        Err(ImageBackendImportError::DeadlineBeforeContact) => {
                            IssueResult::Proved {
                                value: Err(Err(ExecAbortReason::DeadlineExceeded)),
                                settlement: None,
                            }
                        }
                        Err(ImageBackendImportError::EpochFailedBeforeContact) => {
                            IssueResult::Proved {
                                value: Err(Err(ExecAbortReason::EpochFailed)),
                                settlement: None,
                            }
                        }
                        Err(ImageBackendImportError::FailedBeforeContact) => IssueResult::Proved {
                            value: Err(Ok("image.acquire import failed")),
                            settlement: None,
                        },
                        Err(ImageBackendImportError::ImportAfterContact) => {
                            if contacted_for_issue.load(Ordering::SeqCst) {
                                IssueResult::Uncertain {
                                    what: "image.acquire import failed after backend contact"
                                        .to_string(),
                                    inspection: "inspect_local_image_store".to_string(),
                                }
                            } else {
                                IssueResult::Proved {
                                    value: Err(Ok("image.acquire import failed")),
                                    settlement: None,
                                }
                            }
                        }
                    }
                },
            )
        })
        .await
    {
        Ok(disposition) => disposition,
        Err(_) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Unknown {
                    what: "image.acquire import task panicked".to_string(),
                    inspection: "inspect_local_image_store".to_string(),
                    detail: None,
                },
                returns,
                residue: AttemptResidue::Unknown,
                proof: None,
            };
        }
    };
    let contacted = backend_contacted.load(Ordering::SeqCst);
    if let Err(reason) = grant.ctx.check() {
        return image_abort_result("image.acquire", contacted, reason, returns);
    }
    match disposition.into_kind() {
        DispositionKind::ProvedOutcome {
            value: Some(Ok(())),
            ..
        } => {
            let evidence = ImageEffectEvidence::new(request.request_id(), &digest);
            if evidence.validate_result_identity(&request_id).is_err() {
                return AttemptWorkResult {
                    outcome: ExecutorOutcome::Failed {
                        cause: "image.acquire result rejected".to_string(),
                        residue: FailureResidue::None,
                        detail: None,
                    },
                    returns,
                    residue: AttemptResidue::None,
                    proof: None,
                };
            }
            AttemptWorkResult {
                outcome: ExecutorOutcome::Succeeded {
                    result: serde_json::json!({ "digest": evidence.resulting_digest() }),
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            }
        }
        DispositionKind::ProvedOutcome {
            value: Some(Err(Err(abort))),
            ..
        } => image_abort_result("image.acquire", false, abort, returns),
        DispositionKind::ProvedOutcome {
            value: Some(Err(Ok(cause))),
            ..
        } => AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: cause.to_string(),
                residue: FailureResidue::None,
                detail: None,
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        },
        DispositionKind::NoIssue {
            abort: Some(reason),
            ..
        } => image_abort_result("image.acquire", false, reason, returns),
        DispositionKind::NoIssue { cause, .. } => AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause,
                residue: FailureResidue::None,
                detail: None,
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        },
        DispositionKind::PendingRecovery {
            what, inspection, ..
        } => AttemptWorkResult {
            outcome: ExecutorOutcome::Unknown {
                what,
                inspection,
                detail: None,
            },
            returns,
            residue: AttemptResidue::Unknown,
            proof: None,
        },
        DispositionKind::EpochFault { reason } => AttemptWorkResult {
            outcome: ExecutorOutcome::Unknown {
                what: reason,
                inspection: "epoch_replacement_required".to_string(),
                detail: None,
            },
            returns,
            residue: AttemptResidue::Unknown,
            proof: None,
        },
        DispositionKind::PartialWork { cause, cleanup_facts, .. } => AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause,
                residue: FailureResidue::Present,
                detail: None,
            },
            returns: AttemptReturns {
                cleanup_facts: Some(cleanup_facts),
                ..returns
            },
            residue: AttemptResidue::Present,
            proof: None,
        },
        DispositionKind::ProvedOutcome { value: None, .. } => AttemptWorkResult {
            outcome: ExecutorOutcome::Unknown {
                what: "image.acquire returned empty outcome".to_string(),
                inspection: "inspect_local_image_store".to_string(),
                detail: None,
            },
            returns,
            residue: AttemptResidue::Unknown,
            proof: None,
        },
    }
}

/// Attempt worker for `image.build` matching frozen L0 `AttemptRuntime::spawn` shape (D2, D5, D6, D8).
pub(crate) async fn run_image_build_attempt(
    deps: ImageWorkerDeps,
    grant: AttemptGrant,
    loans: AttemptLoans,
    handle: AttemptHandle,
) -> AttemptWorkResult {
    let returns = image_returns_from_loans(loans);
    let (
        context_ref,
        context_digest,
        dockerfile_digest,
        dockerfile_byte_length,
        arguments,
        arguments_digest,
        egress_grants,
        layer_limit,
        output_limit_bytes,
        time_limit_seconds,
    ) = match parse_image_spec(&grant.spec) {
        Ok(HostImageObjectSpec::Build {
            context_ref,
            context_digest,
            dockerfile_digest,
            dockerfile_byte_length,
            arguments,
            arguments_digest,
            egress: egress_grants,
            layer_limit,
            output_limit_bytes,
            time_limit_seconds,
        }) => (
            context_ref,
            context_digest,
            dockerfile_digest,
            dockerfile_byte_length,
            arguments,
            arguments_digest,
            egress_grants,
            layer_limit,
            output_limit_bytes,
            time_limit_seconds,
        ),
        Ok(_) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "image.build worker received non-build spec".to_string(),
                    residue: FailureResidue::None,
                    detail: None,
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            };
        }
        Err(reason) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: reason.to_string(),
                    residue: FailureResidue::None,
                    detail: None,
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            };
        }
    };
    if let Err(reason) = grant.ctx.check() {
        return image_abort_result("image.build", false, reason, returns);
    }
    let Some(fetcher) = deps.build_input_fetcher.clone() else {
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: "image.build transport unavailable".to_string(),
                residue: FailureResidue::None,
                detail: None,
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        };
    };
    let request_id = grant.key.object_id.clone();
    let dockerfile = match fetcher
        .fetch_build_input(
            &grant.ctx,
            &request_id,
            &dockerfile_digest,
            dockerfile_byte_length,
        )
        .await
    {
        Ok(content) => content,
        Err(reason) => {
            if let Err(abort) = grant.ctx.check() {
                return image_abort_result("image.build", false, abort, returns);
            }
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: reason.to_string(),
                    residue: FailureResidue::None,
                    detail: None,
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            };
        }
    };
    if let Err(reason) = grant.ctx.check() {
        return image_abort_result("image.build", false, reason, returns);
    }
    let time_limit = Duration::from_secs(time_limit_seconds).min(grant.ctx.remaining());
    let definition = BuildDefinition {
        context_ref,
        context_digest,
        dockerfile,
        arguments: arguments.into_iter().collect(),
        egress_grants: egress_grants
            .into_iter()
            .map(|g| format!("{}:{}", g.host, g.port))
            .collect(),
        time_limit,
        output_limit_bytes,
        layer_limit,
    };
    if definition.context_ref != EMPTY_BUILD_CONTEXT_REF
        || definition.context_digest != EMPTY_BUILD_CONTEXT_DIGEST
    {
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: "image.build context rejected".to_string(),
                residue: FailureResidue::None,
                detail: None,
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        };
    }
    let actual_dockerfile_digest = format!(
        "sha256:{:x}",
        Sha256::digest(definition.dockerfile.as_bytes())
    );
    let canonical_arguments = definition
        .arguments
        .iter()
        .cloned()
        .collect::<BTreeMap<_, _>>();
    let Ok(canonical_bytes) = serde_json::to_vec(&canonical_arguments) else {
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: "image.build arguments rejected".to_string(),
                residue: FailureResidue::None,
                detail: None,
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        };
    };
    let actual_arguments_digest = format!("sha256:{:x}", Sha256::digest(canonical_bytes));
    if dockerfile_digest != actual_dockerfile_digest || arguments_digest != actual_arguments_digest
    {
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: "image.build lineage rejected".to_string(),
                residue: FailureResidue::None,
                detail: None,
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        };
    }
    let request = ImageEffectRequest::build(
        &request_id,
        &definition.context_digest,
        &dockerfile_digest,
        &arguments_digest,
    );
    if request.validate().is_err() {
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: "image.build rejected".to_string(),
                residue: FailureResidue::None,
                detail: None,
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        };
    }
    let staged_parent = match StagedTempDir::create(&deps.run_root.join("acquisitions"), "build") {
        Ok(dir) => dir,
        Err(_) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "image.build staging unavailable".to_string(),
                    residue: FailureResidue::None,
                    detail: None,
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            };
        }
    };
    let build_root = staged_parent.path().join("work");
    let registries = BTreeSet::from(["docker.io".to_string(), "ghcr.io".to_string()]);
    let plan = match BuildPlan::validate(
        definition,
        &registries,
        deps.image_backend.docker_socket(),
        &build_root,
    ) {
        Ok(plan) => plan,
        Err(_) => {
            let _ = handle.cleanup(staged_parent);
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "image.build rejected".to_string(),
                    residue: FailureResidue::None,
                    detail: None,
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            };
        }
    };
    let acquired_at = match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_secs(),
        Err(_) => {
            let _ = handle.cleanup(staged_parent);
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "image.build clock unavailable".to_string(),
                    residue: FailureResidue::None,
                    detail: None,
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            };
        }
    };

    let mutated = Arc::new(AtomicBool::new(false));
    let mutated_for_issue = Arc::clone(&mutated);
    let store = deps.image_store.clone();
    let backend = Arc::clone(&deps.image_backend);
    let request_id_for_evidence = request_id.clone();
    let ctx_for_build = grant.ctx.clone();
    let disposition_res = handle
        .run_blocking("image.build.execute", move || {
            GuardedMutation::guarded::<std::sync::Mutex<crate::receipt_store::ReceiptStore>, _, _, _, _>(
                &ctx_for_build,
                None,
                None,
                |_ctx| ValidateDecision::Proceed(()),
                move |ctx, ()| {
                    let built = plan.execute_and_admit_with_ctx(
                        ctx,
                        &store,
                        acquired_at,
                        &mutated_for_issue,
                        |digest, alias, content, cb_ctx, cb_mutated| {
                            backend.bind_retained_parent_with_ctx(
                                digest, alias, content, cb_ctx, cb_mutated,
                            )
                        },
                    );
                    let digest = match built {
                        Ok(digest) => digest,
                        Err(_) => {
                            let did_mutate = mutated_for_issue.load(Ordering::SeqCst);
                            if let Err(abort) = ctx.check() {
                                if did_mutate {
                                    return IssueResult::Uncertain {
                                        what: match abort {
                                            ExecAbortReason::Cancelled => {
                                                "image.build cancelled during execution"
                                            }
                                            ExecAbortReason::DeadlineExceeded => {
                                                "image.build deadline exceeded during execution"
                                            }
                                            ExecAbortReason::EpochFailed => {
                                                "image.build epoch failed during execution"
                                            }
                                        }
                                        .to_string(),
                                        inspection: "inspect_local_image_store".to_string(),
                                    };
                                }
                                return IssueResult::Proved {
                                    value: Err(Err(abort)),
                                    settlement: None,
                                };
                            }
                            if did_mutate {
                                return IssueResult::Uncertain {
                                    what: "image.build failed".to_string(),
                                    inspection: "inspect_local_image_store".to_string(),
                                };
                            }
                            return IssueResult::Proved {
                                value: Err(Ok("image.build failed")),
                                settlement: None,
                            };
                        }
                    };
                    if backend
                        .import_attempt_image_with_ctx(&store, &digest, ctx, &mutated_for_issue)
                        .is_err()
                    {
                        let did_mutate = mutated_for_issue.load(Ordering::SeqCst);
                        if did_mutate {
                            return IssueResult::Uncertain {
                                what: "image.build import failed".to_string(),
                                inspection: "inspect_local_image_store".to_string(),
                            };
                        }
                        return IssueResult::Proved {
                            value: Err(Ok("image.build import failed")),
                            settlement: None,
                        };
                    }
                    let evidence = ImageEffectEvidence::new(&request_id_for_evidence, &digest);
                    if evidence
                        .validate_result_identity(&request_id_for_evidence)
                        .is_err()
                    {
                        return IssueResult::Proved {
                            value: Err(Ok("image.build result rejected")),
                            settlement: None,
                        };
                    }
                    IssueResult::Proved {
                        value: Ok(evidence.resulting_digest().to_string()),
                        settlement: None,
                    }
                },
            )
        })
        .await;
    let _ = handle.cleanup(staged_parent);
    let disposition = match disposition_res {
        Ok(disposition) => disposition,
        Err(_) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Unknown {
                    what: "image build worker task panicked".to_string(),
                    inspection: "inspect_local_image_store".to_string(),
                    detail: None,
                },
                returns,
                residue: AttemptResidue::Unknown,
                proof: None,
            };
        }
    };
    let did_mutate = mutated.load(Ordering::SeqCst);
    if let Err(reason) = grant.ctx.check() {
        return image_abort_result("image.build", did_mutate, reason, returns);
    }
    match disposition.into_kind() {
        DispositionKind::ProvedOutcome {
            value: Some(Ok(digest)),
            ..
        } => AttemptWorkResult {
            outcome: ExecutorOutcome::Succeeded {
                result: serde_json::json!({ "digest": digest }),
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        },
        DispositionKind::ProvedOutcome {
            value: Some(Err(Err(abort))),
            ..
        } => image_abort_result("image.build", did_mutate, abort, returns),
        DispositionKind::ProvedOutcome {
            value: Some(Err(Ok(cause))),
            ..
        } => {
            if did_mutate {
                AttemptWorkResult {
                    outcome: ExecutorOutcome::Unknown {
                        what: cause.to_string(),
                        inspection: "inspect_local_image_store".to_string(),
                        detail: None,
                    },
                    returns,
                    residue: AttemptResidue::Unknown,
                    proof: None,
                }
            } else {
                AttemptWorkResult {
                    outcome: ExecutorOutcome::Failed {
                        cause: cause.to_string(),
                        residue: FailureResidue::None,
                        detail: None,
                    },
                    returns,
                    residue: AttemptResidue::None,
                    proof: None,
                }
            }
        }
        DispositionKind::NoIssue {
            abort: Some(reason),
            ..
        } => image_abort_result("image.build", false, reason, returns),
        DispositionKind::NoIssue { cause, .. } => AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause,
                residue: FailureResidue::None,
                detail: None,
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        },
        DispositionKind::PendingRecovery {
            what, inspection, ..
        } => AttemptWorkResult {
            outcome: ExecutorOutcome::Unknown {
                what,
                inspection,
                detail: None,
            },
            returns,
            residue: AttemptResidue::Unknown,
            proof: None,
        },
        DispositionKind::EpochFault { reason } => AttemptWorkResult {
            outcome: ExecutorOutcome::Unknown {
                what: reason,
                inspection: "epoch_replacement_required".to_string(),
                detail: None,
            },
            returns,
            residue: AttemptResidue::Unknown,
            proof: None,
        },
        DispositionKind::PartialWork { cause, cleanup_facts, .. } => AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause,
                residue: FailureResidue::Present,
                detail: None,
            },
            returns: AttemptReturns {
                cleanup_facts: Some(cleanup_facts),
                ..returns
            },
            residue: AttemptResidue::Present,
            proof: None,
        },
        DispositionKind::ProvedOutcome { value: None, .. } => AttemptWorkResult {
            outcome: ExecutorOutcome::Unknown {
                what: "image.build returned empty outcome".to_string(),
                inspection: "inspect_local_image_store".to_string(),
                detail: None,
            },
            returns,
            residue: AttemptResidue::Unknown,
            proof: None,
        },
    }
}

/// Attempt worker for `image.inspect` matching frozen L0 `AttemptRuntime::spawn` shape (D2, D5).
pub(crate) async fn run_image_inspect_attempt(
    deps: ImageWorkerDeps,
    grant: AttemptGrant,
    loans: AttemptLoans,
    handle: AttemptHandle,
) -> AttemptWorkResult {
    let returns = image_returns_from_loans(loans);
    let image_digest = match parse_image_spec(&grant.spec) {
        Ok(HostImageObjectSpec::Inspect { image_digest }) => image_digest,
        Ok(_) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "image.inspect worker received non-inspect spec".to_string(),
                    residue: FailureResidue::None,
                    detail: None,
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            };
        }
        Err(reason) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: reason.to_string(),
                    residue: FailureResidue::None,
                    detail: None,
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            };
        }
    };
    if let Err(reason) = grant.ctx.check() {
        return image_abort_result("image.inspect", false, reason, returns);
    }
    let volumes = deps.persistent_volumes;
    let ctx_for_inspect = grant.ctx.clone();
    let inspected = match handle
        .run_blocking("image.inspect", move || {
            volumes.inspect_image_with_ctx(&image_digest, &ctx_for_inspect)
        })
        .await
    {
        Ok(inspected) => inspected,
        Err(_) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "image inspect worker task panicked".to_string(),
                    residue: FailureResidue::None,
                    detail: None,
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            };
        }
    };
    if let Err(reason) = grant.ctx.check() {
        return image_abort_result("image.inspect", false, reason, returns);
    }
    match inspected {
        Ok(layout) => AttemptWorkResult {
            outcome: ExecutorOutcome::Succeeded {
                result: layout.result_json(),
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        },
        Err(reason) => AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: reason.to_string(),
                residue: FailureResidue::None,
                detail: None,
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        },
    }
}

/// Unified dispatcher for image objects (`image.acquire` / `image.build` / `image.inspect`).
pub(crate) async fn run_image_attempt(
    deps: ImageWorkerDeps,
    grant: AttemptGrant,
    loans: AttemptLoans,
    handle: AttemptHandle,
) -> AttemptWorkResult {
    match parse_image_spec(&grant.spec) {
        Ok(HostImageObjectSpec::Acquire { .. }) => {
            run_image_acquire_attempt(deps, grant, loans, handle).await
        }
        Ok(HostImageObjectSpec::Build { .. }) => {
            run_image_build_attempt(deps, grant, loans, handle).await
        }
        Ok(HostImageObjectSpec::Inspect { .. }) => {
            run_image_inspect_attempt(deps, grant, loans, handle).await
        }
        Err(reason) => AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: reason.to_string(),
                residue: FailureResidue::None,
                detail: None,
            },
            returns: image_returns_from_loans(loans),
            residue: AttemptResidue::None,
            proof: None,
        },
    }
}

#[cfg(test)]
/// Byte-slice adapter retained only for compact test fixtures.
pub(crate) fn oci_manifest_digest(content: &[u8]) -> Result<String, AcquisitionError> {
    let mut archive = std::io::Cursor::new(content);
    verify_oci_archive(&mut archive, None).map(|verified| verified.digest)
}

/// Verifies all referenced blobs in one streaming archive pass.
fn verify_descriptor_members<R: Read + Seek>(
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

/// Archives one verified minimal layout in the fixed uncompressed OCI tar shape.
fn archive_registry_layout(
    staging_root: &Path,
    manifest_digest: &str,
    descriptor_sizes: &BTreeMap<String, u64>,
) -> Result<File, AcquisitionError> {
    let mut members = vec!["oci-layout".to_string(), "index.json".to_string()];
    members.push(format!("blobs/sha256/{}", digest_hex(manifest_digest)?));
    members.extend(
        descriptor_sizes
            .keys()
            .map(|digest| digest_hex(digest).map(|stem| format!("blobs/sha256/{stem}")))
            .collect::<Result<Vec<_>, _>>()?,
    );
    let archive_path = staging_root.join("result.oci.tar");
    let mut archive = OpenOptions::new()
        .create_new(true)
        .read(true)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&archive_path)?;
    let mut archive_size = 0_u64;
    for member in members {
        append_tar_file(
            &mut archive,
            &staging_root.join(&member),
            &member,
            &mut archive_size,
        )?;
    }
    archive_size = archive_size
        .checked_add(1024)
        .filter(|size| *size <= IMAGE_ARCHIVE_MAX_BYTES)
        .ok_or(AcquisitionError::InvalidOciResult)?;
    archive.write_all(&[0_u8; 1024])?;
    archive.sync_all()?;
    sync_dir(staging_root)?;
    archive.seek(SeekFrom::Start(0))?;
    debug_assert_eq!(archive.metadata()?.len(), archive_size);
    Ok(archive)
}

#[cfg(test)]
fn archived_layout_digest(
    staging_root: &Path,
    manifest_digest: &str,
    descriptor_sizes: &BTreeMap<String, u64>,
) -> Result<String, AcquisitionError> {
    let mut archive = archive_registry_layout(staging_root, manifest_digest, descriptor_sizes)?;
    fs::remove_file(staging_root.join("result.oci.tar"))?;
    verify_oci_archive(&mut archive, None).map(|verified| verified.digest)
}

/// Appends one regular file to a deterministic ustar archive in bounded chunks.
fn append_tar_file(
    archive: &mut File,
    source_path: &Path,
    name: &str,
    archive_size: &mut u64,
) -> Result<(), AcquisitionError> {
    if !name.is_ascii() || name.len() > 100 {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let mut source = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(source_path)?;
    let metadata = source.metadata()?;
    if !metadata.is_file() {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let contents_len = metadata.len();
    let required = 512_u64
        .checked_add(contents_len)
        .and_then(|size| size.checked_add((512 - contents_len % 512) % 512))
        .ok_or(AcquisitionError::InvalidOciResult)?;
    *archive_size = archive_size
        .checked_add(required)
        .filter(|size| *size <= IMAGE_ARCHIVE_MAX_BYTES)
        .ok_or(AcquisitionError::InvalidOciResult)?;
    let header = regular_tar_header(name, contents_len)?;
    archive.write_all(&header)?;
    let copied = copy_reader(&mut source, archive, contents_len)?;
    if copied != contents_len {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let padding = ((512 - contents_len % 512) % 512) as usize;
    archive.write_all(&[0_u8; 512][..padding])?;
    Ok(())
}

/// Encodes one deterministic regular-file ustar header.
fn regular_tar_header(name: &str, contents_len: u64) -> Result<[u8; 512], AcquisitionError> {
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

/// Encodes one bounded ustar numeric field.
fn write_tar_octal(field: &mut [u8], value: u64) -> Result<(), AcquisitionError> {
    let encoded = format!("{value:0width$o}\0", width = field.len() - 1);
    if encoded.len() != field.len() {
        return Err(AcquisitionError::InvalidOciResult);
    }
    field.copy_from_slice(encoded.as_bytes());
    Ok(())
}

struct TarHeader {
    name: String,
    size: u64,
    regular: bool,
}

/// Reads one bounded regular member while seeking past all unrelated payloads.
fn read_bounded_tar_member<R: Read + Seek>(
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
fn next_tar_header<R: Read>(archive: &mut R) -> Result<Option<TarHeader>, AcquisitionError> {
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
    if size > IMAGE_ARCHIVE_MAX_BYTES {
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

fn tar_octal(bytes: &[u8]) -> Result<u64, AcquisitionError> {
    let value = tar_text(bytes)?;
    let value = value.trim();
    if value.is_empty() || !value.bytes().all(|byte| matches!(byte, b'0'..=b'7')) {
        return Err(AcquisitionError::InvalidOciResult);
    }
    u64::from_str_radix(value, 8).map_err(|_| AcquisitionError::InvalidOciResult)
}

fn read_member_stream<R: Read>(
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

fn read_archive_exact<R: Read>(reader: &mut R, buffer: &mut [u8]) -> Result<(), AcquisitionError> {
    reader.read_exact(buffer).map_err(|error| {
        if error.kind() == io::ErrorKind::UnexpectedEof {
            AcquisitionError::InvalidOciResult
        } else {
            AcquisitionError::from(error)
        }
    })
}

fn seek_tar_padding<R: Read>(reader: &mut R, size: u64) -> Result<(), AcquisitionError> {
    let padding = (512 - size % 512) % 512;
    read_member_stream(reader, padding, |_| Ok(()))
}

fn copy_reader<R: Read, W: Write>(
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
fn tar_text(bytes: &[u8]) -> Result<String, AcquisitionError> {
    let end = bytes
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(bytes.len());
    String::from_utf8(bytes[..end].to_vec()).map_err(|_| AcquisitionError::InvalidOciResult)
}

fn sync_dir(path: &Path) -> Result<(), AcquisitionError> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?
        .sync_all()?;
    Ok(())
}

fn read_bounded_regular_utf8(path: &Path, limit: usize) -> Result<String, AcquisitionError> {
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > limit as u64 {
        return Err(AcquisitionError::InvalidOciResult);
    }
    read_bounded_utf8(&mut file, metadata.len(), limit)
}

/// Reads one bounded regular UTF-8 file before an absolute deadline.
fn read_bounded_regular_utf8_before(
    path: &Path,
    limit: usize,
    deadline: Instant,
) -> Result<String, AcquisitionError> {
    ensure_before(deadline)?;
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?;
    ensure_before(deadline)?;
    let metadata = file.metadata()?;
    ensure_before(deadline)?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > limit as u64 {
        return Err(AcquisitionError::InvalidOciResult);
    }
    let mut bounded = DeadlineReader::new(&mut file, deadline);
    read_bounded_utf8(&mut bounded, metadata.len(), limit)
}

/// Reads an already-sized bounded UTF-8 document from its current position.
fn read_bounded_utf8<R: Read>(
    reader: &mut R,
    size: u64,
    limit: usize,
) -> Result<String, AcquisitionError> {
    let capacity = usize::try_from(size).map_err(|_| AcquisitionError::InvalidOciResult)?;
    let mut bytes = Vec::with_capacity(capacity);
    Read::by_ref(reader)
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() != capacity {
        return Err(AcquisitionError::InvalidOciResult);
    }
    String::from_utf8(bytes).map_err(|_| AcquisitionError::InvalidOciResult)
}

/// Produces one compact OCI archive for cross-module store tests.
#[cfg(test)]
pub(crate) fn test_oci_archive(payload: &[u8]) -> Vec<u8> {
    let config = format!(
        "{{\"architecture\":\"arm64\",\"os\":\"linux\",\"label\":\"{:x}\"}}",
        Sha256::digest(payload)
    );
    let layer = if payload.is_empty() {
        b"layer".as_slice()
    } else {
        payload
    };
    let config_digest = format!("sha256:{:x}", Sha256::digest(config.as_bytes()));
    let layer_digest = format!("sha256:{:x}", Sha256::digest(layer));
    let manifest = format!(
        "{{\"schemaVersion\":2,\"mediaType\":\"application/vnd.oci.image.manifest.v1+json\",\"config\":{{\"mediaType\":\"application/vnd.oci.image.config.v1+json\",\"digest\":\"{config_digest}\",\"size\":{}}},\"layers\":[{{\"mediaType\":\"application/vnd.oci.image.layer.v1.tar\",\"digest\":\"{layer_digest}\",\"size\":{}}}]}}",
        config.len(),
        layer.len(),
    );
    let manifest_digest = format!("sha256:{:x}", Sha256::digest(manifest.as_bytes()));
    let index = format!(
        "{{\"schemaVersion\":2,\"manifests\":[{{\"mediaType\":\"application/vnd.oci.image.manifest.v1+json\",\"digest\":\"{manifest_digest}\",\"size\":{}}}]}}",
        manifest.len(),
    );
    let mut archive = Vec::new();
    append_test_tar_member(
        &mut archive,
        "oci-layout",
        b"{\"imageLayoutVersion\":\"1.0.0\"}\n",
    );
    append_test_tar_member(&mut archive, "index.json", index.as_bytes());
    append_test_tar_member(
        &mut archive,
        &format!("blobs/sha256/{}", digest_hex(&manifest_digest).unwrap()),
        manifest.as_bytes(),
    );
    append_test_tar_member(
        &mut archive,
        &format!("blobs/sha256/{}", digest_hex(&config_digest).unwrap()),
        config.as_bytes(),
    );
    append_test_tar_member(
        &mut archive,
        &format!("blobs/sha256/{}", digest_hex(&layer_digest).unwrap()),
        layer,
    );
    archive.extend_from_slice(&[0_u8; 1024]);
    archive
}

#[cfg(test)]
fn append_test_tar_member(archive: &mut Vec<u8>, name: &str, contents: &[u8]) {
    append_test_tar_entry(archive, name, contents, b'0');
}

#[cfg(test)]
fn append_test_tar_directory(archive: &mut Vec<u8>, name: &str) {
    append_test_tar_entry(archive, name, &[], b'5');
}

#[cfg(test)]
fn append_test_tar_entry(archive: &mut Vec<u8>, name: &str, contents: &[u8], type_flag: u8) {
    let mut header = [0_u8; 512];
    header[..name.len()].copy_from_slice(name.as_bytes());
    write_tar_octal(&mut header[100..108], 0o600).unwrap();
    write_tar_octal(&mut header[108..116], 0).unwrap();
    write_tar_octal(&mut header[116..124], 0).unwrap();
    write_tar_octal(&mut header[124..136], contents.len() as u64).unwrap();
    write_tar_octal(&mut header[136..148], 0).unwrap();
    header[148..156].fill(b' ');
    header[156] = type_flag;
    header[257..263].copy_from_slice(b"ustar\0");
    header[263..265].copy_from_slice(b"00");
    let checksum = header.iter().map(|byte| u64::from(*byte)).sum::<u64>();
    header[148..156].copy_from_slice(format!("{checksum:06o}\0 ").as_bytes());
    archive.extend_from_slice(&header);
    archive.extend_from_slice(contents);
    archive.resize(archive.len() + ((512 - contents.len() % 512) % 512), 0);
}

/// Projects an index archive onto the host platform manifest, or keeps a manifest archive.
///
/// # Errors
///
/// Returns a named selection error when the index has no single host platform, and
/// the existing digest or OCI errors for a malformed archive.
pub(crate) fn resolve_import_archive<R: Read + Seek>(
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
pub(crate) fn import_projection_size(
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
                .filter(|total| *total <= IMAGE_ARCHIVE_MAX_BYTES)
                .ok_or(AcquisitionError::InvalidOciResult)
        })
}

/// Streams one selected archive directly into the store's already attributed staging file.
///
/// Rechecks referenced bytes while copying so a changed source cannot be published.
pub(crate) fn write_import_projection<R: Read + Seek>(
    source: &mut R,
    output: &mut File,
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

/// In-process registry documents used by acquisition tests.
#[cfg(test)]
struct RegistryFixture {
    manifests: BTreeMap<String, Vec<u8>>,
    blobs: BTreeMap<String, Vec<u8>>,
    blob_downloads: u64,
    manifest_fetches: BTreeMap<String, u64>,
    manifest_gate: Option<(Duration, tokio::sync::oneshot::Sender<()>)>,
}

#[cfg(test)]
static REGISTRY_FIXTURE: std::sync::Mutex<Option<RegistryFixture>> = std::sync::Mutex::new(None);

/// Installs manifest and blob bytes for one acquisition test.
#[cfg(test)]
fn install_registry_fixture(
    manifests: BTreeMap<String, Vec<u8>>,
    blobs: BTreeMap<String, Vec<u8>>,
) {
    *REGISTRY_FIXTURE.lock().expect("registry fixture lock") = Some(RegistryFixture {
        manifests,
        blobs,
        blob_downloads: 0,
        manifest_fetches: BTreeMap::new(),
        manifest_gate: None,
    });
}

/// Removes the acquisition test registry.
#[cfg(test)]
fn clear_registry_fixture() {
    *REGISTRY_FIXTURE.lock().expect("registry fixture lock") = None;
}

#[cfg(test)]
/// Reports how many blob bodies the fixture has served.
fn registry_fixture_blob_downloads() -> u64 {
    REGISTRY_FIXTURE
        .lock()
        .expect("registry fixture lock")
        .as_ref()
        .map(|fixture| fixture.blob_downloads)
        .unwrap_or(0)
}

/// Reports how many times one manifest digest was served.
#[cfg(test)]
fn registry_fixture_manifest_fetches(digest: &str) -> u64 {
    REGISTRY_FIXTURE
        .lock()
        .expect("registry fixture lock")
        .as_ref()
        .and_then(|fixture| fixture.manifest_fetches.get(digest).copied())
        .unwrap_or(0)
}

#[cfg(test)]
fn fixture_active() -> bool {
    REGISTRY_FIXTURE
        .lock()
        .expect("registry fixture lock")
        .is_some()
}

#[cfg(test)]
fn fixture_manifest(digest: &str) -> Result<(Vec<u8>, Duration), AcquisitionError> {
    let mut fixture_lock = REGISTRY_FIXTURE.lock().expect("registry fixture lock");
    let fixture = fixture_lock
        .as_mut()
        .ok_or(AcquisitionError::InvalidOciResult)?;
    let bytes = fixture
        .manifests
        .get(digest)
        .cloned()
        .ok_or(AcquisitionError::InvalidOciResult)?;
    *fixture
        .manifest_fetches
        .entry(digest.to_string())
        .or_insert(0) += 1;
    let delay = fixture
        .manifest_gate
        .take()
        .map_or(Duration::ZERO, |(delay, entered)| {
            entered.send(()).expect("manifest observer");
            delay
        });
    Ok((bytes, delay))
}

#[cfg(test)]
fn fixture_blob(digest: &str, expected_size: u64) -> Result<Vec<u8>, AcquisitionError> {
    let mut fixture_lock = REGISTRY_FIXTURE.lock().expect("registry fixture lock");
    let fixture = fixture_lock
        .as_mut()
        .ok_or(AcquisitionError::InvalidOciResult)?;
    let bytes = fixture
        .blobs
        .get(digest)
        .cloned()
        .ok_or(AcquisitionError::InvalidOciResult)?;
    if bytes.len() as u64 != expected_size {
        return Err(AcquisitionError::InvalidOciResult);
    }
    fixture.blob_downloads += 1;
    Ok(bytes)
}

/// Extracts one JSON string field from trusted-size generated OCI JSON.
fn json_string(input: &str, key: &str) -> Option<String> {
    serde_json::from_str::<serde_json::Value>(input)
        .ok()?
        .get(key)?
        .as_str()
        .map(str::to_string)
}

#[cfg(all(test, target_os = "linux"))]
pub(crate) use tests::session_registry;

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, BTreeSet};
    use std::fs::{self, File};
    use std::io::{self, Cursor, Read, Seek, SeekFrom};
    use std::os::unix::fs::{PermissionsExt, symlink};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, Instant};

    use sha2::{Digest, Sha256};

    use super::{
        AcquisitionError, AcquisitionTrigger, BUILD_MAX_OUTPUT_BYTES, BUILD_MAX_TIME,
        BuildCapabilities, BuildDefinition, BuildPlan, ImageEffectEvidence, ImageEffectRequest,
        RegistryAcquisition, acquisition_error_for_store, archived_layout_digest,
        clear_registry_fixture, install_registry_fixture, retained_store_read,
        select_host_platform_manifest, stage_registry_layout,
    };
    #[cfg(target_os = "linux")]
    use super::{
        ResolvedImport, host_oci_platform, registry_fixture_blob_downloads,
        registry_fixture_manifest_fetches, resolve_import_archive,
    };
    #[cfg(target_os = "linux")]
    use crate::image_store::StoreError;
    use crate::image_store::{ImageStore, StoreLineage};

    static NEXT_TEST_ROOT: AtomicU64 = AtomicU64::new(0);
    // Fixture installation and cleanup must not overlap between acquisition tests.
    static REGISTRY_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    const EMPTY_CONTEXT_REF: &str = "build-context://empty/v1";
    const EMPTY_CONTEXT_DIGEST: &str =
        "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

    struct SlowReader {
        inner: Cursor<Vec<u8>>,
        delay: Duration,
    }

    impl Read for SlowReader {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            std::thread::sleep(self.delay);
            self.inner.read(buffer)
        }
    }

    impl Seek for SlowReader {
        fn seek(&mut self, position: SeekFrom) -> io::Result<u64> {
            self.inner.seek(position)
        }
    }

    /// Returns the canonical SHA-256 image address for fixture bytes.
    fn digest(bytes: &[u8]) -> String {
        format!("sha256:{:x}", Sha256::digest(bytes))
    }

    /// Collects exact string constants used by one generated Rego equality field.
    fn exact_rego_values(policy: &str, field: &str) -> BTreeSet<String> {
        let prefix = format!("{field} == \"");
        policy
            .lines()
            .filter_map(|line| {
                let (_, value) = line.split_once(&prefix)?;
                let value = value.trim().strip_suffix('"')?;
                Some(value.to_string())
            })
            .collect()
    }

    /// Returns one process-unique temporary root without adding a fixture dependency.
    fn test_root(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "openkit-wp3b-{label}-{}-{}",
            std::process::id(),
            NEXT_TEST_ROOT.fetch_add(1, Ordering::Relaxed)
        ))
    }

    /// Opens one isolated retained image store.
    fn open_store(root: &Path) -> ImageStore {
        ImageStore::open(
            root.join("store"),
            root.join("epoch"),
            &[root.join("credentials")],
        )
        .expect("safe fixture store")
    }

    /// Admits one compact real OCI archive and returns its exact manifest digest.
    fn admit_archive(store: &ImageStore, root: &Path, archive: &[u8], label: &str) -> String {
        let digest = super::oci_manifest_digest(archive).expect("valid OCI fixture");
        let archive_path = root.join(format!("{label}.oci.tar"));
        fs::write(&archive_path, archive).expect("write OCI fixture");
        store
            .admit_oci_file(
                &digest,
                File::open(archive_path).expect("open OCI fixture"),
                StoreLineage::LocalArchive(digest.clone()),
                1,
            )
            .expect("admit OCI fixture");
        digest
    }

    /// Rewrites the first fixture header and restores its ustar checksum.
    fn rewrite_first_tar_header(archive: &mut [u8], name: &str, type_flag: u8) {
        assert!(name.len() <= 100);
        archive[..100].fill(0);
        archive[..name.len()].copy_from_slice(name.as_bytes());
        archive[156] = type_flag;
        archive[148..156].fill(b' ');
        let checksum = archive[..512]
            .iter()
            .map(|byte| u64::from(*byte))
            .sum::<u64>();
        archive[148..156].copy_from_slice(format!("{checksum:06o}\0 ").as_bytes());
    }

    /// Replaces one fixture member while preserving a complete bounded ustar archive.
    fn replace_tar_member(archive: &[u8], wanted: &str, replacement: &[u8]) -> Vec<u8> {
        let mut input = Cursor::new(archive);
        let mut output = Vec::new();
        let mut replaced = false;
        while let Some(header) = super::next_tar_header(&mut input).expect("valid fixture header") {
            let mut contents = Vec::new();
            super::read_member_stream(&mut input, header.size, |chunk| {
                contents.extend_from_slice(chunk);
                Ok(())
            })
            .expect("read fixture member");
            super::seek_tar_padding(&mut input, header.size).expect("fixture padding");
            if header.name == wanted {
                assert!(!replaced, "fixture member is unique");
                super::append_test_tar_entry(&mut output, wanted, replacement, b'0');
                replaced = true;
            } else {
                super::append_test_tar_entry(
                    &mut output,
                    &header.name,
                    &contents,
                    if header.regular { b'0' } else { b'5' },
                );
            }
        }
        assert!(replaced, "fixture member exists");
        output.extend_from_slice(&[0_u8; 1024]);
        output
    }

    /// Returns one accepted build definition using the exact supplied Dockerfile.
    fn build_definition(dockerfile: String) -> BuildDefinition {
        BuildDefinition {
            context_ref: EMPTY_CONTEXT_REF.into(),
            context_digest: EMPTY_CONTEXT_DIGEST.into(),
            dockerfile,
            arguments: vec![],
            egress_grants: BTreeSet::from(["registry.npmjs.org".to_string()]),
            time_limit: Duration::from_secs(600),
            output_limit_bytes: 1024,
            layer_limit: 4,
        }
    }

    /// Returns every regular file in one generated OCI layout as a relative path.
    fn layout_files(root: &Path) -> BTreeSet<String> {
        fn visit(root: &Path, directory: &Path, files: &mut BTreeSet<String>) {
            for entry in fs::read_dir(directory).expect("read OCI layout directory") {
                let path = entry.expect("read OCI layout entry").path();
                if path.is_dir() {
                    visit(root, &path, files);
                } else {
                    files.insert(
                        path.strip_prefix(root)
                            .expect("layout-relative path")
                            .to_string_lossy()
                            .into_owned(),
                    );
                }
            }
        }

        let mut files = BTreeSet::new();
        visit(root, root, &mut files);
        files
    }

    /// Reads one top-level JSON string field without constraining whitespace or ordering.
    fn json_string_field<'a>(document: &'a str, field: &str) -> Option<&'a str> {
        let marker = format!("\"{field}\"");
        let (_, tail) = document.split_once(&marker)?;
        let (_, tail) = tail.split_once(':')?;
        let tail = tail.trim_start().strip_prefix('"')?;
        tail.split_once('"').map(|(value, _)| value)
    }

    /// Builds raw image-manifest bytes whose formatting must survive staging unchanged.
    fn raw_image_manifest(
        media_type: &str,
        config_digest: &str,
        config_size: usize,
        layer_digest: &str,
        layer_size: usize,
    ) -> Vec<u8> {
        format!(
            "{{\n  \"schemaVersion\": 2,\n  \"mediaType\": \"{media_type}\",\n  \"config\": {{ \"mediaType\": \"application/vnd.oci.image.config.v1+json\", \"digest\": \"{config_digest}\", \"size\": {config_size} }},\n  \"layers\": [{{ \"mediaType\": \"application/vnd.oci.image.layer.v1.tar\", \"digest\": \"{layer_digest}\", \"size\": {layer_size} }}]\n}}"
        )
        .into_bytes()
    }

    #[test]
    fn wp3b_acquisition_accepts_only_two_triggers_and_declared_digest_registries() {
        assert_eq!(
            AcquisitionTrigger::parse("deployment-maintenance"),
            Ok(AcquisitionTrigger::DeploymentMaintenance)
        );
        assert_eq!(
            AcquisitionTrigger::parse("authorized-attempt"),
            Ok(AcquisitionTrigger::AuthorizedAttempt)
        );
        for rejected in ["sandbox", "worker", "gateway", "backend", "readiness", ""] {
            assert!(
                AcquisitionTrigger::parse(rejected).is_err(),
                "accepted {rejected}"
            );
        }

        let content = b"registry image archive";
        let exact_digest = digest(content);
        let declared = BTreeSet::from(["docker.io".to_string(), "ghcr.io".to_string()]);
        for reference in [
            format!("docker.io/library/alpine@{exact_digest}"),
            format!("ghcr.io/openkit/worker@{exact_digest}"),
        ] {
            let acquisition = RegistryAcquisition::validate(
                AcquisitionTrigger::AuthorizedAttempt,
                &reference,
                &declared,
            )
            .expect("declared digest reference");
            assert_eq!(
                acquisition.verify_content(content),
                Ok(exact_digest.clone())
            );
            assert_eq!(
                acquisition.verify_content(b"mismatch"),
                Err(AcquisitionError::DigestMismatch)
            );
        }

        for rejected in [
            "docker.io/library/alpine:latest".to_string(),
            "ghcr.io/openkit/worker:v1".to_string(),
            format!("quay.io/openkit/worker@{exact_digest}"),
            format!("registry.internal/openkit/worker@{exact_digest}"),
        ] {
            assert!(
                RegistryAcquisition::validate(
                    AcquisitionTrigger::AuthorizedAttempt,
                    &rejected,
                    &declared,
                )
                .is_err(),
                "accepted undeclared or mutable reference {rejected}"
            );
        }
    }

    #[test]
    fn wp3b_registry_staging_preserves_manifest_and_fails_before_admission() {
        let declared = BTreeSet::from(["docker.io".to_string(), "ghcr.io".to_string()]);
        let placeholder_digest = digest(b"placeholder");
        for rejected in [
            "docker.io/library/alpine:latest".to_string(),
            format!("ghcr.io/openkit/worker?token=secret@{placeholder_digest}"),
            format!("ghcr.io/user:secret@openkit/worker@{placeholder_digest}"),
            format!("registry.internal/openkit/worker@{placeholder_digest}"),
        ] {
            assert!(
                RegistryAcquisition::validate(
                    AcquisitionTrigger::AuthorizedAttempt,
                    &rejected,
                    &declared,
                )
                .is_err(),
                "accepted tag, credentials, or private registry: {rejected}"
            );
        }

        let root = test_root("registry-staging");
        let backend_canary = root.join("epoch-backend/canary");
        let store_canary = root.join("image-store/canary");
        fs::create_dir_all(backend_canary.parent().expect("backend canary parent"))
            .expect("create backend canary parent");
        fs::create_dir_all(store_canary.parent().expect("store canary parent"))
            .expect("create store canary parent");
        fs::write(&backend_canary, b"not-called").expect("write backend canary");
        fs::write(&store_canary, b"not-admitted").expect("write store canary");

        let config = br#"{"architecture":"amd64","os":"linux"}"#;
        let layer = b"exact compressed layer bytes";
        let config_digest = digest(config);
        let layer_digest = digest(layer);
        for (index, (reference_name, media_type)) in [
            (
                "docker.io/library/alpine",
                "application/vnd.docker.distribution.manifest.v2+json",
            ),
            (
                "ghcr.io/openkit/worker",
                "application/vnd.oci.image.manifest.v1+json",
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let raw_manifest = raw_image_manifest(
                media_type,
                &config_digest,
                config.len(),
                &layer_digest,
                layer.len(),
            );
            let manifest_digest = digest(&raw_manifest);
            let acquisition = RegistryAcquisition::validate(
                AcquisitionTrigger::AuthorizedAttempt,
                &format!("{reference_name}@{manifest_digest}"),
                &declared,
            )
            .expect("anonymous exact-digest public-registry acquisition");
            let layout = root.join(format!("success-{index}"));
            stage_registry_layout(
                &acquisition,
                &raw_manifest,
                &[
                    (config_digest.as_str(), config.as_slice()),
                    (layer_digest.as_str(), layer.as_slice()),
                ],
                &layout,
            )
            .expect("verified image manifest stages as an OCI layout");

            let manifest_hex = manifest_digest
                .strip_prefix("sha256:")
                .expect("canonical manifest digest");
            assert_eq!(
                fs::read(layout.join(format!("blobs/sha256/{manifest_hex}")))
                    .expect("read staged manifest"),
                raw_manifest,
                "registry manifest bytes were reserialized"
            );
            assert_eq!(
                layout_files(&layout),
                BTreeSet::from([
                    "oci-layout".to_string(),
                    "index.json".to_string(),
                    format!("blobs/sha256/{manifest_hex}"),
                    format!(
                        "blobs/sha256/{}",
                        config_digest.strip_prefix("sha256:").unwrap()
                    ),
                    format!(
                        "blobs/sha256/{}",
                        layer_digest.strip_prefix("sha256:").unwrap()
                    ),
                ])
            );
            let index_document =
                fs::read_to_string(layout.join("index.json")).expect("read OCI index");
            assert_eq!(
                json_string_field(&index_document, "digest"),
                Some(manifest_digest.as_str())
            );
            assert_eq!(index_document.matches("\"digest\"").count(), 1);
            let descriptor_sizes = BTreeMap::from([
                (config_digest.clone(), config.len() as u64),
                (layer_digest.clone(), layer.len() as u64),
            ]);
            assert_eq!(
                archived_layout_digest(&layout, &manifest_digest, &descriptor_sizes),
                Ok(manifest_digest.clone()),
                "archive verifier did not select manifests[0].digest"
            );

            if index == 1 {
                let oci_index_media_type = "application/vnd.oci.image.index.v1+json";
                let standard_descriptor = format!(
                    "{{\"mediaType\":\"{media_type}\",\"digest\":\"{manifest_digest}\",\"size\":{},\"annotations\":{{\"org.opencontainers.image.created\":\"2026-08-09T02:55:29Z\"}},\"platform\":{{\"architecture\":\"arm64\",\"os\":\"linux\"}}}}",
                    raw_manifest.len()
                );
                let standard_index = format!(
                    "{{\"schemaVersion\":2,\"mediaType\":\"{oci_index_media_type}\",\"manifests\":[{standard_descriptor}]}}"
                );
                fs::write(layout.join("index.json"), &standard_index)
                    .expect("replace stock Buildx OCI index fixture");
                assert_eq!(
                    archived_layout_digest(&layout, &manifest_digest, &descriptor_sizes),
                    Ok(manifest_digest.clone()),
                    "archive verifier rejected standard OCI index fields"
                );

                let descriptor = format!(
                    "{{\"mediaType\":\"{media_type}\",\"digest\":\"{manifest_digest}\",\"size\":{}}}",
                    raw_manifest.len()
                );
                let mismatch = digest(b"different top manifest");
                for invalid_index in [
                    format!(
                        "{{\"schemaVersion\":3,\"mediaType\":\"{oci_index_media_type}\",\"manifests\":[{standard_descriptor}]}}"
                    ),
                    format!(
                        "{{\"schemaVersion\":2,\"mediaType\":\"application/vnd.docker.distribution.manifest.list.v2+json\",\"manifests\":[{standard_descriptor}]}}"
                    ),
                    format!(
                        "{{\"schemaVersion\":2,\"mediaType\":\"{oci_index_media_type}\",\"manifests\":[{standard_descriptor}],\"unknown\":true}}"
                    ),
                    format!(
                        "{{\"schemaVersion\":2,\"mediaType\":\"{oci_index_media_type}\",\"manifests\":[]}}"
                    ),
                    format!(
                        "{{\"schemaVersion\":2,\"mediaType\":\"{oci_index_media_type}\",\"manifests\":[{descriptor},{descriptor}]}}"
                    ),
                    format!(
                        "{{\"schemaVersion\":2,\"mediaType\":\"{oci_index_media_type}\",\"manifests\":[{{\"mediaType\":\"application/vnd.oci.image.index.v1+json\",\"digest\":\"{manifest_digest}\",\"size\":{}}}]}}",
                        raw_manifest.len()
                    ),
                    format!(
                        "{{\"schemaVersion\":2,\"mediaType\":\"{oci_index_media_type}\",\"manifests\":[{{\"mediaType\":\"{media_type}\",\"digest\":\"{manifest_digest}\",\"size\":{},\"unknown\":true}}]}}",
                        raw_manifest.len()
                    ),
                    format!(
                        "{{\"schemaVersion\":2,\"mediaType\":\"{oci_index_media_type}\",\"manifests\":[{{\"mediaType\":\"{media_type}\",\"digest\":\"{mismatch}\",\"size\":{}}}]}}",
                        raw_manifest.len()
                    ),
                    format!(
                        "{{\"schemaVersion\":2,\"mediaType\":\"{oci_index_media_type}\",\"manifests\":[{{\"mediaType\":\"{media_type}\",\"digest\":\"{manifest_digest}\",\"size\":{}}}]}}",
                        raw_manifest.len() + 1
                    ),
                ] {
                    fs::write(layout.join("index.json"), invalid_index)
                        .expect("replace invalid OCI index fixture");
                    assert_eq!(
                        archived_layout_digest(&layout, &manifest_digest, &descriptor_sizes),
                        Err(AcquisitionError::InvalidOciResult)
                    );
                }

                fs::write(layout.join("index.json"), standard_index)
                    .expect("restore standard OCI index fixture");
                fs::write(
                    layout.join(format!("blobs/sha256/{manifest_hex}")),
                    b"mismatched manifest blob",
                )
                .expect("replace mismatched manifest blob fixture");
                assert_eq!(
                    archived_layout_digest(&layout, &manifest_digest, &descriptor_sizes),
                    Err(AcquisitionError::InvalidOciResult)
                );
            }
            assert_eq!(fs::read(&backend_canary).unwrap(), b"not-called");
            assert_eq!(fs::read(&store_canary).unwrap(), b"not-admitted");
        }

        let valid_manifest = raw_image_manifest(
            "application/vnd.oci.image.manifest.v1+json",
            &config_digest,
            config.len(),
            &layer_digest,
            layer.len(),
        );
        let mut failure_index = 0_u8;
        let mut assert_rejected = |raw_manifest: Vec<u8>, blobs: Vec<(String, Vec<u8>)>| {
            let manifest_digest = digest(&raw_manifest);
            let acquisition = RegistryAcquisition::validate(
                AcquisitionTrigger::AuthorizedAttempt,
                &format!("ghcr.io/openkit/worker@{manifest_digest}"),
                &declared,
            )
            .expect("exact digest failure fixture");
            let layout = root.join(format!("failure-{failure_index}"));
            failure_index += 1;
            let blob_refs = blobs
                .iter()
                .map(|(blob_digest, bytes)| (blob_digest.as_str(), bytes.as_slice()))
                .collect::<Vec<_>>();
            assert!(
                stage_registry_layout(&acquisition, &raw_manifest, &blob_refs, &layout).is_err()
            );
            assert!(!layout.exists(), "failed staging left partial OCI data");
            assert_eq!(fs::read(&backend_canary).unwrap(), b"not-called");
            assert_eq!(fs::read(&store_canary).unwrap(), b"not-admitted");
        };

        for index_media_type in [
            "application/vnd.oci.image.index.v1+json",
            "application/vnd.docker.distribution.manifest.list.v2+json",
        ] {
            assert_rejected(
                format!(
                    "{{\"schemaVersion\":2,\"mediaType\":\"{index_media_type}\",\"manifests\":[]}}"
                )
                .into_bytes(),
                vec![],
            );
        }
        assert_rejected(
            valid_manifest.clone(),
            vec![(layer_digest.clone(), layer.to_vec())],
        );
        assert_rejected(
            valid_manifest.clone(),
            vec![
                (config_digest.clone(), b"wrong config".to_vec()),
                (layer_digest.clone(), layer.to_vec()),
            ],
        );
        assert_rejected(
            raw_image_manifest(
                "application/vnd.oci.image.manifest.v1+json",
                &config_digest,
                config.len() + 1,
                &layer_digest,
                layer.len(),
            ),
            vec![
                (config_digest.clone(), config.to_vec()),
                (layer_digest.clone(), layer.to_vec()),
            ],
        );
        assert_rejected(
            valid_manifest.clone(),
            vec![(config_digest.clone(), config.to_vec())],
        );
        assert_rejected(
            valid_manifest.clone(),
            vec![
                (config_digest.clone(), config.to_vec()),
                (layer_digest.clone(), b"wrong layer".to_vec()),
            ],
        );
        assert_rejected(
            raw_image_manifest(
                "application/vnd.oci.image.manifest.v1+json",
                &config_digest,
                config.len(),
                &layer_digest,
                layer.len() + 1,
            ),
            vec![
                (config_digest, config.to_vec()),
                (layer_digest, layer.to_vec()),
            ],
        );

        fs::remove_dir_all(root).expect("remove registry staging fixture");
    }

    #[test]
    fn wp3b_build_is_fixed_bounded_contained_backend_input() {
        assert_eq!(BUILD_MAX_TIME, Duration::from_secs(30 * 60));
        assert_eq!(BUILD_MAX_OUTPUT_BYTES, 20 * 1024 * 1024 * 1024);
        let definition = BuildDefinition {
            context_ref: EMPTY_CONTEXT_REF.into(),
            context_digest: EMPTY_CONTEXT_DIGEST.into(),
            dockerfile: "FROM scratch\nCOPY app /app\n".into(),
            arguments: vec![("TARGET".into(), "release".into())],
            egress_grants: BTreeSet::from([
                "registry.npmjs.org".to_string(),
                "https://example.com/allowed".to_string(),
                "https://files.pythonhosted.org:443/packages/".to_string(),
            ]),
            time_limit: Duration::from_secs(600),
            output_limit_bytes: 1024,
            layer_limit: 4,
        };
        let registries = BTreeSet::from(["docker.io".to_string(), "ghcr.io".to_string()]);
        let socket = Path::new("/run/openkit/nanohost/epoch/docker.sock");
        let build_root = Path::new("/run/openkit/nanohost/acquisitions/build-1");
        let plan = BuildPlan::validate(definition.clone(), &registries, socket, build_root)
            .expect("bounded build plan");

        assert_eq!(plan.program(), Path::new("/usr/bin/docker"));
        assert_eq!(
            plan.env(),
            &[(
                "DOCKER_HOST".to_string(),
                format!("unix://{}", socket.display()),
            )]
        );
        let source = include_str!("image_acquisition.rs");
        let probe_source = source
            .split_once("pub(crate) fn probe_with_ctx(")
            .expect("BuildCapabilities probe_with_ctx source")
            .1
            .split_once("/// Direct, fixed Buildx execution plan")
            .expect("end of BuildCapabilities implementation")
            .0;
        assert_eq!(probe_source.matches(".env(\"DOCKER_HOST\"").count(), 2);
        assert_eq!(
            probe_source
                .matches(".env_remove(\"BUILDX_BUILDER\")")
                .count(),
            2,
            "both Buildx capability commands must remove inherited builder selection"
        );
        let execute_source = source
            .split_once("pub(crate) fn execute_with_ctx<F>(")
            .expect("BuildPlan execute_with_ctx source")
            .1
            .split_once("fn prepare_build_args_with_ctx<F>(")
            .expect("end of BuildPlan execute_with_ctx")
            .0;
        assert!(execute_source.contains(".envs(self.env.iter().cloned())"));
        assert!(
            execute_source.contains(".env_remove(\"BUILDX_BUILDER\")"),
            "the Buildx build command must remove inherited builder selection"
        );
        let current_dir = execute_source
            .find(".current_dir(&self.build_root)")
            .expect("Buildx policy cwd");
        let spawn = execute_source
            .find(".spawn()")
            .expect("direct Buildx spawn");
        assert!(current_dir < spawn);
        let root_create = execute_source
            .find("create_private_dir(&self.build_root)")
            .expect("exclusive private build root creation");
        let context_create = execute_source
            .find("create_private_dir(&context_root)")
            .expect("exclusive zero-entry context creation");
        let zero_entry_check = execute_source
            .find("fs::read_dir(&context_root)")
            .expect("empty context proof before Solve");
        let capability_probe = execute_source
            .find("BuildCapabilities::probe")
            .expect("pre-Solve capability probe");
        assert!(root_create < context_create);
        assert!(context_create < zero_entry_check);
        assert!(zero_entry_check < capability_probe);
        assert!(capability_probe < spawn);
        assert!(plan.args().windows(2).any(|args| {
            args[0] == "--file" && args[1] == build_root.join("Dockerfile").display().to_string()
        }));
        let context_arg = build_root.join("context").display().to_string();
        assert_eq!(plan.args().last(), Some(&context_arg));
        assert!(execute_source.contains("&self.build_root.join(\"policy.rego\")"));
        assert!(!execute_source.contains("context_root.join(\"policy.rego\")"));
        assert!(execute_source.contains("fs::remove_dir_all(&self.build_root)"));
        assert!(!plan.uses_shell());
        assert!(!plan.uses_host_network());
        assert!(!plan.uses_host_mount());
        assert!(!plan.publishes());
        assert_eq!(
            plan.allowed_egress(),
            &BTreeSet::from([
                "docker.io".to_string(),
                "ghcr.io".to_string(),
                "registry.npmjs.org".to_string(),
                "https://example.com/allowed".to_string(),
                "https://files.pythonhosted.org:443/packages/".to_string(),
            ])
        );
        assert!(plan.sandbox_egress_projection().is_empty());
        assert_eq!(plan.lineage(), definition.lineage());
        assert_ne!(
            plan.lineage(),
            BuildDefinition {
                context_ref: "build-context://empty/v2".into(),
                ..definition.clone()
            }
            .lineage()
        );
        let canonicalized_definition = BuildDefinition {
            egress_grants: BTreeSet::from([
                "registry.npmjs.org:443".to_string(),
                "https://example.com:443/allowed".to_string(),
                "https://files.pythonhosted.org:443/packages/".to_string(),
            ]),
            ..definition.clone()
        };
        assert_ne!(plan.lineage(), canonicalized_definition.lineage());
        assert_eq!(
            plan.args()
                .iter()
                .take(2)
                .map(String::as_str)
                .collect::<Vec<_>>(),
            vec!["buildx", "build"]
        );
        let policy_value = plan
            .args()
            .windows(2)
            .find_map(|args| (args[0] == "--policy").then_some(args[1].as_str()))
            .expect("strict generated Buildx policy");
        assert_eq!(
            policy_value,
            "filename=cwd://policy.rego,reset=true,strict=true"
        );
        assert!(!policy_value.contains(&build_root.display().to_string()));
        assert!(
            !plan
                .args()
                .iter()
                .any(|arg| arg.ends_with("/context/policy.rego"))
        );
        assert!(plan.args().windows(2).any(|args| {
            args[0] == "--output"
                && args[1]
                    == format!(
                        "type=oci,dest={}",
                        build_root.join("result.oci.tar").display()
                    )
        }));
        let argv = plan.args().join(" ");
        for forbidden in [
            "--network host",
            "--mount type=bind",
            "--allow",
            "--builder",
            "--load",
            "--push",
            "--tag",
            " -t ",
            "--secret",
            "--ssh",
            "nanohost-token",
            "gateway-auth",
            "docker.sock:/",
        ] {
            assert!(!argv.contains(forbidden), "build plan contains {forbidden}");
        }
        assert!(!argv.contains(&definition.dockerfile));

        let policy = plan.policy_contents();
        assert!(policy.contains("default allow := false"));
        assert!(policy.contains("input.env.capsRequest"));
        assert!(policy.contains("\"exec.proxy\": true"));
        assert_eq!(policy.matches("\"exec.proxy\": true").count(), 1);
        assert_eq!(
            exact_rego_values(policy, "input.http.host"),
            BTreeSet::from(["registry.npmjs.org:443".to_string()])
        );
        assert!(policy.contains("docker.io:443"));
        assert!(policy.contains("ghcr.io:443"));
        assert_eq!(
            exact_rego_values(policy, "input.http.url"),
            BTreeSet::from([
                "https://example.com:443/allowed".to_string(),
                "https://files.pythonhosted.org:443/packages/".to_string(),
            ])
        );
        for forbidden in [
            "endswith(",
            "contains(",
            "glob.match",
            "regex.match",
            "http://",
        ] {
            assert!(
                !policy.contains(forbidden),
                "policy contains widening {forbidden}"
            );
        }
    }

    #[test]
    fn retained_exact_parents_use_one_private_native_context_and_missing_falls_back() {
        let root = test_root("retained-parent");
        let store = open_store(&root);
        let mut archive = super::test_oci_archive(b"retained-parent-layer");
        archive.truncate(archive.len() - 1024);
        super::append_test_tar_directory(&mut archive, "blobs/");
        super::append_test_tar_directory(&mut archive, "blobs/sha256/");
        super::append_test_tar_member(&mut archive, "manifest.json", b"compatibility-only");
        archive.extend_from_slice(&[0_u8; 1024]);
        let retained_digest = admit_archive(&store, &root, &archive, "retained-parent");
        let missing_digest = digest(b"definitely missing parent");
        let first_reference = format!("docker.io/openkit/base@{retained_digest}");
        let alias_reference = format!("docker.io/openkit/base-alias@{retained_digest}");
        let missing_reference = format!("docker.io/openkit/missing@{missing_digest}");
        let dockerfile = format!(
            "FROM {first_reference} AS first\nFROM {alias_reference} AS second\nFROM {first_reference} AS repeated\nFROM {missing_reference}\n"
        );
        let registries = BTreeSet::from(["docker.io".to_string()]);
        let build_root = root.join("build");
        let plan = BuildPlan::validate(
            build_definition(dockerfile.clone()),
            &registries,
            Path::new("/run/openkit/nanohost/epoch/docker.sock"),
            &build_root,
        )
        .expect("factory build plan");
        super::create_private_dir(&build_root).expect("private build root");
        let mut bound = Vec::new();
        let mut bind = |digest: &str,
                        alias: &str,
                        mut archive: File,
                        deadline: Instant|
         -> Result<(), AcquisitionError> {
            assert!(deadline > Instant::now());
            let verified = super::verify_oci_archive(&mut archive, Some(digest))?;
            super::verify_raw_import_names(&mut archive)?;
            bound.push((
                digest.to_string(),
                alias.to_string(),
                verified.config_digest,
            ));
            Ok(())
        };
        let args = plan
            .prepare_build_args(
                &store,
                super::IMAGE_ARCHIVE_MAX_BYTES,
                Instant::now() + Duration::from_secs(60),
                &mut bind,
            )
            .expect("retained parent projection");

        assert_eq!(plan.definition.dockerfile, dockerfile);
        let retained_alias = super::retained_parent_alias(&retained_digest).expect("private alias");
        assert_eq!(bound.len(), 1, "one retained digest must bind once");
        assert_eq!(bound[0].0, retained_digest);
        assert_eq!(bound[0].1, retained_alias);
        let context_specs = args
            .windows(2)
            .filter_map(|pair| (pair[0] == "--build-context").then_some(pair[1].clone()))
            .collect::<BTreeSet<_>>();
        assert_eq!(
            context_specs,
            BTreeSet::from([
                format!("{first_reference}=docker-image://{retained_alias}"),
                format!("{alias_reference}=docker-image://{retained_alias}"),
            ])
        );
        assert!(
            context_specs
                .iter()
                .all(|context| !context.starts_with(&missing_reference))
        );
        assert_eq!(
            fs::read_dir(build_root.join("parents"))
                .expect("normalized parent archives")
                .count(),
            1,
            "same retained digest must be normalized once"
        );
        let policy = plan.policy_contents();
        assert!(policy.contains(&format!("input.image.ref == \"{retained_alias}\"")));
        assert!(policy.contains(&format!("input.image.checksum == \"{retained_digest}\"")));
        assert!(!policy.contains("input.image.host == \"openkit.invalid:443\""));
        fs::remove_dir_all(root).expect("remove retained-parent fixture");
    }

    #[test]
    fn corrupt_retained_parent_fails_without_registry_fallback() {
        let root = test_root("corrupt-parent");
        let store = open_store(&root);
        let archive = super::test_oci_archive(b"corrupt-parent-layer");
        let retained_digest = admit_archive(&store, &root, &archive, "corrupt-parent");
        let retained_path = root.join("store/content").join(
            retained_digest
                .strip_prefix("sha256:")
                .expect("validated digest"),
        );
        fs::write(&retained_path, b"positive corruption").expect("corrupt retained archive");
        let build_root = root.join("build");
        let plan = BuildPlan::validate(
            build_definition(format!("FROM docker.io/openkit/base@{retained_digest}\n")),
            &BTreeSet::from(["docker.io".to_string()]),
            Path::new("/run/openkit/nanohost/epoch/docker.sock"),
            &build_root,
        )
        .expect("factory build plan");
        super::create_private_dir(&build_root).expect("private build root");
        let mut bind = |_: &str, _: &str, _: File, _: Instant| Ok(());
        assert_eq!(
            plan.prepare_build_args(
                &store,
                super::IMAGE_ARCHIVE_MAX_BYTES,
                Instant::now() + Duration::from_secs(60),
                &mut bind,
            ),
            Err(AcquisitionError::InvalidOciResult)
        );
        assert!(!build_root.join("parents").exists());
        fs::remove_dir_all(root).expect("remove corrupt-parent fixture");
    }

    #[test]
    fn retained_parent_source_aggregate_is_refused_before_first_import() {
        let root = test_root("retained-parent-source-aggregate");
        let store = open_store(&root);
        let first_archive = super::test_oci_archive(b"first-retained-parent-layer");
        let second_archive = super::test_oci_archive(b"second-retained-parent-layer");
        let first_digest = admit_archive(&store, &root, &first_archive, "first-parent");
        let second_digest = admit_archive(&store, &root, &second_archive, "second-parent");
        let build_root = root.join("build");
        let plan = BuildPlan::validate(
            build_definition(format!(
                "FROM docker.io/openkit/first@{first_digest}\nFROM docker.io/openkit/second@{second_digest}\n"
            )),
            &BTreeSet::from(["docker.io".to_string()]),
            Path::new("/run/openkit/nanohost/epoch/docker.sock"),
            &build_root,
        )
        .expect("factory build plan");
        super::create_private_dir(&build_root).expect("private build root");
        let mut imported = false;
        let mut bind = |_: &str, _: &str, _: File, _: Instant| {
            imported = true;
            Ok(())
        };
        let aggregate_limit = (first_archive.len() + second_archive.len() - 1) as u64;
        assert_eq!(
            plan.prepare_build_args(
                &store,
                aggregate_limit,
                Instant::now() + Duration::from_secs(60),
                &mut bind,
            ),
            Err(AcquisitionError::InvalidOciResult)
        );
        assert!(!imported, "source aggregate must be known before import");
        assert!(!build_root.join("parents").exists());
        fs::remove_dir_all(root).expect("remove source-aggregate fixture");
    }

    #[test]
    fn retained_parent_preparation_obeys_the_whole_build_deadline() {
        let root = test_root("retained-parent-deadline");
        let store = open_store(&root);
        let archive = super::test_oci_archive(b"deadline-parent-layer");
        let retained_digest = admit_archive(&store, &root, &archive, "deadline-parent");
        let build_root = root.join("build");
        let plan = BuildPlan::validate(
            build_definition(format!("FROM docker.io/openkit/base@{retained_digest}\n")),
            &BTreeSet::from(["docker.io".to_string()]),
            Path::new("/run/openkit/nanohost/epoch/docker.sock"),
            &build_root,
        )
        .expect("factory build plan");
        super::create_private_dir(&build_root).expect("private build root");
        let mut called = false;
        let mut bind = |_: &str, _: &str, _: File, _: Instant| {
            called = true;
            Ok(())
        };
        assert_eq!(
            plan.prepare_build_args(
                &store,
                super::IMAGE_ARCHIVE_MAX_BYTES,
                Instant::now() - Duration::from_millis(1),
                &mut bind,
            ),
            Err(AcquisitionError::Backend)
        );
        assert!(!called);
        assert!(!build_root.join("parents").exists());
        fs::remove_dir_all(root).expect("remove deadline fixture");
    }

    #[test]
    fn incomplete_retained_parent_never_becomes_registry_fallback() {
        for state in [
            "content-only",
            "staged-only",
            "staged-with-index",
            "index-only",
            "staged-index-only",
            "valid-pair-with-staged-index",
        ] {
            let root = test_root(state);
            let store = open_store(&root);
            let archive = super::test_oci_archive(state.as_bytes());
            let retained_digest = admit_archive(&store, &root, &archive, state);
            let stem = retained_digest
                .strip_prefix("sha256:")
                .expect("validated digest");
            let content_path = root.join("store/content").join(stem);
            let staged_path = root
                .join("store/content")
                .join(format!("{stem}.content.tmp"));
            let index_path = root.join("store/index").join(format!("{stem}.meta"));
            let staged_index_path = root.join("store/index").join(format!("{stem}.meta.tmp"));
            match state {
                "content-only" => fs::remove_file(&index_path).expect("remove final index"),
                "staged-only" => {
                    fs::rename(&content_path, &staged_path).expect("stage retained content");
                    fs::remove_file(&index_path).expect("remove final index");
                }
                "staged-with-index" => {
                    fs::rename(&content_path, &staged_path).expect("stage retained content");
                }
                "index-only" => fs::remove_file(&content_path).expect("remove final content"),
                "staged-index-only" => {
                    fs::remove_file(&content_path).expect("remove final content");
                    fs::rename(&index_path, &staged_index_path).expect("stage retained index");
                }
                "valid-pair-with-staged-index" => {
                    fs::copy(&index_path, &staged_index_path).expect("stage duplicate index");
                }
                _ => unreachable!(),
            }
            let content_before = fs::read(&content_path).ok();
            let staged_before = fs::read(&staged_path).ok();
            let index_before = fs::read(&index_path).ok();
            let staged_index_before = fs::read(&staged_index_path).ok();
            let build_root = root.join("build");
            let plan = BuildPlan::validate(
                build_definition(format!("FROM docker.io/openkit/base@{retained_digest}\n")),
                &BTreeSet::from(["docker.io".to_string()]),
                Path::new("/run/openkit/nanohost/epoch/docker.sock"),
                &build_root,
            )
            .expect("factory build plan");
            super::create_private_dir(&build_root).expect("private build root");
            let mut bind = |_: &str, _: &str, _: File, _: Instant| Ok(());
            assert_eq!(
                plan.prepare_build_args(
                    &store,
                    super::IMAGE_ARCHIVE_MAX_BYTES,
                    Instant::now() + Duration::from_secs(60),
                    &mut bind,
                ),
                Err(AcquisitionError::InvalidOciResult),
                "{state} must fail rather than selecting registry fallback"
            );
            assert_eq!(fs::read(&content_path).ok(), content_before);
            assert_eq!(fs::read(&staged_path).ok(), staged_before);
            assert_eq!(fs::read(&index_path).ok(), index_before);
            assert_eq!(fs::read(&staged_index_path).ok(), staged_index_before);
            assert!(!build_root.join("parents").exists());
            fs::remove_dir_all(root).expect("remove incomplete-parent fixture");
        }
    }

    #[test]
    fn retained_parent_normalization_rejects_duplicate_unsafe_and_overlimit_archives() {
        let mut duplicate = super::test_oci_archive(b"duplicate-parent-layer");
        duplicate.truncate(duplicate.len() - 1024);
        super::append_test_tar_member(&mut duplicate, "manifest.json", b"first");
        super::append_test_tar_member(&mut duplicate, "manifest.json", b"second");
        duplicate.extend_from_slice(&[0_u8; 1024]);
        let duplicate_digest = super::oci_manifest_digest(&duplicate).expect("verified graph");
        let duplicate_root = test_root("duplicate-layout");
        fs::create_dir_all(&duplicate_root).expect("duplicate root");
        let mut duplicate_archive = Cursor::new(&duplicate);
        let mut duplicate_bytes = 0;
        assert!(matches!(
            super::create_naming_neutral_oci_archive(
                &mut duplicate_archive,
                &duplicate_digest,
                &duplicate_root.join("parent.oci.tar"),
                &mut duplicate_bytes,
                super::IMAGE_ARCHIVE_MAX_BYTES,
                Instant::now() + Duration::from_secs(60),
            ),
            Err(AcquisitionError::InvalidOciResult)
        ));

        let mut unique_extras = super::test_oci_archive(b"unique-extra-parent-layer");
        unique_extras.truncate(unique_extras.len() - 1024);
        for index in 0..1024 {
            super::append_test_tar_member(
                &mut unique_extras,
                &format!("unreferenced-{index}"),
                &[],
            );
        }
        unique_extras.extend_from_slice(&[0_u8; 1024]);
        let unique_extras_digest =
            super::oci_manifest_digest(&unique_extras).expect("verified graph with extras");
        let unique_extras_root = test_root("unique-extras-layout");
        fs::create_dir_all(&unique_extras_root).expect("unique extras root");
        let mut unique_extras_bytes = 0;
        assert!(matches!(
            super::create_naming_neutral_oci_archive(
                &mut Cursor::new(&unique_extras),
                &unique_extras_digest,
                &unique_extras_root.join("parent.oci.tar"),
                &mut unique_extras_bytes,
                super::IMAGE_ARCHIVE_MAX_BYTES,
                Instant::now() + Duration::from_secs(60),
            ),
            Err(AcquisitionError::InvalidOciResult)
        ));
        for (label, name, type_flag) in [
            ("link", "oci-layout", b'2'),
            ("traversal", "../escape", b'0'),
        ] {
            let mut unsafe_archive = super::test_oci_archive(label.as_bytes());
            rewrite_first_tar_header(&mut unsafe_archive, name, type_flag);
            let unsafe_root = test_root(label);
            fs::create_dir_all(&unsafe_root).expect("unsafe root");
            let mut projected = 0;
            assert!(matches!(
                super::create_naming_neutral_oci_archive(
                    &mut Cursor::new(&unsafe_archive),
                    &digest(b"untrusted expected digest"),
                    &unsafe_root.join("parent.oci.tar"),
                    &mut projected,
                    super::IMAGE_ARCHIVE_MAX_BYTES,
                    Instant::now() + Duration::from_secs(60),
                ),
                Err(AcquisitionError::InvalidOciResult)
            ));
            fs::remove_dir_all(unsafe_root).expect("remove unsafe root");
        }

        let archive = super::test_oci_archive(b"bounded-parent-layer");
        let archive_digest = super::oci_manifest_digest(&archive).expect("valid bounded fixture");
        let complete_root = test_root("complete-layout");
        fs::create_dir_all(&complete_root).expect("complete root");
        let mut complete_bytes = 0;
        let mut normalized = super::create_naming_neutral_oci_archive(
            &mut Cursor::new(&archive),
            &archive_digest,
            &complete_root.join("parent.oci.tar"),
            &mut complete_bytes,
            super::IMAGE_ARCHIVE_MAX_BYTES,
            Instant::now() + Duration::from_secs(60),
        )
        .expect("complete retained projection");
        assert_eq!(normalized.metadata().unwrap().len(), complete_bytes);
        assert_eq!(
            super::verify_oci_archive(&mut normalized, Some(&archive_digest))
                .expect("reverified normalized graph")
                .digest,
            archive_digest
        );
        assert_eq!(super::verify_raw_import_names(&mut normalized), Ok(()));
        assert_eq!(
            super::read_bounded_tar_member(
                &mut normalized,
                "manifest.json",
                super::OCI_DOCUMENT_MAX_BYTES,
            ),
            Ok(None)
        );
        assert!(complete_bytes > 1);
        let limited_root = test_root("limited-layout");
        fs::create_dir_all(&limited_root).expect("limited root");
        let mut limited_bytes = 0;
        assert!(matches!(
            super::create_naming_neutral_oci_archive(
                &mut Cursor::new(&archive),
                &archive_digest,
                &limited_root.join("parent.oci.tar"),
                &mut limited_bytes,
                complete_bytes - 1,
                Instant::now() + Duration::from_secs(60),
            ),
            Err(AcquisitionError::InvalidOciResult)
        ));
        assert!(limited_bytes < complete_bytes);
        assert_eq!(
            fs::metadata(limited_root.join("parent.oci.tar"))
                .expect("limited normalized archive")
                .len(),
            limited_bytes
        );

        for root in [
            duplicate_root,
            unique_extras_root,
            complete_root,
            limited_root,
        ] {
            fs::remove_dir_all(root).expect("remove projection fixture");
        }
    }

    #[test]
    fn raw_import_guard_rejects_reserved_private_alias_names() {
        let mut archive = super::test_oci_archive(b"reserved-alias-import");
        archive.truncate(archive.len() - 1024);
        super::append_test_tar_member(
            &mut archive,
            "manifest.json",
            br#"[{"Config":"config","RepoTags":["openkit.invalid/retained-parent:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],"Layers":[]}]"#,
        );
        archive.extend_from_slice(&[0_u8; 1024]);

        let mut named = Cursor::new(&archive);
        assert_eq!(
            super::verify_raw_import_names(&mut named),
            Err(AcquisitionError::InvalidOciResult)
        );

        let mut neutral = Cursor::new(super::test_oci_archive(b"neutral-import"));
        assert_eq!(super::verify_raw_import_names(&mut neutral), Ok(()));

        let base = super::test_oci_archive(b"reserved-index-alias");
        let mut base_reader = Cursor::new(&base);
        let index = super::read_bounded_tar_member(
            &mut base_reader,
            "index.json",
            super::OCI_DOCUMENT_MAX_BYTES,
        )
        .expect("read fixture index")
        .expect("fixture index");
        let mut index: serde_json::Value = serde_json::from_slice(&index).expect("fixture JSON");
        let descriptor = index
            .get_mut("manifests")
            .and_then(serde_json::Value::as_array_mut)
            .and_then(|manifests| manifests.first_mut())
            .and_then(serde_json::Value::as_object_mut)
            .expect("fixture descriptor");
        descriptor.insert(
            "annotations".to_string(),
            serde_json::json!({
                "io.containerd.image.name": "openkit.invalid/retained-parent@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            }),
        );
        let index_named = replace_tar_member(
            &base,
            "index.json",
            &serde_json::to_vec(&index).expect("encode named index"),
        );
        assert_eq!(
            super::verify_raw_import_names(&mut Cursor::new(index_named)),
            Err(AcquisitionError::InvalidOciResult)
        );

        for malformed in [
            br#"{}"#.as_slice(),
            br#"[]"#.as_slice(),
            br#"[{"RepoTags":"openkit.invalid/retained-parent:latest"}]"#.as_slice(),
            br#"[{"RepoTags":[42]}]"#.as_slice(),
            br#"[{"RepoTags":["OPENKIT.invalid/retained-parent:latest"]}]"#.as_slice(),
        ] {
            let mut malformed_archive = super::test_oci_archive(b"malformed-naming");
            malformed_archive.truncate(malformed_archive.len() - 1024);
            super::append_test_tar_member(&mut malformed_archive, "manifest.json", malformed);
            malformed_archive.extend_from_slice(&[0_u8; 1024]);
            assert_eq!(
                super::verify_raw_import_names(&mut Cursor::new(malformed_archive)),
                Err(AcquisitionError::InvalidOciResult)
            );
        }
    }

    #[test]
    fn wp3b_build_rejects_missing_egress_secrets_and_excess_bounds() {
        let registries = BTreeSet::from(["docker.io".to_string()]);
        let base_digest = digest(b"accepted base image");
        let valid = BuildDefinition {
            context_ref: EMPTY_CONTEXT_REF.into(),
            context_digest: EMPTY_CONTEXT_DIGEST.into(),
            dockerfile: "FROM scratch".into(),
            arguments: vec![],
            egress_grants: BTreeSet::from(["registry.npmjs.org".to_string()]),
            time_limit: BUILD_MAX_TIME,
            output_limit_bytes: BUILD_MAX_OUTPUT_BYTES,
            layer_limit: 128,
        };
        let socket = Path::new("/run/openkit/nanohost/epoch/docker.sock");
        let build_root = test_root("build-invalid");
        for invalid in [
            BuildDefinition {
                context_ref: "workspace://build-context".into(),
                ..valid.clone()
            },
            BuildDefinition {
                context_digest: digest(b"not empty"),
                ..valid.clone()
            },
            BuildDefinition {
                egress_grants: BTreeSet::new(),
                ..valid.clone()
            },
            BuildDefinition {
                egress_grants: BTreeSet::from(["*".to_string()]),
                ..valid.clone()
            },
            BuildDefinition {
                egress_grants: BTreeSet::from(["*.example.com".to_string()]),
                ..valid.clone()
            },
            BuildDefinition {
                egress_grants: BTreeSet::from([".example.com".to_string()]),
                ..valid.clone()
            },
            BuildDefinition {
                egress_grants: BTreeSet::from(["example.com\nallow := true".to_string()]),
                ..valid.clone()
            },
            BuildDefinition {
                egress_grants: BTreeSet::from(["example.com\"\nallow := true".to_string()]),
                ..valid.clone()
            },
            BuildDefinition {
                egress_grants: BTreeSet::from(["https://example.com/*".to_string()]),
                ..valid.clone()
            },
            BuildDefinition {
                arguments: vec![("ACCESS_TOKEN".into(), "secret".into())],
                ..valid.clone()
            },
            BuildDefinition {
                time_limit: BUILD_MAX_TIME + Duration::from_secs(1),
                ..valid.clone()
            },
            BuildDefinition {
                output_limit_bytes: BUILD_MAX_OUTPUT_BYTES + 1,
                ..valid.clone()
            },
            BuildDefinition {
                layer_limit: 0,
                ..valid.clone()
            },
            BuildDefinition {
                layer_limit: 129,
                ..valid.clone()
            },
            BuildDefinition {
                dockerfile: "RUN --mount=type=bind,source=/etc,target=/host true".into(),
                ..valid.clone()
            },
            BuildDefinition {
                dockerfile: format!("FROM undeclared.example/worker@{base_digest}"),
                ..valid.clone()
            },
        ] {
            assert!(BuildPlan::validate(invalid, &registries, socket, &build_root).is_err());
            assert!(
                !build_root.exists(),
                "invalid pair created a private build root"
            );
        }

        for (registry, reference) in [
            ("docker.io", "docker.io/library/alpine"),
            ("ghcr.io", "ghcr.io/openkit/worker"),
        ] {
            assert!(
                BuildPlan::validate(
                    BuildDefinition {
                        dockerfile: format!("FROM {reference}@{base_digest}"),
                        ..valid.clone()
                    },
                    &BTreeSet::from([registry.to_string()]),
                    socket,
                    &build_root,
                )
                .is_ok(),
                "rejected declared exact-digest FROM {reference}"
            );
        }
    }

    #[test]
    fn expired_capability_deadline_spawns_no_child() {
        let root = test_root("expired-capability-deadline");
        fs::create_dir_all(&root).expect("capability deadline root");
        let canary = root.join("child-ran");
        let output = root.join("capability-output");
        let mut command = std::process::Command::new("/usr/bin/touch");
        command.arg(&canary);
        let expired = super::ExecDeadline::from_std_deadline(Instant::now() - Duration::from_millis(1));
        assert_eq!(
            super::bounded_command_output_with_deadline(&mut command, &output, &expired),
            Err(AcquisitionError::UnsupportedBuildCapability)
        );
        assert!(!canary.exists(), "expired deadline started a child");
        assert!(!output.exists(), "expired deadline created command output");
        fs::remove_dir_all(root).expect("remove capability deadline root");
    }

    #[test]
    fn archive_verification_deadline_fails_during_streaming_reads() {
        let archive = super::test_oci_archive(&vec![b'x'; super::ARCHIVE_CHUNK_BYTES * 2]);
        let digest = super::oci_manifest_digest(&archive).expect("valid slow-reader fixture");
        let deadline = Instant::now() + Duration::from_millis(1);
        let mut slow = SlowReader {
            inner: Cursor::new(archive.clone()),
            delay: Duration::from_millis(5),
        };
        assert!(matches!(
            super::verify_oci_archive_before(&mut slow, Some(&digest), deadline),
            Err(AcquisitionError::Io(_))
        ));

        let mut slow_names = SlowReader {
            inner: Cursor::new(archive),
            delay: Duration::from_millis(5),
        };
        assert!(matches!(
            super::verify_raw_import_names_before(
                &mut slow_names,
                Instant::now() + Duration::from_millis(1),
            ),
            Err(AcquisitionError::Io(_))
        ));
    }

    #[test]
    fn authored_dockerfile_cannot_name_the_private_retained_parent_repository() {
        let root = test_root("authored-private-retained-parent");
        let digest = digest(b"retained parent");
        let private_alias = super::retained_parent_alias(&digest).expect("private alias");
        let definition = build_definition(format!(
            "FROM docker.io/openkit/base@{digest} AS base\nCOPY --from={private_alias} /bin/tool /bin/tool\n"
        ));
        assert!(matches!(
            BuildPlan::validate(
                definition,
                &BTreeSet::from(["docker.io".to_string()]),
                Path::new("/run/openkit/nanohost/epoch/docker.sock"),
                &root,
            ),
            Err(AcquisitionError::InvalidBuildDefinition)
        ));
        assert!(!root.exists());
    }

    #[test]
    fn wp3b_build_preflight_accepts_standard_inspect_without_exporter_advertisement() {
        let supported = BuildCapabilities {
            buildkit_version: "0.31.0".into(),
            buildx_version: "0.35.0".into(),
            exec_proxy: true,
        };
        assert_eq!(supported.preflight(), Ok(()));

        for unsupported in [
            BuildCapabilities {
                buildkit_version: "0.30.9".into(),
                ..supported.clone()
            },
            BuildCapabilities {
                buildx_version: "0.34.9".into(),
                ..supported.clone()
            },
            BuildCapabilities {
                exec_proxy: false,
                ..supported.clone()
            },
        ] {
            assert_eq!(
                unsupported.preflight(),
                Err(AcquisitionError::UnsupportedBuildCapability)
            );
        }

        let production = include_str!("image_acquisition.rs")
            .split("#[cfg(test)]\n/// Byte-slice adapter retained only for compact test fixtures.\npub(crate) fn oci_manifest_digest")
            .next()
            .expect("image acquisition production section");
        let capability_source = production
            .split_once("pub struct BuildCapabilities")
            .expect("Buildx capability owner")
            .1
            .split_once("/// Direct, fixed Buildx execution plan")
            .expect("end of Buildx capability owner")
            .0;
        assert!(!capability_source.contains("OCI exporter"));
        assert!(!capability_source.contains("oci_exporter"));
        assert_eq!(
            capability_source
                .matches("Command::new(\"/usr/bin/docker\")")
                .count(),
            2,
            "capability proof must remain only Buildx version plus inspect"
        );
        assert!(!capability_source.contains("--dry-run"));
        assert_eq!(capability_source.matches("\"DOCKER_HOST\"").count(), 2);
        assert_eq!(capability_source.matches("\"BUILDX_BUILDER\"").count(), 2);

        let plan_source = production
            .split_once("impl BuildPlan")
            .expect("BuildPlan owner")
            .1
            .split_once("/// Verified OCI-only build output")
            .expect("end of BuildPlan owner")
            .0;
        assert_eq!(plan_source.matches("\"--output\"").count(), 1);
        assert_eq!(plan_source.matches("type=oci,dest=").count(), 1);
    }

    #[test]
    fn wp5_r8_validates_exact_dockerfile_bytes_before_build_plan() {
        let production = include_str!("image_acquisition.rs")
            .split_once("#[cfg(test)]\n/// Byte-slice adapter retained only for compact test fixtures.\npub(crate) fn oci_manifest_digest")
            .expect("image acquisition production section")
            .0;
        assert!(
            production.contains("DOCKERFILE_INPUT_MAX_BYTES: usize = 256 * 1024 * 1024"),
            "the independent inline Dockerfile ceiling must have one exact owner"
        );
        let validation = production
            .split_once("fn validate_build_definition(")
            .expect("build-definition validation owner")
            .1
            .split_once("/// Renders the closed strict Buildx policy")
            .expect("end of build-definition validation")
            .0;
        let byte_check = validation
            .find("definition.dockerfile.as_bytes().len()")
            .expect("UTF-8 Dockerfile byte-length check");
        let empty_context = validation
            .find("definition.context_ref != EMPTY_BUILD_CONTEXT_REF")
            .expect("independent empty-context check");
        assert!(empty_context < byte_check);
        assert!(validation[byte_check..].contains("DOCKERFILE_INPUT_MAX_BYTES"));
        assert!(!validation.contains("dockerfile.len()"));
    }

    #[test]
    fn wp5_image_effect_accepts_only_exact_reference_or_build_lineage_and_digest_evidence() {
        assert!(
            ImageEffectRequest::reference(
                "request-local-digest",
                "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            )
            .validate()
            .is_ok()
        );
        let reference = ImageEffectRequest::reference(
            "request-reference",
            "ghcr.io/openkit/worker@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        );
        assert!(reference.validate().is_ok());
        assert!(
            ImageEffectRequest::reference("request-tag", "ghcr.io/openkit/worker:latest")
                .validate()
                .is_err()
        );
        let build = ImageEffectRequest::build(
            "request-build",
            EMPTY_CONTEXT_DIGEST,
            "sha256:dockerfile",
            "sha256:arguments",
        );
        assert!(build.validate().is_ok());
        assert!(
            ImageEffectRequest::build(
                "request-incomplete",
                "",
                "sha256:dockerfile",
                "sha256:arguments",
            )
            .validate()
            .is_err()
        );
        assert_eq!(
            ImageEffectEvidence::new("request-build", "sha256:result").request_id(),
            "request-build"
        );
        assert!(
            ImageEffectEvidence::new("request-build", "worker:latest")
                .validate()
                .is_err()
        );
        // Behavior check replacing legacy epoch_coordinator source-text check:
        // image workers validate reference/build specs via RegistryAcquisition::validate and
        // BuildPlan::validate before any external contact.
        let registries = BTreeSet::from(["docker.io".to_string(), "ghcr.io".to_string()]);
        assert!(
            RegistryAcquisition::validate(
                AcquisitionTrigger::AuthorizedAttempt,
                "ghcr.io/openkit/worker:latest",
                &registries,
            )
            .is_err()
        );
        assert!(
            BuildPlan::validate(
                BuildDefinition {
                    context_ref: "build-context://not-empty/v1".into(),
                    context_digest: super::EMPTY_BUILD_CONTEXT_DIGEST.into(),
                    dockerfile: format!(
                        "FROM ghcr.io/openkit/worker@{}\n",
                        "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                    ),
                    arguments: Vec::new(),
                    egress_grants: BTreeSet::new(),
                    time_limit: Duration::from_secs(60),
                    output_limit_bytes: 1024 * 1024,
                    layer_limit: 8,
                },
                &registries,
                Path::new("/tmp/docker.sock"),
                Path::new("/tmp/build-root"),
            )
            .is_err()
        );
    }

    #[test]
    fn oci_verifier_streams_a_layer_larger_than_document_buffers() {
        let layer = vec![0x5a; super::OCI_DOCUMENT_MAX_BYTES + 65_537];
        let archive = super::test_oci_archive(&layer);
        assert!(super::oci_manifest_digest(&archive).is_ok());
        let production = include_str!("image_acquisition.rs")
            .split_once("#[cfg(test)]\n/// Byte-slice adapter retained only for compact test fixtures.\npub(crate) fn oci_manifest_digest")
            .expect("production source")
            .0;
        assert!(production.contains("ARCHIVE_CHUNK_BYTES: usize = 64 * 1024"));
        assert!(!production.contains("vec![0_u8; size as usize]"));
    }

    #[test]
    fn oci_verifier_rejects_non_regular_required_blobs_and_truncated_skips() {
        let layer = b"required-layer";
        let layer_digest = format!("sha256:{:x}", Sha256::digest(layer));
        let layer_name = format!(
            "blobs/sha256/{}",
            layer_digest.strip_prefix("sha256:").unwrap()
        );
        let mut non_regular = super::test_oci_archive(layer);
        let header = tar_header_offset(&non_regular, &layer_name);
        non_regular[header + 156] = b'5';
        non_regular[header + 148..header + 156].fill(b' ');
        let checksum = non_regular[header..header + 512]
            .iter()
            .map(|byte| u64::from(*byte))
            .sum::<u64>();
        non_regular[header + 148..header + 156]
            .copy_from_slice(format!("{checksum:06o}\0 ").as_bytes());
        assert_eq!(
            super::oci_manifest_digest(&non_regular),
            Err(AcquisitionError::InvalidOciResult)
        );

        let mut truncated = super::test_oci_archive(layer);
        truncated.truncate(truncated.len() - 1024);
        let mut extra = Vec::new();
        super::append_test_tar_member(&mut extra, "unreferenced", b"0123456789");
        truncated.extend_from_slice(&extra[..513]);
        assert!(super::oci_manifest_digest(&truncated).is_err());
    }

    #[test]
    fn registry_manifest_collector_refuses_growth_above_document_bound() {
        let mut manifest = Vec::with_capacity(super::OCI_DOCUMENT_MAX_BYTES);
        super::extend_manifest_bounded(&mut manifest, &vec![0x61; super::OCI_DOCUMENT_MAX_BYTES])
            .expect("exact document ceiling");
        assert_eq!(manifest.len(), super::OCI_DOCUMENT_MAX_BYTES);
        assert_eq!(
            super::extend_manifest_bounded(&mut manifest, b"x"),
            Err(AcquisitionError::InvalidOciResult)
        );
        assert_eq!(manifest.len(), super::OCI_DOCUMENT_MAX_BYTES);
        let production = include_str!("image_acquisition.rs")
            .split_once("#[cfg(test)]\n/// Byte-slice adapter retained only for compact test fixtures.\npub(crate) fn oci_manifest_digest")
            .expect("production source")
            .0;
        assert!(!production.contains("pull_manifest_raw"));
        assert!(production.contains("redirect(reqwest::redirect::Policy::none())"));
        assert!(production.contains("Vec::with_capacity(OCI_DOCUMENT_MAX_BYTES)"));
    }

    fn tar_header_offset(archive: &[u8], wanted: &str) -> usize {
        let mut offset = 0_usize;
        while offset + 512 <= archive.len() {
            let header = &archive[offset..offset + 512];
            if header.iter().all(|byte| *byte == 0) {
                break;
            }
            let name_end = header[..100]
                .iter()
                .position(|byte| *byte == 0)
                .unwrap_or(100);
            let name = std::str::from_utf8(&header[..name_end]).unwrap();
            if name == wanted {
                return offset;
            }
            let size_end = header[124..136]
                .iter()
                .position(|byte| *byte == 0)
                .unwrap_or(12);
            let size = u64::from_str_radix(
                std::str::from_utf8(&header[124..124 + size_end])
                    .unwrap()
                    .trim(),
                8,
            )
            .unwrap() as usize;
            offset += 512 + size + (512 - size % 512) % 512;
        }
        panic!("missing tar member {wanted}");
    }

    /// Shared multi-platform index whose selected child is one host platform manifest.
    struct HostPlatformBytes {
        selected_manifest: Vec<u8>,
        selected_digest: String,
        selected_config: Vec<u8>,
        selected_config_digest: String,
        layer: Vec<u8>,
        layer_digest: String,
        index: Vec<u8>,
        index_digest: String,
    }

    /// Builds one OCI index that names linux/arm64 and linux/amd64 image manifests.
    fn host_platform_bytes() -> HostPlatformBytes {
        host_platform_bytes_for("linux", "arm64")
    }

    /// Builds one index for `os`/`architecture` plus the other supported architecture.
    fn host_platform_bytes_for(os: &str, architecture: &str) -> HostPlatformBytes {
        let other_architecture = if architecture == "amd64" {
            "arm64"
        } else {
            "amd64"
        };
        let layer = b"layer-bytes".to_vec();
        let selected_config = format!(r#"{{"architecture":"{architecture}","os":"{os}"}}"#);
        let other_config = format!(r#"{{"architecture":"{other_architecture}","os":"linux"}}"#);
        let layer_digest = digest(&layer);
        let selected_config_digest = digest(selected_config.as_bytes());
        let other_config_digest = digest(other_config.as_bytes());
        let selected_manifest = raw_image_manifest(
            "application/vnd.oci.image.manifest.v1+json",
            &selected_config_digest,
            selected_config.len(),
            &layer_digest,
            layer.len(),
        );
        let other_manifest = raw_image_manifest(
            "application/vnd.oci.image.manifest.v1+json",
            &other_config_digest,
            other_config.len(),
            &layer_digest,
            layer.len(),
        );
        let selected_digest = digest(&selected_manifest);
        let other_digest = digest(&other_manifest);
        let index = format!(
            "{{\"schemaVersion\":2,\"mediaType\":\"application/vnd.oci.image.index.v1+json\",\"manifests\":[{{\"mediaType\":\"application/vnd.oci.image.manifest.v1+json\",\"digest\":\"{other_digest}\",\"size\":{},\"platform\":{{\"architecture\":\"{other_architecture}\",\"os\":\"linux\"}}}},{{\"mediaType\":\"application/vnd.oci.image.manifest.v1+json\",\"digest\":\"{selected_digest}\",\"size\":{},\"platform\":{{\"architecture\":\"{architecture}\",\"os\":\"{os}\"}}}}]}}",
            other_manifest.len(),
            selected_manifest.len()
        );
        let index = index.into_bytes();
        let index_digest = digest(&index);
        HostPlatformBytes {
            selected_manifest,
            selected_digest,
            selected_config: selected_config.into_bytes(),
            selected_config_digest,
            layer,
            layer_digest,
            index_digest,
            index,
        }
    }

    #[test]
    fn host_platform_manifest_is_selected_from_a_fixture_index() {
        let bytes = host_platform_bytes();
        assert_eq!(
            select_host_platform_manifest(&bytes.index, "linux", "arm64")
                .map(|selected| selected.digest),
            Ok(bytes.selected_digest)
        );
    }

    #[test]
    fn host_platform_index_without_a_match_names_the_reason() {
        let bytes = host_platform_bytes();
        let amd_only = format!(
            "{{\"schemaVersion\":2,\"mediaType\":\"application/vnd.oci.image.index.v1+json\",\"manifests\":[{{\"mediaType\":\"application/vnd.oci.image.manifest.v1+json\",\"digest\":\"{digest}\",\"size\":{size},\"platform\":{{\"architecture\":\"amd64\",\"os\":\"linux\"}}}}]}}",
            digest = bytes.selected_digest,
            size = bytes.selected_manifest.len()
        );
        let error = select_host_platform_manifest(amd_only.as_bytes(), "linux", "arm64")
            .expect_err("amd64-only index has no arm64 manifest");
        assert_eq!(error, AcquisitionError::NoHostPlatform);
        assert_eq!(error.static_reason(), "image index has no host platform");
    }

    #[test]
    fn host_platform_index_with_two_matches_names_the_ambiguous_reason() {
        let bytes = host_platform_bytes();
        let other = digest(b"second-arm64-manifest");
        let ambiguous = format!(
            "{{\"schemaVersion\":2,\"mediaType\":\"application/vnd.oci.image.index.v1+json\",\"manifests\":[{{\"mediaType\":\"application/vnd.oci.image.manifest.v1+json\",\"digest\":\"{first}\",\"size\":{size},\"platform\":{{\"architecture\":\"arm64\",\"os\":\"linux\"}}}},{{\"mediaType\":\"application/vnd.oci.image.manifest.v1+json\",\"digest\":\"{other}\",\"size\":4,\"platform\":{{\"architecture\":\"arm64\",\"os\":\"linux\"}}}}]}}",
            first = bytes.selected_digest,
            size = bytes.selected_manifest.len()
        );
        let error = select_host_platform_manifest(ambiguous.as_bytes(), "linux", "arm64")
            .expect_err("two arm64 descriptors are ambiguous");
        assert_eq!(error, AcquisitionError::AmbiguousHostPlatform);
        assert_eq!(
            error.static_reason(),
            "image index host platform is ambiguous"
        );
    }

    /// Delays manifest delivery inside the real acquisition allowance, before verification.
    #[cfg(target_os = "linux")]
    pub(crate) async fn session_registry(
        delay: Duration,
        entered: tokio::sync::oneshot::Sender<()>,
    ) -> (String, impl Drop, impl Drop) {
        let lock = REGISTRY_TEST_LOCK.lock().await;
        let (os, architecture) = host_oci_platform().unwrap();
        let image = host_platform_bytes_for(os, architecture);
        install_registry_fixture(
            BTreeMap::from([(image.selected_digest.clone(), image.selected_manifest)]),
            BTreeMap::from([
                (image.selected_config_digest, image.selected_config),
                (image.layer_digest, image.layer),
            ]),
        );
        let mut fixture = super::REGISTRY_FIXTURE.lock().unwrap();
        fixture.as_mut().unwrap().manifest_gate = Some((delay, entered));
        (image.selected_digest, lock, clear_fixture_on_drop())
    }

    /// Exercises fresh-epoch staging and preserves create-new and parent refusals.
    #[tokio::test]
    async fn registry_manifest_acquisition_creates_private_staging_parent() {
        let _registry_guard = REGISTRY_TEST_LOCK.lock().await;
        let bytes = host_platform_bytes();
        let root = test_root("fresh-epoch-acquire");
        let _root_cleanup = remove_test_root(root.clone());
        let _fixture_cleanup = clear_fixture_on_drop();
        install_registry_fixture(
            BTreeMap::from([(
                bytes.selected_digest.clone(),
                bytes.selected_manifest.clone(),
            )]),
            BTreeMap::from([
                (
                    bytes.selected_config_digest.clone(),
                    bytes.selected_config.clone(),
                ),
                (bytes.layer_digest.clone(), bytes.layer.clone()),
            ]),
        );
        let acquisition = RegistryAcquisition::validate(
            AcquisitionTrigger::AuthorizedAttempt,
            &format!("ghcr.io/openkit/worker@{}", bytes.selected_digest),
            &BTreeSet::from(["ghcr.io".to_string()]),
        )
        .expect("manifest reference");
        let store = open_store(&root);
        let existing = root.join("existing-staging");
        fs::create_dir(&existing).unwrap();
        fs::write(existing.join("canary"), b"owned existing bytes").unwrap();
        assert_eq!(
            acquisition.acquire(&existing, &store, 1).await,
            Err(AcquisitionError::InvalidRegistryReference),
        );
        assert_eq!(
            fs::read(existing.join("canary")).unwrap(),
            b"owned existing bytes"
        );
        let parent = root.join("run/acquisitions");
        let staging = parent.join("request-hash");
        assert!(!parent.exists(), "fresh epoch has no acquisitions parent");
        assert_eq!(
            acquisition.acquire(&staging, &store, 1).await,
            Ok(bytes.selected_digest.clone()),
        );
        assert_eq!(
            fs::metadata(&parent).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert!(!staging.exists(), "admission removes request staging");
        store
            .read_verified(&bytes.selected_digest)
            .expect("admitted manifest");
    }

    /// The cold Reference path fits on disk even when its runtime mount cannot hold the archive.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "requires an isolated mount namespace with tmpfs mount capability"]
    async fn registry_reference_uses_state_storage_with_constrained_runtime_tmpfs() {
        let _registry_guard = REGISTRY_TEST_LOCK.lock().await;
        let root = test_root("constrained-runtime");
        let _root_cleanup = remove_test_root(root.clone());
        let run_root = root.join("epoch");
        fs::create_dir_all(&run_root).unwrap();
        let mountpoint = std::ffi::CString::new(run_root.as_os_str().as_encoded_bytes()).unwrap();
        // SAFETY: the mountpoint is a fresh test-owned directory and the arguments are C strings.
        let result = unsafe {
            libc::mount(
                c"tmpfs".as_ptr(),
                mountpoint.as_ptr(),
                c"tmpfs".as_ptr(),
                libc::MS_NODEV | libc::MS_NOSUID | libc::MS_NOEXEC,
                c"size=96k,mode=0700".as_ptr().cast(),
            )
        };
        assert_eq!(
            result,
            0,
            "mount private tmpfs: {}",
            io::Error::last_os_error()
        );
        struct MountGuard(std::ffi::CString);
        impl Drop for MountGuard {
            fn drop(&mut self) {
                // SAFETY: the guard owns this one test mount and never unmounts its parent.
                unsafe { libc::umount2(self.0.as_ptr(), libc::MNT_DETACH) };
            }
        }
        let _mount_cleanup = MountGuard(mountpoint);

        let (os, architecture) = host_oci_platform().unwrap();
        let config = format!(r#"{{"architecture":"{architecture}","os":"{os}"}}"#).into_bytes();
        let config_digest = digest(&config);
        let layer = vec![0x55; 64 * 1024];
        let layer_digest = digest(&layer);
        let manifest = raw_image_manifest(
            "application/vnd.oci.image.manifest.v1+json",
            &config_digest,
            config.len(),
            &layer_digest,
            layer.len(),
        );
        let manifest_digest = digest(&manifest);
        let _fixture_cleanup = clear_fixture_on_drop();
        install_registry_fixture(
            BTreeMap::from([(manifest_digest.clone(), manifest)]),
            BTreeMap::from([(config_digest, config), (layer_digest, layer)]),
        );
        let (mut coordinator, _) =
            crate::epoch_coordinator::EpochCoordinator::collection_fixture(&root);
        let image_probe = root.join("image-probe");
        fs::write(
            &image_probe,
            format!("#!/bin/sh\nprintf '%s\\n' '{manifest_digest}'\n"),
        )
        .unwrap();
        fs::set_permissions(&image_probe, fs::Permissions::from_mode(0o700)).unwrap();
        coordinator.fixture_image_probe(image_probe);
        let reference = format!("ghcr.io/openkit/worker@{manifest_digest}");
        let acquired = coordinator
            .acquire_image("controlled-tmpfs-reference", &reference)
            .expect("cold Reference under constrained runtime tmpfs");
        assert_eq!(acquired.resulting_digest(), manifest_digest);

        let store = ImageStore::open(root.join("images"), run_root.clone(), &[]).unwrap();
        store
            .read_verified(&manifest_digest)
            .expect("admitted exact manifest");
        assert!(!run_root.join("acquisitions").exists());
        let state_scratch = root.join("acquisitions");
        assert_eq!(
            fs::metadata(&state_scratch).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::read_dir(state_scratch).unwrap().count(),
            0,
            "remove only the request scratch"
        );
    }

    /// Distinguishes a real staging filesystem failure without exposing its path or changing the wire result.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn registry_staging_io_failure_has_safe_host_diagnostic() {
        let _registry_guard = REGISTRY_TEST_LOCK.lock().await;
        let bytes = host_platform_bytes();
        let root = test_root("staging-io-diagnostic");
        let _root_cleanup = remove_test_root(root.clone());
        let _fixture_cleanup = clear_fixture_on_drop();
        install_registry_fixture(
            BTreeMap::from([(
                bytes.selected_digest.clone(),
                bytes.selected_manifest.clone(),
            )]),
            BTreeMap::from([
                (
                    bytes.selected_config_digest.clone(),
                    bytes.selected_config.clone(),
                ),
                (bytes.layer_digest.clone(), bytes.layer.clone()),
            ]),
        );
        let acquisition = RegistryAcquisition::validate(
            AcquisitionTrigger::AuthorizedAttempt,
            &format!("ghcr.io/openkit/worker@{}", bytes.selected_digest),
            &BTreeSet::from(["ghcr.io".to_string()]),
        )
        .expect("valid exact image reference");
        let store = open_store(&root);
        // An overlong leaf fails on Linux even when the test runs as root.
        let staging = root.join(format!("private-path-canary-{}", "x".repeat(256)));
        let error = acquisition
            .acquire(&staging, &store, 1)
            .await
            .expect_err("filesystem must refuse the overlong staging leaf");
        assert!(matches!(error, AcquisitionError::Io(_)));
        assert!(matches!(
            store.read_verified(&bytes.selected_digest),
            Err(StoreError::Missing)
        ));
        let mut journal = Vec::new();
        assert_eq!(
            error.report_effect_failure(&mut journal),
            "image.acquire failed"
        );
        assert_eq!(
            String::from_utf8(journal).unwrap(),
            "nanohost_image_acquisition_failed cause=filesystem_io stage=staging kind=other\n"
        );
        let mut unavailable = Cursor::new(&mut [][..]);
        assert_eq!(
            error.report_effect_failure(&mut unavailable),
            "image.acquire failed"
        );
    }

    #[test]
    fn corrupt_cache_is_a_miss_and_store_io_stays_filesystem_io() {
        assert_eq!(retained_store_read(StoreError::Missing), Ok(()));
        assert_eq!(retained_store_read(StoreError::Corrupt), Ok(()));
        assert_eq!(
            retained_store_read(StoreError::InvalidMetadata),
            Err(AcquisitionError::InvalidOciResult)
        );
        let full = StoreError::from(io::Error::from_raw_os_error(libc::ENOSPC));
        for (error, stage) in [
            (retained_store_read(full).unwrap_err(), "store_read"),
            (acquisition_error_for_store(full), "store_admit"),
        ] {
            let mut journal = Vec::new();
            assert_eq!(
                error.report_effect_failure(&mut journal),
                "image.acquire failed"
            );
            assert_eq!(
                String::from_utf8(journal).unwrap(),
                format!(
                    "nanohost_image_acquisition_failed cause=filesystem_io stage={stage} kind=storage_full\n"
                )
            );
        }
    }

    /// A corrupt retained archive is discarded by the store and fetched again.
    #[tokio::test]
    async fn corrupt_retained_archive_is_refetched() {
        let _registry_guard = REGISTRY_TEST_LOCK.lock().await;
        let bytes = host_platform_bytes();
        let root = test_root("corrupt-refetch");
        let _root_cleanup = remove_test_root(root.clone());
        let _fixture_cleanup = clear_fixture_on_drop();
        install_registry_fixture(
            BTreeMap::from([(
                bytes.selected_digest.clone(),
                bytes.selected_manifest.clone(),
            )]),
            BTreeMap::from([
                (
                    bytes.selected_config_digest.clone(),
                    bytes.selected_config.clone(),
                ),
                (bytes.layer_digest.clone(), bytes.layer.clone()),
            ]),
        );
        let acquisition = RegistryAcquisition::validate(
            AcquisitionTrigger::AuthorizedAttempt,
            &format!("ghcr.io/openkit/worker@{}", bytes.selected_digest),
            &BTreeSet::from(["ghcr.io".to_string()]),
        )
        .expect("manifest reference");
        let store = open_store(&root);
        let staging = root.join("staging-first");
        assert_eq!(
            acquisition.acquire(&staging, &store, 1).await,
            Ok(bytes.selected_digest.clone())
        );
        let stem = bytes
            .selected_digest
            .strip_prefix("sha256:")
            .expect("canonical digest");
        fs::write(root.join("store/content").join(stem), b"corrupt")
            .expect("corrupt retained archive");
        let again = root.join("staging-again");
        assert_eq!(
            acquisition.acquire(&again, &store, 2).await,
            Ok(bytes.selected_digest.clone()),
            "evicted corrupt content must be fetched again"
        );
        store
            .read_verified(&bytes.selected_digest)
            .expect("refetched archive is retained");
    }

    /// Keeps backend failures distinct from observed filesystem evidence.
    #[test]
    fn non_filesystem_acquisition_failure_does_not_invent_io_diagnostic() {
        let mut journal = Vec::new();
        assert_eq!(
            AcquisitionError::Backend.report_effect_failure(&mut journal),
            "image.acquire failed"
        );
        assert!(journal.is_empty());
    }

    /// Checks layout ownership before any content can be admitted to the store.
    #[test]
    fn registry_layout_preserves_private_modes_and_refuses_unsafe_paths() {
        let bytes = host_platform_bytes();
        let manifest = super::parse_image_manifest(&bytes.selected_manifest).unwrap();
        let root = test_root("registry-layout-ownership");
        let _root_cleanup = remove_test_root(root.clone());
        fs::create_dir(&root).unwrap();
        let staging = root.join("layout");
        super::write_image_layout(
            &staging,
            &bytes.selected_digest,
            &bytes.selected_manifest,
            &manifest,
        )
        .expect("fresh layout");
        assert_eq!(
            fs::metadata(&staging).unwrap().permissions().mode() & 0o777,
            0o700
        );
        fs::write(staging.join("canary"), b"owned existing bytes").unwrap();
        assert!(matches!(
            super::write_image_layout(
                &staging,
                &bytes.selected_digest,
                &bytes.selected_manifest,
                &manifest
            ),
            Err(AcquisitionError::Io(_)),
        ));
        assert_eq!(
            fs::read(staging.join("canary")).unwrap(),
            b"owned existing bytes"
        );
        for parent in [root.join("symlink-parent"), root.join("file-parent")] {
            if parent.ends_with("symlink-parent") {
                symlink(&root, &parent).unwrap();
            } else {
                fs::write(&parent, b"parent canary").unwrap();
            }
            assert_eq!(
                super::write_image_layout(
                    &parent.join("refused"),
                    &bytes.selected_digest,
                    &bytes.selected_manifest,
                    &manifest
                ),
                Err(AcquisitionError::InvalidBuildDefinition),
            );
            assert!(!root.join("refused").exists());
        }
    }

    #[tokio::test]
    #[cfg(target_os = "linux")]
    async fn host_platform_index_acquisition_stores_the_child_and_reuses_it() {
        let _registry_guard = REGISTRY_TEST_LOCK.lock().await;
        let (os, architecture) = host_oci_platform().unwrap_or_else(|error| panic!("{error:?}"));
        let bytes = host_platform_bytes_for(os, architecture);
        let root = test_root("host-platform-acquire");
        let _root_cleanup = remove_test_root(root.clone());
        let _fixture_cleanup = clear_fixture_on_drop();
        let mut manifests = BTreeMap::new();
        manifests.insert(bytes.index_digest.clone(), bytes.index.clone());
        manifests.insert(
            bytes.selected_digest.clone(),
            bytes.selected_manifest.clone(),
        );
        let mut blobs = BTreeMap::new();
        blobs.insert(
            bytes.selected_config_digest.clone(),
            bytes.selected_config.clone(),
        );
        blobs.insert(bytes.layer_digest.clone(), bytes.layer.clone());
        install_registry_fixture(manifests, blobs);
        let reference = format!("ghcr.io/openkit/worker@{}", bytes.index_digest);
        let declared = BTreeSet::from(["docker.io".to_string(), "ghcr.io".to_string()]);
        let acquisition = RegistryAcquisition::validate(
            AcquisitionTrigger::AuthorizedAttempt,
            &reference,
            &declared,
        )
        .expect("index reference");
        let store = open_store(&root);
        let parent = root.join("run/acquisitions");
        let staging = parent.join("request-hash");
        assert!(!parent.exists(), "fresh epoch has no acquisitions parent");
        let digest = acquisition
            .acquire(&staging, &store, 1)
            .await
            .expect("selected host manifest");
        assert_eq!(digest, bytes.selected_digest);
        assert_eq!(
            fs::metadata(&parent).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert!(!staging.exists(), "admission removes request staging");
        let listed = store.list().expect("list store");
        assert!(listed.iter().any(|entry| {
            entry.digest == bytes.selected_digest
                && entry.lineage == Some(StoreLineage::Registry(reference.clone()))
        }));
        assert!(
            listed
                .iter()
                .all(|entry| entry.digest != bytes.index_digest)
        );
        let downloads = registry_fixture_blob_downloads();
        assert!(downloads > 0, "first acquisition downloads blobs");
        assert_eq!(registry_fixture_manifest_fetches(&bytes.selected_digest), 1);
        let again = acquisition
            .acquire(&root.join("staging-again"), &store, 2)
            .await
            .expect("retained host manifest");
        assert_eq!(again, bytes.selected_digest);
        assert_eq!(registry_fixture_blob_downloads(), downloads);
        assert_eq!(registry_fixture_manifest_fetches(&bytes.selected_digest), 1);
        assert_eq!(registry_fixture_manifest_fetches(&bytes.index_digest), 2);
        store
            .read_verified(&bytes.selected_digest)
            .expect("retained child");
        assert_eq!(
            store.read_verified(&bytes.index_digest).unwrap_err(),
            StoreError::Missing
        );
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn host_platform_index_import_stores_the_selected_manifest() {
        let (os, architecture) = host_oci_platform().unwrap_or_else(|error| panic!("{error:?}"));
        let bytes = host_platform_bytes_for(os, architecture);
        let root = test_root("host-platform-import");
        let _root_cleanup = remove_test_root(root.clone());
        let archive = host_platform_index_archive(&bytes, &bytes.index, &bytes.index_digest, None);
        let mut cursor = Cursor::new(archive);
        let resolved = resolve_import_archive(&mut cursor, &bytes.index_digest)
            .expect("project the host manifest");
        let ResolvedImport::Projected { digest, .. } = resolved else {
            panic!("index archive must project the host manifest");
        };
        assert_eq!(digest, bytes.selected_digest);
        let store = open_store(&root);
        let archive_path = root.join("index.oci.tar");
        fs::write(&archive_path, cursor.into_inner()).unwrap();
        assert_eq!(
            store
                .admit_local_archive(&bytes.index_digest, File::open(archive_path).unwrap(), 1)
                .expect("admit projected manifest"),
            digest,
        );
        store
            .read_verified(&bytes.selected_digest)
            .expect("stored child");
        assert_eq!(
            store.read_verified(&bytes.index_digest).unwrap_err(),
            StoreError::Missing
        );
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn host_platform_index_import_refuses_a_duplicate_required_blob() {
        let (os, architecture) = host_oci_platform().unwrap_or_else(|error| panic!("{error:?}"));
        let bytes = host_platform_bytes_for(os, architecture);
        let archive = host_platform_index_archive(
            &bytes,
            &bytes.index,
            &bytes.index_digest,
            Some(b"conflicting-layer"),
        );
        let mut cursor = Cursor::new(archive);
        match resolve_import_archive(&mut cursor, &bytes.index_digest) {
            Err(error) => assert_eq!(error, AcquisitionError::InvalidOciResult),
            Ok(_) => panic!("duplicate required blob was admitted"),
        }
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn host_platform_index_import_refuses_a_child_size_mismatch() {
        let (os, architecture) = host_oci_platform().unwrap_or_else(|error| panic!("{error:?}"));
        let bytes = host_platform_bytes_for(os, architecture);
        let index = String::from_utf8(bytes.index.clone())
            .expect("index utf-8")
            .replace(
                &format!(
                    "\"digest\":\"{}\",\"size\":{}",
                    bytes.selected_digest,
                    bytes.selected_manifest.len()
                ),
                &format!("\"digest\":\"{}\",\"size\":1", bytes.selected_digest),
            );
        let index = index.into_bytes();
        let index_digest = digest(&index);
        let archive = host_platform_index_archive(&bytes, &index, &index_digest, None);
        let mut cursor = Cursor::new(archive);
        match resolve_import_archive(&mut cursor, &index_digest) {
            Err(error) => assert_eq!(error, AcquisitionError::InvalidOciResult),
            Ok(_) => panic!("child size mismatch was admitted"),
        }
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn host_platform_index_import_refuses_a_child_media_type_mismatch() {
        let (os, architecture) = host_oci_platform().unwrap_or_else(|error| panic!("{error:?}"));
        let bytes = host_platform_bytes_for(os, architecture);
        let index = String::from_utf8(bytes.index.clone())
            .expect("index utf-8")
            .replace(
                &format!(
                    "\"mediaType\":\"application/vnd.oci.image.manifest.v1+json\",\"digest\":\"{}\"",
                    bytes.selected_digest
                ),
                &format!(
                    "\"mediaType\":\"application/vnd.docker.distribution.manifest.v2+json\",\"digest\":\"{}\"",
                    bytes.selected_digest
                ),
            );
        let index = index.into_bytes();
        let index_digest = digest(&index);
        let archive = host_platform_index_archive(&bytes, &index, &index_digest, None);
        let mut cursor = Cursor::new(archive);
        match resolve_import_archive(&mut cursor, &index_digest) {
            Err(error) => assert_eq!(error, AcquisitionError::InvalidOciResult),
            Ok(_) => panic!("child media type mismatch was admitted"),
        }
    }

    #[tokio::test]
    #[ignore = "acquires the public v0.1.0-rc.3 worker-runtimes index from ghcr.io"]
    #[cfg(target_os = "linux")]
    async fn published_rc3_worker_index_acquires_the_host_child() {
        const REFERENCE: &str = "ghcr.io/lingkaix/openkit-worker-runtimes@sha256:fd77ca67b963a6c172cc97602c7ebc71b0356cc933a0a0b381374354ef85aeed";
        let declared = BTreeSet::from(["ghcr.io".to_string()]);
        let acquisition = RegistryAcquisition::validate(
            AcquisitionTrigger::AuthorizedAttempt,
            REFERENCE,
            &declared,
        )
        .expect("published index reference");
        let root = test_root("published-rc3-worker");
        let _root_cleanup = remove_test_root(root.clone());
        let store = open_store(&root);
        let digest = acquisition
            .acquire(&root.join("staging"), &store, 1)
            .await
            .expect("acquire published index");
        assert_ne!(digest, REFERENCE.rsplit_once('@').expect("digest").1);
        store.read_verified(&digest).expect("stored host child");
        eprintln!("selected child digest {digest}");
    }

    /// Builds one index archive, optionally repeating the selected layer with conflicting bytes.
    #[cfg(target_os = "linux")]
    fn host_platform_index_archive(
        bytes: &HostPlatformBytes,
        index: &[u8],
        index_digest: &str,
        duplicate_layer: Option<&[u8]>,
    ) -> Vec<u8> {
        let layout = format!(
            "{{\"schemaVersion\":2,\"manifests\":[{{\"mediaType\":\"application/vnd.oci.image.index.v1+json\",\"digest\":\"{index_digest}\",\"size\":{}}}]}}",
            index.len()
        );
        let mut archive = Vec::new();
        super::append_test_tar_member(
            &mut archive,
            "oci-layout",
            b"{\"imageLayoutVersion\":\"1.0.0\"}\n",
        );
        super::append_test_tar_member(&mut archive, "index.json", layout.as_bytes());
        super::append_test_tar_member(
            &mut archive,
            &format!(
                "blobs/sha256/{}",
                index_digest.strip_prefix("sha256:").unwrap()
            ),
            index,
        );
        super::append_test_tar_member(
            &mut archive,
            &format!(
                "blobs/sha256/{}",
                bytes.selected_digest.strip_prefix("sha256:").unwrap()
            ),
            &bytes.selected_manifest,
        );
        super::append_test_tar_member(
            &mut archive,
            &format!(
                "blobs/sha256/{}",
                bytes
                    .selected_config_digest
                    .strip_prefix("sha256:")
                    .unwrap()
            ),
            &bytes.selected_config,
        );
        super::append_test_tar_member(
            &mut archive,
            &format!(
                "blobs/sha256/{}",
                bytes.layer_digest.strip_prefix("sha256:").unwrap()
            ),
            &bytes.layer,
        );
        if let Some(duplicate) = duplicate_layer {
            super::append_test_tar_member(
                &mut archive,
                &format!(
                    "blobs/sha256/{}",
                    bytes.layer_digest.strip_prefix("sha256:").unwrap()
                ),
                duplicate,
            );
        }
        archive.extend_from_slice(&[0_u8; 1024]);
        archive
    }

    /// Removes one temporary root when the test ends.
    fn remove_test_root(root: PathBuf) -> impl Drop {
        struct Guard(PathBuf);
        impl Drop for Guard {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        Guard(root)
    }

    /// Clears the in-process registry when the acquisition test ends.
    fn clear_fixture_on_drop() -> impl Drop {
        struct Guard;
        impl Drop for Guard {
            fn drop(&mut self) {
                clear_registry_fixture();
            }
        }
        Guard
    }

    #[tokio::test]
    async fn l2_registry_acquire_with_ctx_honors_cancel_epoch_and_manual_deadline() {
        use std::sync::Arc;
        use crate::exec_ctx::{
            AttemptCancelHandle, Clock, EpochCancelToken, ExecCtx, ManualClock, OwnerBudget,
        };
        use crate::host_control::AttemptId;

        let _guard = REGISTRY_TEST_LOCK.lock().await;
        let _clear = clear_fixture_on_drop();
        let root = test_root("l2-registry-exec-ctx");
        let _cleanup = remove_test_root(root.clone());
        let store = open_store(&root);
        let bytes = host_platform_bytes();
        install_registry_fixture(
            BTreeMap::from([(
                bytes.selected_digest.clone(),
                bytes.selected_manifest.clone(),
            )]),
            BTreeMap::from([
                (
                    bytes.selected_config_digest.clone(),
                    bytes.selected_config.clone(),
                ),
                (bytes.layer_digest.clone(), bytes.layer.clone()),
            ]),
        );
        let acquisition = RegistryAcquisition::validate(
            AcquisitionTrigger::AuthorizedAttempt,
            &format!("ghcr.io/openkit/worker@{}", bytes.selected_digest),
            &BTreeSet::from(["ghcr.io".to_string()]),
        )
        .expect("validate registry acquisition");

        // Case 1: ManualClock deadline expiry aborts slow manifest fetch immediately.
        let (entered_tx1, entered_rx1) = tokio::sync::oneshot::channel();
        {
            let mut fixture = super::REGISTRY_FIXTURE.lock().unwrap();
            fixture.as_mut().unwrap().manifest_gate = Some((Duration::from_secs(30), entered_tx1));
        }
        let clock = Arc::new(ManualClock::new(1_000));
        let cancel = AttemptCancelHandle::new();
        let epoch = EpochCancelToken::new();
        let ctx = ExecCtx::bind(
            AttemptId::for_test(401),
            OwnerBudget::new(250, None, None),
            clock.now(),
            clock.clone(),
            cancel,
            epoch,
        );
        let clock_adv = clock.clone();
        let adv = tokio::spawn(async move {
            let _ = entered_rx1.await;
            clock_adv.advance_ms(250);
        });
        let staging_1 = root.join("staging-1");
        let started = std::time::Instant::now();
        let err = acquisition
            .acquire_with_ctx(&ctx, &staging_1, &store, 1)
            .await
            .expect_err("deadline expiry must abort registry acquisition");
        adv.await.unwrap();
        assert_eq!(err, AcquisitionError::Backend);
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(!staging_1.exists(), "staging root must be cleaned after abort");
        assert!(store.read_verified(&bytes.selected_digest).is_err());

        // Case 2: Epoch invalidation aborts slow manifest fetch immediately.
        let (entered_tx2, entered_rx2) = tokio::sync::oneshot::channel();
        {
            let mut fixture = super::REGISTRY_FIXTURE.lock().unwrap();
            fixture.as_mut().unwrap().manifest_gate = Some((Duration::from_secs(30), entered_tx2));
        }
        let clock2 = Arc::new(ManualClock::new(2_000));
        let cancel2 = AttemptCancelHandle::new();
        let epoch2 = EpochCancelToken::new();
        let ctx2 = ExecCtx::bind(
            AttemptId::for_test(402),
            OwnerBudget::new(60_000, None, None),
            clock2.now(),
            clock2,
            cancel2,
            epoch2.clone(),
        );
        let epoch_inv = epoch2.clone();
        let inv = tokio::spawn(async move {
            let _ = entered_rx2.await;
            epoch_inv.invalidate("epoch fault");
        });
        let staging_2 = root.join("staging-2");
        let err2 = acquisition
            .acquire_with_ctx(&ctx2, &staging_2, &store, 2)
            .await
            .expect_err("epoch invalidation must abort registry acquisition");
        inv.await.unwrap();
        assert_eq!(err2, AcquisitionError::Backend);
        assert!(!staging_2.exists());
    }

    #[test]
    fn l2_bounded_command_output_with_ctx_kills_and_reaps_process_group() {
        use std::sync::Arc;
        use crate::exec_ctx::{
            AttemptCancelHandle, Clock, EpochCancelToken, ExecCtx, OwnerBudget, SystemClock,
        };
        use crate::host_control::AttemptId;

        let root = test_root("l2-build-pgid");
        let _cleanup = remove_test_root(root.clone());
        fs::create_dir_all(&root).expect("create test root");
        let pid_file = root.join("grandchild.pid");
        let output = root.join("cmd.out");

        let clock = Arc::new(SystemClock::new());
        let cancel = AttemptCancelHandle::new();
        let epoch = EpochCancelToken::new();
        let ctx = ExecCtx::bind(
            AttemptId::for_test(403),
            OwnerBudget::new(30_000, None, None),
            clock.now(),
            clock,
            cancel.clone(),
            epoch,
        );
        let mut command = std::process::Command::new("/bin/sh");
        command
            .arg("-c")
            .arg("sleep 30 & echo $! > \"$1\"; wait")
            .arg("sh")
            .arg(&pid_file);

        let pid_file_bg = pid_file.clone();
        let cancel_bg = cancel.clone();
        let trigger = std::thread::spawn(move || {
            for _ in 0..200 {
                if let Ok(text) = fs::read_to_string(&pid_file_bg)
                    && let Ok(pid) = text.trim().parse::<libc::pid_t>()
                    && pid > 1
                {
                    cancel_bg.cancel();
                    return pid;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            panic!("grandchild pid file was not written");
        });

        let result =
            super::bounded_command_output_with_deadline(&mut command, &output, ctx.as_deadline());
        let grandchild_pid = trigger.join().unwrap();
        assert_eq!(result, Err(AcquisitionError::UnsupportedBuildCapability));

        let mut dead = false;
        for _ in 0..50 {
            if unsafe { libc::kill(grandchild_pid, 0) } == -1 {
                dead = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(dead, "grandchild pid {grandchild_pid} survived process-group kill");
    }

    #[test]
    fn l2_build_plan_execute_with_ctx_honors_caller_deadline_not_definition_time_limit() {
        use std::sync::Arc;
        use crate::exec_ctx::{
            AttemptCancelHandle, Clock, EpochCancelToken, ExecCtx, ManualClock, OwnerBudget,
        };
        use crate::host_control::AttemptId;

        let root = test_root("l2-build-deadline");
        let _cleanup = remove_test_root(root.clone());
        let store = open_store(&root);
        let digest_val = digest(b"l2-parent");
        let mut definition = build_definition(format!(
            "FROM docker.io/openkit/base@{digest_val}\nRUN echo hi\n"
        ));
        definition.time_limit = BUILD_MAX_TIME; // 30 minutes
        let plan = BuildPlan::validate(
            definition,
            &BTreeSet::from(["docker.io".to_string()]),
            &root.join("docker.sock"),
            &root.join("build-root"),
        )
        .expect("validate plan");

        let clock = Arc::new(ManualClock::new(10_000));
        let cancel = AttemptCancelHandle::new();
        let epoch = EpochCancelToken::new();
        let ctx = ExecCtx::bind(
            AttemptId::for_test(404),
            OwnerBudget::new(100, None, None),
            clock.now(),
            clock.clone(),
            cancel,
            epoch,
        );
        // Expire ExecCtx via ManualClock while definition.time_limit is 30 minutes.
        clock.advance_ms(100);
        let mutated = std::sync::atomic::AtomicBool::new(false);
        let err = plan
            .execute_and_admit_with_ctx(&ctx, &store, 1, &mutated, |_, _, _, _, _| Ok(()))
            .expect_err("expired ExecCtx must fail build before spawning");
        assert_eq!(err, AcquisitionError::Backend);
        assert!(!mutated.load(std::sync::atomic::Ordering::SeqCst));
    }

    struct FakeImageBackend {
        socket: PathBuf,
        import_result: std::sync::Mutex<
            Box<
                dyn FnMut(
                        &super::ExecCtx,
                        &std::sync::atomic::AtomicBool,
                    ) -> Result<
                        super::ImageBackendImportOutcome,
                        super::ImageBackendImportError,
                    > + Send,
            >,
        >,
    }

    impl FakeImageBackend {
        fn new(
            socket: PathBuf,
            import_fn: impl FnMut(
                    &super::ExecCtx,
                    &std::sync::atomic::AtomicBool,
                ) -> Result<
                    super::ImageBackendImportOutcome,
                    super::ImageBackendImportError,
                > + Send
                + 'static,
        ) -> Self {
            Self {
                socket,
                import_result: std::sync::Mutex::new(Box::new(import_fn)),
            }
        }
    }

    impl super::ImageBackendOps for FakeImageBackend {
        fn docker_socket(&self) -> &Path {
            &self.socket
        }

        fn import_attempt_image_with_ctx(
            &self,
            _store: &ImageStore,
            _digest: &str,
            ctx: &super::ExecCtx,
            backend_contacted: &std::sync::atomic::AtomicBool,
        ) -> Result<super::ImageBackendImportOutcome, super::ImageBackendImportError> {
            (self.import_result.lock().unwrap())(ctx, backend_contacted)
        }

        fn bind_retained_parent_with_ctx(
            &self,
            _digest: &str,
            _alias: &str,
            _content: File,
            _ctx: &super::ExecCtx,
            _mutated: &std::sync::atomic::AtomicBool,
        ) -> Result<(), AcquisitionError> {
            Ok(())
        }
    }

    struct FakeBuildFetcher(Result<String, &'static str>);

    impl super::BuildInputFetcher for FakeBuildFetcher {
        fn fetch_build_input<'a>(
            &'a self,
            _ctx: &'a super::ExecCtx,
            _object_id: &'a str,
            _dockerfile_digest: &'a str,
            _dockerfile_byte_length: u64,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, &'static str>> + Send + 'a>> {
            let res = self.0.clone();
            Box::pin(async move { res })
        }
    }

    fn test_image_grant(
        object_id: &str,
        attempt: u64,
        spec: serde_json::Value,
    ) -> (
        crate::host_control::AttemptGrant,
        crate::exec_ctx::AttemptCancelHandle,
    ) {
        use std::sync::Arc;
        use crate::exec_ctx::{EpochCancelToken, ExecCtx, OwnerBudget, SystemClock};
        use crate::host_control::{AttemptGrant, AttemptId, AttemptKey, AttemptOp};
        use crate::object_contract::HostObjectKind;

        let clock: Arc<dyn crate::exec_ctx::Clock> = Arc::new(SystemClock::new());
        let epoch = EpochCancelToken::new();
        let now = clock.now();
        let budget = OwnerBudget::new(5_000, None, None);
        let deadline_at = budget.deadline_from(now);
        let cancel = crate::exec_ctx::AttemptCancelHandle::new();
        let attempt_id = AttemptId::for_test(attempt);
        let ctx = ExecCtx::bind(attempt_id, budget, now, clock, cancel.clone(), epoch);
        let grant = AttemptGrant {
            key: AttemptKey::new(object_id, attempt_id),
            kind: HostObjectKind::Image,
            op: AttemptOp::StartObject,
            spec,
            budget,
            admitted_at: now,
            deadline_at,
            ctx,
            sandbox_facts: None,
        };
        (grant, cancel)
    }

    #[tokio::test]
    async fn l4b_image_acquire_worker_local_hit_and_post_contact_unknown() {
        use std::sync::Arc;
        use std::sync::atomic::Ordering;
        use crate::attempt_runtime::{AttemptRuntime, LaneConfig, SpawnOutcome};
        use crate::host_control::{AttemptLoans, AttemptResidue};
        use crate::host_kernel::ExecutorOutcome;
        use crate::persistent_volume::PersistentVolumeStore;

        let root = test_root("l4b-image-acquire-worker");
        let _cleanup = remove_test_root(root.clone());
        let store = open_store(&root);
        let local_digest = digest(b"l4b-local-image");
        let (runtime, mut exit_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));

        // 1. Local digest succeeds through fake backend.
        let deps_ok = super::ImageWorkerDeps {
            image_store: store.clone(),
            image_backend: Arc::new(FakeImageBackend::new(
                root.join("docker.sock"),
                |_ctx, contacted| {
                    contacted.store(true, Ordering::SeqCst);
                    Ok(super::ImageBackendImportOutcome::Imported)
                },
            )),
            persistent_volumes: PersistentVolumeStore::open_for_test(
                root.join("volumes"),
                root.join("docker.sock"),
            ),
            epoch_root: root.join("epoch"),
            run_root: root.join("run"),
            build_input_fetcher: None,
        };
        let (grant_ok, _cancel) = test_image_grant(
            "img-acquire-1",
            1,
            serde_json::json!({
                "operation": "acquire",
                "imageReference": local_digest
            }),
        );
        assert!(matches!(
            runtime.spawn(grant_ok, AttemptLoans::default(), move |g, l, h| {
                super::run_image_acquire_attempt(deps_ok, g, l, h)
            }),
            SpawnOutcome::Registered { .. }
        ));
        let notice = exit_rx.recv().await.expect("exit notice");
        assert!(matches!(
            notice.outcome,
            ExecutorOutcome::Succeeded { ref result } if result["digest"] == local_digest
        ));
        assert_eq!(notice.residue, AttemptResidue::None);

        // 2. Failure after backend contact reports Unknown with AttemptResidue::Unknown.
        let deps_unknown = super::ImageWorkerDeps {
            image_store: store.clone(),
            image_backend: Arc::new(FakeImageBackend::new(
                root.join("docker.sock"),
                |_ctx, contacted| {
                    contacted.store(true, Ordering::SeqCst);
                    Err(super::ImageBackendImportError::ImportAfterContact)
                },
            )),
            persistent_volumes: PersistentVolumeStore::open_for_test(
                root.join("volumes"),
                root.join("docker.sock"),
            ),
            epoch_root: root.join("epoch"),
            run_root: root.join("run"),
            build_input_fetcher: None,
        };
        let (grant_unk, _cancel2) = test_image_grant(
            "img-acquire-2",
            2,
            serde_json::json!({
                "operation": "acquire",
                "imageReference": local_digest
            }),
        );
        assert!(matches!(
            runtime.spawn(grant_unk, AttemptLoans::default(), move |g, l, h| {
                super::run_image_acquire_attempt(deps_unknown, g, l, h)
            }),
            SpawnOutcome::Registered { .. }
        ));
        let notice_unk = exit_rx.recv().await.expect("exit notice");
        assert!(matches!(
            notice_unk.outcome,
            ExecutorOutcome::Unknown { ref inspection, .. } if inspection == "inspect_local_image_store"
        ));
        assert_eq!(notice_unk.residue, AttemptResidue::Unknown);
    }

    #[tokio::test]
    async fn l4b_image_build_and_inspect_workers_refuse_pre_contact_without_residue() {
        use std::sync::Arc;
        use crate::attempt_runtime::{AttemptRuntime, LaneConfig, SpawnOutcome};
        use crate::host_control::{AttemptLoans, AttemptResidue};
        use crate::host_kernel::ExecutorOutcome;
        use crate::object_contract::FailureResidue;
        use crate::persistent_volume::PersistentVolumeStore;

        let root = test_root("l4b-image-build-inspect");
        let _cleanup = remove_test_root(root.clone());
        let store = open_store(&root);
        let (runtime, mut exit_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));

        // Pre-contact lineage mismatch in image.build returns Failed(None) with zero backend calls.
        let dockerfile = format!("FROM docker.io/openkit/base@{}\n", digest(b"parent"));
        let deps_build = super::ImageWorkerDeps {
            image_store: store.clone(),
            image_backend: Arc::new(FakeImageBackend::new(
                root.join("docker.sock"),
                |_ctx, _contacted| panic!("backend must not be contacted on lineage mismatch"),
            )),
            persistent_volumes: PersistentVolumeStore::open_for_test(
                root.join("volumes"),
                root.join("docker.sock"),
            ),
            epoch_root: root.join("epoch"),
            run_root: root.join("run"),
            build_input_fetcher: Some(Arc::new(FakeBuildFetcher(Ok(dockerfile.clone())))),
        };
        let (grant_build, _cancel) = test_image_grant(
            "img-build-bad-digest",
            1,
            serde_json::json!({
                "operation": "build",
                "contextRef": super::EMPTY_BUILD_CONTEXT_REF,
                "contextDigest": super::EMPTY_BUILD_CONTEXT_DIGEST,
                "dockerfileDigest": digest(b"wrong-dockerfile-digest"),
                "dockerfileByteLength": dockerfile.len(),
                "arguments": {},
                "argumentsDigest": digest(b"{}"),
                "egress": [],
                "layerLimit": 8,
                "outputLimitBytes": 1024 * 1024,
                "timeLimitSeconds": 60
            }),
        );
        assert!(matches!(
            runtime.spawn(grant_build, AttemptLoans::default(), move |g, l, h| {
                super::run_image_build_attempt(deps_build, g, l, h)
            }),
            SpawnOutcome::Registered { .. }
        ));
        let notice = exit_rx.recv().await.expect("exit notice");
        assert!(matches!(
            notice.outcome,
            ExecutorOutcome::Failed {
                ref cause,
                residue: FailureResidue::None,
                ..
            } if cause == "image.build lineage rejected"
        ));
        assert_eq!(notice.residue, AttemptResidue::None);

        // Pre-cancelled image.inspect returns Failed(None) immediately.
        let deps_inspect = super::ImageWorkerDeps {
            image_store: store,
            image_backend: Arc::new(FakeImageBackend::new(
                root.join("docker.sock"),
                |_ctx, _contacted| Ok(super::ImageBackendImportOutcome::AlreadyPresent),
            )),
            persistent_volumes: PersistentVolumeStore::open_for_test(
                root.join("volumes"),
                root.join("docker.sock"),
            ),
            epoch_root: root.join("epoch"),
            run_root: root.join("run"),
            build_input_fetcher: None,
        };
        let (grant_inspect, cancel_inspect) = test_image_grant(
            "img-inspect-cancel",
            2,
            serde_json::json!({
                "operation": "inspect",
                "imageDigest": digest(b"inspect-target")
            }),
        );
        cancel_inspect.cancel();
        assert!(matches!(
            runtime.spawn(grant_inspect, AttemptLoans::default(), move |g, l, h| {
                super::run_image_inspect_attempt(deps_inspect, g, l, h)
            }),
            SpawnOutcome::Registered { .. }
        ));
        let notice_inspect = exit_rx.recv().await.expect("exit notice");
        assert!(matches!(
            notice_inspect.outcome,
            ExecutorOutcome::Failed {
                ref cause,
                residue: FailureResidue::None,
                ..
            } if cause == "cancelled"
        ));
        assert_eq!(notice_inspect.residue, AttemptResidue::None);
    }
}
