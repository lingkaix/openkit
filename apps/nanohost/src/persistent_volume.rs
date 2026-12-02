//! Epoch-external retained Worker volume storage.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::ffi::{CString, OsStr, OsString};
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::thread::{self, sleep};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// Fixed execution-host root retained independently of Runtime Epoch roots.
pub const PERSISTENT_VOLUME_ROOT: &str = "/var/lib/openkit/nanohost-work";

/// Definite seed refusal after the stopped container and staging are removed.
pub(crate) const IMAGE_SEED_REJECTED: &str = "persistent storage image seed failed";

/// Failed Docker copy after the stopped container and staging are removed.
pub(crate) const IMAGE_SEED_COPY_FAILED: &str = "private Docker seed copy failed";

/// Unwound extractor after the stopped container and staging are removed.
pub(crate) const IMAGE_SEED_EXTRACTION_FAILED: &str = "private Docker seed extraction failed";

const METADATA_NAME: &str = "identity.json";
const IDENTITY_UNAVAILABLE: &str = "persistent storage association identity unavailable";
const MAX_TARGETS: usize = 32;
const MAX_SEED_ENTRIES: u64 = 1_000_000;
const MAX_SEED_BYTES: u64 = 16 * 1024 * 1024 * 1024;
const SEED_FREE_BYTE_RESERVE: u64 = 64 * 1024 * 1024;
const SEED_FREE_INODE_RESERVE: u64 = 1_024;
const TAR_BLOCK_BYTES: usize = 512;
const MAX_TAR_ZERO_TAIL_BYTES: u64 = 1024 * 1024;
const MAX_SAFE_JSON_INTEGER: u64 = 9_007_199_254_740_991;
const DOCKER_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_DOCKER_INSPECT_BYTES: usize = 512 * 1024;
const FAMILY_LABEL: &str = "org.openkit.storage.family";
const VERSION_LABEL: &str = "org.openkit.storage.version";

/// Verified immutable storage layout read from one exact local OCI image.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageStorageLayout {
    pub digest: String,
    /// Immutable OCI build provenance, distinct from storage layout and its digest.
    release_identity: Value,
    pub family: Option<String>,
    pub version: Option<String>,
    pub uid: u32,
    pub gid: u32,
    pub working_directory: String,
    pub os: String,
    pub architecture: String,
    pub targets: Vec<String>,
    environment_defaults: EnvironmentDefaults,
}

/// Bounded literal defaults from verified Config.Env; Debug never exposes values.
#[derive(Clone, PartialEq, Eq)]
struct EnvironmentDefaults {
    defaults_digest: String,
    values: BTreeMap<String, String>,
}

impl std::fmt::Debug for EnvironmentDefaults {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("EnvironmentDefaults")
            .field("defaults_digest", &self.defaults_digest)
            .field("names", &self.values.keys().collect::<Vec<_>>())
            .finish()
    }
}

impl ImageStorageLayout {
    /// Returns the exact Core-compatible digest over the admitted layout facts.
    pub fn layout_digest(&self) -> String {
        let string = |value: &str| serde_json::to_string(value).expect("string JSON");
        let family = serde_json::to_string(&self.family).expect("family JSON");
        let version = serde_json::to_string(&self.version).expect("version JSON");
        let targets = self
            .targets
            .iter()
            .map(|target| format!("{{\"target\":{}}}", string(target)))
            .collect::<Vec<_>>()
            .join(",");
        let canonical = format!(
            "{{\"family\":{family},\"version\":{version},\"uid\":{},\"gid\":{},\"workingDirectory\":{},\"platform\":{{\"architecture\":{},\"os\":{}}},\"targets\":[{targets}]}}",
            self.uid,
            self.gid,
            string(&self.working_directory),
            string(&self.architecture),
            string(&self.os),
        );
        format!("sha256:{:x}", Sha256::digest(canonical.as_bytes()))
    }

    /// Projects only the bounded immutable image facts admitted by Core.
    pub fn result_json(&self) -> Value {
        json!({
            "digest": self.digest,
            "releaseIdentity": self.release_identity,
            "environmentDefaults": {
                "defaultsDigest": self.environment_defaults.defaults_digest,
                "values": self.environment_defaults.values,
            },
            "platform": {"os": self.os, "architecture": self.architecture},
            "storageLayout": {
                "family": self.family,
                "version": self.version,
                "uid": self.uid,
                "gid": self.gid,
                "workingDirectory": self.working_directory,
                "targets": self.targets.iter().map(|target| json!({"target": target})).collect::<Vec<_>>(),
            }
        })
    }
}

/// Core-selected fixed target identity for one retained association.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StorageTargetBinding {
    pub target: String,
    pub volume_ref: String,
}

/// Exact Core-selected attachment input; it contains no host path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StorageAttachmentRequest {
    pub storage_ref: String,
    pub scope_digest: String,
    pub attachment_generation: u64,
    pub layout_digest: String,
    pub targets: Vec<StorageTargetBinding>,
}

/// One NanoHost-derived fixed writable bind mount.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StorageMount {
    pub source: PathBuf,
    pub target: String,
    /// Closed memory-backed source proof; absent for retained volumes.
    pub credential: Option<crate::credential_carrier::CredentialMount>,
    /// Process-local retained identity; absent only for separate credential mounts or readonly fixtures.
    pub(crate) verified_volume: Option<VerifiedVolume>,
}

/// Live descriptors prevent inode reuse while local writers consume an attachment.
#[derive(Debug, Clone)]
pub(crate) struct VerifiedVolume {
    root: Arc<File>,
    directory: Arc<File>,
    identity: (u64, u64, u64, u64),
}

impl PartialEq for VerifiedVolume {
    fn eq(&self, other: &Self) -> bool {
        self.identity == other.identity
    }
}
impl Eq for VerifiedVolume {}

impl VerifiedVolume {
    /// Retains the checked attachment handles; never reconstructs them from a later pathname.
    fn capture(root: Arc<File>, directory: File) -> io::Result<Self> {
        let owner = root.metadata()?;
        let target = directory.metadata()?;
        Ok(Self {
            root,
            directory: Arc::new(directory),
            identity: (owner.dev(), owner.ino(), target.dev(), target.ino()),
        })
    }

    /// Checks the actual opened writer directory, then returns that same descriptor for all writes.
    fn open_for_write(&self, source: &Path, owner: &File) -> io::Result<File> {
        let expected_owner = self.root.metadata()?;
        let actual_owner = owner.metadata()?;
        if (expected_owner.dev(), expected_owner.ino()) != (actual_owner.dev(), actual_owner.ino())
        {
            return Err(io::Error::other("retained store identity mismatch"));
        }
        let directory = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(source)?;
        let expected = self.directory.metadata()?;
        let actual = directory.metadata()?;
        if (expected.dev(), expected.ino()) != (actual.dev(), actual.ino()) {
            return Err(io::Error::other("retained target identity mismatch"));
        }
        Ok(directory)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StoredTarget {
    /// Owned descriptive additions retained only in identity.json, never in mount or result projections.
    extensions: serde_json::Map<String, Value>,
    target: String,
    volume_ref: String,
    initialized: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StoredAttachment {
    /// Owned descriptive additions retained only in identity.json, never in mount or result projections.
    extensions: serde_json::Map<String, Value>,
    generation: u64,
    sandbox_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StorageMetadata {
    /// Owned descriptive additions retained only in identity.json, never in mount or result projections.
    extensions: serde_json::Map<String, Value>,
    storage_ref: String,
    scope_digest: String,
    layout_digest: String,
    uid: u32,
    gid: u32,
    family: Option<String>,
    version: Option<String>,
    os: String,
    architecture: String,
    attachment_generation: u64,
    state: String,
    attachment: Option<StoredAttachment>,
    targets: Vec<StoredTarget>,
}

/// Descriptor and stable volume identity proved by the retained attachment owner.
pub struct CollectionWorktree {
    /// Already-open work slot; traversal must retain this descriptor.
    pub worktree: OwnedFd,
    /// Host-owned selected volume reference, used only for private-store scoping.
    pub volume_ref: String,
}

/// Uses exactly the sandbox.create identity grammars for collection correlation.
pub fn valid_collection_identity(storage_ref: &str, scope_digest: &str, sandbox_id: &str) -> bool {
    validate_opaque_ref(storage_ref).is_ok()
        && validate_digest(scope_digest).is_ok()
        && !sandbox_id.is_empty()
        && sandbox_id.len() <= 512
        && !sandbox_id.chars().any(char::is_control)
}

/// Authority established by the caller's C1 first-delivery and original-epoch checks.
///
/// An uncertain duplicate must use ExistingOnly; generation or request equality is not authority.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StorageAttachAdmission {
    ExistingOnly,
    AuthorizedFirstCreate,
}

/// Bounded pre-mutation refusals; these contain no paths or request material.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StorageAttachRefusal {
    Busy,
    LookupUnavailable,
    PurgePending,
    OriginalAssociationMissing,
    ExistingIdentityUnavailable,
}

/// Separates pre-mutation refusal from a bounded failure in admitted storage work.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StorageAttachError {
    Refused(StorageAttachRefusal),
    Storage(&'static str),
}

impl StorageAttachError {
    /// Returns only a fixed diagnostic; the request-local wire failure remains A2-owned.
    pub fn message(self) -> &'static str {
        match self {
            Self::Refused(StorageAttachRefusal::Busy) => "persistent storage busy",
            Self::Refused(StorageAttachRefusal::LookupUnavailable) => {
                "persistent storage lookup unavailable"
            }
            Self::Refused(StorageAttachRefusal::PurgePending) => {
                "persistent storage purge outcome unknown"
            }
            Self::Refused(StorageAttachRefusal::OriginalAssociationMissing) => {
                "persistent storage original association missing"
            }
            Self::Refused(StorageAttachRefusal::ExistingIdentityUnavailable) => {
                "persistent storage existing identity unavailable"
            }
            Self::Storage(message) => message,
        }
    }
}

impl From<&'static str> for StorageAttachError {
    fn from(message: &'static str) -> Self {
        Self::Storage(message)
    }
}

/// The two fixed leaves consulted before attachment can mutate retained storage.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AttachLookup {
    PurgeMarker,
    Association,
}

/// Test-only barriers for replacing the public store path during an attachment.
#[cfg(test)]
#[derive(Clone, Copy, PartialEq, Eq)]
enum AttachSwapPoint {
    AfterLookups,
    AssociationCreated,
    SeedStaged,
    BeforeMountReturn,
    CollectionPurge,
    ReleaseBeforeWrite,
    PurgeBeforeRename,
    PurgeBeforeRemove,
}

/// Test-only receiver faults and effect counts; no retained state or production authority.
#[cfg(test)]
#[derive(Default)]
struct AttachFixture {
    association_creates: std::sync::atomic::AtomicUsize,
    seeds: std::sync::atomic::AtomicUsize,
    seed_archive: Option<Vec<u8>>,
    lookup_error: Option<(AttachLookup, i32)>,
    metadata_read_error_after_successes: std::sync::Mutex<Option<usize>>,
    metadata_write_error_after_successes: std::sync::Mutex<Option<usize>>,
    release_directory_sync_error: std::sync::atomic::AtomicBool,
    root_swap: Option<(AttachSwapPoint, PathBuf, PathBuf)>,
    leaf_swap: Option<(AttachSwapPoint, PathBuf, PathBuf, PathBuf)>,
    tomb_collision: Option<PathBuf>,
    swapped: std::sync::atomic::AtomicBool,
    initialization_error: bool,
    seed_spawn_error: bool,
}

/// Disk facts that decide whether one opened association can be released.
enum AssociationInspection {
    Record(StorageMetadata),
    Unpublished,
    VolumesMissing(StorageMetadata),
}

/// Host-local retained-volume owner bound to one private Docker epoch socket.
pub struct PersistentVolumeStore {
    root: PathBuf,
    docker_socket: PathBuf,
    owner_uid: u32,
    /// The original store for this owner; a later pathname replacement cannot redefine it.
    verified_root: Arc<File>,
    /// Live leaf identities, keyed by the canonical ref hash, retained until purge or owner drop.
    verified_associations: BTreeMap<String, Arc<File>>,
    #[cfg(test)]
    attach_fixture: AttachFixture,
    /// Runs in a fixture at the last point before a retained write of this owner.
    #[cfg(test)]
    pub(crate) fixture_before_write: Option<std::sync::Arc<dyn Fn() + Send + Sync>>,
}

impl PersistentVolumeStore {
    /// Opens retained metadata without settling any existing writer.
    pub fn open_fixed(docker_socket: PathBuf) -> Result<Self, &'static str> {
        Self::open_at(PathBuf::from(PERSISTENT_VOLUME_ROOT), docker_socket, 0)
    }

    fn open_at(
        root: PathBuf,
        docker_socket: PathBuf,
        owner_uid: u32,
    ) -> Result<Self, &'static str> {
        let _bootstrap_lock = if !root.exists() {
            DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&root)
                .map_err(|_| "persistent volume root unavailable")?;
            let directory = lock_root_directory(&root).map_err(|error| {
                if error.kind() == io::ErrorKind::WouldBlock {
                    "persistent storage busy"
                } else {
                    "persistent volume root unavailable"
                }
            })?;
            if directory
                .metadata()
                .map_err(|_| "persistent volume root unavailable")?
                .uid()
                != owner_uid
            {
                return Err("persistent volume root identity invalid");
            }
            directory
                .set_permissions(fs::Permissions::from_mode(0o700))
                .map_err(|_| "persistent volume root unavailable")?;
            Some(directory)
        } else {
            None
        };
        let verified_root = Arc::new(
            Self::open_root_path(&root, owner_uid)
                .map_err(|_| "persistent volume root identity invalid")?,
        );
        Ok(Self {
            root,
            docker_socket,
            owner_uid,
            verified_root,
            verified_associations: BTreeMap::new(),
            #[cfg(test)]
            attach_fixture: AttachFixture::default(),
            #[cfg(test)]
            fixture_before_write: None,
        })
    }

    /// Supplies real handle identity to preexisting manual test fixtures, never production admission.
    #[cfg(test)]
    pub(crate) fn fixture_retained_mount(&self, source: &Path, target: &str) -> StorageMount {
        let _root = self.open_attachment_root().expect("fixture original store");
        assert!(source.starts_with(&self.root));
        let directory = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(source)
            .expect("fixture volume directory");
        StorageMount {
            source: source.to_path_buf(),
            target: target.into(),
            credential: None,
            verified_volume: Some(
                VerifiedVolume::capture(Arc::clone(&self.verified_root), directory)
                    .expect("fixture directory identity"),
            ),
        }
    }

    /// Lets a fixture pause or observe at the last point before a retained write.
    #[cfg(test)]
    fn fixture_write_boundary(&self) {
        if let Some(hook) = &self.fixture_before_write {
            hook();
        }
    }

    /// Resolves only the currently admitted association; never discovers or repairs storage.
    pub fn resolve_collection(
        &self,
        command: &crate::workspace_collect::CollectCommand,
    ) -> Result<CollectionWorktree, &'static str> {
        let invalid = "collection attachment unproved";
        let open = |parent: &OwnedFd, name: &OsStr, directory: bool| {
            let name = CString::new(name.as_bytes()).map_err(|_| invalid)?;
            let flags = libc::O_RDONLY
                | libc::O_NOFOLLOW
                | libc::O_CLOEXEC
                | libc::O_NONBLOCK
                | if directory { libc::O_DIRECTORY } else { 0 };
            let raw = unsafe { libc::openat(parent.as_raw_fd(), name.as_ptr(), flags) };
            if raw < 0 {
                return Err(invalid);
            }
            Ok(unsafe { OwnedFd::from_raw_fd(raw) })
        };
        let stat = |fd: &OwnedFd| {
            let mut stat = unsafe { std::mem::zeroed::<libc::stat>() };
            if unsafe { libc::fstat(fd.as_raw_fd(), &mut stat) } < 0 {
                return Err(invalid);
            }
            Ok(stat)
        };
        let private = |fd: &OwnedFd| {
            let stat = stat(fd)?;
            if stat.st_uid != self.owner_uid
                || stat.st_mode & 0o077 != 0
                || stat.st_mode & libc::S_IFMT != libc::S_IFDIR
            {
                return Err(invalid);
            }
            Ok(())
        };
        let root: OwnedFd = self.open_attachment_root().map_err(|_| invalid)?.into();
        private(&root)?;
        #[cfg(test)]
        self.swap_attachment_root(AttachSwapPoint::CollectionPurge)?;
        if self
            .lookup_attachment_leaf(&root, &command.storage_ref, AttachLookup::PurgeMarker)
            .map_err(|_| invalid)?
        {
            return Err(invalid);
        }
        let association = open(
            &root,
            OsStr::new(&component_key(&command.storage_ref)),
            true,
        )?;
        private(&association)?;
        let identity = open(&association, OsStr::new(METADATA_NAME), false)?;
        let identity_stat = stat(&identity)?;
        if identity_stat.st_mode & libc::S_IFMT != libc::S_IFREG
            || identity_stat.st_uid != self.owner_uid
            || identity_stat.st_mode & 0o777 != 0o600
            || identity_stat.st_size < 0
            || identity_stat.st_size > 512 * 1024
        {
            return Err(invalid);
        }
        let mut bytes = Vec::new();
        File::from(identity)
            .take(512 * 1024 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| invalid)?;
        if bytes.len() > 512 * 1024 {
            return Err(invalid);
        }
        let metadata = decode_metadata(&bytes).map_err(|_| invalid)?;
        if metadata.state != "attached"
            || metadata.storage_ref != command.storage_ref
            || metadata.scope_digest != command.scope_digest
            || metadata.attachment_generation != command.attachment_generation
            || !metadata.attachment.as_ref().is_some_and(|attachment| {
                attachment.generation == command.attachment_generation
                    && attachment.sandbox_id == command.sandbox_id
            })
            || metadata.targets.iter().any(|target| !target.initialized)
        {
            return Err(invalid);
        }
        let targets = metadata
            .targets
            .iter()
            .filter(|target| target.target == "/workspace")
            .collect::<Vec<_>>();
        if targets.len() != 1 {
            return Err(invalid);
        }
        let target = targets[0];
        let volumes = open(&association, OsStr::new("volumes"), true)?;
        private(&volumes)?;
        let volume = open(
            &volumes,
            OsStr::new(&component_key(&target.volume_ref)),
            true,
        )?;
        let volume_stat = stat(&volume)?;
        if volume_stat.st_uid != metadata.uid
            || volume_stat.st_gid != metadata.gid
            || volume_stat.st_mode & libc::S_IFMT != libc::S_IFDIR
        {
            return Err(invalid);
        }
        let worktrees = open(&volume, OsStr::new("worktrees"), true)?;
        let worktree = open(&worktrees, OsStr::new(&command.work_slot), true)?;
        Ok(CollectionWorktree {
            worktree,
            volume_ref: target.volume_ref.clone(),
        })
    }

    /// Reads one exact locally installed image without acquisition or build.
    pub fn inspect_image(&self, digest: &str) -> Result<ImageStorageLayout, &'static str> {
        validate_digest(digest)?;
        let output = self.docker_output(&["image", "inspect", "--format", "{{json .}}", digest])?;
        parse_image_inspect(digest, &output)
    }

    /// Initializes only new targets, records attachment, and returns fixed mounts.
    pub fn attach(
        &mut self,
        sandbox_id: &str,
        request: &StorageAttachmentRequest,
        layout: &ImageStorageLayout,
        admission: StorageAttachAdmission,
    ) -> Result<Vec<StorageMount>, StorageAttachError> {
        validate_attachment_request(sandbox_id, request, layout)?;
        // This spelling is only an export/seed-name identity, never the work-path authority.
        let public_association = self.association_path(&request.storage_ref);
        // An open, verified parent makes ENOENT a missing leaf, not a missing store.
        let root = self.lock_attachment_root().map_err(|error| {
            StorageAttachError::Refused(if error.kind() == io::ErrorKind::WouldBlock {
                StorageAttachRefusal::Busy
            } else {
                StorageAttachRefusal::LookupUnavailable
            })
        })?;
        let lookup = |site| {
            self.lookup_attachment_leaf(&root, &request.storage_ref, site)
                .map_err(|_| StorageAttachError::Refused(StorageAttachRefusal::LookupUnavailable))
        };
        if lookup(AttachLookup::PurgeMarker)? {
            return Err(StorageAttachError::Refused(
                StorageAttachRefusal::PurgePending,
            ));
        }
        let association_exists = lookup(AttachLookup::Association)?;
        #[cfg(test)]
        self.swap_attachment_root(AttachSwapPoint::AfterLookups)?;
        self.ensure_attachment_store(&root)?;
        let root_path = Self::attachment_root_path(&root);
        let key = component_key(&request.storage_ref);
        let association = root_path.join(&key);
        self.forget_unlinked_association(&key);
        let (mut metadata, existing_association, approved) = if association_exists {
            let (approved, metadata) =
                self.remember_association(&key, &association).map_err(|_| {
                    StorageAttachError::Refused(StorageAttachRefusal::ExistingIdentityUnavailable)
                })?;
            (metadata, true, approved)
        } else {
            if admission != StorageAttachAdmission::AuthorizedFirstCreate
                || request.attachment_generation != 1
            {
                return Err(StorageAttachError::Refused(
                    StorageAttachRefusal::OriginalAssociationMissing,
                ));
            }
            if self.verified_associations.contains_key(&key) {
                return Err(StorageAttachError::Refused(
                    StorageAttachRefusal::OriginalAssociationMissing,
                ));
            }
            let (metadata, approved) = self.create_association(&root, request, layout)?;
            self.verified_associations
                .insert(key.clone(), Arc::clone(&approved));
            (metadata, false, approved)
        };
        // The trailing dot makes private-directory checks inspect the held directory, not the procfs link.
        let association = Self::attachment_root_path(&approved).join(".");
        if existing_association {
            self.ensure_attachment_store(&root)?;
        } else {
            self.ensure_attachment_store_after_mutation(&root)?;
        }
        if metadata.storage_ref != request.storage_ref
            || metadata.scope_digest != request.scope_digest
            || metadata.uid != layout.uid
            || metadata.gid != layout.gid
            || metadata.family != layout.family
            || metadata.version != layout.version
            || metadata.os != layout.os
            || metadata.architecture != layout.architecture
            || metadata.state == "unknown"
            || (existing_association
                && metadata.attachment.is_none()
                && request.attachment_generation <= metadata.attachment_generation)
            || metadata.attachment.as_ref().is_some_and(|attachment| {
                attachment.generation != request.attachment_generation
                    || attachment.sandbox_id != sandbox_id
                    || metadata.layout_digest != request.layout_digest
            })
        {
            return Err("persistent storage identity conflict".into());
        }
        let (available_bytes, _) = filesystem_capacity(&root_path)
            .map_err(|_| "persistent storage capacity unavailable")?;
        if available_bytes == 0 {
            return Err("persistent storage capacity unavailable".into());
        }
        for target in &metadata.targets {
            if !target.initialized {
                return Err("persistent storage initialization incomplete".into());
            }
            verify_volume_directory(
                &self.volume_path(&association, &target.volume_ref),
                metadata.uid,
                metadata.gid,
            )
            .map_err(|_| "persistent storage target unavailable")?;
        }
        for binding in &request.targets {
            if let Some(stored) = metadata
                .targets
                .iter()
                .find(|stored| stored.target == binding.target)
            {
                if stored.volume_ref != binding.volume_ref || !stored.initialized {
                    return Err("persistent storage target identity conflict".into());
                }
                continue;
            }
            if metadata
                .targets
                .iter()
                .any(|stored| stored.volume_ref == binding.volume_ref)
            {
                return Err("persistent storage target identity conflict".into());
            }
            metadata.state = "initializing".to_string();
            metadata.targets.push(StoredTarget {
                extensions: serde_json::Map::new(),
                target: binding.target.clone(),
                volume_ref: binding.volume_ref.clone(),
                initialized: false,
            });
            metadata
                .targets
                .sort_by(|left, right| left.target.cmp(&right.target));
            self.write_metadata(&association, &metadata)?;
            self.ensure_attachment_store_after_mutation(&root)?;
            self.seed_target(
                &association,
                &public_association,
                &layout.digest,
                binding,
                layout.uid,
                layout.gid,
            )?;
            metadata
                .targets
                .iter_mut()
                .find(|stored| stored.target == binding.target)
                .expect("new target retained")
                .initialized = true;
            self.write_metadata(&association, &metadata)?;
        }
        let requested_targets = request
            .targets
            .iter()
            .map(|binding| binding.target.as_str())
            .collect::<BTreeSet<_>>();
        if layout
            .targets
            .iter()
            .any(|target| !requested_targets.contains(target.as_str()))
        {
            return Err("persistent storage required target missing".into());
        }
        metadata.layout_digest = request.layout_digest.clone();
        metadata.attachment_generation = request.attachment_generation;
        metadata.state = "attached".to_string();
        metadata.attachment = Some(StoredAttachment {
            // Existing attachments were identity-checked above; a retry preserves their observations.
            extensions: metadata
                .attachment
                .as_ref()
                .map(|attachment| attachment.extensions.clone())
                .unwrap_or_default(),
            generation: request.attachment_generation,
            sandbox_id: sandbox_id.to_string(),
        });
        // Metadata publication can fail after its rename; release retries reread this fact.
        self.write_metadata(&association, &metadata)?;
        #[cfg(test)]
        self.swap_attachment_root(AttachSwapPoint::BeforeMountReturn)?;
        self.ensure_attachment_store_after_mutation(&root)?;
        let mounts = request
            .targets
            .iter()
            .map(|binding| {
                let pinned_source = self.volume_path(&association, &binding.volume_ref);
                verify_volume_directory(&pinned_source, layout.uid, layout.gid)
                    .map_err(|_| "persistent storage target unavailable")?;
                let source = self.volume_path(&public_association, &binding.volume_ref);
                let directory = OpenOptions::new()
                    .read(true)
                    .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
                    .open(&pinned_source)
                    .map_err(|_| "persistent storage target unavailable")?;
                let expected = directory
                    .metadata()
                    .map_err(|_| "persistent storage target unavailable")?;
                if expected.uid() != layout.uid || expected.gid() != layout.gid {
                    return Err("persistent storage target unavailable".into());
                }
                let exported = fs::symlink_metadata(&source).map_err(|_| {
                    StorageAttachError::Storage("persistent storage lookup unavailable")
                })?;
                if (expected.dev(), expected.ino()) != (exported.dev(), exported.ino()) {
                    return Err(StorageAttachError::Storage(
                        "persistent storage lookup unavailable",
                    ));
                }
                Ok(StorageMount {
                    source,
                    target: binding.target.clone(),
                    credential: None,
                    verified_volume: Some(
                        VerifiedVolume::capture(Arc::clone(&self.verified_root), directory)
                            .map_err(|_| "persistent storage target unavailable")?,
                    ),
                })
            })
            .collect::<Result<Vec<_>, StorageAttachError>>()?;
        self.ensure_attachment_store_after_mutation(&root)?;
        Ok(mounts)
    }

    /// Creates only empty single-file mount points after image seeding.
    /// Descriptor-relative traversal never follows Worker-controlled symlinks.
    pub fn prepare_credential_targets(
        &self,
        mounts: &[StorageMount],
        bindings: &[crate::credential_carrier::CredentialBinding],
        uid: u32,
        gid: u32,
    ) -> Result<Vec<File>, &'static str> {
        let invalid = "credential mount target unavailable";
        if bindings.is_empty() {
            return Ok(Vec::new());
        }
        let root = self.lock_attachment_root().map_err(|error| {
            if error.kind() == io::ErrorKind::WouldBlock {
                "persistent storage busy"
            } else {
                invalid
            }
        })?;
        let mut files = Vec::new();
        for binding in bindings {
            crate::credential_carrier::validate_target(&binding.target_path)?;
            let mount = mounts
                .iter()
                .filter(|mount| mount.credential.is_none())
                .find(|mount| Path::new(&binding.target_path).starts_with(&mount.target))
                .ok_or(invalid)?;
            let relative = Path::new(&binding.target_path)
                .strip_prefix(&mount.target)
                .map_err(|_| invalid)?;
            if !mount.source.starts_with(&self.root) {
                return Err(invalid);
            }
            let mut directory = mount
                .verified_volume
                .as_ref()
                .ok_or(invalid)?
                .open_for_write(&mount.source, &root)
                .map_err(|_| invalid)?;
            let components = relative
                .components()
                .map(|part| match part {
                    Component::Normal(name) => CString::new(name.as_bytes()).map_err(|_| invalid),
                    _ => Err(invalid),
                })
                .collect::<Result<Vec<_>, _>>()?;
            let (leaf, parents) = components.split_last().ok_or(invalid)?;
            #[cfg(test)]
            self.fixture_write_boundary();
            for parent in parents {
                let created =
                    unsafe { libc::mkdirat(directory.as_raw_fd(), parent.as_ptr(), 0o700) } == 0;
                let raw = unsafe {
                    libc::openat(
                        directory.as_raw_fd(),
                        parent.as_ptr(),
                        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                    )
                };
                if raw < 0 {
                    return Err(invalid);
                }
                directory = unsafe { File::from_raw_fd(raw) };
                if created && unsafe { libc::fchown(directory.as_raw_fd(), uid, gid) } != 0 {
                    return Err(invalid);
                }
            }
            let mut raw = unsafe {
                libc::openat(
                    directory.as_raw_fd(),
                    leaf.as_ptr(),
                    libc::O_RDONLY
                        | libc::O_CREAT
                        | libc::O_EXCL
                        | libc::O_NOFOLLOW
                        | libc::O_NONBLOCK
                        | libc::O_CLOEXEC,
                    0o600,
                )
            };
            let created = raw >= 0;
            if !created && io::Error::last_os_error().kind() == io::ErrorKind::AlreadyExists {
                raw = unsafe {
                    libc::openat(
                        directory.as_raw_fd(),
                        leaf.as_ptr(),
                        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
                    )
                };
            }
            if raw < 0 {
                return Err(invalid);
            }
            let file = unsafe { File::from_raw_fd(raw) };
            let metadata = file.metadata().map_err(|_| invalid)?;
            if !metadata.is_file() || metadata.len() != 0 || metadata.nlink() != 1 {
                return Err(invalid);
            }
            if created && unsafe { libc::fchown(file.as_raw_fd(), uid, gid) } != 0 {
                return Err(invalid);
            }
            files.push(file);
        }
        Ok(files)
    }

    /// The only writer release transition. Decide attachment state from disk under the root lock.
    pub(crate) fn release_writer(
        &mut self,
        proof: &crate::epoch_coordinator::WriterAbsenceProof<'_>,
    ) -> Result<(), &'static str> {
        let root = self.lock_attachment_root().map_err(|error| {
            if error.kind() == io::ErrorKind::WouldBlock {
                "persistent storage busy"
            } else {
                "persistent storage root unreadable"
            }
        })?;
        let root_path = Self::attachment_root_path(&root);
        for (key, pin) in self.verified_associations.clone() {
            if pin.metadata().map_err(|_| IDENTITY_UNAVAILABLE)?.nlink() == 0 {
                self.verified_associations.remove(&key);
            }
        }
        let mut unseen = self.verified_associations.clone();
        let entries = fs::read_dir(root_path)
            .map_err(|_| "persistent storage root unreadable")?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| "persistent storage root unreadable")?;
        let covered = |metadata: &StorageMetadata| {
            metadata
                .attachment
                .as_ref()
                .is_some_and(|writer| proof.covers(&writer.sandbox_id))
        };
        let mut exact_match = None;
        for entry in entries {
            let entry_name = entry.file_name();
            let tomb_key = canonical_purge_tomb_key(&entry_name);
            if entry_name.as_bytes().starts_with(b".") && tomb_key.is_none() {
                continue;
            }
            if tomb_key.is_some() {
                let tomb_path = Self::attachment_root_path(&root).join(&entry_name);
                let tomb_metadata =
                    fs::symlink_metadata(tomb_path).map_err(|_| IDENTITY_UNAVAILABLE)?;
                if tomb_metadata.is_dir()
                    && tomb_metadata.uid() == self.owner_uid
                    && tomb_metadata.mode() & 0o777 != 0o700
                {
                    return Err(IDENTITY_UNAVAILABLE);
                }
            }
            let Some((directory, inspection)) = self
                .inspect_entry(&root, &entry, tomb_key.is_none())
                .map_err(|_| IDENTITY_UNAVAILABLE)?
            else {
                continue;
            };
            self.sync_release_directory(&directory)
                .map_err(|_| IDENTITY_UNAVAILABLE)?;
            if tomb_key.is_some() {
                let metadata = match inspection {
                    AssociationInspection::Record(metadata)
                    | AssociationInspection::VolumesMissing(metadata) => metadata,
                    AssociationInspection::Unpublished => continue,
                };
                if covered(&metadata) {
                    return Err(IDENTITY_UNAVAILABLE);
                }
                continue;
            }
            let metadata = match inspection {
                AssociationInspection::Record(metadata) => metadata,
                AssociationInspection::Unpublished => continue,
                AssociationInspection::VolumesMissing(_) => return Err(IDENTITY_UNAVAILABLE),
            };
            let covered = covered(&metadata);
            let Some(name) = entry_name
                .to_str()
                .filter(|name| component_key(&metadata.storage_ref) == *name)
            else {
                if covered {
                    return Err(IDENTITY_UNAVAILABLE);
                }
                continue;
            };
            if let Some(pin) = self.verified_associations.get(name) {
                if !Self::same_file_identity(&directory, pin).map_err(|_| IDENTITY_UNAVAILABLE)? {
                    if covered {
                        return Err(IDENTITY_UNAVAILABLE);
                    }
                    continue;
                }
                unseen.remove(name);
            }
            if !covered {
                continue;
            }
            if proof.is_renewal() {
                self.write_detached_association(&root, name, &directory, metadata)?;
            } else if exact_match.is_some() {
                return Err("persistent storage attachment duplicated");
            } else {
                exact_match = Some((name.to_string(), directory, metadata));
            }
        }
        for (key, pin) in unseen {
            let inspection = self
                .inspect_association_directory(&pin, false)
                .map_err(|_| IDENTITY_UNAVAILABLE)?;
            let metadata = match inspection {
                AssociationInspection::Record(metadata)
                | AssociationInspection::VolumesMissing(metadata) => metadata,
                AssociationInspection::Unpublished => {
                    if !self
                        .purge_tomb_matches(&root, &key, &pin)
                        .map_err(|_| IDENTITY_UNAVAILABLE)?
                    {
                        return Err(IDENTITY_UNAVAILABLE);
                    }
                    self.sync_release_directory(&pin)
                        .map_err(|_| IDENTITY_UNAVAILABLE)?;
                    continue;
                }
            };
            self.sync_release_directory(&pin)
                .map_err(|_| IDENTITY_UNAVAILABLE)?;
            if covered(&metadata) {
                return Err(IDENTITY_UNAVAILABLE);
            }
        }
        if let Some((key, directory, metadata)) = exact_match {
            self.write_detached_association(&root, &key, &directory, metadata)?;
        }
        root.sync_all().map_err(|_| IDENTITY_UNAVAILABLE)?;
        Ok(())
    }

    /// Returns exact association, attachment, initialization, and capacity facts.
    pub fn inspect(&self, storage_ref: &str, expected_generation: u64) -> Value {
        if validate_opaque_ref(storage_ref).is_err() || expected_generation == 0 {
            return self.inspect_result(storage_ref, "conflicted", None);
        }
        let root = match self.open_attachment_root() {
            Ok(root) => root,
            Err(_) => return self.inspect_result(storage_ref, "unknown", None),
        };
        match self.lookup_attachment_leaf(&root, storage_ref, AttachLookup::PurgeMarker) {
            Ok(false) => {}
            _ => return self.inspect_result(storage_ref, "unknown", None),
        }
        let association = Self::attachment_root_path(&root).join(component_key(storage_ref));
        match self.lookup_attachment_leaf(&root, storage_ref, AttachLookup::Association) {
            Ok(true) => {}
            Ok(false) => return self.inspect_result(storage_ref, "missing", None),
            Err(_) => return self.inspect_result(storage_ref, "unknown", None),
        }
        let metadata = match self.read_metadata(&association) {
            Ok(metadata) => metadata,
            Err(_) => return self.inspect_result(storage_ref, "unknown", None),
        };
        if metadata.storage_ref != storage_ref
            || metadata.attachment_generation != expected_generation
            || metadata
                .attachment
                .as_ref()
                .is_some_and(|attachment| attachment.generation != expected_generation)
        {
            return self.inspect_result(storage_ref, "conflicted", Some(&metadata));
        }
        let targets_present = metadata.targets.iter().all(|target| {
            target.initialized
                && verify_volume_directory(
                    &self.volume_path(&association, &target.volume_ref),
                    metadata.uid,
                    metadata.gid,
                )
                .is_ok()
        });
        let state = if metadata.state == "unknown" {
            "unknown"
        } else if !targets_present {
            "incomplete"
        } else if metadata.attachment.is_some() {
            "attached"
        } else if metadata.state == "initializing" {
            "initializing"
        } else {
            "available"
        };
        self.inspect_result(storage_ref, state, Some(&metadata))
    }

    /// Purges one exact detached association, fencing partial removal by rename.
    pub fn purge(&mut self, storage_ref: &str, expected_generation: u64) -> Value {
        if validate_opaque_ref(storage_ref).is_err() || expected_generation == 0 {
            return json!({"storageRef": storage_ref, "state": "retained"});
        }
        // Busy remains unknown on the existing wire surface; it never proves purge completion.
        let root = match self.lock_attachment_root() {
            Ok(root) => root,
            Err(_) => return json!({"storageRef": storage_ref, "state": "unknown"}),
        };
        let root_path = Self::attachment_root_path(&root);
        let key = component_key(storage_ref);
        self.forget_unlinked_association(&key);
        let association = root_path.join(&key);
        let tomb = root_path.join(format!(".purging-{key}"));
        let purging =
            match self.lookup_attachment_leaf(&root, storage_ref, AttachLookup::PurgeMarker) {
                Ok(present) => present,
                Err(_) => return json!({"storageRef": storage_ref, "state": "unknown"}),
            };
        let approved;
        if purging {
            approved = match self.remember_association(&key, &tomb) {
                Ok((approved, metadata)) => {
                    if metadata.storage_ref != storage_ref
                        || metadata.attachment_generation != expected_generation
                        || metadata.attachment.is_some()
                    {
                        return json!({"storageRef": storage_ref, "state": "unknown"});
                    }
                    approved
                }
                Err(_) => return json!({"storageRef": storage_ref, "state": "unknown"}),
            };
        } else {
            match self.lookup_attachment_leaf(&root, storage_ref, AttachLookup::Association) {
                Ok(true) => {}
                Ok(false) => {
                    return json!({"storageRef": storage_ref, "state": if self.verified_associations.contains_key(&key) { "unknown" } else { "purged" }});
                }
                Err(_) => return json!({"storageRef": storage_ref, "state": "unknown"}),
            }
            approved = match self.remember_association(&key, &association) {
                Ok((approved, metadata)) => {
                    if metadata.storage_ref != storage_ref
                        || metadata.attachment_generation != expected_generation
                        || metadata.attachment.is_some()
                    {
                        return json!({"storageRef": storage_ref, "state": "retained"});
                    }
                    approved
                }
                Err(_) => return json!({"storageRef": storage_ref, "state": "retained"}),
            };
            #[cfg(test)]
            if self
                .swap_attachment_root(AttachSwapPoint::PurgeBeforeRename)
                .and_then(|()| self.swap_attachment_leaf(AttachSwapPoint::PurgeBeforeRename))
                .is_err()
            {
                return json!({"storageRef": storage_ref, "state": "unknown"});
            }
            #[cfg(test)]
            if let Some(collision) = &self.attach_fixture.tomb_collision {
                fs::rename(collision, &tomb).unwrap();
            }
            let _directory = match self.check_association(&association, &approved) {
                Ok(directory) => directory,
                Err(_) => return json!({"storageRef": storage_ref, "state": "unknown"}),
            };
            let source_name = CString::new(key.as_bytes()).expect("hex ref hash");
            let tomb_name = CString::new(format!(".purging-{key}")).expect("hex ref hash");
            #[cfg(test)]
            self.fixture_write_boundary();
            // The root lock excludes every Host entry writer until the last unlink and sync.
            if unsafe {
                libc::renameat2(
                    root.as_raw_fd(),
                    source_name.as_ptr(),
                    root.as_raw_fd(),
                    tomb_name.as_ptr(),
                    libc::RENAME_NOREPLACE,
                )
            } != 0
            {
                return json!({"storageRef": storage_ref, "state": "retained"});
            }
            if root.sync_all().is_err() {
                return json!({"storageRef": storage_ref, "state": "unknown"});
            }
        }
        #[cfg(test)]
        if self
            .swap_attachment_root(AttachSwapPoint::PurgeBeforeRemove)
            .and_then(|()| self.swap_attachment_leaf(AttachSwapPoint::PurgeBeforeRemove))
            .is_err()
        {
            return json!({"storageRef": storage_ref, "state": "unknown"});
        }
        #[cfg(test)]
        self.fixture_write_boundary();
        let state = if self.remove_association(&root, &tomb, &approved).is_ok()
            && root.sync_all().is_ok()
        {
            self.verified_associations.remove(&key);
            "purged"
        } else {
            "unknown"
        };
        json!({"storageRef": storage_ref, "state": state})
    }

    /// Replaces only disposable fixture directories at an exact mutation barrier.
    #[cfg(test)]
    fn swap_attachment_root(&self, point: AttachSwapPoint) -> Result<(), &'static str> {
        if let Some((configured, replacement, preserved)) = &self.attach_fixture.root_swap
            && *configured == point
            && !self
                .attach_fixture
                .swapped
                .swap(true, std::sync::atomic::Ordering::Relaxed)
        {
            fs::rename(&self.root, preserved).map_err(|_| "fixture store preservation failed")?;
            fs::rename(replacement, &self.root).map_err(|_| "fixture store replacement failed")?;
        }
        Ok(())
    }

    /// Replaces one leaf synchronously at an existing decision barrier, without replacing its root.
    #[cfg(test)]
    fn swap_attachment_leaf(&self, point: AttachSwapPoint) -> Result<(), &'static str> {
        if let Some((expected, source, replacement, preserved)) = &self.attach_fixture.leaf_swap
            && *expected == point
            && !self
                .attach_fixture
                .swapped
                .swap(true, std::sync::atomic::Ordering::Relaxed)
        {
            fs::rename(source, preserved).map_err(|_| "fixture leaf preservation failed")?;
            fs::rename(replacement, source).map_err(|_| "fixture leaf replacement failed")?;
        }
        Ok(())
    }

    /// Opens a private root without following its final component.
    fn open_root_path(path: &Path, owner_uid: u32) -> io::Result<File> {
        let root = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(path)?;
        let metadata = root.metadata()?;
        if !private_directory_shape(&metadata, owner_uid) {
            return Err(io::Error::other("private directory identity invalid"));
        }
        Ok(root)
    }

    /// A later operation cannot adopt a replacement store at the same configured path.
    fn open_attachment_root(&self) -> io::Result<File> {
        let root = Self::open_root_path(&self.root, self.owner_uid)?;
        let expected = self.verified_root.metadata()?;
        let actual = root.metadata()?;
        if (expected.dev(), expected.ino()) != (actual.dev(), actual.ino()) {
            return Err(io::Error::other("retained store identity mismatch"));
        }
        Ok(root)
    }

    /// Holds the shared native writer lock through the caller's final entry change.
    fn lock_attachment_root(&self) -> io::Result<File> {
        let root = lock_root_directory(&self.root)?;
        let expected = self.verified_root.metadata()?;
        let actual = root.metadata()?;
        if actual.uid() != self.owner_uid
            || actual.mode() & 0o777 != 0o700
            || (expected.dev(), expected.ino()) != (actual.dev(), actual.ino())
        {
            return Err(io::Error::other("retained store identity mismatch"));
        }
        Ok(root)
    }

    /// Under the root writer lock, a zero-link pinned object was already detached by purge.
    fn association_unlinked(approved: &File) -> bool {
        approved
            .metadata()
            .is_ok_and(|metadata| metadata.nlink() == 0)
    }

    /// Drops a dead identity pin for a key while the caller holds the root writer lock.
    fn forget_unlinked_association(&mut self, key: &str) {
        if self
            .verified_associations
            .get(key)
            .is_some_and(|association| Self::association_unlinked(association))
        {
            self.verified_associations.remove(key);
        }
    }

    /// Records only validated canonical metadata and never substitutes a later directory.
    fn remember_association(
        &mut self,
        key: &str,
        path: &Path,
    ) -> io::Result<(Arc<File>, StorageMetadata)> {
        if let Some(pin) = self.verified_associations.get(key) {
            let approved = Arc::clone(pin);
            self.check_association(path, &approved)?;
            let metadata = self
                .read_metadata(&Self::attachment_root_path(&approved).join("."))
                .map_err(io::Error::other)?;
            if component_key(&metadata.storage_ref) != key {
                return Err(io::Error::other("association ref key mismatch"));
            }
            return Ok((approved, metadata));
        }
        let approved = Arc::new(Self::open_root_path(path, self.owner_uid)?);
        let metadata = self
            .read_metadata(&Self::attachment_root_path(&approved).join("."))
            .map_err(io::Error::other)?;
        if component_key(&metadata.storage_ref) != key {
            return Err(io::Error::other("association ref key mismatch"));
        }
        self.verified_associations
            .insert(key.into(), Arc::clone(&approved));
        Ok((approved, metadata))
    }

    /// Checks the actual no-follow directory against the live approved object, not only its parent.
    fn check_association(&self, path: &Path, approved: &File) -> io::Result<File> {
        let directory = Self::open_root_path(path, self.owner_uid)?;
        let expected = approved.metadata()?;
        let actual = directory.metadata()?;
        if (expected.dev(), expected.ino()) != (actual.dev(), actual.ino()) {
            return Err(io::Error::other(IDENTITY_UNAVAILABLE));
        }
        Ok(directory)
    }

    /// Consumes one configured metadata-read fault in tests.
    #[cfg(test)]
    fn metadata_read_faulted(&self) -> bool {
        let mut failure = self
            .attach_fixture
            .metadata_read_error_after_successes
            .lock()
            .unwrap();
        if let Some(remaining) = *failure {
            if remaining == 0 {
                *failure = None;
                return true;
            }
            *failure = Some(remaining - 1);
        }
        false
    }

    /// Classifies one opened association without using any cross-call evidence.
    fn inspect_association_directory(
        &self,
        directory: &File,
        require_empty_unpublished: bool,
    ) -> io::Result<AssociationInspection> {
        let directory_shape_valid = private_directory_shape(&directory.metadata()?, self.owner_uid);
        let association = Self::attachment_root_path(directory).join(".");
        let identity_path = association.join(METADATA_NAME);
        let identity_metadata = match fs::symlink_metadata(&identity_path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if !require_empty_unpublished {
                    return Ok(AssociationInspection::Unpublished);
                }
                let mut entries = fs::read_dir(&association)?;
                if entries.next().is_none() {
                    return Ok(AssociationInspection::Unpublished);
                }
                return Err(io::Error::other("association identity undecidable"));
            }
            Err(error) => return Err(error),
        };
        if !directory_shape_valid || !identity_file_shape(&identity_metadata, self.owner_uid) {
            return Err(io::Error::other("association identity undecidable"));
        }
        #[cfg(test)]
        if self.metadata_read_faulted() {
            return Err(io::Error::other("injected metadata read failure"));
        }
        let mut bytes = Vec::with_capacity(identity_metadata.len() as usize);
        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&identity_path)
            .and_then(|mut file| file.read_to_end(&mut bytes))?;
        let metadata = match decode_metadata(&bytes) {
            Ok(metadata) => metadata,
            Err(_) => return Err(io::Error::other("association identity undecidable")),
        };
        let volumes_metadata = match fs::symlink_metadata(association.join("volumes")) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Ok(AssociationInspection::VolumesMissing(metadata));
            }
            Err(error) => return Err(error),
        };
        if !private_directory_shape(&volumes_metadata, self.owner_uid) {
            return Err(io::Error::other("association identity undecidable"));
        }
        Ok(AssociationInspection::Record(metadata))
    }

    /// Opens and classifies one enumerated root entry without retaining foreign objects.
    fn inspect_entry(
        &self,
        root: &File,
        entry: &fs::DirEntry,
        require_empty_unpublished: bool,
    ) -> io::Result<Option<(File, AssociationInspection)>> {
        let name = entry.file_name();
        let path = Self::attachment_root_path(root).join(&name);
        let metadata = fs::symlink_metadata(path)?;
        if !metadata.is_dir() || metadata.uid() != self.owner_uid {
            return Ok(None);
        }
        let directory = open_directory_at(root, &name)?;
        let inspection =
            self.inspect_association_directory(&directory, require_empty_unpublished)?;
        Ok(Some((directory, inspection)))
    }

    /// Returns whether two open descriptors denote one unchanged object.
    fn same_file_identity(left: &File, right: &File) -> io::Result<bool> {
        let left = left.metadata()?;
        let right = right.metadata()?;
        Ok((left.dev(), left.ino()) == (right.dev(), right.ino()))
    }

    /// Confirms that a pinned partial-purge shape is the exact tomb for its canonical key.
    fn purge_tomb_matches(&self, root: &File, key: &str, pin: &File) -> io::Result<bool> {
        let tomb = match open_directory_at(root, OsStr::new(&format!(".purging-{key}"))) {
            Ok(directory) => directory,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error),
        };
        if !private_directory_shape(&tomb.metadata()?, self.owner_uid) {
            return Ok(false);
        }
        Self::same_file_identity(&tomb, pin)
    }

    /// Publishes detach through the currently verified leaf object.
    fn write_detached_association(
        &self,
        root: &File,
        key: &str,
        approved: &File,
        mut metadata: StorageMetadata,
    ) -> Result<(), &'static str> {
        #[cfg(test)]
        {
            self.swap_attachment_root(AttachSwapPoint::ReleaseBeforeWrite)?;
            self.swap_attachment_leaf(AttachSwapPoint::ReleaseBeforeWrite)?;
        }
        let directory = self
            .check_association(&Self::attachment_root_path(root).join(key), approved)
            .map_err(|_| IDENTITY_UNAVAILABLE)?;
        metadata.attachment = None;
        metadata.state = "available".to_string();
        self.write_metadata(&Self::attachment_root_path(&directory).join("."), &metadata)
    }

    /// Syncs one directory whose already visible metadata fact contributes to release success.
    fn sync_release_directory(&self, directory: &File) -> io::Result<()> {
        #[cfg(test)]
        if self
            .attach_fixture
            .release_directory_sync_error
            .load(std::sync::atomic::Ordering::Relaxed)
        {
            return Err(io::Error::other("injected release directory sync failure"));
        }
        directory.sync_all()
    }

    /// Removes contents through the checked leaf descriptor; a changed parent entry is retained.
    fn remove_association(&self, root: &File, path: &Path, approved: &File) -> io::Result<()> {
        let directory = self.check_association(path, approved)?;
        remove_checked_directory(
            root,
            path.file_name()
                .ok_or_else(|| io::Error::other("missing association name"))?,
            &directory,
        )
    }

    /// Only ENOENT for a leaf under this verified descriptor is absence; never follow a leaf symlink.
    fn lookup_attachment_leaf(
        &self,
        root: &impl AsRawFd,
        storage_ref: &str,
        site: AttachLookup,
    ) -> io::Result<bool> {
        #[cfg(test)]
        if let Some((fault_site, errno)) = self.attach_fixture.lookup_error
            && fault_site == site
        {
            return Err(io::Error::from_raw_os_error(errno));
        }
        let key = component_key(storage_ref);
        let leaf = CString::new(match site {
            AttachLookup::PurgeMarker => format!(".purging-{key}"),
            AttachLookup::Association => key,
        })
        .map_err(|_| io::Error::other("invalid storage leaf"))?;
        let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
        if unsafe {
            libc::fstatat(
                root.as_raw_fd(),
                leaf.as_ptr(),
                stat.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        } == 0
        {
            return Ok(true);
        }
        let error = io::Error::last_os_error();
        if error.kind() == io::ErrorKind::NotFound {
            Ok(false)
        } else {
            Err(error)
        }
    }

    /// Resolves attachment work paths through the still-open checked directory, never self.root.
    fn attachment_root_path(root: &File) -> PathBuf {
        PathBuf::from(format!("/proc/self/fd/{}", root.as_raw_fd()))
    }

    /// A post-publication identity loss makes the attachment outcome unknown, never a pre-mutation refusal.
    fn ensure_attachment_store_after_mutation(
        &self,
        root: &File,
    ) -> Result<(), StorageAttachError> {
        self.ensure_attachment_store(root)
            .map_err(|error| match error {
                StorageAttachError::Refused(StorageAttachRefusal::LookupUnavailable) => {
                    StorageAttachError::Storage("persistent storage lookup unavailable")
                }
                other => other,
            })
    }

    /// Refuses fixed-path delivery once it no longer denotes the checked store.
    fn ensure_attachment_store(&self, root: &File) -> Result<(), StorageAttachError> {
        let current = self
            .open_attachment_root()
            .and_then(|file| file.metadata())
            .map_err(|_| StorageAttachError::Refused(StorageAttachRefusal::LookupUnavailable))?;
        let expected = root
            .metadata()
            .map_err(|_| StorageAttachError::Refused(StorageAttachRefusal::LookupUnavailable))?;
        if (expected.dev(), expected.ino()) != (current.dev(), current.ino()) {
            return Err(StorageAttachError::Refused(
                StorageAttachRefusal::LookupUnavailable,
            ));
        }
        Ok(())
    }

    /// Creates exclusively in the checked store; all failure cleanup uses that same descriptor.
    /// Creates and initializes one new object under the caller's root lock, returning its live handle.
    fn create_association(
        &self,
        root: &File,
        request: &StorageAttachmentRequest,
        layout: &ImageStorageLayout,
    ) -> Result<(StorageMetadata, Arc<File>), &'static str> {
        #[cfg(test)]
        self.attach_fixture
            .association_creates
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let key = component_key(&request.storage_ref);
        let leaf = CString::new(key.as_bytes())
            .map_err(|_| "persistent storage association unavailable")?;
        if unsafe { libc::mkdirat(root.as_raw_fd(), leaf.as_ptr(), 0o700) } != 0 {
            return Err("persistent storage association unavailable");
        }
        let directory = open_directory_at(root, OsStr::new(&key))
            .map_err(|_| "persistent storage association unavailable")?;
        let association = Self::attachment_root_path(&directory).join(".");
        let created = (|| {
            if directory
                .metadata()
                .map_err(|_| "persistent storage association unavailable")?
                .uid()
                != self.owner_uid
            {
                return Err("persistent storage association unavailable");
            }
            directory
                .set_permissions(fs::Permissions::from_mode(0o700))
                .map_err(|_| "persistent storage association unavailable")?;
            DirBuilder::new()
                .mode(0o700)
                .create(association.join("volumes"))
                .map_err(|_| "persistent storage association unavailable")?;
            #[cfg(test)]
            {
                self.swap_attachment_root(AttachSwapPoint::AssociationCreated)?;
                self.swap_attachment_leaf(AttachSwapPoint::AssociationCreated)?;
                if self.attach_fixture.initialization_error {
                    return Err("fixture identity initialization failed");
                }
            }
            let metadata = StorageMetadata {
                extensions: serde_json::Map::new(),
                storage_ref: request.storage_ref.clone(),
                scope_digest: request.scope_digest.clone(),
                layout_digest: request.layout_digest.clone(),
                uid: layout.uid,
                gid: layout.gid,
                family: layout.family.clone(),
                version: layout.version.clone(),
                os: layout.os.clone(),
                architecture: layout.architecture.clone(),
                attachment_generation: request.attachment_generation,
                state: "initializing".to_string(),
                attachment: None,
                targets: Vec::new(),
            };
            self.write_metadata(&association, &metadata)?;
            Ok(metadata)
        })();
        match created {
            Ok(metadata) => Ok((metadata, Arc::new(directory))),
            Err(error) => {
                let _ = remove_checked_directory(root, OsStr::new(&key), &directory);
                Err(error)
            }
        }
    }

    /// Retains staging through extraction, finalization and cleanup; publication uses locked parents.
    fn seed_target(
        &self,
        association: &Path,
        public_association: &Path,
        image_digest: &str,
        binding: &StorageTargetBinding,
        uid: u32,
        gid: u32,
    ) -> Result<(), &'static str> {
        #[cfg(test)]
        self.attach_fixture
            .seeds
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let key = component_key(&binding.volume_ref);
        let staging = association.join(format!(".seed-{key}"));
        if path_exists_nofollow(&staging) {
            return Err("persistent storage initialization incomplete");
        }
        DirBuilder::new()
            .mode(0o700)
            .create(&staging)
            .map_err(|_| "persistent storage staging unavailable")?;
        let parent = Self::open_root_path(association, self.owner_uid)
            .map_err(|_| "persistent storage staging unavailable")?;
        let staging_name = format!(".seed-{key}");
        let staging_directory = open_directory_at(&parent, OsStr::new(&staging_name))
            .map_err(|_| "persistent storage staging unavailable")?;
        if staging_directory
            .metadata()
            .map_err(|_| "persistent storage staging unavailable")?
            .uid()
            != self.owner_uid
        {
            return Err("persistent storage staging unavailable");
        }
        let checked_staging = Self::attachment_root_path(&staging_directory).join(".");
        let cleanup =
            || remove_checked_directory(&parent, OsStr::new(&staging_name), &staging_directory);
        #[cfg(test)]
        self.swap_attachment_root(AttachSwapPoint::SeedStaged)?;
        #[cfg(test)]
        self.swap_attachment_leaf(AttachSwapPoint::SeedStaged)?;
        // Keep the prior seed-container name; this path is only a label, not a filesystem input.
        let seed_identity = format!("{}:{}", public_association.display(), binding.volume_ref);
        let container = format!("openkit-seed-{}", &component_key(&seed_identity)[..24]);
        if self
            .docker_status(&[
                "create",
                "--pull=never",
                "--network=none",
                "--read-only",
                "--name",
                &container,
                image_digest,
            ])
            .is_err()
        {
            let _ = cleanup();
            return Err("persistent storage seed container failed");
        }
        let copied = self.docker_extract_seed(&container, &binding.target, &checked_staging);
        let removed = self.docker_status(&["rm", "--volumes", &container]);
        let root_mode = settle_seed_copy(copied, removed, cleanup)?;
        if validate_seed_tree(&checked_staging).is_err() {
            let _ = cleanup();
            return Err("persistent storage seed rejected");
        }
        if finalize_seed_root(&staging_directory, uid, gid, root_mode).is_err() {
            let _ = cleanup();
            return Err("persistent storage finalization failed");
        }
        checked_directory_entry(&parent, OsStr::new(&staging_name), &staging_directory)
            .map_err(|_| "persistent storage publication failed")?;
        let volumes = open_directory_at(&parent, OsStr::new("volumes"))
            .map_err(|_| "persistent storage publication failed")?;
        let source = CString::new(staging_name).expect("hex ref hash");
        let target = CString::new(key).expect("hex ref hash");
        if unsafe {
            libc::renameat2(
                parent.as_raw_fd(),
                source.as_ptr(),
                volumes.as_raw_fd(),
                target.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        } != 0
        {
            return Err("persistent storage publication failed");
        }
        volumes
            .sync_all()
            .map_err(|_| "persistent storage publication failed")?;
        Ok(())
    }

    fn association_path(&self, storage_ref: &str) -> PathBuf {
        self.root.join(component_key(storage_ref))
    }

    /// Constructs test interruption markers; production purge uses its live root descriptor.
    #[cfg(test)]
    fn purging_path(&self, storage_ref: &str) -> PathBuf {
        self.root
            .join(format!(".purging-{}", component_key(storage_ref)))
    }

    fn volume_path(&self, association: &Path, volume_ref: &str) -> PathBuf {
        association.join("volumes").join(component_key(volume_ref))
    }

    fn read_metadata(&self, association: &Path) -> Result<StorageMetadata, &'static str> {
        let directory = Self::open_root_path(association, self.owner_uid)
            .map_err(|_| "persistent storage association identity invalid")?;
        match self
            .inspect_association_directory(&directory, true)
            .map_err(|_| "persistent storage metadata unavailable")?
        {
            AssociationInspection::Record(metadata) => Ok(metadata),
            AssociationInspection::Unpublished | AssociationInspection::VolumesMissing(_) => {
                Err("persistent storage metadata unavailable")
            }
        }
    }

    fn write_metadata(
        &self,
        association: &Path,
        metadata: &StorageMetadata,
    ) -> Result<(), &'static str> {
        verify_private_directory(association, self.owner_uid)
            .map_err(|_| "persistent storage association identity invalid")?;
        let bytes = encode_metadata(metadata)?;
        #[cfg(test)]
        {
            let mut failure = self
                .attach_fixture
                .metadata_write_error_after_successes
                .lock()
                .unwrap();
            if let Some(remaining) = *failure {
                if remaining == 0 {
                    *failure = None;
                    return Err("persistent storage metadata unavailable");
                }
                *failure = Some(remaining - 1);
            }
        }
        #[cfg(test)]
        self.fixture_write_boundary();
        let temporary = association.join(".identity.tmp");
        if temporary.exists() {
            let stale = fs::symlink_metadata(&temporary)
                .map_err(|_| "persistent storage metadata staging invalid")?;
            if !stale.file_type().is_file() || stale.uid() != self.owner_uid {
                return Err("persistent storage metadata staging invalid");
            }
            fs::remove_file(&temporary)
                .map_err(|_| "persistent storage metadata staging invalid")?;
        }
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temporary)
            .map_err(|_| "persistent storage metadata unavailable")?;
        file.write_all(&bytes)
            .and_then(|()| file.sync_all())
            .map_err(|_| "persistent storage metadata unavailable")?;
        fs::rename(&temporary, association.join(METADATA_NAME))
            .map_err(|_| "persistent storage metadata unavailable")?;
        File::open(association)
            .and_then(|directory| directory.sync_all())
            .map_err(|_| "persistent storage metadata unavailable")
    }

    fn inspect_result(
        &self,
        storage_ref: &str,
        state: &str,
        metadata: Option<&StorageMetadata>,
    ) -> Value {
        let capacity = self
            .open_attachment_root()
            .and_then(|root| filesystem_capacity(&Self::attachment_root_path(&root)));
        let (state, available_bytes, total_bytes) = match capacity {
            Ok((available, total)) => (state, available, total),
            Err(_) => ("unknown", 0, 0),
        };
        json!({
            "storageRef": storage_ref,
            "state": state,
            "scopeDigest": metadata.map(|metadata| metadata.scope_digest.as_str()),
            "layoutDigest": metadata.map(|metadata| metadata.layout_digest.as_str()),
            "attachment": metadata.and_then(|metadata| metadata.attachment.as_ref()).map(|attachment| json!({
                "generation": attachment.generation,
                "sandboxId": attachment.sandbox_id,
            })),
            "targets": metadata.map_or_else(Vec::new, |metadata| metadata.targets.iter().map(|target| json!({
                "target": target.target,
                "volumeRef": target.volume_ref,
                "initialized": target.initialized,
            })).collect()),
            "capacity": {"availableBytes": available_bytes, "totalBytes": total_bytes},
        })
    }

    fn docker_status(&self, arguments: &[&str]) -> Result<(), &'static str> {
        #[cfg(test)]
        if self.attach_fixture.seed_spawn_error && arguments.first().copied() == Some("create") {
            return Err("fixture seed container refused");
        }
        #[cfg(test)]
        if self.attach_fixture.seed_archive.is_some()
            && matches!(arguments.first().copied(), Some("create" | "rm"))
        {
            return Ok(());
        }
        let mut child = self
            .docker_command()
            .args(arguments)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|_| "private Docker command failed")?;
        wait_child(&mut child, DOCKER_TIMEOUT)
    }

    fn docker_output(&self, arguments: &[&str]) -> Result<Vec<u8>, &'static str> {
        let mut child = self
            .docker_command()
            .args(arguments)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|_| "private Docker inspection failed")?;
        let stdout = child
            .stdout
            .take()
            .ok_or("private Docker inspection failed")?;
        let reader = thread::spawn(move || read_bounded(stdout, MAX_DOCKER_INSPECT_BYTES));
        if wait_child(&mut child, DOCKER_TIMEOUT).is_err() {
            let _ = reader.join();
            return Err("private Docker inspection failed");
        }
        reader
            .join()
            .map_err(|_| "private Docker inspection failed")?
            .map_err(|_| "private Docker inspection failed")
    }

    fn docker_extract_seed(
        &self,
        container: &str,
        target: &str,
        staging: &Path,
    ) -> Result<u32, SeedCopyFailure> {
        #[cfg(test)]
        if let Some(archive) = &self.attach_fixture.seed_archive {
            return extract_seed_archive(std::io::Cursor::new(archive), staging)
                .map_err(|_| SeedCopyFailure::ArchiveRefused);
        }
        let source = format!("{container}:{target}/.");
        let mut command = self.docker_command();
        command.args(["cp", "--archive", &source, "-"]);
        extract_seed_from_command(&mut command, staging, DOCKER_TIMEOUT)
    }

    fn docker_command(&self) -> Command {
        let mut command = Command::new("/usr/bin/docker");
        command.env(
            "DOCKER_HOST",
            format!("unix://{}", self.docker_socket.display()),
        );
        command
    }
}

/// Owns process start, bounded completion, and the real archive-reader join for one seed copy.
fn extract_seed_from_command(
    command: &mut Command,
    staging: &Path,
    limit: Duration,
) -> Result<u32, SeedCopyFailure> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|_| SeedCopyFailure::CopyFailed)?;
    let stdout = child.stdout.take().ok_or(SeedCopyFailure::CopyFailed)?;
    let staging = staging.to_path_buf();
    let extractor = thread::spawn(move || extract_seed_archive(stdout, &staging));
    finish_seed_extraction(&mut child, extractor, limit)
}

/// Keeps a normal archive refusal distinct from backend failure and an unwound extractor.
/// Uses the Image Store's native directory lock protocol; every mutating caller retains the File.
fn lock_root_directory(path: &Path) -> io::Result<File> {
    let root = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)?;
    if !root.metadata()?.is_dir() {
        return Err(io::Error::other("store root is not a directory"));
    }
    root.try_lock().map_err(|error| match error {
        fs::TryLockError::WouldBlock => io::Error::from(io::ErrorKind::WouldBlock),
        fs::TryLockError::Error(error) => error,
    })?;
    Ok(root)
}

/// Opens one internal directory entry relative to its already checked parent.
fn open_directory_at(parent: &File, name: &OsStr) -> io::Result<File> {
    let name = CString::new(name.as_bytes())?;
    let raw = unsafe {
        libc::openat(
            parent.as_raw_fd(),
            name.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if raw < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(raw) })
}

/// A live File prevents inode reuse while a locked parent entry is compared against it.
fn checked_directory_entry(parent: &File, name: &OsStr, approved: &File) -> io::Result<File> {
    let directory = open_directory_at(parent, name)?;
    let expected = approved.metadata()?;
    let actual = directory.metadata()?;
    if (actual.dev(), actual.ino()) != (expected.dev(), expected.ino()) {
        return Err(io::Error::other("directory entry identity changed"));
    }
    Ok(directory)
}

/// Cleans through the checked object and unlinks only its stable name under the caller's root lock.
fn remove_checked_directory(parent: &File, name: &OsStr, approved: &File) -> io::Result<()> {
    let directory = checked_directory_entry(parent, name, approved)?;
    for entry in fs::read_dir(PersistentVolumeStore::attachment_root_path(&directory).join("."))? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            fs::remove_dir_all(entry.path())?;
        } else {
            fs::remove_file(entry.path())?;
        }
    }
    let _entry = checked_directory_entry(parent, name, &directory)?;
    let name = CString::new(name.as_bytes())?;
    if unsafe { libc::unlinkat(parent.as_raw_fd(), name.as_ptr(), libc::AT_REMOVEDIR) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
enum SeedCopyFailure {
    /// The bounded extractor returned a refusal after a successful Docker copy.
    ArchiveRefused,
    /// Docker spawn, stdout acquisition, completion or timeout was not successful.
    CopyFailed,
    /// The extractor did not return a classified result.
    ExtractorPanicked,
}

/// Waits for both copy participants before classifying their observed outcomes.
fn finish_seed_extraction(
    child: &mut Child,
    extractor: thread::JoinHandle<io::Result<u32>>,
    limit: Duration,
) -> Result<u32, SeedCopyFailure> {
    let status = wait_child(child, limit);
    let extracted = extractor
        .join()
        .map_err(|_| SeedCopyFailure::ExtractorPanicked)?;
    status.map_err(|_| SeedCopyFailure::CopyFailed)?;
    extracted.map_err(|_| SeedCopyFailure::ArchiveRefused)
}

/// A failed copy is effect-local only after both disposable resources are gone.
fn settle_seed_copy(
    copied: Result<u32, SeedCopyFailure>,
    removed: Result<(), &'static str>,
    cleanup: impl FnOnce() -> io::Result<()>,
) -> Result<u32, &'static str> {
    match (copied, removed) {
        (Ok(root_mode), Ok(())) => Ok(root_mode),
        (Err(cause), Ok(())) => {
            cleanup().map_err(|_| "persistent storage seed cleanup uncertain")?;
            Err(match cause {
                SeedCopyFailure::ArchiveRefused => IMAGE_SEED_REJECTED,
                SeedCopyFailure::CopyFailed => IMAGE_SEED_COPY_FAILED,
                SeedCopyFailure::ExtractorPanicked => IMAGE_SEED_EXTRACTION_FAILED,
            })
        }
        (_, Err(_)) => {
            let _ = cleanup();
            Err("persistent storage seed cleanup uncertain")
        }
    }
}

fn parse_image_inspect(
    expected_digest: &str,
    bytes: &[u8],
) -> Result<ImageStorageLayout, &'static str> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| "image.inspect result invalid")?;
    let object = value.as_object().ok_or("image.inspect result invalid")?;
    let digest = object
        .get("Id")
        .and_then(Value::as_str)
        .filter(|digest| *digest == expected_digest)
        .ok_or("image.inspect digest mismatch")?
        .to_string();
    let config = object
        .get("Config")
        .and_then(Value::as_object)
        .ok_or("image.inspect config invalid")?;
    let (uid, gid) = config
        .get("User")
        .and_then(Value::as_str)
        .and_then(parse_numeric_user)
        .ok_or("image.inspect numeric user invalid")?;
    let working_directory = config
        .get("WorkingDir")
        .and_then(Value::as_str)
        .filter(|path| validate_target(path).is_ok())
        .ok_or("image.inspect WorkingDir invalid")?
        .to_string();
    let mut targets = config
        .get("Volumes")
        .and_then(Value::as_object)
        .ok_or("image.inspect Volumes missing")?
        .keys()
        .map(|target| {
            validate_target(target)?;
            Ok(target.clone())
        })
        .collect::<Result<Vec<_>, &'static str>>()?;
    targets.sort();
    if targets.is_empty()
        || targets.len() > MAX_TARGETS
        || targets.iter().enumerate().any(|(index, target)| {
            targets[..index]
                .iter()
                .any(|other| paths_overlap(other, target))
        })
        || targets
            .iter()
            .any(|target| paths_overlap(target, &working_directory))
    {
        return Err("image.inspect storage layout invalid");
    }
    let labels = config.get("Labels").and_then(Value::as_object);
    let label = |key| {
        labels
            .and_then(|labels| labels.get(key))
            .and_then(Value::as_str)
            .filter(|value| {
                !value.is_empty() && value.len() <= 128 && !value.chars().any(char::is_control)
            })
            .map(str::to_string)
    };
    let os = object
        .get("Os")
        .and_then(Value::as_str)
        .filter(|value| *value == "linux")
        .ok_or("image.inspect platform invalid")?
        .to_string();
    let architecture = object
        .get("Architecture")
        .and_then(Value::as_str)
        .filter(|value| matches!(*value, "amd64" | "arm64"))
        .ok_or("image.inspect platform invalid")?
        .to_string();
    // Source identity is exact and bounded; malformed provenance stays unknown for Core refusal.
    let source_commit = label("org.opencontainers.image.revision").filter(|value| {
        value.len() == 40
            && value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    });
    let release_tag_value =
        labels.and_then(|labels| labels.get("org.opencontainers.image.version"));
    let tag_shape_valid = release_tag_value.is_none_or(Value::is_string);
    let release_tag = release_tag_value
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty());
    let tag_valid = tag_shape_valid
        && release_tag
            .is_none_or(|value| value.len() <= 4000 && !value.chars().any(char::is_control));
    let release_identity = match source_commit {
        Some(source_commit) if tag_valid => json!({
            "sourceCommit": source_commit,
            "releaseTag": release_tag.map(|value| if value.starts_with('v') {value.to_string()} else {format!("v{value}")}),
        }),
        _ => Value::Null,
    };
    Ok(ImageStorageLayout {
        digest,
        release_identity,
        family: label(FAMILY_LABEL),
        version: label(VERSION_LABEL),
        uid,
        gid,
        working_directory,
        os,
        architecture,
        targets,
        environment_defaults: parse_environment_defaults(config.get("Env"))?,
    })
}

/// Canonicalizes only the final verified OCI metadata, without evaluating values.
/// ASCII names make BTreeMap byte ordering identical to RFC 8785 key ordering.
fn parse_environment_defaults(env: Option<&Value>) -> Result<EnvironmentDefaults, &'static str> {
    let invalid = "image.inspect environment invalid";
    let mut values = BTreeMap::new();
    if let Some(env) = env.filter(|env| !env.is_null()) {
        let entries = env.as_array().ok_or(invalid)?;
        if entries.len() > 128 {
            return Err(invalid);
        }
        for entry in entries {
            let (name, value) = entry
                .as_str()
                .and_then(|entry| entry.split_once('='))
                .ok_or(invalid)?;
            let valid_first = name
                .as_bytes()
                .first()
                .is_some_and(|byte| byte.is_ascii_alphabetic() || *byte == b'_');
            if !valid_first
                || name.len() > 128
                || !name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
                || value.contains('\0')
            {
                return Err(invalid);
            }
            if values.insert(name.to_string(), value.to_string()).is_some() {
                return Err(invalid);
            }
        }
    }
    // serde_json's string escaping over ASCII-sorted names is the settled JCS
    // encoding. The same bytes define both the aggregate cap and the digest.
    let canonical = serde_json::to_vec(&values).map_err(|_| invalid)?;
    if canonical.len() > 16 * 1024 {
        return Err(invalid);
    }
    Ok(EnvironmentDefaults {
        defaults_digest: format!("sha256:{:x}", Sha256::digest(&canonical)),
        values,
    })
}

fn validate_attachment_request(
    sandbox_id: &str,
    request: &StorageAttachmentRequest,
    layout: &ImageStorageLayout,
) -> Result<(), &'static str> {
    validate_opaque_ref(&request.storage_ref)?;
    validate_digest(&request.scope_digest)?;
    validate_digest(&request.layout_digest)?;
    if sandbox_id.is_empty()
        || sandbox_id.len() > 512
        || sandbox_id.chars().any(char::is_control)
        || request.attachment_generation == 0
        || request.layout_digest != layout.layout_digest()
        || layout.family.is_none()
        || layout.version.is_none()
        || request.targets.len() != layout.targets.len()
    {
        return Err("persistent storage attachment invalid");
    }
    let mut targets = BTreeSet::new();
    let mut volumes = BTreeSet::new();
    for binding in &request.targets {
        validate_target(&binding.target)?;
        validate_opaque_ref(&binding.volume_ref)?;
        if !layout.targets.contains(&binding.target)
            || !targets.insert(binding.target.as_str())
            || !volumes.insert(binding.volume_ref.as_str())
        {
            return Err("persistent storage target identity invalid");
        }
    }
    Ok(())
}

/// Admits canonical retained targets, including only the exact Thread/native/capture root under /openkit.
fn validate_target(target: &str) -> Result<(), &'static str> {
    if target.len() < 2
        || target.len() > 4096
        || !target.starts_with('/')
        || target.ends_with('/')
        || target.contains("//")
        || target.chars().any(char::is_control)
    {
        return Err("persistent storage target invalid");
    }
    let path = Path::new(target);
    if path
        .components()
        .any(|component| !matches!(component, Component::RootDir | Component::Normal(_)))
    {
        return Err("persistent storage target invalid");
    }
    // Control and input siblings remain disposable; neither /openkit nor descendants of
    // the retained root are independently image-selectable mounts.
    if target == "/openkit/threads" {
        return Ok(());
    }
    for forbidden in [
        "/openkit",
        "/bin",
        "/boot",
        "/etc",
        "/lib",
        "/lib64",
        "/opt",
        "/proc",
        "/sbin",
        "/sys",
        "/usr",
        "/dev",
        "/run",
        "/var/run",
        "/var/lib/openkit",
    ] {
        if path == Path::new(forbidden) || path.starts_with(forbidden) {
            return Err("persistent storage target reserved");
        }
    }
    Ok(())
}

/// Validates the non-path storage identity used by attachment, inspection, and purge.
///
/// # Errors
///
/// Rejects empty, oversized, whitespace-padded, or control-bearing references.
pub(crate) fn validate_opaque_ref(value: &str) -> Result<(), &'static str> {
    if value.is_empty()
        || value.len() > 512
        || value.chars().any(char::is_control)
        || value.trim() != value
    {
        return Err("persistent storage reference invalid");
    }
    Ok(())
}

/// Validates the canonical SHA-256 image and storage lineage accepted by this owner.
///
/// # Errors
///
/// Rejects malformed or non-canonical digests before storage access.
pub(crate) fn validate_digest(value: &str) -> Result<(), &'static str> {
    let valid = value.strip_prefix("sha256:").is_some_and(|digest| {
        digest.len() == 64
            && digest
                .bytes()
                .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    });
    valid
        .then_some(())
        .ok_or("persistent storage digest invalid")
}

fn parse_numeric_user(value: &str) -> Option<(u32, u32)> {
    let (uid, gid) = value.split_once(':')?;
    if uid.is_empty()
        || gid.is_empty()
        || (uid.len() > 1 && uid.starts_with('0'))
        || (gid.len() > 1 && gid.starts_with('0'))
    {
        return None;
    }
    Some((uid.parse().ok()?, gid.parse().ok()?))
}

fn paths_overlap(left: &str, right: &str) -> bool {
    Path::new(left).starts_with(right) || Path::new(right).starts_with(left)
}

fn component_key(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

fn canonical_purge_tomb_key(name: &OsStr) -> Option<&str> {
    let key = name.to_str()?.strip_prefix(".purging-")?;
    if key.len() == 64
        && key
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    {
        Some(key)
    } else {
        None
    }
}

fn path_exists_nofollow(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

fn private_directory_shape(metadata: &fs::Metadata, uid: u32) -> bool {
    metadata.is_dir() && metadata.uid() == uid && metadata.mode() & 0o777 == 0o700
}

fn identity_file_shape(metadata: &fs::Metadata, uid: u32) -> bool {
    metadata.file_type().is_file()
        && metadata.uid() == uid
        && metadata.mode() & 0o777 == 0o600
        && metadata.len() <= 512 * 1024
}

fn verify_private_directory(path: &Path, uid: u32) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if !private_directory_shape(&metadata, uid) {
        return Err(io::Error::other("private directory identity invalid"));
    }
    Ok(())
}

fn verify_volume_directory(path: &Path, uid: u32, gid: u32) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.file_type().is_dir() || metadata.uid() != uid || metadata.gid() != gid {
        return Err(io::Error::other("volume directory identity invalid"));
    }
    Ok(())
}

#[derive(Debug)]
struct SeedDirectoryIdentity {
    path: PathBuf,
    mode: u32,
    uid: u32,
    gid: u32,
}

#[derive(Debug)]
struct PendingSeedHardlink {
    path: PathBuf,
    target: PathBuf,
    mode: u32,
    uid: u32,
    gid: u32,
}

fn extract_seed_archive(mut reader: impl Read, root: &Path) -> io::Result<u32> {
    reject_extended_metadata(root, Path::new("."))?;
    let mut entries = 0_u64;
    let mut bytes = 0_u64;
    let mut root_mode = None;
    let mut directories = Vec::<SeedDirectoryIdentity>::new();
    let mut hardlinks = Vec::<PendingSeedHardlink>::new();
    loop {
        let mut header = [0_u8; TAR_BLOCK_BYTES];
        reader.read_exact(&mut header)?;
        if header.iter().all(|byte| *byte == 0) {
            let mut terminator = [0_u8; TAR_BLOCK_BYTES];
            reader.read_exact(&mut terminator)?;
            if terminator.iter().any(|byte| *byte != 0) {
                return Err(io::Error::other("seed archive terminator invalid"));
            }
            validate_tar_zero_tail(&mut reader)?;
            break;
        }
        validate_tar_header(&header)?;
        let path = tar_header_path(&header)?;
        let relative = safe_archive_path(path)?;
        let mode = u32::try_from(parse_tar_number(&header[100..108])?)
            .map_err(|_| io::Error::other("seed archive mode invalid"))?
            & 0o7777;
        let uid = u32::try_from(parse_tar_number(&header[108..116])?)
            .map_err(|_| io::Error::other("seed archive uid invalid"))?;
        let gid = u32::try_from(parse_tar_number(&header[116..124])?)
            .map_err(|_| io::Error::other("seed archive gid invalid"))?;
        let size = parse_tar_number(&header[124..136])?;
        let Some(relative) = relative else {
            if header[156] != b'5' || size != 0 || root_mode.replace(mode).is_some() {
                return Err(io::Error::other("seed archive root entry invalid"));
            }
            continue;
        };
        entries = entries
            .checked_add(1)
            .filter(|count| *count <= MAX_SEED_ENTRIES)
            .ok_or_else(|| io::Error::other("seed entry bound exceeded"))?;
        let destination = root.join(&relative);
        verify_seed_parent(root, &relative)?;
        if path_exists_nofollow(&destination) {
            return Err(io::Error::other("duplicate seed archive path"));
        }
        match header[156] {
            0 | b'0' => {
                bytes = bytes
                    .checked_add(size)
                    .filter(|count| *count <= MAX_SEED_BYTES)
                    .ok_or_else(|| io::Error::other("seed byte bound exceeded"))?;
                require_seed_capacity(root, size, true)?;
                let mut file = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o600)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(&destination)?;
                copy_exact(&mut reader, &mut file, size)?;
                set_seed_file_metadata(&file, uid, gid, mode)?;
                file.sync_all()?;
                discard_tar_padding(&mut reader, size)?;
            }
            b'5' if size == 0 => {
                require_seed_capacity(root, 0, true)?;
                DirBuilder::new().mode(0o700).create(&destination)?;
                directories.push(SeedDirectoryIdentity {
                    path: destination,
                    mode,
                    uid,
                    gid,
                });
            }
            b'2' if size == 0 => {
                require_seed_capacity(root, 0, true)?;
                let target = tar_link_path(&header)?;
                std::os::unix::fs::symlink(target, &destination)?;
                set_seed_owner(&destination, uid, gid)?;
            }
            b'1' if size == 0 => {
                let target = safe_archive_path(tar_link_path(&header)?)?
                    .ok_or_else(|| io::Error::other("seed hardlink target invalid"))?;
                verify_seed_parent(root, &target)?;
                hardlinks.push(PendingSeedHardlink {
                    path: destination,
                    target: root.join(target),
                    mode,
                    uid,
                    gid,
                });
            }
            b'x' | b'g' | b'L' | b'K' => {
                return Err(io::Error::other("extended seed metadata rejected"));
            }
            _ => return Err(io::Error::other("seed archive entry type rejected")),
        }
    }
    for hardlink in hardlinks {
        require_seed_capacity(root, 0, false)?;
        let target_relative = hardlink
            .target
            .strip_prefix(root)
            .map_err(|_| io::Error::other("seed hardlink target invalid"))?;
        verify_seed_parent(root, target_relative)?;
        let target = fs::symlink_metadata(&hardlink.target)?;
        if !target.file_type().is_file()
            || target.uid() != hardlink.uid
            || target.gid() != hardlink.gid
            || target.mode() & 0o7777 != hardlink.mode
        {
            return Err(io::Error::other("seed hardlink identity invalid"));
        }
        fs::hard_link(&hardlink.target, &hardlink.path)?;
    }
    directories.sort_by_key(|entry| std::cmp::Reverse(entry.path.components().count()));
    for directory in directories {
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&directory.path)?;
        set_seed_file_metadata(&file, directory.uid, directory.gid, directory.mode)?;
        file.sync_all()?;
    }
    validate_seed_tree(root)?;
    File::open(root)?.sync_all()?;
    root_mode.ok_or_else(|| io::Error::other("seed archive root entry missing"))
}

fn validate_tar_header(header: &[u8; TAR_BLOCK_BYTES]) -> io::Result<()> {
    if &header[257..263] != b"ustar\0" || &header[263..265] != b"00" {
        return Err(io::Error::other("seed archive format rejected"));
    }
    let expected = parse_tar_number(&header[148..156])?;
    let actual = header
        .iter()
        .enumerate()
        .map(|(index, byte)| {
            if (148..156).contains(&index) {
                u64::from(b' ')
            } else {
                u64::from(*byte)
            }
        })
        .sum::<u64>();
    if expected != actual
        || parse_tar_number(&header[329..337])? != 0
        || parse_tar_number(&header[337..345])? != 0
    {
        return Err(io::Error::other("seed archive header invalid"));
    }
    Ok(())
}

fn parse_tar_number(field: &[u8]) -> io::Result<u64> {
    if field.first().is_some_and(|byte| byte & 0x80 != 0) {
        return Err(io::Error::other("seed archive numeric encoding rejected"));
    }
    let start = field
        .iter()
        .position(|byte| !matches!(*byte, 0 | b' '))
        .unwrap_or(field.len());
    let end = field
        .iter()
        .rposition(|byte| !matches!(*byte, 0 | b' '))
        .map_or(start, |index| index + 1);
    let text = &field[start..end];
    if text.is_empty() {
        return Ok(0);
    }
    if text.iter().any(|byte| !matches!(*byte, b'0'..=b'7')) {
        return Err(io::Error::other("seed archive numeric field invalid"));
    }
    text.iter().try_fold(0_u64, |value, byte| {
        value
            .checked_mul(8)
            .and_then(|value| value.checked_add(u64::from(*byte - b'0')))
            .ok_or_else(|| io::Error::other("seed archive numeric field overflow"))
    })
}

fn tar_header_path(header: &[u8; TAR_BLOCK_BYTES]) -> io::Result<OsString> {
    let name = tar_text_field(&header[..100])?;
    let prefix = tar_text_field(&header[345..500])?;
    if name.is_empty() {
        return Err(io::Error::other("seed archive path missing"));
    }
    let mut path = prefix;
    if !path.is_empty() {
        path.push(b'/');
    }
    path.extend(name);
    Ok(OsString::from_vec(path))
}

fn tar_link_path(header: &[u8; TAR_BLOCK_BYTES]) -> io::Result<OsString> {
    let link = tar_text_field(&header[157..257])?;
    if link.is_empty() {
        return Err(io::Error::other("seed archive link target missing"));
    }
    Ok(OsString::from_vec(link))
}

fn tar_text_field(field: &[u8]) -> io::Result<Vec<u8>> {
    let end = field
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(field.len());
    if field[end..].iter().any(|byte| *byte != 0) {
        return Err(io::Error::other("seed archive text field invalid"));
    }
    Ok(field[..end].to_vec())
}

fn safe_archive_path(path: OsString) -> io::Result<Option<PathBuf>> {
    let mut safe = PathBuf::new();
    for component in Path::new(&path).components() {
        match component {
            Component::CurDir => {}
            Component::Normal(component) => safe.push(component),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(io::Error::other("seed archive path rejected"));
            }
        }
    }
    Ok((!safe.as_os_str().is_empty()).then_some(safe))
}

fn verify_seed_parent(root: &Path, relative: &Path) -> io::Result<()> {
    let mut current = root.to_path_buf();
    if let Some(parent) = relative.parent() {
        for component in parent.components() {
            let Component::Normal(component) = component else {
                return Err(io::Error::other("seed archive parent rejected"));
            };
            current.push(component);
            if !fs::symlink_metadata(&current)?.file_type().is_dir() {
                return Err(io::Error::other("seed archive parent rejected"));
            }
        }
    }
    Ok(())
}

fn copy_exact(reader: &mut impl Read, writer: &mut impl Write, length: u64) -> io::Result<()> {
    let mut limited = reader.take(length);
    if io::copy(&mut limited, writer)? != length {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "seed archive entry truncated",
        ));
    }
    Ok(())
}

fn discard_tar_padding(reader: &mut impl Read, length: u64) -> io::Result<()> {
    let padding =
        (TAR_BLOCK_BYTES as u64 - length % TAR_BLOCK_BYTES as u64) % TAR_BLOCK_BYTES as u64;
    let mut limited = reader.take(padding);
    if io::copy(&mut limited, &mut io::sink())? != padding {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "seed archive padding truncated",
        ));
    }
    Ok(())
}

fn validate_tar_zero_tail(reader: &mut impl Read) -> io::Result<()> {
    let mut limited = reader.take(MAX_TAR_ZERO_TAIL_BYTES + 1);
    let mut tail = Vec::new();
    limited.read_to_end(&mut tail)?;
    if tail.len() as u64 > MAX_TAR_ZERO_TAIL_BYTES || tail.iter().any(|byte| *byte != 0) {
        return Err(io::Error::other("seed archive trailing bytes rejected"));
    }
    Ok(())
}

fn require_seed_capacity(root: &Path, bytes: u64, inode: bool) -> io::Result<()> {
    let path = std::ffi::CString::new(root.as_os_str().as_encoded_bytes())
        .map_err(|_| io::Error::other("seed capacity path invalid"))?;
    let mut facts = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: path is NUL-terminated and facts is writable for one result.
    if unsafe { libc::statvfs(path.as_ptr(), facts.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: successful statvfs initialized the complete structure.
    let facts = unsafe { facts.assume_init() };
    let available_bytes =
        statvfs_value(facts.f_bavail).saturating_mul(statvfs_value(facts.f_frsize));
    let required_bytes = bytes
        .checked_add(SEED_FREE_BYTE_RESERVE)
        .ok_or_else(|| io::Error::other("seed capacity overflow"))?;
    if available_bytes < required_bytes
        || (inode
            && !crate::filesystem_capacity::inode_reserve_available(
                &facts,
                1,
                SEED_FREE_INODE_RESERVE,
            ))
    {
        return Err(io::Error::other("seed capacity unavailable"));
    }
    Ok(())
}

fn set_seed_owner(path: &Path, uid: u32, gid: u32) -> io::Result<()> {
    let path = std::ffi::CString::new(path.as_os_str().as_encoded_bytes())
        .map_err(|_| io::Error::other("seed ownership path invalid"))?;
    // SAFETY: path is NUL-terminated and lchown never follows a final symlink.
    if unsafe { libc::lchown(path.as_ptr(), uid, gid) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Applies ownership before mode through the same opened object, never its mutable name.
fn set_seed_file_metadata(file: &File, uid: u32, gid: u32, mode: u32) -> io::Result<()> {
    if unsafe { libc::fchown(file.as_raw_fd(), uid, gid) } != 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { libc::fchmod(file.as_raw_fd(), mode) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Finalizes the retained staging object before its locked namespace publication.
fn finalize_seed_root(directory: &File, uid: u32, gid: u32, mode: u32) -> io::Result<()> {
    set_seed_file_metadata(directory, uid, gid, mode)?;
    directory.sync_all()
}

/// Refuses all visible Linux xattrs, reporting bounded names and the seed-relative path.
fn reject_extended_metadata(path: &Path, relative: &Path) -> io::Result<()> {
    let path = std::ffi::CString::new(path.as_os_str().as_encoded_bytes())
        .map_err(|_| io::Error::other("seed metadata path invalid"))?;
    #[cfg(target_os = "linux")]
    {
        // SAFETY: path is NUL-terminated; a null list with zero size queries only its length.
        let length = unsafe { libc::llistxattr(path.as_ptr(), std::ptr::null_mut(), 0) };
        let length = usize::try_from(length).map_err(|_| io::Error::last_os_error());
        // Bound the diagnostic read independently of a changing filesystem's reported length.
        let mut names = vec![0_u8; length.as_ref().map_or(0, |length| (*length).min(65_536))];
        let listing = if names.is_empty() {
            Ok(&names[..])
        } else {
            // SAFETY: path is NUL-terminated and names is writable for exactly its stated length.
            let read =
                unsafe { libc::llistxattr(path.as_ptr(), names.as_mut_ptr().cast(), names.len()) };
            if read < 0 {
                Err(io::Error::last_os_error())
            } else {
                Ok(&names[..read as usize])
            }
        };
        decide_seed_metadata(length, listing, relative)
    }
    #[cfg(target_os = "macos")]
    {
        let _ = (path, relative);
        Ok(())
    }
}

/// Decides refusal from listed names, since overlayfs can include private names in a size query.
#[cfg(target_os = "linux")]
fn decide_seed_metadata(
    length: io::Result<usize>,
    listing: io::Result<&[u8]>,
    relative: &Path,
) -> io::Result<()> {
    if length? == 0 {
        return Ok(());
    }
    // Preserve OS errors, including ERANGE when the list grew, rather than admitting an unknown list.
    let names = listing?;
    if names.is_empty() {
        return Ok(());
    }
    let summary = seed_attribute_names(names);
    Err(io::Error::other(format!(
        "extended seed metadata rejected at {relative:?}: {summary}"
    )))
}

/// Formats at most four names, each limited to 64 raw bytes, without accessing attribute values.
#[cfg(target_os = "linux")]
fn seed_attribute_names(bytes: &[u8]) -> String {
    let mut names = bytes
        .split(|byte| *byte == 0)
        .filter(|name| !name.is_empty());
    let mut shown = Vec::new();
    for name in names.by_ref().take(4) {
        let text = String::from_utf8_lossy(&name[..name.len().min(64)]);
        let elision = if name.len() > 64 { "..." } else { "" };
        // Debug quoting escapes control bytes so a name cannot inject another diagnostic line.
        shown.push(format!("{text:?}{elision}"));
    }
    if names.next().is_some() {
        shown.push("...".to_string());
    }
    format!("[{}]", shown.join(", "))
}

fn validate_seed_tree(root: &Path) -> io::Result<()> {
    reject_extended_metadata(root, Path::new("."))?;
    let mut stack = vec![(root.to_path_buf(), PathBuf::new())];
    let mut entries = 0_u64;
    let mut bytes = 0_u64;
    let mut hardlinks = HashMap::<(u64, u64), (u64, u64)>::new();
    while let Some((directory, relative)) = stack.pop() {
        for entry in fs::read_dir(&directory)? {
            let entry = entry?;
            entries = entries
                .checked_add(1)
                .filter(|entries| *entries <= MAX_SEED_ENTRIES)
                .ok_or_else(|| io::Error::other("seed entry bound exceeded"))?;
            let metadata = fs::symlink_metadata(entry.path())?;
            let entry_relative = relative.join(entry.file_name());
            reject_extended_metadata(&entry.path(), &entry_relative)?;
            if metadata.file_type().is_dir() {
                stack.push((entry.path(), entry_relative));
            } else if metadata.file_type().is_file() {
                let links = hardlinks
                    .entry((metadata.dev(), metadata.ino()))
                    .or_insert((metadata.nlink(), 0));
                if links.0 != metadata.nlink() {
                    return Err(io::Error::other("seed hardlink identity changed"));
                }
                links.1 = links
                    .1
                    .checked_add(1)
                    .ok_or_else(|| io::Error::other("seed hardlink bound exceeded"))?;
                if links.1 == 1 {
                    bytes = bytes
                        .checked_add(metadata.len())
                        .filter(|bytes| *bytes <= MAX_SEED_BYTES)
                        .ok_or_else(|| io::Error::other("seed byte bound exceeded"))?;
                }
            } else if !metadata.file_type().is_symlink() {
                return Err(io::Error::other("seed special file rejected"));
            }
        }
    }
    if hardlinks
        .values()
        .any(|(declared_links, observed_links)| declared_links != observed_links)
    {
        return Err(io::Error::other("external seed hardlink rejected"));
    }
    Ok(())
}

/// Rewrites known identity facts while preserving only additions retained by the same metadata owner.
fn metadata_with_extensions(core: Value, extensions: &serde_json::Map<String, Value>) -> Value {
    let mut fields = extensions.clone();
    fields.extend(core.as_object().expect("metadata object").clone());
    Value::Object(fields)
}

fn encode_metadata(metadata: &StorageMetadata) -> Result<Vec<u8>, &'static str> {
    serde_json::to_vec(&metadata_with_extensions(json!({
        "schemaVersion": 1,
        "storageRef": metadata.storage_ref,
        "scopeDigest": metadata.scope_digest,
        "layoutDigest": metadata.layout_digest,
        "uid": metadata.uid,
        "gid": metadata.gid,
        "family": metadata.family,
        "version": metadata.version,
        "os": metadata.os,
        "architecture": metadata.architecture,
        "attachmentGeneration": metadata.attachment_generation,
        "state": metadata.state,
        "attachment": metadata.attachment.as_ref().map(|attachment| metadata_with_extensions(json!({
            "generation": attachment.generation,
            "sandboxId": attachment.sandbox_id,
        }), &attachment.extensions)),
        "targets": metadata.targets.iter().map(|target| metadata_with_extensions(json!({
            "target": target.target,
            "volumeRef": target.volume_ref,
            "initialized": target.initialized,
        }), &target.extensions)).collect::<Vec<_>>(),
    }), &metadata.extensions))
    .map_err(|_| "persistent storage metadata invalid")
}

fn decode_metadata(bytes: &[u8]) -> Result<StorageMetadata, &'static str> {
    let value: Value =
        serde_json::from_slice(bytes).map_err(|_| "persistent storage metadata invalid")?;
    let object = value
        .as_object()
        .ok_or("persistent storage metadata invalid")?;
    for key in [
        "schemaVersion",
        "storageRef",
        "scopeDigest",
        "layoutDigest",
        "uid",
        "gid",
        "family",
        "version",
        "os",
        "architecture",
        "attachmentGeneration",
        "state",
        "attachment",
        "targets",
    ] {
        if !object.contains_key(key) {
            return Err("persistent storage metadata invalid");
        }
    }
    if object.get("schemaVersion").and_then(Value::as_u64) != Some(1) {
        return Err("persistent storage metadata invalid");
    }
    let string = |name| {
        object
            .get(name)
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or("persistent storage metadata invalid")
    };
    let storage_ref = string("storageRef")?;
    let scope_digest = string("scopeDigest")?;
    let layout_digest = string("layoutDigest")?;
    validate_opaque_ref(&storage_ref)?;
    validate_digest(&scope_digest)?;
    validate_digest(&layout_digest)?;
    let uid = object
        .get("uid")
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
        .ok_or("persistent storage metadata invalid")?;
    let gid = object
        .get("gid")
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
        .ok_or("persistent storage metadata invalid")?;
    let optional_string = |name| match object.get(name) {
        Some(Value::Null) => Ok(None),
        Some(Value::String(value))
            if !value.is_empty() && value.len() <= 128 && !value.chars().any(char::is_control) =>
        {
            Ok(Some(value.clone()))
        }
        _ => Err("persistent storage metadata invalid"),
    };
    let family = optional_string("family")?;
    let version = optional_string("version")?;
    let os = string("os")?;
    let architecture = string("architecture")?;
    if os != "linux" || !matches!(architecture.as_str(), "amd64" | "arm64") {
        return Err("persistent storage metadata invalid");
    }
    let attachment_generation = object
        .get("attachmentGeneration")
        .and_then(Value::as_u64)
        .filter(|generation| *generation > 0 && *generation <= MAX_SAFE_JSON_INTEGER)
        .ok_or("persistent storage metadata invalid")?;
    let state = string("state")?;
    if !matches!(
        state.as_str(),
        "initializing" | "available" | "attached" | "unknown"
    ) {
        return Err("persistent storage metadata invalid");
    }
    let attachment = match object.get("attachment") {
        Some(Value::Null) => None,
        Some(Value::Object(attachment))
            if attachment.contains_key("generation") && attachment.contains_key("sandboxId") =>
        {
            Some(StoredAttachment {
                extensions: attachment
                    .iter()
                    .filter(|(key, _)| !["generation", "sandboxId"].contains(&key.as_str()))
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect(),
                generation: attachment
                    .get("generation")
                    .and_then(Value::as_u64)
                    .filter(|generation| *generation > 0)
                    .ok_or("persistent storage metadata invalid")?,
                sandbox_id: attachment
                    .get("sandboxId")
                    .and_then(Value::as_str)
                    .filter(|value| {
                        !value.is_empty()
                            && value.len() <= 512
                            && !value.chars().any(char::is_control)
                    })
                    .ok_or("persistent storage metadata invalid")?
                    .to_string(),
            })
        }
        _ => return Err("persistent storage metadata invalid"),
    };
    let targets = object
        .get("targets")
        .and_then(Value::as_array)
        .filter(|targets| targets.len() <= MAX_TARGETS)
        .ok_or("persistent storage metadata invalid")?
        .iter()
        .map(|target| {
            let target = target
                .as_object()
                .filter(|target| {
                    target.contains_key("target")
                        && target.contains_key("volumeRef")
                        && target.contains_key("initialized")
                })
                .ok_or("persistent storage metadata invalid")?;
            let path = target
                .get("target")
                .and_then(Value::as_str)
                .ok_or("persistent storage metadata invalid")?
                .to_string();
            let volume_ref = target
                .get("volumeRef")
                .and_then(Value::as_str)
                .ok_or("persistent storage metadata invalid")?
                .to_string();
            validate_target(&path)?;
            validate_opaque_ref(&volume_ref)?;
            Ok(StoredTarget {
                extensions: target
                    .iter()
                    .filter(|(key, _)| {
                        !["target", "volumeRef", "initialized"].contains(&key.as_str())
                    })
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect(),
                target: path,
                volume_ref,
                initialized: target
                    .get("initialized")
                    .and_then(Value::as_bool)
                    .ok_or("persistent storage metadata invalid")?,
            })
        })
        .collect::<Result<Vec<_>, &'static str>>()?;
    let targets_ordered = targets
        .windows(2)
        .all(|pair| pair[0].target < pair[1].target);
    let unique_volume_refs = targets
        .iter()
        .map(|target| target.volume_ref.as_str())
        .collect::<BTreeSet<_>>()
        .len()
        == targets.len();
    let attachment_consistent = match (&attachment, state.as_str()) {
        (Some(attachment), "attached") => attachment.generation == attachment_generation,
        (None, "initializing" | "available" | "unknown") => true,
        _ => false,
    };
    if !targets_ordered || !unique_volume_refs || !attachment_consistent {
        return Err("persistent storage metadata invalid");
    }
    Ok(StorageMetadata {
        extensions: object
            .iter()
            .filter(|(key, _)| {
                ![
                    "schemaVersion",
                    "storageRef",
                    "scopeDigest",
                    "layoutDigest",
                    "uid",
                    "gid",
                    "family",
                    "version",
                    "os",
                    "architecture",
                    "attachmentGeneration",
                    "state",
                    "attachment",
                    "targets",
                ]
                .contains(&key.as_str())
            })
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect(),
        storage_ref,
        scope_digest,
        layout_digest,
        uid,
        gid,
        family,
        version,
        os,
        architecture,
        attachment_generation,
        state,
        attachment,
        targets,
    })
}

fn filesystem_capacity(path: &Path) -> io::Result<(u64, u64)> {
    let path = std::ffi::CString::new(path.as_os_str().as_encoded_bytes())
        .map_err(|_| io::Error::other("capacity path invalid"))?;
    let mut facts = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: path is NUL-terminated and facts is writable for one result.
    if unsafe { libc::statvfs(path.as_ptr(), facts.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: successful statvfs initialized the complete structure.
    let facts = unsafe { facts.assume_init() };
    let block_size = statvfs_value(facts.f_frsize);
    let available = statvfs_value(facts.f_bavail).saturating_mul(block_size);
    let total = statvfs_value(facts.f_blocks).saturating_mul(block_size);
    if available > MAX_SAFE_JSON_INTEGER || total > MAX_SAFE_JSON_INTEGER {
        return Err(io::Error::other("capacity exceeds transport range"));
    }
    Ok((available, total))
}

fn statvfs_value<T: Into<u64>>(value: T) -> u64 {
    value.into()
}

fn read_bounded(mut reader: impl Read, limit: usize) -> io::Result<Vec<u8>> {
    let mut output = Vec::with_capacity(limit.min(8192));
    let mut buffer = [0_u8; 8192];
    let mut exceeded = false;
    loop {
        let read = reader.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        if output.len().saturating_add(read) > limit {
            exceeded = true;
        } else if !exceeded {
            output.extend_from_slice(&buffer[..read]);
        }
    }
    if exceeded {
        Err(io::Error::other("output bound exceeded"))
    } else {
        Ok(output)
    }
}

fn wait_child(child: &mut Child, limit: Duration) -> Result<(), &'static str> {
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(_)) => return Err("private Docker command failed"),
            Ok(None) if started.elapsed() < limit => sleep(Duration::from_millis(10)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("private Docker command timed out");
            }
            Err(_) => return Err("private Docker command failed"),
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::Cursor;
    use std::os::unix::fs::symlink;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static NEXT_ROOT: AtomicU64 = AtomicU64::new(0);

    fn digest(character: char) -> String {
        format!("sha256:{}", character.to_string().repeat(64))
    }

    fn temporary_root() -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        std::env::temp_dir().join(format!(
            "openkit-volume-test-{}-{nonce}-{}",
            std::process::id(),
            NEXT_ROOT.fetch_add(1, Ordering::Relaxed)
        ))
    }

    pub(crate) fn test_store(root: &Path) -> PersistentVolumeStore {
        let uid = unsafe { libc::geteuid() };
        PersistentVolumeStore::open_at(root.to_path_buf(), PathBuf::from("/missing"), uid).unwrap()
    }

    /// Returns the image facts used by the admitted retained-volume fixture.
    pub(crate) fn stored_layout() -> ImageStorageLayout {
        let uid = unsafe { libc::geteuid() };
        let gid = unsafe { libc::getegid() };
        ImageStorageLayout {
            release_identity: Value::Null,
            digest: digest('a'),
            family: Some("openkit-worker".into()),
            version: Some("1".into()),
            uid,
            gid,
            working_directory: "/tmp/openkit-bootstrap".into(),
            os: "linux".into(),
            architecture: "arm64".into(),
            targets: vec!["/workspace".into()],
            environment_defaults: parse_environment_defaults(None).unwrap(),
        }
    }

    pub(crate) fn stored_association(
        store: &PersistentVolumeStore,
        storage_ref: &str,
        sandbox_id: &str,
        generation: u64,
    ) -> (PathBuf, PathBuf) {
        let layout = stored_layout();
        let request = StorageAttachmentRequest {
            storage_ref: storage_ref.into(),
            scope_digest: digest('b'),
            attachment_generation: generation,
            layout_digest: layout.layout_digest(),
            targets: vec![StorageTargetBinding {
                target: "/workspace".into(),
                volume_ref: format!("{storage_ref}-volume"),
            }],
        };
        let association = store.association_path(storage_ref);
        let root_file = store.lock_attachment_root().unwrap();
        let (mut metadata, _approved) = store
            .create_association(&root_file, &request, &layout)
            .unwrap();
        let volume = store.volume_path(&association, &request.targets[0].volume_ref);
        DirBuilder::new().mode(0o700).create(&volume).unwrap();
        metadata.attachment_generation = generation;
        metadata.state = "attached".into();
        metadata.attachment = Some(StoredAttachment {
            extensions: serde_json::Map::new(),
            generation,
            sandbox_id: sandbox_id.into(),
        });
        metadata.targets.push(StoredTarget {
            extensions: serde_json::Map::new(),
            target: "/workspace".into(),
            volume_ref: request.targets[0].volume_ref.clone(),
            initialized: true,
        });
        store.write_metadata(&association, &metadata).unwrap();
        (association, volume)
    }

    /// Serves first-Create seeding from a one-file image archive instead of the private Docker daemon,
    /// as `attach_guard_fixture` does; admission, association and metadata stay with the real owner.
    pub(crate) fn serve_seed_from_fixture_archive(store: &mut PersistentVolumeStore) {
        let layout = stored_layout();
        let mut archive = Vec::new();
        append_tar_entry(
            &mut archive,
            &tar_header("./", b'5', 0, 0o700, layout.uid, layout.gid, None),
            &[],
        );
        append_tar_entry(
            &mut archive,
            &tar_header("image.txt", b'0', 10, 0o600, layout.uid, layout.gid, None),
            b"image seed",
        );
        archive.extend_from_slice(&[0; TAR_BLOCK_BYTES * 2]);
        store.attach_fixture.seed_archive = Some(archive);
    }

    fn tar_header(
        name: &str,
        entry_type: u8,
        size: u64,
        mode: u32,
        uid: u32,
        gid: u32,
        link: Option<&str>,
    ) -> [u8; TAR_BLOCK_BYTES] {
        fn number(field: &mut [u8], value: u64) {
            let encoded = format!("{value:o}");
            assert!(encoded.len() <= field.len());
            field.fill(b'0');
            let start = field.len() - encoded.len();
            field[start..].copy_from_slice(encoded.as_bytes());
            if start > 0 {
                field[field.len() - 1] = 0;
                let digit_start = field.len() - 1 - encoded.len();
                field[digit_start..digit_start + encoded.len()].copy_from_slice(encoded.as_bytes());
            }
        }

        let mut header = [0_u8; TAR_BLOCK_BYTES];
        header[..name.len()].copy_from_slice(name.as_bytes());
        number(&mut header[100..108], u64::from(mode));
        number(&mut header[108..116], u64::from(uid));
        number(&mut header[116..124], u64::from(gid));
        number(&mut header[124..136], size);
        number(&mut header[136..148], 0);
        header[148..156].fill(b' ');
        header[156] = entry_type;
        if let Some(link) = link {
            header[157..157 + link.len()].copy_from_slice(link.as_bytes());
        }
        header[257..263].copy_from_slice(b"ustar\0");
        header[263..265].copy_from_slice(b"00");
        let checksum = header.iter().map(|byte| u64::from(*byte)).sum::<u64>();
        let checksum = format!("{checksum:06o}\0 ");
        header[148..156].copy_from_slice(checksum.as_bytes());
        header
    }

    fn append_tar_entry(archive: &mut Vec<u8>, header: &[u8; TAR_BLOCK_BYTES], body: &[u8]) {
        archive.extend_from_slice(header);
        archive.extend_from_slice(body);
        archive.resize(
            archive.len() + (TAR_BLOCK_BYTES - body.len() % TAR_BLOCK_BYTES) % TAR_BLOCK_BYTES,
            0,
        );
    }

    /// Exercises the public result rather than a separate digest-only test path.
    fn environment_result(env: Option<Value>) -> Result<Value, &'static str> {
        let image_digest = digest('a');
        let mut fixture = json!({
            "Id": image_digest, "Os": "linux", "Architecture": "arm64",
            "Config": {"User": "1000:1000", "WorkingDir": "/tmp/bootstrap",
                "Volumes": {"/workspace": {}}, "Labels": null}
        });
        if let Some(env) = env {
            fixture["Config"]["Env"] = env;
        }
        parse_image_inspect(&image_digest, &serde_json::to_vec(&fixture).unwrap())
            .map(|layout| layout.result_json())
    }

    #[test]
    fn environment_defaults_shared_vectors_and_literal_values() {
        for env in [None, Some(Value::Null), Some(json!([]))] {
            let result = environment_result(env).unwrap();
            assert_eq!(result["digest"], digest('a'));
            assert_eq!(
                result["environmentDefaults"],
                json!({
                    "defaultsDigest": "sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
                    "values": {}
                })
            );
        }
        let result = environment_result(Some(json!(["B=", "A=x=y\n"]))).unwrap();
        assert_eq!(
            result["environmentDefaults"],
            json!({
                "defaultsDigest": "sha256:c80a567369da09cf9b70c49c5b2b16b392a94912d1726f2e88ecf1e5901cad4d",
                "values": {"A": "x=y\n", "B": ""}
            })
        );
        assert_eq!(result["environmentDefaults"].as_object().unwrap().len(), 2);
        let literal = environment_result(Some(json!(["A=$HOME", "Z=é😀\u{0001}\t\\\""]))).unwrap();
        assert_eq!(literal["environmentDefaults"]["values"]["A"], "$HOME");
        assert_eq!(
            literal["environmentDefaults"]["values"]["Z"],
            "é😀\u{0001}\t\\\""
        );
        let reversed = environment_result(Some(json!(["A=x=y\n", "B="]))).unwrap();
        assert_eq!(result, reversed);
    }

    #[test]
    fn environment_defaults_reject_invalid_metadata() {
        let invalid = [
            json!({}),
            json!("A=x"),
            json!([1]),
            json!(["NO_EQUALS"]),
            json!(["=value"]),
            json!(["1A=x"]),
            json!(["A-B=x"]),
            json!(["É=x"]),
            json!([format!("{}=x", "A".repeat(129))]),
            json!(["A=x\u{0000}"]),
            json!(["A=first", "A=second"]),
            json!((0..129).map(|i| format!("A{i}=x")).collect::<Vec<_>>()),
            json!([format!("A={}", "x".repeat(16377))]),
            json!([format!("A={}", "\n".repeat(8190))]),
        ];
        for env in invalid {
            assert_eq!(
                environment_result(Some(env)),
                Err("image.inspect environment invalid")
            );
        }
    }

    #[test]
    fn environment_defaults_debug_redacts_values() {
        let env = json!(["TOKEN=synthetic-private-value"]);
        let defaults = parse_environment_defaults(Some(&env)).unwrap();
        let diagnostic = format!("{defaults:?}");
        assert!(diagnostic.contains("TOKEN"));
        assert!(!diagnostic.contains("synthetic-private-value"));
    }

    #[test]
    fn environment_defaults_accept_exact_limits() {
        // Literal digests independently computed with Node JSON.stringify over
        // byte-sorted keys and crypto.createHash("sha256"), not the Rust helper.
        let entries = (0..128).map(|i| format!("A{i}=x")).collect::<Vec<_>>();
        let result = environment_result(Some(json!(entries))).unwrap();
        let defaults = &result["environmentDefaults"];
        let expected = (0..128)
            .map(|i| (format!("A{i}"), "x".to_string()))
            .collect::<BTreeMap<_, _>>();
        assert_eq!(defaults["values"], json!(expected));
        assert_eq!(defaults["values"].as_object().unwrap().len(), 128);
        assert_eq!(defaults["values"]["A127"], "x");
        assert_eq!(
            defaults["defaultsDigest"],
            "sha256:607d367d865503d226baa72ca9244055aa17943d2a127ec6874de91d8ea83864"
        );

        let name = "A".repeat(128);
        let result = environment_result(Some(json!([format!("{name}=x")]))).unwrap();
        let defaults = &result["environmentDefaults"];
        assert_eq!(defaults["values"], json!({name.clone(): "x"}));
        assert_eq!(defaults["values"][&name], "x");
        assert_eq!(
            defaults["defaultsDigest"],
            "sha256:d34908e5e1e3034b1fdc7b277083b9c477158e705b902810e4d0e156c49141c5"
        );

        let value = "x".repeat(16376);
        let result = environment_result(Some(json!([format!("A={value}")]))).unwrap();
        let defaults = &result["environmentDefaults"];
        assert_eq!(defaults["values"], json!({"A": value}));
        assert_eq!(defaults["values"]["A"].as_str().unwrap(), value);
        assert_eq!(
            serde_json::to_vec(&defaults["values"]).unwrap().len(),
            16384
        );
        assert_eq!(
            defaults["defaultsDigest"],
            "sha256:e9da50d95e0b0d577121e89a67f0665120f72a7421cd304ce8407b35775c6467"
        );
    }

    #[test]
    fn image_inspection_projects_immutable_build_labels_without_changing_layout() {
        let image_digest = digest('a');
        let mut fixture = json!({
            "Id": image_digest, "Os": "linux", "Architecture": "amd64",
            "Config": {"User": "1000:1000", "WorkingDir": "/tmp/bootstrap",
                "Volumes": {"/workspace": {}}, "Labels": {}}
        });
        let inspect = |value: &Value| {
            parse_image_inspect(&image_digest, &serde_json::to_vec(value).unwrap()).unwrap()
        };
        let initial = inspect(&fixture);
        assert_eq!(initial.result_json()["releaseIdentity"], Value::Null);
        fixture["Config"]["Labels"]["org.opencontainers.image.revision"] = json!("a".repeat(40));
        let source = inspect(&fixture);
        assert_eq!(
            source.result_json()["releaseIdentity"],
            json!({"sourceCommit": "a".repeat(40), "releaseTag": null})
        );
        for tag in ["0.1.0-rc.1", "v0.1.0-rc.1"] {
            fixture["Config"]["Labels"]["org.opencontainers.image.version"] = json!(tag);
            let tagged = inspect(&fixture);
            assert_eq!(
                tagged.result_json()["releaseIdentity"],
                json!({"sourceCommit": "a".repeat(40), "releaseTag": "v0.1.0-rc.1"})
            );
            assert_eq!(tagged.layout_digest(), initial.layout_digest());
        }
        for bad_tag in [
            json!(1),
            Value::Null,
            json!("x".repeat(4001)),
            json!("bad\ntag"),
        ] {
            fixture["Config"]["Labels"]["org.opencontainers.image.version"] = bad_tag;
            assert_eq!(
                inspect(&fixture).result_json()["releaseIdentity"],
                Value::Null
            );
        }
        fixture["Config"]["Labels"]["org.opencontainers.image.version"] = json!("v0.1.0-rc.1");
        for revision in ["A".repeat(40), "a".repeat(39), String::new()] {
            fixture["Config"]["Labels"]["org.opencontainers.image.revision"] = json!(revision);
            assert_eq!(
                inspect(&fixture).result_json()["releaseIdentity"],
                Value::Null
            );
        }
    }

    #[test]
    fn image_layout_uses_exact_oci_facts_and_core_digest_order() {
        let image_digest = digest('a');
        let fixture = json!({
            "Id": image_digest,
            "Os": "linux",
            "Architecture": "arm64",
            "Config": {
                "User": "1000:1000",
                "WorkingDir": "/tmp/openkit-bootstrap",
                "Volumes": {"/workspace": {}, "/sandbox": {}},
                "Labels": {
                    FAMILY_LABEL: "openkit-worker",
                    VERSION_LABEL: "1",
                }
            }
        });
        let layout =
            parse_image_inspect(&image_digest, &serde_json::to_vec(&fixture).unwrap()).unwrap();
        assert_eq!(layout.targets, ["/sandbox", "/workspace"]);
        let canonical = "{\"family\":\"openkit-worker\",\"version\":\"1\",\"uid\":1000,\"gid\":1000,\"workingDirectory\":\"/tmp/openkit-bootstrap\",\"platform\":{\"architecture\":\"arm64\",\"os\":\"linux\"},\"targets\":[{\"target\":\"/sandbox\"},{\"target\":\"/workspace\"}]}";
        assert_eq!(
            layout.layout_digest(),
            format!("sha256:{:x}", Sha256::digest(canonical.as_bytes()))
        );
        assert_eq!(layout.result_json()["storageLayout"]["uid"], 1000);
    }

    #[test]
    fn thread_native_capture_root_is_the_only_retained_openkit_target() {
        let image_digest = digest('a');
        let fixture = json!({
            "Id": image_digest, "Os": "linux", "Architecture": "amd64",
            "Config": {
                "User": "1000:1000", "WorkingDir": "/tmp/openkit-bootstrap",
                "Volumes": {"/workspace": {}, "/sandbox": {}, "/openkit/threads": {}},
                "Labels": {FAMILY_LABEL: "openkit-worker", VERSION_LABEL: "1"}
            }
        });
        let layout =
            parse_image_inspect(&image_digest, &serde_json::to_vec(&fixture).unwrap()).unwrap();
        assert_eq!(
            layout.targets,
            ["/openkit/threads", "/sandbox", "/workspace"]
        );
        for target in [
            "/openkit",
            "/openkit/session",
            "/openkit/sessions",
            "/openkit/control",
            "/openkit/threads/",
            "/openkit/threads/thread_one",
            "/openkit/threads/../control",
            "/openkit/threads//native",
        ] {
            assert!(validate_target(target).is_err(), "{target}");
        }
    }

    #[test]
    fn layout_rejects_overlaps_reserved_targets_and_workdir_masking() {
        let image_digest = digest('b');
        for volumes in [
            json!({"/workspace": {}, "/workspace/nested": {}}),
            json!({"/openkit": {}}),
            json!({"/usr/local/data": {}}),
            json!({"/tmp": {}}),
        ] {
            let fixture = json!({
                "Id": image_digest,
                "Os": "linux",
                "Architecture": "amd64",
                "Config": {
                    "User": "1000:1000",
                    "WorkingDir": "/tmp/openkit-bootstrap",
                    "Volumes": volumes,
                    "Labels": null,
                }
            });
            assert!(
                parse_image_inspect(&image_digest, &serde_json::to_vec(&fixture).unwrap()).is_err()
            );
        }
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn seed_metadata_positive_size_with_empty_listing_admits() {
        decide_seed_metadata(Ok(64), Ok(&[]), Path::new("."))
            .expect("a size query does not establish any visible seed metadata");
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn seed_metadata_failed_listing_preserves_errno() {
        for errno in [libc::ERANGE, libc::EACCES] {
            let error = decide_seed_metadata(
                Ok(64),
                Err(io::Error::from_raw_os_error(errno)),
                Path::new("."),
            )
            .unwrap_err();
            assert_eq!(error.raw_os_error(), Some(errno));
            assert!(error.to_string().contains(&format!("os error {errno}")));
        }
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn seed_metadata_visible_names_are_all_refused() {
        let error = decide_seed_metadata(
            Ok(64),
            Ok(b"user.visible\0trusted.overlay.visible\0"),
            Path::new("nested/file"),
        )
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::Other);
        let message = error.to_string();
        assert!(message.contains("user.visible"), "{message}");
        assert!(message.contains("trusted.overlay.visible"), "{message}");
        assert!(message.contains("nested/file"), "{message}");
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn seed_metadata_size_query_controls_whether_listing_is_needed() {
        let error = decide_seed_metadata(
            Err(io::Error::from_raw_os_error(libc::EACCES)),
            Ok(&[]),
            Path::new("."),
        )
        .unwrap_err();
        assert_eq!(error.raw_os_error(), Some(libc::EACCES));
        decide_seed_metadata(
            Ok(0),
            Err(io::Error::from_raw_os_error(libc::ERANGE)),
            Path::new("."),
        )
        .expect("a zero size query does not need a listing");
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn seed_metadata_refusal_names_attributes_without_values() {
        let root = temporary_root();
        fs::create_dir_all(root.join("nested")).unwrap();
        let file = root.join("nested/file");
        fs::write(&file, b"seed bytes").unwrap();
        let path = CString::new(file.as_os_str().as_encoded_bytes()).unwrap();
        let name = c"user.openkit_seed_test";
        let value = b"XATTR_VALUE_MUST_STAY_PRIVATE_9a";
        // SAFETY: the path/name are NUL-terminated and value is valid for its stated length.
        let result = unsafe {
            libc::lsetxattr(
                path.as_ptr(),
                name.as_ptr(),
                value.as_ptr().cast(),
                value.len(),
                0,
            )
        };
        if result < 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(libc::ENOTSUP) {
                // Only this Linux filesystem capability precondition permits a skip.
                eprintln!(
                    "SKIPPED: seed metadata refusal test filesystem rejects user. attributes with ENOTSUP"
                );
                fs::remove_dir_all(root).unwrap();
                return;
            }
            panic!("could not set seed test attribute: {error}");
        }
        let error = reject_extended_metadata(&file, Path::new("nested/file")).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::Other);
        let message = error.to_string();
        assert!(message.contains("user.openkit_seed_test"), "{message}");
        assert!(message.contains("nested/file"), "{message}");
        assert!(!message.contains(root.to_str().unwrap()), "{message}");
        assert!(!message.contains(std::str::from_utf8(value).unwrap()));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn seed_attribute_diagnostics_bound_names_and_render_lossy_utf8() {
        let mut names = b"user.invalid-\xff\n\0".to_vec();
        names.extend_from_slice(format!("user.{}\0", "a".repeat(80)).as_bytes());
        names.extend_from_slice(b"user.third\0user.fourth\0user.not-shown\0");
        let message = seed_attribute_names(&names);
        assert!(message.contains("user.invalid-\u{fffd}\\n"), "{message}");
        assert!(!message.contains('\n'));
        assert!(message.contains(&format!("user.{}\"...", "a".repeat(59))));
        assert!(!message.contains(&"a".repeat(60)));
        assert!(message.contains("user.fourth"));
        assert!(!message.contains("user.not-shown"));
        assert!(message.ends_with(", ...]"), "{message}");
        assert!(message.len() < 256, "{}", message.len());
    }

    #[test]
    fn seed_validation_preserves_symlink_bytes_without_following_them() {
        let root = temporary_root();
        fs::create_dir(&root).unwrap();
        symlink("../../outside", root.join("relative")).unwrap();
        symlink("/opt/runtime/bin/python", root.join("absolute")).unwrap();
        validate_seed_tree(&root).expect("safe seed symlinks must validate");
        assert_eq!(
            fs::read_link(root.join("relative")).unwrap(),
            Path::new("../../outside")
        );
        assert_eq!(
            fs::read_link(root.join("absolute")).unwrap(),
            Path::new("/opt/runtime/bin/python")
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn seed_validation_preserves_internal_hardlinks_and_rejects_external_ones() {
        let root = temporary_root();
        let outside = temporary_root();
        fs::create_dir(&root).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(root.join("first"), b"same inode").unwrap();
        fs::hard_link(root.join("first"), root.join("second")).unwrap();
        validate_seed_tree(&root).expect("internal seed hardlinks must validate");

        fs::write(outside.join("external"), b"outside inode").unwrap();
        fs::hard_link(outside.join("external"), root.join("external-link")).unwrap();
        assert!(validate_seed_tree(&root).is_err());
        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }

    /// Reads the real fixture filesystem so absent inode accounting is not confused with exhaustion.
    fn seed_capacity_facts(root: &Path) -> libc::statvfs {
        let path = CString::new(root.as_os_str().as_encoded_bytes()).unwrap();
        let mut facts = std::mem::MaybeUninit::<libc::statvfs>::uninit();
        // SAFETY: path is NUL-terminated and facts is writable for one complete result.
        assert_eq!(
            unsafe { libc::statvfs(path.as_ptr(), facts.as_mut_ptr()) },
            0
        );
        // SAFETY: successful statvfs initialized the complete structure.
        unsafe { facts.assume_init() }
    }

    #[test]
    fn filesystem_capacity_seed_writes_under_the_observed_inode_accounting() {
        let root = temporary_root();
        fs::create_dir(&root).unwrap();
        let facts = seed_capacity_facts(&root);
        let available = facts.f_bavail.saturating_mul(facts.f_frsize);
        let inodes_unreported = facts.f_files == 0 && facts.f_ffree == 0 && facts.f_favail == 0;
        let can_write =
            available >= 64 * 1024 * 1024 + 5 && (inodes_unreported || facts.f_favail >= 1025);
        let uid = unsafe { libc::geteuid() };
        let gid = unsafe { libc::getegid() };
        let mut archive = Vec::new();
        append_tar_entry(
            &mut archive,
            &tar_header("./", b'5', 0, 0o700, uid, gid, None),
            &[],
        );
        append_tar_entry(
            &mut archive,
            &tar_header("./capacity-file", b'0', 5, 0o600, uid, gid, None),
            b"hello",
        );
        archive.extend_from_slice(&[0_u8; TAR_BLOCK_BYTES * 2]);
        let result = extract_seed_archive(Cursor::new(archive), &root);
        if can_write {
            result.expect(
                "sufficient bytes and absent or sufficient inode counts must allow seeding",
            );
            assert_eq!(fs::read(root.join("capacity-file")).unwrap(), b"hello");
        } else {
            assert!(
                result.is_err(),
                "measured capacity shortage must refuse seeding"
            );
            assert!(!root.join("capacity-file").exists());
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn filesystem_capacity_seed_keeps_byte_reserve_and_overflow_refusals() {
        let root = temporary_root();
        fs::create_dir(&root).unwrap();
        let facts = seed_capacity_facts(&root);
        let available = facts.f_bavail.saturating_mul(facts.f_frsize);
        assert!(
            require_seed_capacity(&root, available, false).is_err(),
            "growth equal to all available bytes must leave the byte reserve unavailable"
        );
        let overflow = require_seed_capacity(&root, u64::MAX, false).unwrap_err();
        assert_eq!(overflow.to_string(), "seed capacity overflow");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn streaming_seed_extraction_preserves_safe_entries_and_internal_hardlinks() {
        let root = temporary_root();
        fs::create_dir(&root).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        let uid = unsafe { libc::geteuid() };
        let gid = unsafe { libc::getegid() };
        let mut archive = Vec::new();
        append_tar_entry(
            &mut archive,
            &tar_header("./", b'5', 0, 0o755, uid, gid, None),
            &[],
        );
        append_tar_entry(
            &mut archive,
            &tar_header("./data", b'5', 0, 0o750, uid, gid, None),
            &[],
        );
        append_tar_entry(
            &mut archive,
            &tar_header("./data/file", b'0', 5, 0o640, uid, gid, None),
            b"hello",
        );
        append_tar_entry(
            &mut archive,
            &tar_header("./data/link", b'2', 0, 0o777, uid, gid, Some("file")),
            &[],
        );
        append_tar_entry(
            &mut archive,
            &tar_header("./data/hard", b'1', 0, 0o640, uid, gid, Some("./data/file")),
            &[],
        );
        archive.extend_from_slice(&[0_u8; TAR_BLOCK_BYTES * 2]);

        let root_mode = extract_seed_archive(Cursor::new(archive), &root).unwrap();
        finalize_seed_root(&File::open(&root).unwrap(), uid, gid, root_mode).unwrap();

        assert_eq!(fs::metadata(&root).unwrap().mode() & 0o7777, 0o755);
        assert_eq!(
            fs::metadata(root.join("data")).unwrap().mode() & 0o7777,
            0o750
        );
        assert_eq!(
            fs::metadata(root.join("data/file")).unwrap().mode() & 0o7777,
            0o640
        );
        assert_eq!(fs::read(root.join("data/file")).unwrap(), b"hello");
        assert_eq!(
            fs::read_link(root.join("data/link")).unwrap(),
            Path::new("file")
        );
        assert_eq!(
            fs::metadata(root.join("data/file")).unwrap().ino(),
            fs::metadata(root.join("data/hard")).unwrap().ino()
        );
        fs::remove_dir_all(root).unwrap();
    }

    /// Extraction refusal must not hide a seed container or unremoved staging tree.
    #[test]
    fn seed_refusal_is_definite_only_after_container_and_staging_cleanup() {
        for container_removed in [true, false] {
            let root = temporary_root();
            fs::create_dir(&root).unwrap();
            fs::write(root.join("partial"), b"not published").unwrap();
            let removed = if container_removed {
                Ok(())
            } else {
                Err("docker rm failed")
            };
            assert_eq!(
                settle_seed_copy(Err(SeedCopyFailure::ArchiveRefused), removed, || {
                    fs::remove_dir_all(&root)
                }),
                Err(if container_removed {
                    IMAGE_SEED_REJECTED
                } else {
                    "persistent storage seed cleanup uncertain"
                }),
            );
            assert!(!root.exists());
        }
        let missing_staging = temporary_root();
        assert_eq!(
            settle_seed_copy(Err(SeedCopyFailure::CopyFailed), Ok(()), || {
                fs::remove_dir_all(&missing_staging)
            }),
            Err("persistent storage seed cleanup uncertain"),
        );
    }

    /// A real spawn refusal stays request-local only after disposable-resource cleanup succeeds.
    #[test]
    fn seed_spawn_failure_requires_proved_container_and_staging_cleanup() {
        for removed in [Ok(()), Err("injected container removal failure")] {
            let root = temporary_root();
            fs::create_dir(&root).unwrap();
            fs::write(root.join("partial"), b"unpublished seed bytes").unwrap();
            let copied = extract_seed_from_command(
                &mut Command::new(root.join("missing-copy-program")),
                &root,
                Duration::from_secs(1),
            );
            assert_eq!(copied, Err(SeedCopyFailure::CopyFailed));
            let outcome = settle_seed_copy(copied, removed, || fs::remove_dir_all(&root));
            assert_eq!(
                outcome,
                Err(if removed.is_ok() {
                    IMAGE_SEED_COPY_FAILED
                } else {
                    "persistent storage seed cleanup uncertain"
                })
            );
            assert!(
                !root.exists(),
                "unpublished staging is removed in either case"
            );
        }
    }

    /// A joined extractor panic cannot hide failed cleanup of its stopped seed container.
    #[test]
    fn seed_extractor_panic_keeps_uncertain_cleanup_terminal() {
        let root = temporary_root();
        fs::create_dir(&root).unwrap();
        fs::write(root.join("partial"), b"unpublished seed bytes").unwrap();
        let mut child = Command::new("/bin/true").spawn().unwrap();
        let extractor =
            thread::spawn(|| -> io::Result<u32> { panic!("injected extractor unwind") });
        let copied = finish_seed_extraction(&mut child, extractor, Duration::from_secs(5));
        assert_eq!(copied, Err(SeedCopyFailure::ExtractorPanicked));
        assert!(
            child.try_wait().unwrap().is_some(),
            "copy child is reaped before cleanup"
        );
        assert_eq!(
            settle_seed_copy(copied, Err("injected container removal failure"), || {
                fs::remove_dir_all(&root)
            }),
            Err("persistent storage seed cleanup uncertain")
        );
        assert!(!root.exists(), "unpublished staging is still removed");
    }

    /// Real child completion and thread joins must not turn panic or timeout into archive refusal.
    #[test]
    fn seed_copy_boundary_preserves_panic_timeout_and_backend_failure_after_cleanup() {
        use std::os::unix::process::ExitStatusExt;

        for case in ["archive-refusal", "panic", "timeout", "copy-failure"] {
            let root = temporary_root();
            fs::create_dir(&root).unwrap();
            fs::write(root.join("partial"), b"not published").unwrap();
            let mut child = if case == "timeout" {
                Command::new("/bin/sleep").arg("60").spawn().unwrap()
            } else {
                Command::new(if case == "copy-failure" {
                    "false"
                } else {
                    "true"
                })
                .spawn()
                .unwrap()
            };
            let staging = root.clone();
            let extractor = thread::spawn(move || {
                if case == "panic" {
                    panic!("injected extractor unwind");
                }
                // This is the real extractor's unsupported-record refusal, not the Host sentinel.
                let uid = unsafe { libc::geteuid() };
                let gid = unsafe { libc::getegid() };
                let archive = tar_header("refused", b'x', 0, 0o600, uid, gid, None);
                let result = extract_seed_archive(Cursor::new(archive), &staging);
                assert_eq!(
                    result.as_ref().unwrap_err().to_string(),
                    "extended seed metadata rejected"
                );
                result
            });
            let copied = finish_seed_extraction(
                &mut child,
                extractor,
                if case == "timeout" {
                    Duration::ZERO
                } else {
                    Duration::from_secs(5)
                },
            );
            let status = child.try_wait().unwrap().expect("copy child is reaped");
            if case == "timeout" {
                assert_eq!(
                    status.signal(),
                    Some(libc::SIGKILL),
                    "the deadline killed the live copy child"
                );
            }
            assert_eq!(
                copied,
                Err(match case {
                    "archive-refusal" => SeedCopyFailure::ArchiveRefused,
                    "panic" => SeedCopyFailure::ExtractorPanicked,
                    _ => SeedCopyFailure::CopyFailed,
                })
            );
            assert_eq!(
                settle_seed_copy(copied, Ok(()), || fs::remove_dir_all(&root)),
                Err(match case {
                    "archive-refusal" => IMAGE_SEED_REJECTED,
                    "panic" => "private Docker seed extraction failed",
                    _ => "private Docker seed copy failed",
                })
            );
            assert!(
                !root.exists(),
                "successful cleanup must preserve the failure cause"
            );
        }
    }

    /// The image smoke supplies each Docker archive; ordinary tests use a valid USTAR fixture.
    #[test]
    fn worker_image_volume_seed() {
        let root = temporary_root();
        fs::create_dir(&root).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        let result = if let Some(path) = std::env::var_os("OPENKIT_WORKER_SEED_ARCHIVE") {
            extract_seed_archive(File::open(path).expect("Docker seed archive"), &root)
        } else {
            let mut archive = Vec::new();
            append_tar_entry(
                &mut archive,
                &tar_header(
                    "./",
                    b'5',
                    0,
                    0o755,
                    unsafe { libc::geteuid() },
                    unsafe { libc::getegid() },
                    None,
                ),
                &[],
            );
            archive.extend_from_slice(&[0_u8; TAR_BLOCK_BYTES * 2]);
            extract_seed_archive(Cursor::new(archive), &root)
        };
        fs::remove_dir_all(root).unwrap();
        result.expect("Worker VOLUME must pass the production NanoHost seed extractor");
    }

    #[test]
    fn streaming_seed_rejects_oversized_entry_before_creating_it() {
        let root = temporary_root();
        fs::create_dir(&root).unwrap();
        let uid = unsafe { libc::geteuid() };
        let gid = unsafe { libc::getegid() };
        let header = tar_header("oversized", b'0', MAX_SEED_BYTES + 1, 0o600, uid, gid, None);

        assert!(extract_seed_archive(Cursor::new(header), &root).is_err());
        assert!(!path_exists_nofollow(&root.join("oversized")));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn streaming_seed_rejects_extended_metadata_before_creating_an_entry() {
        let root = temporary_root();
        fs::create_dir(&root).unwrap();
        let uid = unsafe { libc::geteuid() };
        let gid = unsafe { libc::getegid() };
        let header = tar_header("PaxHeaders/file", b'x', 0, 0o600, uid, gid, None);

        assert!(extract_seed_archive(Cursor::new(header), &root).is_err());
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn streaming_seed_never_traverses_a_symlink_parent() {
        let root = temporary_root();
        let outside = temporary_root();
        fs::create_dir(&root).unwrap();
        fs::create_dir(&outside).unwrap();
        let uid = unsafe { libc::geteuid() };
        let gid = unsafe { libc::getegid() };
        let mut archive = Vec::new();
        append_tar_entry(
            &mut archive,
            &tar_header(
                "escape",
                b'2',
                0,
                0o777,
                uid,
                gid,
                Some(outside.to_str().unwrap()),
            ),
            &[],
        );
        append_tar_entry(
            &mut archive,
            &tar_header("escape/file", b'0', 4, 0o600, uid, gid, None),
            b"nope",
        );

        assert!(extract_seed_archive(Cursor::new(archive), &root).is_err());
        assert!(!path_exists_nofollow(&outside.join("file")));
        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }

    #[test]
    fn streaming_seed_never_resolves_a_hardlink_through_a_symlink_parent() {
        let root = temporary_root();
        let outside = temporary_root();
        fs::create_dir(&root).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("file"), b"outside").unwrap();
        let outside_links = fs::metadata(outside.join("file")).unwrap().nlink();
        let uid = unsafe { libc::geteuid() };
        let gid = unsafe { libc::getegid() };
        let mut archive = Vec::new();
        append_tar_entry(
            &mut archive,
            &tar_header(
                "escape",
                b'2',
                0,
                0o777,
                uid,
                gid,
                Some(outside.to_str().unwrap()),
            ),
            &[],
        );
        append_tar_entry(
            &mut archive,
            &tar_header("hard", b'1', 0, 0o600, uid, gid, Some("escape/file")),
            &[],
        );

        assert!(extract_seed_archive(Cursor::new(archive), &root).is_err());
        assert!(!path_exists_nofollow(&root.join("hard")));
        assert_eq!(
            fs::metadata(outside.join("file")).unwrap().nlink(),
            outside_links
        );
        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }

    #[test]
    fn metadata_round_trip_preserves_only_host_identity_facts() {
        let metadata = StorageMetadata {
            extensions: serde_json::Map::new(),
            storage_ref: "storage-one".into(),
            scope_digest: digest('c'),
            layout_digest: digest('d'),
            uid: 1000,
            gid: 1000,
            family: Some("openkit-worker".into()),
            version: Some("1".into()),
            os: "linux".into(),
            architecture: "arm64".into(),
            attachment_generation: 2,
            state: "attached".into(),
            attachment: Some(StoredAttachment {
                extensions: serde_json::Map::new(),
                generation: 2,
                sandbox_id: "sandbox-one".into(),
            }),
            targets: vec![StoredTarget {
                extensions: serde_json::Map::new(),
                target: "/workspace".into(),
                volume_ref: "volume-one".into(),
                initialized: true,
            }],
        };
        assert_eq!(
            decode_metadata(&encode_metadata(&metadata).unwrap()).unwrap(),
            metadata
        );
    }

    #[test]
    fn retained_metadata_annotations_survive_file_rewrite_and_reopen() {
        let root = temporary_root();
        let store = test_store(&root);
        let (association, volume) = stored_association(&store, "storage-one", "sandbox-one", 3);
        fs::write(volume.join("retained.txt"), b"retained work").unwrap();
        let metadata = store.read_metadata(&association).unwrap();
        let mut extended: Value =
            serde_json::from_slice(&encode_metadata(&metadata).unwrap()).unwrap();
        extended["futureAnnotation"] = json!({"note": "root"});
        extended["attachment"]["futureAnnotation"] = json!("attachment");
        extended["targets"][0]["futureAnnotation"] = json!(["target"]);
        let path = association.join("identity.json");
        fs::write(&path, serde_json::to_vec(&extended).unwrap()).unwrap();
        let read = store.read_metadata(&association).unwrap();
        assert_eq!(read.storage_ref, metadata.storage_ref);
        assert_eq!(read.scope_digest, metadata.scope_digest);
        assert_eq!(read.layout_digest, metadata.layout_digest);
        assert_eq!(read.attachment_generation, 3);
        store.write_metadata(&association, &read).unwrap();
        let mut reopened = test_store(&root);
        assert_eq!(reopened.read_metadata(&association).unwrap(), read);
        let layout = ImageStorageLayout {
            release_identity: Value::Null,
            digest: digest('a'),
            family: read.family.clone(),
            version: read.version.clone(),
            uid: read.uid,
            gid: read.gid,
            working_directory: "/tmp/openkit-bootstrap".into(),
            os: read.os.clone(),
            architecture: read.architecture.clone(),
            targets: vec!["/workspace".into()],
            environment_defaults: parse_environment_defaults(None).unwrap(),
        };
        let request = StorageAttachmentRequest {
            storage_ref: read.storage_ref.clone(),
            scope_digest: read.scope_digest.clone(),
            attachment_generation: read.attachment_generation,
            layout_digest: layout.layout_digest(),
            targets: vec![StorageTargetBinding {
                target: read.targets[0].target.clone(),
                volume_ref: read.targets[0].volume_ref.clone(),
            }],
        };
        let mounts = reopened
            .attach(
                "sandbox-one",
                &request,
                &layout,
                StorageAttachAdmission::ExistingOnly,
            )
            .unwrap();
        assert_eq!(mounts.len(), 1);
        assert_eq!(mounts[0].target, "/workspace");
        assert_eq!(mounts[0].source, volume);
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(&path).unwrap()).unwrap(),
            extended
        );
        assert_eq!(
            fs::read(volume.join("retained.txt")).unwrap(),
            b"retained work"
        );
        assert!(
            !reopened
                .inspect("storage-one", 3)
                .to_string()
                .contains("futureAnnotation")
        );
        for (key, value) in [
            ("schemaVersion", json!(2)),
            ("os", json!("future")),
            ("state", json!("future")),
            ("attachmentGeneration", json!(4)),
        ] {
            let mut bad = extended.clone();
            bad[key] = value;
            assert!(decode_metadata(&serde_json::to_vec(&bad).unwrap()).is_err());
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn unknown_ref_inspection_never_creates_an_association() {
        let root = temporary_root();
        let store = test_store(&root);
        assert_eq!(
            store.inspect("absent-ref", 1)["state"],
            Value::String("missing".into())
        );
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        fs::remove_dir(root).unwrap();
    }

    /// Supplies a real seed archive at the Docker receiver without requiring a Docker runtime.
    fn attach_guard_fixture() -> (
        PersistentVolumeStore,
        ImageStorageLayout,
        StorageAttachmentRequest,
    ) {
        let root = temporary_root();
        let mut store = test_store(&root);
        let layout = stored_layout();
        let mut archive = Vec::new();
        append_tar_entry(
            &mut archive,
            &tar_header("./", b'5', 0, 0o700, layout.uid, layout.gid, None),
            &[],
        );
        append_tar_entry(
            &mut archive,
            &tar_header("image.txt", b'0', 10, 0o600, layout.uid, layout.gid, None),
            b"image seed",
        );
        archive.extend_from_slice(&[0; TAR_BLOCK_BYTES * 2]);
        store.attach_fixture.seed_archive = Some(archive);
        let request = StorageAttachmentRequest {
            storage_ref: "storage-guard".into(),
            scope_digest: digest('b'),
            attachment_generation: 1,
            layout_digest: layout.layout_digest(),
            targets: vec![StorageTargetBinding {
                target: "/workspace".into(),
                volume_ref: "storage-guard-volume".into(),
            }],
        };
        (store, layout, request)
    }

    /// Arms a replacement store with a purge marker for the same exact ref.
    fn arm_store_replacement(
        store: &mut PersistentVolumeStore,
        request: &StorageAttachmentRequest,
        point: AttachSwapPoint,
    ) -> PathBuf {
        let replacement = temporary_root();
        let preserved = temporary_root();
        DirBuilder::new().mode(0o700).create(&replacement).unwrap();
        fs::write(
            replacement.join(format!(".purging-{}", component_key(&request.storage_ref))),
            b"replacement purge remains held",
        )
        .unwrap();
        store.attach_fixture.root_swap = Some((point, replacement, preserved.clone()));
        preserved
    }

    #[test]
    fn attach_guard_replaced_store_with_purge_marker_has_no_creation_seed_or_mount() {
        let (mut store, layout, request) = attach_guard_fixture();
        let preserved = arm_store_replacement(&mut store, &request, AttachSwapPoint::AfterLookups);
        let outcome = store.attach(
            "sandbox-first",
            &request,
            &layout,
            StorageAttachAdmission::AuthorizedFirstCreate,
        );
        assert!(store.attach_fixture.swapped.load(Ordering::Relaxed));
        assert!(
            !store.association_path(&request.storage_ref).exists(),
            "unchecked replacement store must not receive an association"
        );
        assert_eq!(
            store
                .attach_fixture
                .association_creates
                .load(Ordering::Relaxed),
            0
        );
        assert_eq!(store.attach_fixture.seeds.load(Ordering::Relaxed), 0);
        assert_eq!(
            outcome,
            Err(StorageAttachError::Refused(
                StorageAttachRefusal::LookupUnavailable
            ))
        );
        assert_eq!(
            fs::read(store.purging_path(&request.storage_ref)).unwrap(),
            b"replacement purge remains held"
        );
        fs::remove_dir_all(&store.root).unwrap();
        fs::remove_dir_all(preserved).unwrap();
    }

    #[test]
    fn attach_guard_initialization_cleanup_stays_with_checked_store() {
        let (mut store, layout, request) = attach_guard_fixture();
        let preserved =
            arm_store_replacement(&mut store, &request, AttachSwapPoint::AssociationCreated);
        let replacement = store.attach_fixture.root_swap.as_ref().unwrap().1.clone();
        let other_association = replacement.join(component_key(&request.storage_ref));
        DirBuilder::new()
            .mode(0o700)
            .create(&other_association)
            .unwrap();
        fs::write(
            other_association.join("do-not-delete.txt"),
            b"replacement association",
        )
        .unwrap();
        store.attach_fixture.initialization_error = true;
        let outcome = store.attach(
            "sandbox-first",
            &request,
            &layout,
            StorageAttachAdmission::AuthorizedFirstCreate,
        );
        assert!(store.attach_fixture.swapped.load(Ordering::Relaxed));
        assert!(
            fs::read(
                store
                    .association_path(&request.storage_ref)
                    .join("do-not-delete.txt")
            )
            .is_ok_and(|bytes| bytes == b"replacement association"),
            "initialization cleanup must preserve the replacement store association"
        );
        assert!(!preserved.join(component_key(&request.storage_ref)).exists());
        assert_eq!(store.attach_fixture.seeds.load(Ordering::Relaxed), 0);
        assert_eq!(
            outcome,
            Err(StorageAttachError::Storage(
                "fixture identity initialization failed"
            ))
        );
        fs::remove_dir_all(&store.root).unwrap();
        fs::remove_dir_all(preserved).unwrap();
    }

    #[test]
    fn attach_guard_seed_cleanup_stays_with_checked_store() {
        let (mut store, layout, request) = attach_guard_fixture();
        let preserved = arm_store_replacement(&mut store, &request, AttachSwapPoint::SeedStaged);
        let replacement = store.attach_fixture.root_swap.as_ref().unwrap().1.clone();
        let stage_relative = PathBuf::from(component_key(&request.storage_ref))
            .join(format!(".seed-{}", component_key("storage-guard-volume")));
        fs::create_dir_all(replacement.join(&stage_relative)).unwrap();
        fs::write(
            replacement.join(&stage_relative).join("do-not-delete.txt"),
            b"replacement staging",
        )
        .unwrap();
        store.attach_fixture.seed_spawn_error = true;
        let outcome = store.attach(
            "sandbox-first",
            &request,
            &layout,
            StorageAttachAdmission::AuthorizedFirstCreate,
        );
        assert!(store.attach_fixture.swapped.load(Ordering::Relaxed));
        assert!(
            fs::read(store.root.join(&stage_relative).join("do-not-delete.txt"))
                .is_ok_and(|bytes| bytes == b"replacement staging"),
            "seed cleanup must preserve the replacement store staging"
        );
        assert!(!preserved.join(&stage_relative).exists());
        assert_eq!(store.attach_fixture.seeds.load(Ordering::Relaxed), 1);
        assert_eq!(
            outcome,
            Err(StorageAttachError::Storage(
                "persistent storage seed container failed"
            ))
        );
        fs::remove_dir_all(&store.root).unwrap();
        fs::remove_dir_all(preserved).unwrap();
    }

    #[test]
    fn attach_guard_replaced_store_never_exports_another_store_mount() {
        let (mut store, layout, request) = attach_guard_fixture();
        let original = store
            .attach(
                "sandbox-first",
                &request,
                &layout,
                StorageAttachAdmission::AuthorizedFirstCreate,
            )
            .unwrap();
        fs::write(
            original[0].source.join("worker.txt"),
            b"original store work",
        )
        .unwrap();
        let preserved =
            arm_store_replacement(&mut store, &request, AttachSwapPoint::BeforeMountReturn);
        let replacement = store.attach_fixture.root_swap.as_ref().unwrap().1.clone();
        let other = test_store(&replacement);
        let (_, other_volume) = stored_association(&other, "storage-guard", "sandbox-first", 1);
        fs::write(other_volume.join("worker.txt"), b"replacement store work").unwrap();
        drop(other);
        let outcome = store.attach(
            "sandbox-first",
            &request,
            &layout,
            StorageAttachAdmission::ExistingOnly,
        );
        assert!(store.attach_fixture.swapped.load(Ordering::Relaxed));
        assert_eq!(
            outcome,
            Err(StorageAttachError::Storage(
                "persistent storage lookup unavailable"
            ))
        );
        assert_eq!(store.attach_fixture.seeds.load(Ordering::Relaxed), 1);
        assert_eq!(
            fs::read(
                store
                    .volume_path(
                        &store.association_path("storage-guard"),
                        "storage-guard-volume"
                    )
                    .join("worker.txt")
            )
            .unwrap(),
            b"replacement store work"
        );
        assert_eq!(
            fs::read(
                preserved
                    .join(component_key("storage-guard"))
                    .join("volumes")
                    .join(component_key("storage-guard-volume"))
                    .join("worker.txt")
            )
            .unwrap(),
            b"original store work"
        );
        fs::remove_dir_all(&store.root).unwrap();
        fs::remove_dir_all(preserved).unwrap();
    }

    #[test]
    fn attach_guard_collection_purge_probe_uses_its_checked_store() {
        let (mut store, _, request) = attach_guard_fixture();
        let (_, volume) = stored_association(&store, "storage-guard", "sandbox-first", 1);
        fs::create_dir_all(volume.join("worktrees/slotA")).unwrap();
        let input = json!({
            "requestId": "ab".repeat(32), "mode": "baseline",
            "storageRef": "storage-guard", "scopeDigest": digest('b'),
            "attachmentGeneration": 1, "sandboxId": "sandbox-first",
            "workSlot": "slotA", "collectionId": "collection",
            "acceptedBase": null, "previousHead": null,
            "checkValues": {"runtimeEnv": [], "loopbackDigests": ["c".repeat(64), "d".repeat(64)]}
        });
        let command = crate::workspace_collect::validate_collect_command(
            &serde_json::to_vec(&input).unwrap(),
        )
        .unwrap();
        assert!(store.resolve_collection(&command).is_ok());
        fs::write(
            store.purging_path(&request.storage_ref),
            b"checked store purging",
        )
        .unwrap();
        let preserved =
            arm_store_replacement(&mut store, &request, AttachSwapPoint::CollectionPurge);
        let replacement = store.attach_fixture.root_swap.as_ref().unwrap().1.clone();
        fs::remove_file(
            replacement.join(format!(".purging-{}", component_key(&request.storage_ref))),
        )
        .unwrap();
        let outcome = store.resolve_collection(&command);
        assert!(store.attach_fixture.swapped.load(Ordering::Relaxed));
        assert!(
            outcome.is_err(),
            "an unmarked replacement store cannot authorize collection from the purging checked store"
        );
        assert!(
            preserved
                .join(format!(".purging-{}", component_key(&request.storage_ref)))
                .exists()
        );
        fs::remove_dir_all(&store.root).unwrap();
        fs::remove_dir_all(preserved).unwrap();
    }

    /// Exercises each public mutator against an independent opener's native directory lock.
    fn assert_mutation_refuses_busy_root(operation: &str) {
        let (mut first, layout, request) = attach_guard_fixture();
        let (association, _) = stored_association(&first, "storage-guard", "sandbox-first", 1);
        let mut mounts = first
            .attach(
                "sandbox-first",
                &request,
                &layout,
                StorageAttachAdmission::ExistingOnly,
            )
            .unwrap();
        mounts[0].target = "/sandbox".into();
        let bindings = [crate::credential_carrier::CredentialBinding {
            declaration_id: "fixture".into(),
            plan_id: "fixture".into(),
            receipt_id: "fixture".into(),
            target_path: "/sandbox/lock-probe/empty".into(),
        }];
        let proof = crate::epoch_coordinator::WriterAbsenceProof::fixture(Some("sandbox-first"));
        let source = if matches!(operation, "purge" | "tomb") {
            first.release_writer(&proof).unwrap();
            if operation == "tomb" {
                let tomb = first.purging_path("storage-guard");
                fs::rename(&association, &tomb).unwrap();
                tomb
            } else {
                association
            }
        } else {
            association
        };
        let expected = fs::read(source.join(METADATA_NAME)).unwrap();
        let mut second = test_store(&first.root);
        first.verified_root.try_lock().unwrap();
        match operation {
            "attach" => assert_eq!(
                second
                    .attach(
                        "sandbox-first",
                        &request,
                        &layout,
                        StorageAttachAdmission::ExistingOnly
                    )
                    .unwrap_err()
                    .message(),
                "persistent storage busy"
            ),
            "credentials" => assert_eq!(
                second
                    .prepare_credential_targets(&mounts, &bindings, layout.uid, layout.gid)
                    .unwrap_err(),
                "persistent storage busy"
            ),
            "release" => assert_eq!(
                second.release_writer(&proof),
                Err("persistent storage busy")
            ),
            "purge" | "tomb" => assert_eq!(second.purge("storage-guard", 1)["state"], "unknown"),
            _ => unreachable!(),
        }
        assert_eq!(fs::read(source.join(METADATA_NAME)).unwrap(), expected);
        assert!(!mounts[0].source.join("lock-probe").exists());
        File::unlock(&first.verified_root).unwrap();
        match operation {
            "attach" => {
                second
                    .attach(
                        "sandbox-first",
                        &request,
                        &layout,
                        StorageAttachAdmission::ExistingOnly,
                    )
                    .unwrap();
            }
            "credentials" => {
                assert_eq!(
                    second
                        .prepare_credential_targets(&mounts, &bindings, layout.uid, layout.gid)
                        .unwrap()
                        .len(),
                    1
                );
            }
            "release" => {
                second.release_writer(&proof).unwrap();
                assert_eq!(second.inspect("storage-guard", 1)["state"], "available");
            }
            "purge" | "tomb" => assert_eq!(second.purge("storage-guard", 1)["state"], "purged"),
            _ => unreachable!(),
        }
        fs::remove_dir_all(&first.root).unwrap();
    }

    /// Attachment refuses contention before it can touch existing metadata.
    #[test]
    fn root_lock_attach_busy() {
        assert_mutation_refuses_busy_root("attach");
    }

    /// Credential directory creation participates in the same writer exclusion.
    #[test]
    fn root_lock_credentials_busy() {
        assert_mutation_refuses_busy_root("credentials");
    }

    /// Writer release cannot publish while another opener owns the root.
    #[test]
    fn root_lock_release_busy() {
        assert_mutation_refuses_busy_root("release");
    }

    /// Association rename and purge share one root lock.
    #[test]
    fn root_lock_purge_busy() {
        assert_mutation_refuses_busy_root("purge");
    }

    /// Recovery cleanup takes the lock even when the tomb already exists.
    #[test]
    fn root_lock_tomb_busy() {
        assert_mutation_refuses_busy_root("tomb");
    }

    /// First-create never initializes or cleans another leaf and never recreates a retained key.
    #[test]
    fn r4_create_keeps_new_handle_and_refuses_retained_missing_key() {
        for initialization_error in [false, true] {
            let (mut store, layout, request) = attach_guard_fixture();
            let (other, volume) = stored_association(&store, "storage-other", "sandbox-other", 1);
            fs::write(volume.join("keep.txt"), b"other original bytes").unwrap();
            let metadata = fs::read(other.join(METADATA_NAME)).unwrap();
            let witness = volume.strip_prefix(&other).unwrap().join("keep.txt");
            let source = store.association_path("storage-guard");
            store.attach_fixture.leaf_swap = Some((
                AttachSwapPoint::AssociationCreated,
                source.clone(),
                other,
                store.root.join(".created-original"),
            ));
            store.attach_fixture.initialization_error = initialization_error;
            let outcome = store.attach(
                "sandbox-first",
                &request,
                &layout,
                StorageAttachAdmission::AuthorizedFirstCreate,
            );
            assert!(
                fs::read(source.join(METADATA_NAME)).is_ok_and(|bytes| bytes == metadata),
                "first-create changed another directory's metadata or deleted it"
            );
            assert_eq!(
                fs::read(source.join(witness)).unwrap(),
                b"other original bytes"
            );
            assert!(outcome.is_err());
            fs::remove_dir_all(&store.root).unwrap();
        }
        let (mut store, layout, request) = attach_guard_fixture();
        let (original, _) = stored_association(&store, "storage-guard", "sandbox-first", 1);
        store
            .attach(
                "sandbox-first",
                &request,
                &layout,
                StorageAttachAdmission::ExistingOnly,
            )
            .unwrap();
        let preserved = store.root.join(".retained-original");
        fs::rename(&original, &preserved).unwrap();
        assert!(
            store
                .attach(
                    "sandbox-first",
                    &request,
                    &layout,
                    StorageAttachAdmission::AuthorizedFirstCreate
                )
                .is_err()
        );
        assert!(
            !original.exists(),
            "a retained key was recreated before refusal"
        );
        assert_eq!(store.purge("storage-guard", 1)["state"], "unknown");
        fs::rename(preserved, original).unwrap();
        store
            .attach(
                "sandbox-first",
                &request,
                &layout,
                StorageAttachAdmission::ExistingOnly,
            )
            .unwrap();
        fs::remove_dir_all(&store.root).unwrap();
    }

    /// Invalid first observations do not pin an object that blocks restoration without restart.
    #[test]
    fn r4_invalid_first_observation_allows_original_restoration() {
        for broken in [false, true] {
            for operation in ["attach", "release", "purge"] {
                let (mut store, layout, request) = attach_guard_fixture();
                let (original, _) = stored_association(&store, "storage-guard", "sandbox-first", 1);
                let proof =
                    crate::epoch_coordinator::WriterAbsenceProof::fixture(Some("sandbox-first"));
                if operation == "purge" {
                    store.release_writer(&proof).unwrap();
                }
                let (other, _) = stored_association(&store, "storage-other", "sandbox-other", 1);
                if broken {
                    fs::write(other.join(METADATA_NAME), b"{}").unwrap();
                }
                let preserved = store.root.join(".original");
                fs::rename(&original, &preserved).unwrap();
                fs::rename(&other, &original).unwrap();
                let mut reopened = test_store(&store.root);
                match operation {
                    "attach" => {
                        let _ = reopened.attach(
                            "sandbox-first",
                            &request,
                            &layout,
                            StorageAttachAdmission::ExistingOnly,
                        );
                    }
                    "release" => {
                        let _ = reopened.release_writer(&proof);
                    }
                    "purge" => {
                        let _ = reopened.purge("storage-guard", 1);
                    }
                    _ => unreachable!(),
                }
                if broken {
                    fs::rename(&original, store.root.join(".invalid-observation")).unwrap();
                } else {
                    fs::rename(&original, &other).unwrap();
                }
                fs::rename(preserved, &original).unwrap();
                match operation {
                    "attach" => assert!(
                        reopened
                            .attach(
                                "sandbox-first",
                                &request,
                                &layout,
                                StorageAttachAdmission::ExistingOnly
                            )
                            .is_ok(),
                        "invalid observation pinned the wrong directory"
                    ),
                    "release" => {
                        assert!(
                            reopened.release_writer(&proof).is_ok(),
                            "invalid observation blocked release after restoration"
                        );
                        assert_eq!(reopened.inspect("storage-guard", 1)["state"], "available");
                    }
                    "purge" => assert_eq!(reopened.purge("storage-guard", 1)["state"], "purged"),
                    _ => unreachable!(),
                }
                fs::remove_dir_all(&store.root).unwrap();
            }
        }
    }

    /// An unexpected tomb is not overwritten, even if it appears after the initial lookup.
    #[test]
    fn r4_purge_rename_preserves_existing_tomb() {
        let (mut store, _, _) = attach_guard_fixture();
        let (original, _) = stored_association(&store, "storage-guard", "sandbox-first", 1);
        store
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some("sandbox-first"),
            ))
            .unwrap();
        let expected = fs::read(original.join(METADATA_NAME)).unwrap();
        let collision = store.root.join(".collision");
        fs::create_dir(&collision).unwrap();
        let held = File::open(&collision).unwrap();
        store.attach_fixture.tomb_collision = Some(collision);
        let result = store.purge("storage-guard", 1);
        assert!(
            fs::read(original.join(METADATA_NAME)).is_ok_and(|bytes| bytes == expected),
            "purge replaced an existing tomb and moved the association"
        );
        let actual = fs::metadata(store.purging_path("storage-guard")).unwrap();
        assert_eq!(
            (actual.dev(), actual.ino()),
            (
                held.metadata().unwrap().dev(),
                held.metadata().unwrap().ino()
            )
        );
        assert_eq!(result["state"], "retained");
        fs::remove_dir_all(&store.root).unwrap();
    }

    /// Extraction and publication cannot adopt a changed staging name.
    #[test]
    fn r4_seed_staging_keeps_checked_directory() {
        let (mut store, layout, request) = attach_guard_fixture();
        let (other, volume) = stored_association(&store, "storage-other", "sandbox-other", 1);
        fs::write(volume.join("keep.txt"), b"other original bytes").unwrap();
        let expected = fs::read(other.join(METADATA_NAME)).unwrap();
        let source = store
            .association_path("storage-guard")
            .join(format!(".seed-{}", component_key("storage-guard-volume")));
        store.attach_fixture.leaf_swap = Some((
            AttachSwapPoint::SeedStaged,
            source.clone(),
            other,
            store.root.join(".staging-original"),
        ));
        let outcome = store.attach(
            "sandbox-first",
            &request,
            &layout,
            StorageAttachAdmission::AuthorizedFirstCreate,
        );
        assert!(
            !source.join("image.txt").exists(),
            "extraction wrote into the replacement staging directory"
        );
        assert!(
            fs::read(source.join(METADATA_NAME)).is_ok_and(|bytes| bytes == expected),
            "staging publication or cleanup moved/deleted the replacement"
        );
        assert!(outcome.is_err());
        fs::remove_dir_all(&store.root).unwrap();
    }

    /// An opened archive file, not its changed name, receives ownership and mode updates.
    #[test]
    fn r4_seed_file_metadata_uses_open_file() {
        /// Changes the file name after extraction opens it but before it applies metadata.
        struct SwapReader {
            input: std::io::Cursor<Vec<u8>>,
            root: PathBuf,
            other: PathBuf,
            swapped: bool,
        }
        impl Read for SwapReader {
            fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
                let count = self.input.read(buffer)?;
                if !self.swapped && self.input.position() == (TAR_BLOCK_BYTES * 2 + 10) as u64 {
                    fs::rename(self.root.join("image.txt"), self.root.join(".held-file"))?;
                    std::os::unix::fs::symlink(&self.other, self.root.join("image.txt"))?;
                    self.swapped = true;
                }
                Ok(count)
            }
        }
        let (store, layout, _) = attach_guard_fixture();
        let staging = store.root.join("staging");
        fs::create_dir(&staging).unwrap();
        let other = store.root.join("other.txt");
        fs::write(&other, b"other original bytes").unwrap();
        fs::set_permissions(&other, fs::Permissions::from_mode(0o644)).unwrap();
        let mut archive = Vec::new();
        append_tar_entry(
            &mut archive,
            &tar_header("./", b'5', 0, 0o700, layout.uid, layout.gid, None),
            &[],
        );
        append_tar_entry(
            &mut archive,
            &tar_header("image.txt", b'0', 10, 0o640, layout.uid, layout.gid, None),
            b"image seed",
        );
        archive.extend_from_slice(&[0; TAR_BLOCK_BYTES * 2]);
        let input = SwapReader {
            input: std::io::Cursor::new(archive),
            root: staging.clone(),
            other: other.clone(),
            swapped: false,
        };
        let _ = extract_seed_archive(input, &staging);
        assert_eq!(
            fs::metadata(&other).unwrap().mode() & 0o7777,
            0o644,
            "seed chmod followed the replacement path"
        );
        assert_eq!(
            fs::metadata(staging.join(".held-file")).unwrap().mode() & 0o7777,
            0o640
        );
        assert_eq!(fs::read(other).unwrap(), b"other original bytes");
        fs::remove_dir_all(&store.root).unwrap();
    }

    /// Remembers a detached association on the original owner before another owner purges it.
    fn detached_association_fixture() -> (
        PersistentVolumeStore,
        ImageStorageLayout,
        StorageAttachmentRequest,
    ) {
        let (mut store, layout, request) = attach_guard_fixture();
        store
            .attach(
                "sandbox-first",
                &request,
                &layout,
                StorageAttachAdmission::AuthorizedFirstCreate,
            )
            .unwrap();
        store
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some("sandbox-first"),
            ))
            .unwrap();
        (store, layout, request)
    }

    /// A live writer at a reused key must be found after the original object was unlinked.
    #[test]
    fn release_observes_recreated_association_after_another_store_purges_it() {
        let (mut store, layout, request) = detached_association_fixture();
        {
            let mut other = test_store(&store.root);
            other.attach_fixture.seed_archive = store.attach_fixture.seed_archive.clone();
            assert_eq!(other.purge(&request.storage_ref, 1)["state"], "purged");
            other
                .attach(
                    "sandbox-next",
                    &request,
                    &layout,
                    StorageAttachAdmission::AuthorizedFirstCreate,
                )
                .unwrap();
        }
        assert_eq!(store.inspect(&request.storage_ref, 1)["state"], "attached");
        store
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some("sandbox-next"),
            ))
            .unwrap();
        assert_eq!(
            store.inspect(&request.storage_ref, 1)["state"],
            "available",
            "release must not report success while the recreated association stays attached"
        );
        fs::remove_dir_all(&store.root).unwrap();
    }

    /// Recreated-key reads fail closed on every retry, without cross-call uncertainty state.
    #[test]
    fn release_refuses_repeated_transient_reads_for_recreated_hot_and_cold_stores() {
        for warm in [true, false] {
            let (store, layout, request) = detached_association_fixture();
            let root = store.root.clone();
            {
                let mut other = test_store(&root);
                other.attach_fixture.seed_archive = store.attach_fixture.seed_archive.clone();
                assert_eq!(other.purge(&request.storage_ref, 1)["state"], "purged");
                other
                    .attach(
                        "sandbox-next",
                        &request,
                        &layout,
                        StorageAttachAdmission::AuthorizedFirstCreate,
                    )
                    .unwrap();
            }
            let volume = store.volume_path(
                &store.association_path(&request.storage_ref),
                &request.targets[0].volume_ref,
            );
            fs::write(volume.join("writer.txt"), b"recreated writer bytes").unwrap();
            let mut subject = if warm { store } else { test_store(&root) };
            let proof = crate::epoch_coordinator::WriterAbsenceProof::fixture(Some("sandbox-next"));
            for _ in 0..2 {
                *subject
                    .attach_fixture
                    .metadata_read_error_after_successes
                    .lock()
                    .unwrap() = Some(0);

                let outcome = subject.release_writer(&proof);

                assert!(
                    outcome.is_err(),
                    "a transient read error establishes release on a {} store",
                    if warm { "warm" } else { "cold" }
                );
                assert_eq!(
                    subject.inspect(&request.storage_ref, 1)["state"],
                    "attached"
                );
            }
            subject.release_writer(&proof).unwrap();
            assert_eq!(
                subject.inspect(&request.storage_ref, 1)["state"],
                "available"
            );
            assert_eq!(
                fs::read(volume.join("writer.txt")).unwrap(),
                b"recreated writer bytes"
            );
            fs::remove_dir_all(&root).unwrap();
        }
    }

    /// A covered current inode must not be skipped behind a different still-linked pin.
    #[test]
    fn release_refuses_covered_replacement_behind_linked_uncovered_pin() {
        let (mut store, layout, request) = attach_guard_fixture();
        store
            .attach(
                "sandbox-old",
                &request,
                &layout,
                StorageAttachAdmission::AuthorizedFirstCreate,
            )
            .unwrap();
        store
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some("sandbox-old"),
            ))
            .unwrap();
        let original = store.association_path(&request.storage_ref);
        let preserved = store.root.join(".preserved-linked-old");
        fs::rename(&original, &preserved).unwrap();
        let (_, volume) = stored_association(&store, &request.storage_ref, "sandbox-next", 1);
        fs::write(volume.join("current.txt"), b"covered replacement bytes").unwrap();

        for proof in [
            crate::epoch_coordinator::WriterAbsenceProof::fixture(Some("sandbox-next")),
            crate::epoch_coordinator::WriterAbsenceProof::fixture(None),
        ] {
            let outcome = store.release_writer(&proof);
            assert!(
                outcome.is_err(),
                "a covered replacement behind a linked pin establishes release"
            );
        }
        assert_eq!(store.inspect(&request.storage_ref, 1)["state"], "attached");
        assert_eq!(
            fs::read(volume.join("current.txt")).unwrap(),
            b"covered replacement bytes"
        );
        fs::remove_dir_all(&store.root).unwrap();
    }

    /// A covered moved pin must not be hidden by a different uncovered current inode.
    #[test]
    fn release_refuses_covered_linked_pin_behind_uncovered_replacement() {
        let (mut store, layout, request) = attach_guard_fixture();
        store
            .attach(
                "sandbox-old",
                &request,
                &layout,
                StorageAttachAdmission::AuthorizedFirstCreate,
            )
            .unwrap();
        let original = store.association_path(&request.storage_ref);
        let preserved = store.root.join(".preserved-covered-pin");
        fs::rename(&original, &preserved).unwrap();
        let (_, volume) = stored_association(&store, &request.storage_ref, "sandbox-next", 1);
        fs::write(volume.join("current.txt"), b"uncovered replacement bytes").unwrap();

        let outcome = store.release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
            Some("sandbox-old"),
        ));

        assert!(
            outcome.is_err(),
            "a covered linked pin behind an uncovered replacement establishes release"
        );
        assert_eq!(store.inspect(&request.storage_ref, 1)["state"], "attached");
        assert_eq!(
            fs::read(volume.join("current.txt")).unwrap(),
            b"uncovered replacement bytes"
        );
        fs::remove_dir_all(&store.root).unwrap();
    }

    /// Cold scans refuse published but undecidable entries and admit proved empty creation remnants.
    #[test]
    fn release_refuses_undecidable_published_entry_and_recovers_after_repair() {
        let root = temporary_root();
        let mut store = test_store(&root);
        let (association, volume) = stored_association(&store, "storage-one", "sandbox-one", 1);
        fs::write(volume.join("retained.txt"), b"cold scan bytes").unwrap();
        let empty = root.join(component_key("storage-empty"));
        DirBuilder::new().mode(0o700).create(&empty).unwrap();
        let proof = crate::epoch_coordinator::WriterAbsenceProof::fixture(Some("sandbox-one"));
        let identity = association.join(METADATA_NAME);
        let original_metadata = fs::read(&identity).unwrap();
        let volumes = association.join("volumes");
        let moved_volumes = association.join(".volumes-away");
        fs::rename(&volumes, &moved_volumes).unwrap();
        assert!(
            store.release_writer(&proof).is_err(),
            "a published identity contradicting its directory structure establishes release"
        );
        fs::rename(&moved_volumes, &volumes).unwrap();
        fs::write(&identity, b"{}").unwrap();
        assert!(
            store.release_writer(&proof).is_err(),
            "an undecodable published identity establishes release"
        );
        fs::write(&identity, original_metadata).unwrap();

        store.release_writer(&proof).unwrap();

        assert_eq!(store.inspect("storage-one", 1)["state"], "available");
        assert_eq!(
            fs::read(volume.join("retained.txt")).unwrap(),
            b"cold scan bytes"
        );
        assert!(empty.is_dir());
        fs::remove_dir_all(&root).unwrap();
    }

    /// A cold store must inspect canonical purge tombs before accepting release coverage.
    #[test]
    fn cold_release_refuses_covered_record_in_canonical_purge_tomb() {
        let root = temporary_root();
        let store = test_store(&root);
        let (association, volume) = stored_association(&store, "storage-tomb", "sandbox-tomb", 1);
        fs::write(volume.join("retained.txt"), b"tomb writer bytes").unwrap();
        let volume_name = volume.file_name().unwrap().to_os_string();
        let tomb = store.purging_path("storage-tomb");
        fs::rename(&association, &tomb).unwrap();
        let tomb_volume = tomb.join("volumes").join(volume_name);
        drop(store);
        let mut cold = test_store(&root);
        let proof = crate::epoch_coordinator::WriterAbsenceProof::fixture(Some("sandbox-tomb"));

        let outcome = cold.release_writer(&proof);

        assert!(
            outcome.is_err(),
            "a cold scan skips a covered record in the canonical purge tomb"
        );
        assert_eq!(cold.inspect("storage-tomb", 1)["state"], "unknown");
        assert_eq!(
            fs::read(tomb_volume.join("retained.txt")).unwrap(),
            b"tomb writer bytes"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    /// A cold store must propagate a real read error from the canonical purge tomb.
    #[test]
    fn cold_release_refuses_read_error_in_canonical_purge_tomb() {
        let root = temporary_root();
        let store = test_store(&root);
        let (association, _) = stored_association(&store, "storage-tomb", "sandbox-tomb", 1);
        fs::rename(&association, store.purging_path("storage-tomb")).unwrap();
        drop(store);
        let mut cold = test_store(&root);
        *cold
            .attach_fixture
            .metadata_read_error_after_successes
            .lock()
            .unwrap() = Some(0);
        let proof = crate::epoch_coordinator::WriterAbsenceProof::fixture(Some("sandbox-tomb"));

        let outcome = cold.release_writer(&proof);

        assert!(
            outcome.is_err(),
            "a cold scan never reads the canonical purge tomb"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    /// A cold store must not treat a published association with a missing identity as empty.
    #[test]
    fn cold_release_refuses_published_association_missing_identity() {
        let root = temporary_root();
        let store = test_store(&root);
        let (association, volume) = stored_association(&store, "storage-one", "sandbox-one", 1);
        fs::write(volume.join("retained.txt"), b"published bytes").unwrap();
        let identity = association.join(METADATA_NAME);
        let moved_identity = association.join(".identity-away");
        fs::rename(&identity, &moved_identity).unwrap();
        drop(store);
        let mut cold = test_store(&root);
        let proof = crate::epoch_coordinator::WriterAbsenceProof::fixture(Some("sandbox-one"));

        let outcome = cold.release_writer(&proof);

        assert!(
            outcome.is_err(),
            "a published association without identity establishes cold release"
        );
        fs::rename(&moved_identity, &identity).unwrap();
        cold.release_writer(&proof).unwrap();
        assert_eq!(cold.inspect("storage-one", 1)["state"], "available");
        assert_eq!(
            fs::read(volume.join("retained.txt")).unwrap(),
            b"published bytes"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    /// A cold store must refuse an owner-owned canonical directory whose mode is contradictory.
    #[test]
    fn cold_release_refuses_wrong_mode_directory_with_covered_record() {
        let root = temporary_root();
        let store = test_store(&root);
        let (association, volume) = stored_association(&store, "storage-one", "sandbox-one", 1);
        fs::write(volume.join("retained.txt"), b"wrong mode bytes").unwrap();
        fs::set_permissions(&association, fs::Permissions::from_mode(0o755)).unwrap();
        drop(store);
        let mut cold = test_store(&root);
        let proof = crate::epoch_coordinator::WriterAbsenceProof::fixture(Some("sandbox-one"));

        let outcome = cold.release_writer(&proof);

        assert!(
            outcome.is_err(),
            "a wrong-mode canonical directory establishes cold release"
        );
        fs::set_permissions(&association, fs::Permissions::from_mode(0o700)).unwrap();
        cold.release_writer(&proof).unwrap();
        assert_eq!(cold.inspect("storage-one", 1)["state"], "available");
        assert_eq!(
            fs::read(volume.join("retained.txt")).unwrap(),
            b"wrong mode bytes"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    /// A cold store must inspect non-UTF-8 entries far enough to find covered evidence.
    #[test]
    fn cold_release_refuses_non_utf8_entry_with_covered_record() {
        let root = temporary_root();
        let store = test_store(&root);
        let (association, volume) = stored_association(&store, "storage-one", "sandbox-one", 1);
        fs::write(volume.join("retained.txt"), b"non-utf8 bytes").unwrap();
        let hidden_name = OsString::from_vec(b"non-utf8-\xff".to_vec());
        let hidden = root.join(&hidden_name);
        fs::rename(&association, &hidden).unwrap();
        drop(store);
        let mut cold = test_store(&root);
        let proof = crate::epoch_coordinator::WriterAbsenceProof::fixture(Some("sandbox-one"));

        let outcome = cold.release_writer(&proof);

        assert!(
            outcome.is_err(),
            "a non-UTF-8 entry with a covered record establishes cold release"
        );
        fs::rename(&hidden, &association).unwrap();
        cold.release_writer(&proof).unwrap();
        assert_eq!(cold.inspect("storage-one", 1)["state"], "available");
        assert_eq!(
            fs::read(volume.join("retained.txt")).unwrap(),
            b"non-utf8 bytes"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    /// Only an actually interrupted detached purge tomb is skipped; evidence and I/O errors refuse.
    #[test]
    fn release_tomb_skip_is_limited_to_normal_interrupted_purge() {
        for case in ["partial", "covered", "read-error"] {
            let (mut store, layout, mut request) = detached_association_fixture();
            let original = store.association_path(&request.storage_ref);
            let tomb = store.purging_path(&request.storage_ref);
            let mut tomb_metadata = store.read_metadata(&original).unwrap();
            {
                let _root = store.lock_attachment_root().unwrap();
                fs::rename(&original, &tomb).unwrap();
                match case {
                    "partial" => fs::remove_file(tomb.join(METADATA_NAME)).unwrap(),
                    "covered" => {
                        tomb_metadata.state = "attached".into();
                        tomb_metadata.attachment = Some(StoredAttachment {
                            extensions: serde_json::Map::new(),
                            generation: 1,
                            sandbox_id: "sandbox-next".into(),
                        });
                        store.write_metadata(&tomb, &tomb_metadata).unwrap();
                        fs::remove_dir_all(tomb.join("volumes")).unwrap();
                    }
                    "read-error" => {
                        *store
                            .attach_fixture
                            .metadata_read_error_after_successes
                            .lock()
                            .unwrap() = Some(1);
                    }
                    _ => unreachable!(),
                }
            }
            request.storage_ref = "storage-next".into();
            store
                .attach(
                    "sandbox-next",
                    &request,
                    &layout,
                    StorageAttachAdmission::AuthorizedFirstCreate,
                )
                .unwrap();
            let outcome = store.release_writer(
                &crate::epoch_coordinator::WriterAbsenceProof::fixture(Some("sandbox-next")),
            );
            if case == "partial" {
                assert_eq!(
                    (
                        outcome,
                        store.inspect(&request.storage_ref, 1)["state"].clone()
                    ),
                    (Ok(()), json!("available")),
                    "a normal interrupted purge tomb blocks an unrelated release"
                );
                assert!(tomb.exists());
            } else {
                assert!(
                    outcome.is_err(),
                    "a tomb with contrary evidence or an I/O error establishes release"
                );
                assert_eq!(store.inspect(&request.storage_ref, 1)["state"], "attached");
            }
            fs::remove_dir_all(&store.root).unwrap();
        }
    }

    /// A retry that already observes detached metadata still syncs that directory entry before Ok.
    #[test]
    fn release_syncs_visible_detached_entries_before_success() {
        let (mut store, layout, request) = attach_guard_fixture();
        store
            .attach(
                "sandbox-first",
                &request,
                &layout,
                StorageAttachAdmission::AuthorizedFirstCreate,
            )
            .unwrap();
        let association = store.association_path(&request.storage_ref);
        let volume = store.volume_path(&association, &request.targets[0].volume_ref);
        fs::write(volume.join("retained.txt"), b"detach durability bytes").unwrap();
        let mut detached = store.read_metadata(&association).unwrap();
        detached.attachment = None;
        detached.state = "available".into();
        store.write_metadata(&association, &detached).unwrap();
        let root = store.root.clone();
        drop(store);
        let mut reopened = test_store(&root);
        reopened
            .attach_fixture
            .release_directory_sync_error
            .store(true, Ordering::Relaxed);
        let proof = crate::epoch_coordinator::WriterAbsenceProof::fixture(Some("sandbox-first"));

        let outcome = reopened.release_writer(&proof);

        assert!(
            outcome.is_err(),
            "release succeeds without syncing the visible detached directory entry"
        );
        assert_eq!(
            reopened.inspect(&request.storage_ref, 1)["state"],
            "available"
        );
        reopened
            .attach_fixture
            .release_directory_sync_error
            .store(false, Ordering::Relaxed);
        reopened.release_writer(&proof).unwrap();
        assert_eq!(
            reopened.inspect(&request.storage_ref, 1)["state"],
            "available"
        );
        assert_eq!(
            fs::read(volume.join("retained.txt")).unwrap(),
            b"detach durability bytes"
        );
        fs::remove_dir_all(&root).unwrap();
    }

    /// Exact duplicates write nothing; renewal leaves retryable progress without byte loss.
    #[test]
    fn release_duplicate_exact_proof_writes_zero_and_renewal_retries_progress() {
        let root = temporary_root();
        let mut store = test_store(&root);
        let mut fixtures = Vec::new();
        for storage_ref in ["storage-first", "storage-second"] {
            let (association, volume) =
                stored_association(&store, storage_ref, "sandbox-shared", 1);
            fs::write(volume.join("bytes.txt"), storage_ref.as_bytes()).unwrap();
            fixtures.push((association, volume, storage_ref));
        }
        let exact = crate::epoch_coordinator::WriterAbsenceProof::fixture(Some("sandbox-shared"));

        let outcome = store.release_writer(&exact);

        assert!(
            outcome.is_err(),
            "an exact proof with two matching attachments establishes release"
        );
        for (_, volume, storage_ref) in &fixtures {
            assert_eq!(store.inspect(storage_ref, 1)["state"], "attached");
            assert_eq!(
                fs::read(volume.join("bytes.txt")).unwrap(),
                storage_ref.as_bytes()
            );
        }
        *store
            .attach_fixture
            .metadata_write_error_after_successes
            .lock()
            .unwrap() = Some(1);
        let renewal = crate::epoch_coordinator::WriterAbsenceProof::fixture(None);
        let outcome = store.release_writer(&renewal);
        assert!(
            outcome.is_err(),
            "an injected renewal write failure is hidden as release success"
        );
        let states = fixtures
            .iter()
            .map(|(_, _, storage_ref)| store.inspect(storage_ref, 1)["state"].clone())
            .collect::<Vec<_>>();
        assert_eq!(
            states
                .iter()
                .filter(|state| **state == json!("available"))
                .count(),
            1,
            "the injected renewal failure did not leave exactly one durable progress record: {states:?}"
        );
        store.release_writer(&renewal).unwrap();
        for (_, volume, storage_ref) in &fixtures {
            assert_eq!(store.inspect(storage_ref, 1)["state"], "available");
            assert_eq!(
                fs::read(volume.join("bytes.txt")).unwrap(),
                storage_ref.as_bytes()
            );
        }
        fs::remove_dir_all(&root).unwrap();
    }

    /// A fresh scan uses bounded short-lived descriptors even when entries exceed the fd budget.
    #[test]
    fn release_scan_stays_within_file_descriptor_budget() {
        const CHILD_ENV: &str = "OPENKIT_VOLUME_FD_BUDGET_CHILD";
        if std::env::var_os(CHILD_ENV).is_none() {
            use std::os::unix::process::CommandExt;
            let mut command = Command::new(std::env::current_exe().unwrap());
            command
                .arg("release_scan_stays_within_file_descriptor_budget")
                .arg("--test-threads=1")
                .env(CHILD_ENV, "1");
            unsafe {
                command.pre_exec(|| {
                    let limit = libc::rlimit {
                        rlim_cur: 48,
                        rlim_max: 48,
                    };
                    if libc::setrlimit(libc::RLIMIT_NOFILE, &limit) != 0 {
                        return Err(io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
            let output = command.output().unwrap();
            assert!(
                output.status.success(),
                "fd-budget child failed\nstdout:\n{}\nstderr:\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }
        let root = temporary_root();
        let mut store = test_store(&root);
        let mut records = Vec::new();
        for index in 0..72 {
            let storage_ref = format!("storage-fd-{index}");
            let writer = format!("sandbox-fd-{index}");
            let (_, volume) = stored_association(&store, &storage_ref, &writer, 1);
            fs::write(volume.join("bytes.txt"), writer.as_bytes()).unwrap();
            records.push((storage_ref, writer, volume));
        }
        let exact = store.release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
            Some("sandbox-fd-7"),
        ));
        assert!(
            exact.is_ok(),
            "exact release exceeds the scan fd budget: {exact:?}"
        );
        assert_eq!(store.inspect("storage-fd-7", 1)["state"], "available");
        let renewal =
            store.release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(None));
        assert!(
            renewal.is_ok(),
            "renewal release exceeds the scan fd budget: {renewal:?}"
        );
        for (storage_ref, writer, volume) in records {
            assert_eq!(store.inspect(&storage_ref, 1)["state"], "available");
            assert_eq!(
                fs::read(volume.join("bytes.txt")).unwrap(),
                writer.as_bytes()
            );
        }
        fs::remove_dir_all(&root).unwrap();
    }

    /// The original owner does not need a release scan before using a key purged by another owner.
    #[test]
    fn attach_and_purge_forget_unlinked_association_on_the_touched_key() {
        for attach in [false, true] {
            let (mut store, layout, request) = detached_association_fixture();
            assert_eq!(
                test_store(&store.root).purge(&request.storage_ref, 1)["state"],
                "purged"
            );
            if attach {
                let result = store.attach(
                    "sandbox-next",
                    &request,
                    &layout,
                    StorageAttachAdmission::AuthorizedFirstCreate,
                );
                assert!(
                    result.is_ok(),
                    "dead handle blocks authorized first-create: {result:?}"
                );
                assert_eq!(store.inspect(&request.storage_ref, 1)["state"], "attached");
            } else {
                assert_eq!(
                    store.purge(&request.storage_ref, 1)["state"],
                    "purged",
                    "dead handle blocks idempotent purge"
                );
            }
            fs::remove_dir_all(&store.root).unwrap();
        }
    }

    /// An exact interrupted purge tomb is detached and does not obstruct another writer's release.
    #[test]
    fn release_passes_unrelated_partial_purge_tomb() {
        let (mut store, layout, mut request) = detached_association_fixture();
        let original = store.association_path(&request.storage_ref);
        let tomb = store.purging_path(&request.storage_ref);
        {
            let mut other = test_store(&store.root);
            {
                let _root = other.lock_attachment_root().unwrap();
                // Model interruption after purge renamed the detached directory and removed metadata.
                fs::rename(original, &tomb).unwrap();
                fs::remove_file(tomb.join(METADATA_NAME)).unwrap();
            }
            assert_eq!(other.purge(&request.storage_ref, 1)["state"], "unknown");
        }
        request.storage_ref = "storage-next".into();
        store
            .attach(
                "sandbox-next",
                &request,
                &layout,
                StorageAttachAdmission::AuthorizedFirstCreate,
            )
            .unwrap();
        store
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some("sandbox-next"),
            ))
            .unwrap();
        assert_eq!(store.inspect(&request.storage_ref, 1)["state"], "available");
        assert!(tomb.exists());
        fs::remove_dir_all(&store.root).unwrap();
    }

    /// A different opener's completed purge cannot block an exact release on this owner.
    #[test]
    fn release_after_another_store_purges_unrelated_association() {
        let (mut store, layout, mut request) = attach_guard_fixture();
        store
            .attach(
                "sandbox-first",
                &request,
                &layout,
                StorageAttachAdmission::AuthorizedFirstCreate,
            )
            .unwrap();
        store
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some("sandbox-first"),
            ))
            .unwrap();
        {
            let mut other = test_store(&store.root);
            assert_eq!(other.purge(&request.storage_ref, 1)["state"], "purged");
        }
        request.storage_ref = "storage-next".into();
        store
            .attach(
                "sandbox-next",
                &request,
                &layout,
                StorageAttachAdmission::AuthorizedFirstCreate,
            )
            .unwrap();
        assert_eq!(store.inspect(&request.storage_ref, 1)["state"], "attached");
        let outcome = store.release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
            Some("sandbox-next"),
        ));
        assert_eq!(
            (
                outcome,
                store.inspect(&request.storage_ref, 1)["state"].clone()
            ),
            (Ok(()), json!("available"))
        );
        fs::remove_dir_all(&store.root).unwrap();
    }

    /// Absence of the covered name does not release a writer in a still-linked directory.
    #[test]
    fn release_refuses_missing_covered_association() {
        let (mut store, layout, request) = attach_guard_fixture();
        store
            .attach(
                "sandbox-first",
                &request,
                &layout,
                StorageAttachAdmission::AuthorizedFirstCreate,
            )
            .unwrap();
        let proof = crate::epoch_coordinator::WriterAbsenceProof::fixture(Some("sandbox-first"));
        let source = store.association_path(&request.storage_ref);
        let expected = fs::read(source.join(METADATA_NAME)).unwrap();
        let preserved = store.root.join(".preserved-covered");
        fs::rename(&source, &preserved).unwrap();
        let outcome = store.release_writer(&proof);
        assert_eq!(fs::read(preserved.join(METADATA_NAME)).unwrap(), expected);
        assert!(
            outcome.is_err(),
            "a missing covered name does not establish writer release"
        );
        fs::rename(preserved, &source).unwrap();
        assert_eq!(store.inspect(&request.storage_ref, 1)["state"], "attached");
        let metadata = source.join(METADATA_NAME);
        let saved_metadata = source.join(".preserved-metadata");
        fs::rename(&metadata, &saved_metadata).unwrap();
        assert!(
            store.release_writer(&proof).is_err(),
            "a linked association with unreadable metadata must fail closed"
        );
        fs::rename(saved_metadata, metadata).unwrap();
        store.release_writer(&proof).unwrap();
        assert_eq!(store.inspect(&request.storage_ref, 1)["state"], "available");
        fs::remove_dir_all(&store.root).unwrap();
    }

    /// A replaced unrelated association cannot block one exact Sandbox's valid release.
    #[test]
    fn r4_release_ignores_unrelated_replaced_entry() {
        let (mut store, layout, request) = attach_guard_fixture();
        let (original, _) = stored_association(&store, "storage-guard", "sandbox-first", 1);
        store
            .attach(
                "sandbox-first",
                &request,
                &layout,
                StorageAttachAdmission::ExistingOnly,
            )
            .unwrap();
        let (other, _) = stored_association(&store, "storage-other", "sandbox-other", 1);
        store
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some("sandbox-none"),
            ))
            .unwrap();
        fs::rename(&other, store.root.join(".other-original")).unwrap();
        stored_association(&store, "storage-other", "sandbox-other", 1);
        assert!(
            store
                .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                    Some("sandbox-first")
                ))
                .is_ok()
        );
        assert!(store.read_metadata(&original).unwrap().attachment.is_none());
        fs::remove_dir_all(&store.root).unwrap();
    }

    /// Attaches A through the owner, then stages a distinct private leaf B under the same root.
    fn leaf_identity_fixture(
        point: AttachSwapPoint,
        before_open: bool,
    ) -> (PersistentVolumeStore, PathBuf, Vec<u8>, PathBuf) {
        let (mut store, layout, request) = attach_guard_fixture();
        let (original, _) = stored_association(&store, "storage-guard", "sandbox-first", 1);
        store
            .attach(
                "sandbox-first",
                &request,
                &layout,
                StorageAttachAdmission::ExistingOnly,
            )
            .unwrap();
        if point != AttachSwapPoint::ReleaseBeforeWrite {
            store
                .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                    Some("sandbox-first"),
                ))
                .unwrap();
        }
        let (replacement, volume) = stored_association(&store, "storage-other", "sandbox-other", 1);
        fs::write(volume.join("keep.txt"), b"other association original bytes").unwrap();
        let witness = volume.strip_prefix(&replacement).unwrap().join("keep.txt");
        if before_open {
            // Identical retained fields cannot replace the live directory identity recorded by attach.
            fs::copy(
                original.join(METADATA_NAME),
                replacement.join(METADATA_NAME),
            )
            .unwrap();
        }
        let expected = fs::read(replacement.join(METADATA_NAME)).unwrap();
        let source = if point == AttachSwapPoint::PurgeBeforeRemove {
            let tomb = store.purging_path("storage-guard");
            fs::rename(&original, &tomb).unwrap();
            tomb
        } else {
            original
        };
        let preserved = store.root.join(".leaf-original");
        store.attach_fixture.leaf_swap = Some((point, source.clone(), replacement, preserved));
        if before_open {
            store.swap_attachment_leaf(point).unwrap();
        }
        (store, source, expected, witness)
    }

    /// Restores the exact original object and isolates the unchanged other object for readback.
    fn restore_leaf_identity_fixture(store: &PersistentVolumeStore, source: &Path) -> PathBuf {
        let (_, _, _, preserved) = store.attach_fixture.leaf_swap.as_ref().unwrap();
        let other = store.root.join(".leaf-other");
        fs::rename(source, &other).unwrap();
        fs::rename(preserved, source).unwrap();
        other
    }

    /// An old writer's proof must not release a same-name replacement leaf, even with copied fields.
    #[test]
    fn leaf_identity_release_preserves_replacement_writer_and_bytes() {
        for before_open in [false, true] {
            let (mut store, source, expected, witness) =
                leaf_identity_fixture(AttachSwapPoint::ReleaseBeforeWrite, before_open);
            let outcome = store.release_writer(
                &crate::epoch_coordinator::WriterAbsenceProof::fixture(Some("sandbox-first")),
            );
            assert!(store.attach_fixture.swapped.load(Ordering::Relaxed));
            assert!(
                fs::read(source.join(METADATA_NAME)).is_ok_and(|bytes| bytes == expected),
                "release changed the replacement's writer or metadata bytes"
            );
            assert_eq!(
                fs::read(source.join(&witness)).unwrap(),
                b"other association original bytes"
            );
            assert!(
                outcome.is_err(),
                "replacement identity must retain the old release hold"
            );
            let other = restore_leaf_identity_fixture(&store, &source);
            store
                .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                    Some("sandbox-first"),
                ))
                .unwrap();
            assert_eq!(store.inspect("storage-guard", 1)["state"], "available");
            assert!(fs::read(other.join(METADATA_NAME)).is_ok_and(|bytes| bytes == expected));
            assert_eq!(
                fs::read(other.join(witness)).unwrap(),
                b"other association original bytes"
            );
            fs::remove_dir_all(&store.root).unwrap();
        }
    }

    /// Checked association A must not authorize renaming replacement B into the purge tomb.
    #[test]
    fn leaf_identity_purge_rename_preserves_replacement_writer_and_bytes() {
        for before_open in [false, true] {
            let (mut store, source, expected, witness) =
                leaf_identity_fixture(AttachSwapPoint::PurgeBeforeRename, before_open);
            let outcome = store.purge("storage-guard", 1);
            assert!(store.attach_fixture.swapped.load(Ordering::Relaxed));
            assert!(
                fs::read(source.join(METADATA_NAME)).is_ok_and(|bytes| bytes == expected),
                "purge renamed or modified the replacement association"
            );
            assert_eq!(
                fs::read(source.join(&witness)).unwrap(),
                b"other association original bytes"
            );
            assert!(matches!(
                outcome["state"].as_str(),
                Some("retained" | "unknown")
            ));
            let other = restore_leaf_identity_fixture(&store, &source);
            assert_eq!(store.purge("storage-guard", 1)["state"], "purged");
            assert!(fs::read(other.join(METADATA_NAME)).is_ok_and(|bytes| bytes == expected));
            assert_eq!(
                fs::read(other.join(witness)).unwrap(),
                b"other association original bytes"
            );
            fs::remove_dir_all(&store.root).unwrap();
        }
    }

    /// An interrupted tomb's pathname cannot authorize cleanup of its replacement object.
    #[test]
    fn leaf_identity_purge_cleanup_preserves_replacement_writer_and_bytes() {
        for before_open in [false, true] {
            let (mut store, source, expected, witness) =
                leaf_identity_fixture(AttachSwapPoint::PurgeBeforeRemove, before_open);
            let outcome = store.purge("storage-guard", 1);
            assert!(store.attach_fixture.swapped.load(Ordering::Relaxed));
            assert!(
                fs::read(source.join(METADATA_NAME)).is_ok_and(|bytes| bytes == expected),
                "purge removed or modified the replacement tomb"
            );
            assert_eq!(
                fs::read(source.join(&witness)).unwrap(),
                b"other association original bytes"
            );
            assert_eq!(outcome["state"], "unknown");
            let other = restore_leaf_identity_fixture(&store, &source);
            assert_eq!(store.purge("storage-guard", 1)["state"], "purged");
            assert!(fs::read(other.join(METADATA_NAME)).is_ok_and(|bytes| bytes == expected));
            assert_eq!(
                fs::read(other.join(witness)).unwrap(),
                b"other association original bytes"
            );
            fs::remove_dir_all(&store.root).unwrap();
        }
    }

    /// Exercises the same owner calls used by prepare_storage then prepare_credentials.
    #[test]
    fn post_attach_credential_targets_refuse_store_and_target_substitution() {
        for replace_store in [false, true] {
            let (mut store, mut layout, mut request) = attach_guard_fixture();
            let (association, _) = stored_association(&store, "storage-guard", "sandbox-first", 1);
            // Runtime-file targets use the admitted native home, not a worktree destination.
            layout.targets = vec!["/sandbox".into()];
            request.targets[0].target = "/sandbox".into();
            request.layout_digest = layout.layout_digest();
            let mut metadata = store.read_metadata(&association).unwrap();
            metadata.layout_digest = request.layout_digest.clone();
            metadata.targets[0].target = "/sandbox".into();
            store.write_metadata(&association, &metadata).unwrap();
            let mounts = store
                .attach(
                    "sandbox-first",
                    &request,
                    &layout,
                    StorageAttachAdmission::ExistingOnly,
                )
                .unwrap();
            let binding = |path: &str| crate::credential_carrier::CredentialBinding {
                declaration_id: "fixture-file".into(),
                plan_id: "fixture-plan".into(),
                receipt_id: "fixture-receipt".into(),
                target_path: path.into(),
            };
            let normal = store
                .prepare_credential_targets(
                    &mounts,
                    &[binding("/sandbox/normal/fixture-mount")],
                    layout.uid,
                    layout.gid,
                )
                .unwrap();
            let normal_metadata = normal[0].metadata().unwrap();
            assert!(normal_metadata.is_file());
            assert_eq!(normal_metadata.len(), 0);
            let created =
                fs::symlink_metadata(mounts[0].source.join("normal/fixture-mount")).unwrap();
            assert_eq!(
                (created.dev(), created.ino()),
                (normal_metadata.dev(), normal_metadata.ino())
            );
            drop(normal);
            let (preserved, substitute) = if replace_store {
                let preserved =
                    arm_store_replacement(&mut store, &request, AttachSwapPoint::AfterLookups);
                let replacement = store.attach_fixture.root_swap.as_ref().unwrap().1.clone();
                let other = test_store(&replacement);
                stored_association(&other, "storage-guard", "sandbox-first", 1);
                drop(other);
                store
                    .swap_attachment_root(AttachSwapPoint::AfterLookups)
                    .unwrap();
                (
                    preserved,
                    store.volume_path(
                        &store.association_path("storage-guard"),
                        "storage-guard-volume",
                    ),
                )
            } else {
                let preserved = temporary_root();
                fs::rename(&mounts[0].source, &preserved).unwrap();
                DirBuilder::new()
                    .mode(0o700)
                    .create(&mounts[0].source)
                    .unwrap();
                (preserved, mounts[0].source.clone())
            };
            fs::write(substitute.join("keep.txt"), b"substitute unchanged").unwrap();
            let outcome = store.prepare_credential_targets(
                &mounts,
                &[binding("/sandbox/substitute/fixture-mount")],
                layout.uid,
                layout.gid,
            );
            let mut contents = fs::read_dir(&substitute)
                .unwrap()
                .map(|e| e.unwrap().file_name())
                .collect::<Vec<_>>();
            contents.sort();
            assert_eq!(
                contents,
                vec![OsString::from("keep.txt")],
                "substitute Volume must receive zero directories or files"
            );
            assert_eq!(
                fs::read(substitute.join("keep.txt")).unwrap(),
                b"substitute unchanged"
            );
            assert!(outcome.is_err());
            fs::remove_dir_all(&store.root).unwrap();
            fs::remove_dir_all(preserved).unwrap();
        }
    }

    /// A reopened path with a different root identity is never accepted as this store.
    #[test]
    fn release_refuses_replaced_root_identity_without_pins() {
        let root = temporary_root();
        DirBuilder::new().mode(0o700).create(&root).unwrap();
        let mut store = test_store(&root);
        let replacement = temporary_root();
        DirBuilder::new().mode(0o700).create(&replacement).unwrap();
        let preserved = temporary_root();
        fs::rename(&root, &preserved).unwrap();
        fs::rename(&replacement, &root).unwrap();

        let outcome =
            store.release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(None));

        assert!(
            outcome.is_err(),
            "release accepts a replaced store root identity"
        );
        fs::remove_dir_all(&root).unwrap();
        fs::remove_dir_all(preserved).unwrap();
    }

    /// Covers replacement before opening and between metadata admission and publication.
    #[test]
    fn post_attach_writer_release_never_changes_a_substitute_store() {
        for before_open in [false, true] {
            let (mut store, layout, request) = attach_guard_fixture();
            stored_association(&store, "storage-guard", "sandbox-first", 1);
            store
                .attach(
                    "sandbox-first",
                    &request,
                    &layout,
                    StorageAttachAdmission::ExistingOnly,
                )
                .unwrap();
            let preserved =
                arm_store_replacement(&mut store, &request, AttachSwapPoint::ReleaseBeforeWrite);
            let replacement = store.attach_fixture.root_swap.as_ref().unwrap().1.clone();
            let other = test_store(&replacement);
            let (other_association, _) =
                stored_association(&other, "storage-guard", "sandbox-first", 1);
            let expected = fs::read(other_association.join(METADATA_NAME)).unwrap();
            drop(other);
            if before_open {
                store
                    .swap_attachment_root(AttachSwapPoint::ReleaseBeforeWrite)
                    .unwrap();
            }
            let outcome = store.release_writer(
                &crate::epoch_coordinator::WriterAbsenceProof::fixture(Some("sandbox-first")),
            );
            assert!(store.attach_fixture.swapped.load(Ordering::Relaxed));
            assert!(
                fs::read(store.association_path("storage-guard").join(METADATA_NAME))
                    .is_ok_and(|bytes| bytes == expected),
                "release must not mutate substitute metadata"
            );
            assert_eq!(outcome.is_err(), before_open);
            let original: Value = serde_json::from_slice(
                &fs::read(
                    preserved
                        .join(component_key("storage-guard"))
                        .join(METADATA_NAME),
                )
                .unwrap(),
            )
            .unwrap();
            assert_eq!(
                original["state"],
                if before_open { "attached" } else { "available" }
            );
            assert_eq!(original["attachment"].is_null(), !before_open);
            fs::remove_dir_all(&store.root).unwrap();
            fs::remove_dir_all(preserved).unwrap();
        }
    }

    /// Covers unopened stores, association rename, and interrupted tomb cleanup separately.
    #[test]
    fn post_attach_purge_never_renames_or_removes_a_substitute_store() {
        for point in [
            AttachSwapPoint::PurgeBeforeRemove,
            AttachSwapPoint::PurgeBeforeRename,
            AttachSwapPoint::AfterLookups,
        ] {
            let (mut store, layout, request) = attach_guard_fixture();
            stored_association(&store, "storage-guard", "sandbox-first", 1);
            store
                .attach(
                    "sandbox-first",
                    &request,
                    &layout,
                    StorageAttachAdmission::ExistingOnly,
                )
                .unwrap();
            store
                .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                    Some("sandbox-first"),
                ))
                .unwrap();
            let original_volume = store.volume_path(
                &store.association_path("storage-guard"),
                "storage-guard-volume",
            );
            fs::write(original_volume.join("keep.txt"), b"original purge bytes").unwrap();
            let preserved = arm_store_replacement(&mut store, &request, point);
            let replacement = store.attach_fixture.root_swap.as_ref().unwrap().1.clone();
            let mut other = test_store(&replacement);
            let (other_association, other_volume) =
                stored_association(&other, "storage-guard", "sandbox-first", 1);
            other
                .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                    Some("sandbox-first"),
                ))
                .unwrap();
            fs::write(other_volume.join("keep.txt"), b"substitute purge bytes").unwrap();
            fs::remove_file(other.purging_path("storage-guard")).unwrap();
            let tomb = point == AttachSwapPoint::PurgeBeforeRemove;
            if tomb {
                fs::rename(
                    store.association_path("storage-guard"),
                    store.purging_path("storage-guard"),
                )
                .unwrap();
                fs::rename(&other_association, other.purging_path("storage-guard")).unwrap();
            }
            let relative = if tomb {
                format!(".purging-{}", component_key("storage-guard"))
            } else {
                component_key("storage-guard")
            };
            let witness = PathBuf::from(relative)
                .join("volumes")
                .join(component_key("storage-guard-volume"))
                .join("keep.txt");
            drop(other);
            if point == AttachSwapPoint::AfterLookups {
                store.swap_attachment_root(point).unwrap();
            }
            let outcome = store.purge("storage-guard", 1);
            assert!(store.attach_fixture.swapped.load(Ordering::Relaxed));
            assert!(
                fs::read(store.root.join(&witness))
                    .is_ok_and(|bytes| bytes == b"substitute purge bytes"),
                "purge must preserve every substitute association/tomb byte"
            );
            assert_eq!(
                outcome["state"],
                if point == AttachSwapPoint::AfterLookups {
                    "unknown"
                } else {
                    "purged"
                }
            );
            assert_eq!(
                preserved.join(witness).try_exists().unwrap(),
                point == AttachSwapPoint::AfterLookups
            );
            fs::remove_dir_all(&store.root).unwrap();
            fs::remove_dir_all(preserved).unwrap();
        }
    }

    #[test]
    fn attach_guard_missing_selected_association_has_zero_creation_and_seed() {
        let (mut store, layout, mut request) = attach_guard_fixture();
        request.attachment_generation = 2;
        let outcome = store.attach(
            "sandbox-selected",
            &request,
            &layout,
            StorageAttachAdmission::ExistingOnly,
        );
        assert_eq!(
            store
                .attach_fixture
                .association_creates
                .load(Ordering::Relaxed),
            0
        );
        assert_eq!(store.attach_fixture.seeds.load(Ordering::Relaxed), 0);
        assert!(!store.association_path(&request.storage_ref).exists());
        assert_eq!(
            outcome,
            Err(StorageAttachError::Refused(
                StorageAttachRefusal::OriginalAssociationMissing
            ))
        );
        let wrong_first = store.attach(
            "sandbox-selected",
            &request,
            &layout,
            StorageAttachAdmission::AuthorizedFirstCreate,
        );
        assert_eq!(
            wrong_first,
            Err(StorageAttachError::Refused(
                StorageAttachRefusal::OriginalAssociationMissing
            ))
        );
        assert_eq!(
            store
                .attach_fixture
                .association_creates
                .load(Ordering::Relaxed),
            0
        );
        assert_eq!(store.attach_fixture.seeds.load(Ordering::Relaxed), 0);
        fs::remove_dir_all(&store.root).unwrap();
    }

    #[test]
    fn attach_guard_first_create_seeds_once_but_uncertain_missing_retry_holds() {
        let (mut store, layout, request) = attach_guard_fixture();
        let mounts = store
            .attach(
                "sandbox-first",
                &request,
                &layout,
                StorageAttachAdmission::AuthorizedFirstCreate,
            )
            .unwrap();
        assert_eq!(
            fs::read(mounts[0].source.join("image.txt")).unwrap(),
            b"image seed"
        );
        assert_eq!(
            store
                .attach_fixture
                .association_creates
                .load(Ordering::Relaxed),
            1
        );
        assert_eq!(store.attach_fixture.seeds.load(Ordering::Relaxed), 1);
        let association = store.association_path(&request.storage_ref);
        let preserved = store.root.join("preserved-original");
        fs::rename(&association, &preserved).unwrap();
        // Same ref, generation and request facts cannot prove that no first delivery occurred.
        let retry = store.attach(
            "sandbox-first",
            &request,
            &layout,
            StorageAttachAdmission::ExistingOnly,
        );
        assert_eq!(
            store
                .attach_fixture
                .association_creates
                .load(Ordering::Relaxed),
            1
        );
        assert_eq!(store.attach_fixture.seeds.load(Ordering::Relaxed), 1);
        assert!(!association.exists());
        assert_eq!(
            retry,
            Err(StorageAttachError::Refused(
                StorageAttachRefusal::OriginalAssociationMissing
            ))
        );
        fs::remove_dir_all(&store.root).unwrap();
    }

    #[test]
    fn attach_guard_lookup_errors_refuse_before_creation_even_for_fresh_authority() {
        for site in [AttachLookup::PurgeMarker, AttachLookup::Association] {
            for errno in [libc::EACCES, libc::EIO] {
                let (mut store, layout, request) = attach_guard_fixture();
                store.attach_fixture.lookup_error = Some((site, errno));
                let outcome = store.attach(
                    "sandbox-first",
                    &request,
                    &layout,
                    StorageAttachAdmission::AuthorizedFirstCreate,
                );
                assert_eq!(
                    store
                        .attach_fixture
                        .association_creates
                        .load(Ordering::Relaxed),
                    0
                );
                assert_eq!(store.attach_fixture.seeds.load(Ordering::Relaxed), 0);
                assert_eq!(
                    outcome,
                    Err(StorageAttachError::Refused(
                        StorageAttachRefusal::LookupUnavailable
                    ))
                );
                assert!(!store.association_path(&request.storage_ref).exists());
                store.attach_fixture.lookup_error = None;
                let mounts = store
                    .attach(
                        "sandbox-first",
                        &request,
                        &layout,
                        StorageAttachAdmission::AuthorizedFirstCreate,
                    )
                    .unwrap();
                assert_eq!(mounts.len(), 1);
                assert_eq!(
                    store
                        .attach_fixture
                        .association_creates
                        .load(Ordering::Relaxed),
                    1
                );
                assert_eq!(store.attach_fixture.seeds.load(Ordering::Relaxed), 1);
                fs::remove_dir_all(&store.root).unwrap();
            }
        }
    }

    #[test]
    fn attach_guard_unreadable_parent_never_attempts_exclusive_creation() {
        let (mut store, layout, request) = attach_guard_fixture();
        fs::set_permissions(&store.root, fs::Permissions::from_mode(0o0)).unwrap();
        let outcome = store.attach(
            "sandbox-first",
            &request,
            &layout,
            StorageAttachAdmission::AuthorizedFirstCreate,
        );
        // Restore only fixture access before checking effects or removing its files.
        fs::set_permissions(&store.root, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(
            store
                .attach_fixture
                .association_creates
                .load(Ordering::Relaxed),
            0
        );
        assert_eq!(store.attach_fixture.seeds.load(Ordering::Relaxed), 0);
        assert_eq!(
            outcome,
            Err(StorageAttachError::Refused(
                StorageAttachRefusal::LookupUnavailable
            ))
        );
        assert!(!store.association_path(&request.storage_ref).exists());
        fs::remove_dir_all(&store.root).unwrap();
    }

    #[test]
    fn attach_guard_purge_marker_including_dangling_symlink_prevents_creation() {
        for dangling_symlink in [false, true] {
            let (mut store, layout, request) = attach_guard_fixture();
            let marker = store.purging_path(&request.storage_ref);
            if dangling_symlink {
                symlink(store.root.join("absent-purge-target"), &marker).unwrap();
            } else {
                fs::write(&marker, b"purge unresolved").unwrap();
            }
            let outcome = store.attach(
                "sandbox-first",
                &request,
                &layout,
                StorageAttachAdmission::AuthorizedFirstCreate,
            );
            assert_eq!(
                store
                    .attach_fixture
                    .association_creates
                    .load(Ordering::Relaxed),
                0
            );
            assert_eq!(store.attach_fixture.seeds.load(Ordering::Relaxed), 0);
            assert_eq!(
                outcome,
                Err(StorageAttachError::Refused(
                    StorageAttachRefusal::PurgePending
                ))
            );
            assert!(!store.association_path(&request.storage_ref).exists());
            fs::remove_dir_all(&store.root).unwrap();
        }
    }

    #[test]
    fn attach_guard_generation_two_reuses_worker_bytes_and_never_substitutes_a_missing_store() {
        let (mut store, layout, mut request) = attach_guard_fixture();
        let mounts = store
            .attach(
                "sandbox-first",
                &request,
                &layout,
                StorageAttachAdmission::AuthorizedFirstCreate,
            )
            .unwrap();
        fs::write(
            mounts[0].source.join("worker.txt"),
            b"worker edits absent from image",
        )
        .unwrap();
        store
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some("sandbox-first"),
            ))
            .unwrap();
        request.attachment_generation = 2;
        let reused = store
            .attach(
                "sandbox-next",
                &request,
                &layout,
                StorageAttachAdmission::ExistingOnly,
            )
            .unwrap();
        assert_eq!(reused[0].source, mounts[0].source);
        assert_eq!(
            fs::read(reused[0].source.join("worker.txt")).unwrap(),
            b"worker edits absent from image"
        );
        assert_eq!(store.attach_fixture.seeds.load(Ordering::Relaxed), 1);
        let association = store.association_path(&request.storage_ref);
        let preserved = store.root.join("preserved-original");
        fs::rename(&association, &preserved).unwrap();
        let retry = store.attach(
            "sandbox-next",
            &request,
            &layout,
            StorageAttachAdmission::ExistingOnly,
        );
        assert_eq!(
            store
                .attach_fixture
                .association_creates
                .load(Ordering::Relaxed),
            1
        );
        assert_eq!(store.attach_fixture.seeds.load(Ordering::Relaxed), 1);
        assert_eq!(
            retry,
            Err(StorageAttachError::Refused(
                StorageAttachRefusal::OriginalAssociationMissing
            ))
        );
        assert!(!association.exists());
        assert_eq!(
            fs::read(
                preserved
                    .join("volumes")
                    .join(component_key("storage-guard-volume"))
                    .join("worker.txt")
            )
            .unwrap(),
            b"worker edits absent from image"
        );
        fs::remove_dir_all(&store.root).unwrap();
    }

    #[test]
    fn attach_guard_unreadable_or_invalid_existing_identity_is_not_reinitialized() {
        for unreadable in [false, true] {
            let (mut store, layout, request) = attach_guard_fixture();
            store
                .attach(
                    "sandbox-first",
                    &request,
                    &layout,
                    StorageAttachAdmission::AuthorizedFirstCreate,
                )
                .unwrap();
            let identity = store
                .association_path(&request.storage_ref)
                .join(METADATA_NAME);
            if unreadable {
                fs::set_permissions(&identity, fs::Permissions::from_mode(0o0)).unwrap();
            } else {
                fs::write(&identity, b"not an identity").unwrap();
            }
            let outcome = store.attach(
                "sandbox-first",
                &request,
                &layout,
                StorageAttachAdmission::ExistingOnly,
            );
            assert_eq!(
                store
                    .attach_fixture
                    .association_creates
                    .load(Ordering::Relaxed),
                1
            );
            assert_eq!(store.attach_fixture.seeds.load(Ordering::Relaxed), 1);
            assert_eq!(
                outcome,
                Err(StorageAttachError::Refused(
                    StorageAttachRefusal::ExistingIdentityUnavailable
                ))
            );
            fs::remove_dir_all(&store.root).unwrap();
        }
    }

    /// Local reopen proves retained attachment identity, not transport or Worker admission.
    #[test]
    fn same_holder_reopen_preserves_writer_generation_layout_and_slot_bytes() {
        let root = temporary_root();
        let store = test_store(&root);
        let (_, volume) = stored_association(&store, "storage-one", "sandbox-one", 3);
        let slot = volume.join("worktrees/thread-one");
        fs::create_dir_all(&slot).unwrap();
        fs::write(slot.join("retained.txt"), b"original slot work").unwrap();
        let before = store.inspect("storage-one", 3);
        drop(store);

        let layout = stored_layout();
        let request = StorageAttachmentRequest {
            storage_ref: "storage-one".into(),
            scope_digest: digest('b'),
            attachment_generation: 3,
            layout_digest: layout.layout_digest(),
            targets: vec![StorageTargetBinding {
                target: "/workspace".into(),
                volume_ref: "storage-one-volume".into(),
            }],
        };
        // No Docker is available: reseeding an initialized target would fail this admission.
        for _ in 0..2 {
            let mut reopened = test_store(&root);
            let mounts = reopened
                .attach(
                    "sandbox-one",
                    &request,
                    &layout,
                    StorageAttachAdmission::ExistingOnly,
                )
                .unwrap();
            assert_eq!(mounts.len(), 1);
            assert_eq!(mounts[0].source, volume);
            assert_eq!(mounts[0].target, "/workspace");
            let after = reopened.inspect("storage-one", 3);
            assert_eq!(after["attachment"], before["attachment"]);
            assert_eq!(after["state"], "attached");
            assert_eq!(after["layoutDigest"], before["layoutDigest"]);
            assert_eq!(after["scopeDigest"], before["scopeDigest"]);
            assert_eq!(after["targets"], before["targets"]);
            assert_eq!(
                fs::read(slot.join("retained.txt")).unwrap(),
                b"original slot work"
            );
        }
        fs::remove_dir_all(root).unwrap();
    }

    fn assert_reconnect_refuses_layout_change(change_target: bool) {
        let root = temporary_root();
        let store = test_store(&root);
        let (association, volume) = stored_association(&store, "storage-one", "sandbox-one", 3);
        let mut metadata = store.read_metadata(&association).unwrap();
        let former_target = StorageTargetBinding {
            target: "/former-workspace".into(),
            volume_ref: "former-volume".into(),
        };
        let former_volume = store.volume_path(&association, &former_target.volume_ref);
        DirBuilder::new()
            .mode(0o700)
            .create(&former_volume)
            .unwrap();
        metadata.targets.insert(
            0,
            StoredTarget {
                extensions: serde_json::Map::new(),
                target: former_target.target.clone(),
                volume_ref: former_target.volume_ref.clone(),
                initialized: true,
            },
        );
        store.write_metadata(&association, &metadata).unwrap();
        let path = association.join(METADATA_NAME);
        let original_metadata = fs::read(&path).unwrap();
        fs::write(volume.join("retained.txt"), b"current work").unwrap();
        fs::write(former_volume.join("retained.txt"), b"former work").unwrap();
        drop(store);

        let mut reopened = test_store(&root);
        let layout = stored_layout();
        let request = StorageAttachmentRequest {
            storage_ref: metadata.storage_ref,
            scope_digest: metadata.scope_digest,
            attachment_generation: 3,
            layout_digest: layout.layout_digest(),
            targets: vec![StorageTargetBinding {
                target: "/workspace".into(),
                volume_ref: "storage-one-volume".into(),
            }],
        };
        let mounts = reopened
            .attach(
                "sandbox-one",
                &request,
                &layout,
                StorageAttachAdmission::ExistingOnly,
            )
            .unwrap();
        assert_eq!(mounts[0].source, volume);

        let mut changed_layout = layout;
        let mut changed_request = request;
        let expected_volume = if change_target {
            changed_layout.targets = vec![former_target.target.clone()];
            changed_request.targets = vec![former_target];
            &former_volume
        } else {
            changed_layout.working_directory = "/workspace".into();
            &volume
        };
        changed_request.layout_digest = changed_layout.layout_digest();
        assert_eq!(
            reopened
                .attach(
                    "sandbox-one",
                    &changed_request,
                    &changed_layout,
                    StorageAttachAdmission::ExistingOnly
                )
                .map_err(StorageAttachError::message),
            Err("persistent storage identity conflict")
        );
        assert_eq!(fs::read(&path).unwrap(), original_metadata);

        reopened
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some("sandbox-one"),
            ))
            .unwrap();
        changed_request.attachment_generation = 4;
        let successor = reopened.attach(
            "sandbox-next",
            &changed_request,
            &changed_layout,
            StorageAttachAdmission::ExistingOnly,
        );
        assert_eq!(&successor.unwrap()[0].source, expected_volume);
        assert_eq!(
            fs::read(volume.join("retained.txt")).unwrap(),
            b"current work"
        );
        assert_eq!(
            fs::read(former_volume.join("retained.txt")).unwrap(),
            b"former work"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn live_reconnect_refuses_changed_working_directory() {
        assert_reconnect_refuses_layout_change(false);
    }

    #[test]
    fn live_reconnect_refuses_a_different_retained_target() {
        assert_reconnect_refuses_layout_change(true);
    }

    #[test]
    fn epoch_fence_releases_attachment_without_removing_retained_bytes() {
        let root = temporary_root();
        let mut store = test_store(&root);
        let (_, volume) = stored_association(&store, "storage-one", "sandbox-one", 3);
        fs::create_dir(store.association_path("unrelated-corrupt")).unwrap();
        fs::write(volume.join("retained.txt"), b"retained work").unwrap();

        store
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(None))
            .unwrap();

        assert_eq!(store.inspect("storage-one", 3)["state"], "available");
        assert_eq!(
            fs::read(volume.join("retained.txt")).unwrap(),
            b"retained work"
        );
        fs::remove_dir_all(root).unwrap();
    }

    /// Retiring disposable roots cannot leave an old attachment blocking the fenced successor.
    #[test]
    fn fenced_open_after_epoch_root_retirement_allows_retained_successor() {
        let root = temporary_root();
        let state = root.join("state");
        let runtime = root.join("runtime");
        fs::create_dir_all(state.join("epoch")).unwrap();
        fs::create_dir(&runtime).unwrap();
        fs::write(state.join("epoch/state"), b"prior epoch state").unwrap();
        fs::write(runtime.join("member-state"), b"prior runtime state").unwrap();
        let retained_root = root.join("retained");
        let store = test_store(&retained_root);
        let (association, volume) = stored_association(&store, "storage-one", "sandbox-old", 3);
        fs::write(volume.join("retained.txt"), b"retained worker bytes").unwrap();
        let mut expected = store.read_metadata(&association).unwrap();
        assert_eq!(expected.state, "attached");
        assert!(expected.attachment.is_some());
        drop(store);

        // No epoch members are started by this fixture; the complete old writer group is absent.
        fs::rename(&state, root.join("prior-state")).unwrap();
        fs::rename(&runtime, root.join("prior-runtime")).unwrap();
        fs::create_dir(&state).unwrap();
        fs::create_dir(&runtime).unwrap();
        assert_eq!(fs::read_dir(&state).unwrap().count(), 0);
        assert_eq!(fs::read_dir(&runtime).unwrap().count(), 0);
        assert_eq!(
            fs::read(root.join("prior-state/epoch/state")).unwrap(),
            b"prior epoch state"
        );
        assert_eq!(
            fs::read(root.join("prior-runtime/member-state")).unwrap(),
            b"prior runtime state"
        );
        let mut reopened =
            PersistentVolumeStore::open_at(retained_root, runtime.join("docker.sock"), unsafe {
                libc::geteuid()
            })
            .expect(
                "fenced startup must reopen the retained store independently of disposable roots",
            );
        assert_eq!(reopened.inspect("storage-one", 3)["state"], "attached");
        reopened
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(None))
            .unwrap();
        assert_eq!(
            fs::read(volume.join("retained.txt")).unwrap(),
            b"retained worker bytes"
        );
        expected.attachment = None;
        expected.state = "available".into();
        assert_eq!(
            reopened.read_metadata(&association).unwrap(),
            expected,
            "fenced startup must release only the old attachment and preserve retained lineage"
        );

        let layout = ImageStorageLayout {
            release_identity: Value::Null,
            digest: digest('a'),
            family: expected.family.clone(),
            version: expected.version.clone(),
            uid: expected.uid,
            gid: expected.gid,
            working_directory: "/tmp/openkit-bootstrap".into(),
            os: expected.os.clone(),
            architecture: expected.architecture.clone(),
            targets: vec!["/workspace".into()],
            environment_defaults: parse_environment_defaults(None).unwrap(),
        };
        let request = StorageAttachmentRequest {
            storage_ref: expected.storage_ref.clone(),
            scope_digest: expected.scope_digest.clone(),
            attachment_generation: 4,
            layout_digest: layout.layout_digest(),
            targets: vec![StorageTargetBinding {
                target: expected.targets[0].target.clone(),
                volume_ref: expected.targets[0].volume_ref.clone(),
            }],
        };
        let mounts = reopened
            .attach(
                "sandbox-next",
                &request,
                &layout,
                StorageAttachAdmission::ExistingOnly,
            )
            .expect("the freshly admitted successor must reuse the retained initialized volume");
        assert_eq!(mounts.len(), 1);
        assert_eq!(mounts[0].target, "/workspace");
        assert_eq!(mounts[0].source, volume);
        expected.attachment_generation = 4;
        expected.state = "attached".into();
        expected.attachment = Some(StoredAttachment {
            extensions: serde_json::Map::new(),
            generation: 4,
            sandbox_id: "sandbox-next".into(),
        });
        assert_eq!(reopened.read_metadata(&association).unwrap(), expected);
        assert_eq!(
            fs::read(volume.join("retained.txt")).unwrap(),
            b"retained worker bytes"
        );
        fs::remove_dir_all(root).unwrap();
    }

    /// A late exact predecessor proof cannot detach a different retained holder.
    #[test]
    fn predecessor_attach_and_late_release_preserve_successor_writer_and_bytes() {
        let root = temporary_root();
        let mut store = test_store(&root);
        let (_, volume) = stored_association(&store, "storage-one", "sandbox-old", 3);
        fs::write(volume.join("retained.txt"), b"original writer work").unwrap();
        let layout = stored_layout();
        let predecessor = StorageAttachmentRequest {
            storage_ref: "storage-one".into(),
            scope_digest: digest('b'),
            attachment_generation: 3,
            layout_digest: layout.layout_digest(),
            targets: vec![StorageTargetBinding {
                target: "/workspace".into(),
                volume_ref: "storage-one-volume".into(),
            }],
        };
        // Fixture proof exercises only the Host transition, not production absence qualification.
        let old_proof = crate::epoch_coordinator::WriterAbsenceProof::fixture(Some("sandbox-old"));
        store.release_writer(&old_proof).unwrap();
        let successor = StorageAttachmentRequest {
            attachment_generation: 4,
            ..predecessor.clone()
        };
        let mounts = store
            .attach(
                "sandbox-next",
                &successor,
                &layout,
                StorageAttachAdmission::ExistingOnly,
            )
            .unwrap();
        assert_eq!(mounts[0].source, volume);
        fs::write(volume.join("successor.txt"), b"successor writer work").unwrap();
        let admitted = store.inspect("storage-one", 4);
        assert_eq!(admitted["state"], "attached");
        assert_eq!(
            admitted["attachment"],
            json!({"generation": 4, "sandboxId": "sandbox-next"})
        );
        drop(store);

        let mut reopened = test_store(&root);
        let stale_attach = reopened
            .attach(
                "sandbox-old",
                &predecessor,
                &layout,
                StorageAttachAdmission::ExistingOnly,
            )
            .map_err(StorageAttachError::message);
        assert_eq!(stale_attach, Err("persistent storage identity conflict"));
        reopened.release_writer(&old_proof).unwrap();
        drop(reopened);
        let observed = test_store(&root).inspect("storage-one", 4);
        assert_eq!(observed["attachment"], admitted["attachment"]);
        assert_eq!(observed["state"], "attached");
        assert_eq!(observed["layoutDigest"], admitted["layoutDigest"]);
        assert_eq!(observed["targets"], admitted["targets"]);
        assert_eq!(
            fs::read(volume.join("retained.txt")).unwrap(),
            b"original writer work"
        );
        assert_eq!(
            fs::read(volume.join("successor.txt")).unwrap(),
            b"successor writer work"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn exact_detach_skips_unrelated_unreadable_associations() {
        let root = temporary_root();
        let mut store = test_store(&root);
        stored_association(&store, "storage-one", "sandbox-one", 3);
        fs::create_dir(store.association_path("unrelated-corrupt")).unwrap();

        store
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some("sandbox-one"),
            ))
            .unwrap();

        assert_eq!(store.inspect("storage-one", 3)["state"], "available");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failed_new_association_creation_removes_only_its_partial_directory() {
        let root = temporary_root();
        fs::create_dir(&root).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        let uid = unsafe { libc::geteuid() };
        let foreign_uid = if uid == u32::MAX { uid - 1 } else { uid + 1 };
        let store = PersistentVolumeStore {
            root: root.clone(),
            docker_socket: PathBuf::from("/missing"),
            owner_uid: foreign_uid,
            verified_root: Arc::new(File::open(&root).unwrap()),
            verified_associations: BTreeMap::new(),
            attach_fixture: AttachFixture::default(),
            fixture_before_write: None,
        };
        let layout = ImageStorageLayout {
            release_identity: Value::Null,
            digest: digest('a'),
            family: Some("openkit-worker".into()),
            version: Some("1".into()),
            uid,
            gid: unsafe { libc::getegid() },
            working_directory: "/tmp/openkit-bootstrap".into(),
            os: "linux".into(),
            architecture: "arm64".into(),
            targets: vec!["/workspace".into()],
            environment_defaults: parse_environment_defaults(None).unwrap(),
        };
        let request = StorageAttachmentRequest {
            storage_ref: "storage-one".into(),
            scope_digest: digest('b'),
            attachment_generation: 1,
            layout_digest: layout.layout_digest(),
            targets: Vec::new(),
        };
        let association = store.association_path(&request.storage_ref);
        // Preserve the original child-identity failure; do not fail earlier on the test's foreign uid.
        let root_file = File::open(&root).unwrap();

        assert!(
            store
                .create_association(&root_file, &request, &layout)
                .is_err()
        );
        assert!(!path_exists_nofollow(&association));
        assert!(path_exists_nofollow(&root));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn purge_requires_exact_generation_and_writer_fence_and_removes_only_one_subject() {
        let root = temporary_root();
        let mut store = test_store(&root);
        let (subject, subject_volume) =
            stored_association(&store, "storage-subject", "sandbox-subject", 4);
        let (other, other_volume) = stored_association(&store, "storage-other", "sandbox-other", 9);
        fs::write(subject_volume.join("subject.txt"), b"subject").unwrap();
        fs::write(other_volume.join("other.txt"), b"other").unwrap();

        assert_eq!(store.purge("storage-subject", 4)["state"], "retained");
        store
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some("sandbox-subject"),
            ))
            .unwrap();
        assert_eq!(store.purge("storage-subject", 3)["state"], "retained");
        assert_eq!(store.purge("storage-subject", 4)["state"], "purged");

        assert!(!path_exists_nofollow(&subject));
        assert_eq!(fs::read(other_volume.join("other.txt")).unwrap(), b"other");
        assert!(path_exists_nofollow(&other));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn purge_resumes_only_an_intact_exact_detached_tomb() {
        let root = temporary_root();
        let mut store = test_store(&root);
        let (association, _) = stored_association(&store, "storage-subject", "sandbox-subject", 4);
        store
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some("sandbox-subject"),
            ))
            .unwrap();
        let tomb = store.purging_path("storage-subject");
        fs::rename(&association, &tomb).unwrap();

        assert_eq!(store.purge("storage-subject", 3)["state"], "unknown");
        assert!(path_exists_nofollow(&tomb));
        assert_eq!(store.purge("storage-subject", 4)["state"], "purged");
        assert!(!path_exists_nofollow(&tomb));

        let (association, _) = stored_association(&store, "storage-partial", "sandbox-partial", 5);
        store
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some("sandbox-partial"),
            ))
            .unwrap();
        let partial_tomb = store.purging_path("storage-partial");
        fs::rename(&association, &partial_tomb).unwrap();
        fs::remove_file(partial_tomb.join(METADATA_NAME)).unwrap();
        assert_eq!(store.purge("storage-partial", 5)["state"], "unknown");
        assert!(path_exists_nofollow(&partial_tomb));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failed_identity_read_is_unknown_and_does_not_rewrite_metadata() {
        let root = temporary_root();
        let store = test_store(&root);
        let (association, _) = stored_association(&store, "storage-one", "sandbox-one", 2);
        let identity = association.join(METADATA_NAME);
        fs::write(&identity, b"not-json").unwrap();
        let before = fs::read(&identity).unwrap();

        assert_eq!(store.inspect("storage-one", 2)["state"], "unknown");
        assert_eq!(fs::read(&identity).unwrap(), before);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn purge_rejects_symlinked_association_without_following_target() {
        let root = temporary_root();
        let mut store = test_store(&root);
        let outside = temporary_root();
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("keep.txt"), b"keep").unwrap();
        symlink(&outside, store.association_path("storage-one")).unwrap();

        assert_eq!(store.purge("storage-one", 1)["state"], "retained");
        assert_eq!(fs::read(outside.join("keep.txt")).unwrap(), b"keep");
        fs::remove_file(store.association_path("storage-one")).unwrap();
        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }
    #[test]
    fn h1_r3_collection_attachment_resolver_uses_exact_authority() {
        let root = temporary_root();
        let store = test_store(&root);
        let (association_a, volume_a) = stored_association(&store, "storage-a", "sandbox-a", 1);
        let (_, volume_b) = stored_association(&store, "storage-b", "sandbox-b", 1);
        fs::create_dir_all(volume_a.join("worktrees/slotA")).unwrap();
        fs::create_dir_all(volume_b.join("worktrees/slotA")).unwrap();
        fs::write(volume_a.join("worktrees/slotA/a"), b"A").unwrap();
        fs::write(volume_b.join("worktrees/slotA/a"), b"B").unwrap();
        let input = json!({
            "requestId": "ab".repeat(32), "mode": "baseline",
            "storageRef": "storage-a", "scopeDigest": digest('b'),
            "attachmentGeneration": 1, "sandboxId": "sandbox-a",
            "workSlot": "slotA", "collectionId": "collection",
            "acceptedBase": null, "previousHead": null,
            "checkValues": {"runtimeEnv": [], "loopbackDigests": ["c".repeat(64), "d".repeat(64)]}
        });
        let command = crate::workspace_collect::validate_collect_command(
            &serde_json::to_vec(&input).unwrap(),
        )
        .unwrap();
        let resolved = store.resolve_collection(&command).unwrap();
        let fd_path = CString::new("a").unwrap();
        let raw = unsafe {
            libc::openat(
                resolved.worktree.as_raw_fd(),
                fd_path.as_ptr(),
                libc::O_RDONLY,
            )
        };
        assert!(raw >= 0);
        let mut bytes = Vec::new();
        unsafe { File::from_raw_fd(raw) }
            .read_to_end(&mut bytes)
            .unwrap();
        assert_eq!(bytes, b"A");
        let original = store.read_metadata(&association_a).unwrap();
        for field in ["scope", "generation", "sandbox", "ref"] {
            let mut wrong = command.clone();
            match field {
                "scope" => wrong.scope_digest = digest('c'),
                "generation" => wrong.attachment_generation = 2,
                "sandbox" => wrong.sandbox_id = "sandbox-b".into(),
                _ => wrong.storage_ref = "missing".into(),
            }
            assert!(store.resolve_collection(&wrong).is_err(), "{field}");
        }
        for state in ["available", "unknown", "initializing"] {
            let mut wrong = original.clone();
            wrong.state = state.into();
            store.write_metadata(&association_a, &wrong).unwrap();
            assert!(store.resolve_collection(&command).is_err(), "{state}");
        }
        for defect in [
            "detached",
            "uninitialized",
            "missing_workspace",
            "duplicate",
        ] {
            let mut wrong = original.clone();
            match defect {
                "detached" => wrong.attachment = None,
                "uninitialized" => wrong.targets[0].initialized = false,
                "missing_workspace" => wrong.targets[0].target = "/other".into(),
                _ => wrong.targets.push(wrong.targets[0].clone()),
            }
            store.write_metadata(&association_a, &wrong).unwrap();
            assert!(store.resolve_collection(&command).is_err(), "{defect}");
        }
        store.write_metadata(&association_a, &original).unwrap();
        fs::remove_dir_all(volume_a.join("worktrees")).unwrap();
        assert!(
            store.resolve_collection(&command).is_err(),
            "B's spelling cannot supply A's missing slot"
        );
        fs::create_dir_all(volume_a.join("worktrees/slotA")).unwrap();
        fs::remove_file(association_a.join("identity.json")).unwrap();
        assert!(store.resolve_collection(&command).is_err());
        store.write_metadata(&association_a, &original).unwrap();
        let tomb = store.purging_path("storage-a");
        fs::create_dir(&tomb).unwrap();
        assert!(store.resolve_collection(&command).is_err());
        fs::remove_dir(&tomb).unwrap();
        let before = crate::workspace_collect::store_directory(
            &root,
            "storage-a",
            &resolved.volume_ref,
            "slotA",
        );
        let mut new = original.clone();
        new.attachment_generation = 2;
        new.attachment.as_mut().unwrap().generation = 2;
        store.write_metadata(&association_a, &new).unwrap();
        let mut next = command.clone();
        next.attachment_generation = 2;
        let reattached = store.resolve_collection(&next).unwrap();
        assert_eq!(
            before,
            crate::workspace_collect::store_directory(
                &root,
                "storage-a",
                &reattached.volume_ref,
                "slotA"
            )
        );
        assert_ne!(
            before,
            crate::workspace_collect::store_directory(
                &root,
                "storage-b",
                "storage-b-volume",
                "slotA"
            )
        );
        fs::remove_dir_all(&root).unwrap();
    }
}
