//! Epoch-external retained Worker volume storage.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::ffi::{CString, OsStr, OsString};
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread::sleep;
use std::time::Duration;
#[cfg(test)]
use std::time::Instant;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::attempt_runtime::{AttemptHandle, AttemptWorkResult};
use crate::exec_ctx::{ExecAbortReason, ExecCtx};
#[cfg(test)]
use crate::exec_ctx::ExecDeadline;
use crate::guarded_mutation::{DispositionKind, GuardedMutation, IssueResult, ValidateDecision};
use crate::host_control::{AttemptGrant, AttemptLoans, AttemptResidue, AttemptReturns};
use crate::host_kernel::ExecutorOutcome;
use crate::object_contract::{FailureResidue, HostStorageOperation, parse_storage_spec};

/// Fixed execution-host root retained independently of Runtime Epoch roots.
pub const PERSISTENT_VOLUME_ROOT: &str = "/var/lib/openkit/nanohost-work";

/// Definite seed refusal after the stopped container and staging are removed.
pub(crate) const IMAGE_SEED_REJECTED: &str = "persistent storage image seed failed";

/// Failed Docker copy after the stopped container and staging are removed.
pub(crate) const IMAGE_SEED_COPY_FAILED: &str = "private Docker seed copy failed";

/// Unwound extractor after the stopped container and staging are removed.
pub(crate) const IMAGE_SEED_EXTRACTION_FAILED: &str = "private Docker seed extraction failed";

const METADATA_NAME: &str = "identity.json";
const MAX_TARGETS: usize = 32;
const MAX_SEED_ENTRIES: u64 = 1_000_000;
const MAX_SEED_BYTES: u64 = 16 * 1024 * 1024 * 1024;
const SEED_FREE_BYTE_RESERVE: u64 = 64 * 1024 * 1024;
const SEED_FREE_INODE_RESERVE: u64 = 1_024;
const TAR_BLOCK_BYTES: usize = 512;
const MAX_TAR_ZERO_TAIL_BYTES: u64 = 1024 * 1024;
const MAX_SAFE_JSON_INTEGER: u64 = 9_007_199_254_740_991;
#[cfg(test)]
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

/// Host-local retained-volume owner bound to one private Docker epoch socket.
#[derive(Clone)]
pub struct PersistentVolumeStore {
    root: PathBuf,
    docker_socket: PathBuf,
    owner_uid: u32,
}

impl PersistentVolumeStore {
    /// Opens retained metadata without settling any existing writer.
    pub fn open_fixed(docker_socket: PathBuf) -> Result<Self, &'static str> {
        Self::open_at(PathBuf::from(PERSISTENT_VOLUME_ROOT), docker_socket, 0)
    }

    /// Test-only constructor bound to the current process UID.
    #[cfg(test)]
    pub(crate) fn open_for_test(root: PathBuf, docker_socket: PathBuf) -> Self {
        Self::open_at(root, docker_socket, unsafe { libc::geteuid() })
            .expect("open test persistent volume store")
    }

    fn open_at(
        root: PathBuf,
        docker_socket: PathBuf,
        owner_uid: u32,
    ) -> Result<Self, &'static str> {
        if !root.exists() {
            DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&root)
                .map_err(|_| "persistent volume root unavailable")?;
            fs::set_permissions(&root, fs::Permissions::from_mode(0o700))
                .map_err(|_| "persistent volume root unavailable")?;
        }
        verify_private_directory(&root, owner_uid)
            .map_err(|_| "persistent volume root identity invalid")?;
        Ok(Self {
            root,
            docker_socket,
            owner_uid,
        })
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
        let path = CString::new(self.root.as_os_str().as_bytes()).map_err(|_| invalid)?;
        let raw = unsafe {
            libc::open(
                path.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if raw < 0 {
            return Err(invalid);
        }
        let root = unsafe { OwnedFd::from_raw_fd(raw) };
        private(&root)?;
        if path_exists_nofollow(&self.purging_path(&command.storage_ref)) {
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

    /// Reads one exact locally installed image without acquisition or build, bounded by `ExecCtx` (D5).
    pub(crate) fn inspect_image_with_ctx(
        &self,
        digest: &str,
        ctx: &ExecCtx,
    ) -> Result<ImageStorageLayout, &'static str> {
        validate_digest(digest)?;
        let output = self.docker_output_with_ctx(
            &["image", "inspect", "--format", "{{json .}}", digest],
            ctx,
        )?;
        parse_image_inspect(digest, &output)
    }

    /// Reads one exact locally installed image without acquisition or build, bounded by `ExecutionContext` (C7, A10).
    // L4-DELETE: replace callers with `inspect_image_with_ctx`.
    pub(crate) fn inspect_image_before(
        &self,
        digest: &str,
        ctx: &crate::epoch_coordinator::ExecutionContext,
    ) -> Result<ImageStorageLayout, &'static str> {
        validate_digest(digest)?;
        let output = self.docker_output_before(
            &["image", "inspect", "--format", "{{json .}}", digest],
            ctx,
        )?;
        parse_image_inspect(digest, &output)
    }

    /// Initializes only new targets, records attachment, and returns fixed mounts, bounded by `ExecCtx` (D5).
    #[allow(dead_code)]
    pub(crate) fn attach_with_ctx(
        &mut self,
        sandbox_id: &str,
        request: &StorageAttachmentRequest,
        layout: &ImageStorageLayout,
        ctx: &ExecCtx,
        mut on_first_mutation: impl FnMut() -> Result<(), &'static str>,
    ) -> Result<Vec<StorageMount>, &'static str> {
        ctx.check().map_err(|_| "persistent storage attach aborted")?;
        validate_attachment_request(sandbox_id, request, layout)?;
        verify_private_directory(&self.root, self.owner_uid)
            .map_err(|_| "persistent volume root identity invalid")?;
        let association = self.association_path(&request.storage_ref);
        if path_present_nofollow(&self.purging_path(&request.storage_ref))
            .map_err(|_| "persistent storage purge lookup unavailable")?
        {
            return Err("persistent storage purge outcome unknown");
        }
        let previous = path_present_nofollow(&association)
            .map_err(|_| "persistent storage association lookup unavailable")?
            .then(|| self.read_metadata(&association))
            .transpose()?;
        let (available_bytes, _) = filesystem_capacity(&self.root)
            .map_err(|_| "persistent storage capacity unavailable")?;
        if available_bytes == 0 {
            return Err("persistent storage capacity unavailable");
        }
        if let Some(metadata) = &previous {
            if metadata.storage_ref != request.storage_ref
                || metadata.scope_digest != request.scope_digest
                || metadata.uid != layout.uid
                || metadata.gid != layout.gid
                || metadata.family != layout.family
                || metadata.version != layout.version
                || metadata.os != layout.os
                || metadata.architecture != layout.architecture
                || metadata.state == "unknown"
                || (metadata.attachment.is_none()
                    && request.attachment_generation <= metadata.attachment_generation)
                || metadata.attachment.as_ref().is_some_and(|attachment| {
                    attachment.generation != request.attachment_generation
                        || attachment.sandbox_id != sandbox_id
                        || metadata.layout_digest != request.layout_digest
                })
            {
                return Err("persistent storage identity conflict");
            }
            for target in &metadata.targets {
                if !target.initialized {
                    return Err("persistent storage initialization incomplete");
                }
                verify_volume_directory(
                    &self.volume_path(&association, &target.volume_ref),
                    metadata.uid,
                    metadata.gid,
                )
                .map_err(|_| "persistent storage target unavailable")?;
            }
            if request.targets.iter().any(|binding| {
                metadata.targets.iter().any(|stored| {
                    (stored.target == binding.target) != (stored.volume_ref == binding.volume_ref)
                })
            }) {
                return Err("persistent storage target identity conflict");
            }
        }
        ctx.check().map_err(|_| "persistent storage attach aborted")?;
        on_first_mutation()?;
        let mut metadata = match previous {
            Some(metadata) => metadata,
            None => self.create_association(&association, request, layout)?,
        };
        metadata.layout_digest = request.layout_digest.clone();
        metadata.attachment_generation = request.attachment_generation;
        for binding in &request.targets {
            if metadata
                .targets
                .iter()
                .any(|stored| stored.target == binding.target)
            {
                continue;
            }
            ctx.check()
                .map_err(|_| "persistent storage seed cleanup uncertain")?;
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
            self.seed_target_with_ctx(
                &association,
                &layout.digest,
                binding,
                layout.uid,
                layout.gid,
                ctx,
            )?;
            metadata
                .targets
                .iter_mut()
                .find(|stored| stored.target == binding.target)
                .expect("new target retained")
                .initialized = true;
            self.write_metadata(&association, &metadata)?;
        }
        metadata.state = "attached".to_string();
        metadata.attachment = Some(StoredAttachment {
            extensions: metadata
                .attachment
                .as_ref()
                .map_or_else(serde_json::Map::new, |attachment| {
                    attachment.extensions.clone()
                }),
            generation: request.attachment_generation,
            sandbox_id: sandbox_id.to_owned(),
        });
        self.write_metadata(&association, &metadata)?;
        Ok(request
            .targets
            .iter()
            .map(|binding| StorageMount {
                source: self.volume_path(&association, &binding.volume_ref),
                target: binding.target.clone(),
                credential: None,
            })
            .collect())
    }

    /// Initializes only new targets, records attachment, and returns fixed mounts, bounded by `ExecutionContext` (C7, A3, A10).
    // L4-DELETE: replace callers with `attach_with_ctx`.
    pub(crate) fn attach_before(
        &mut self,
        sandbox_id: &str,
        request: &StorageAttachmentRequest,
        layout: &ImageStorageLayout,
        ctx: &crate::epoch_coordinator::ExecutionContext,
        mut on_first_mutation: impl FnMut() -> Result<(), &'static str>,
    ) -> Result<Vec<StorageMount>, &'static str> {
        ctx.check_gate().map_err(|_| "persistent storage attach aborted")?;
        validate_attachment_request(sandbox_id, request, layout)?;
        verify_private_directory(&self.root, self.owner_uid)
            .map_err(|_| "persistent volume root identity invalid")?;
        let association = self.association_path(&request.storage_ref);
        if path_present_nofollow(&self.purging_path(&request.storage_ref))
            .map_err(|_| "persistent storage purge lookup unavailable")?
        {
            return Err("persistent storage purge outcome unknown");
        }
        let previous = path_present_nofollow(&association)
            .map_err(|_| "persistent storage association lookup unavailable")?
            .then(|| self.read_metadata(&association))
            .transpose()?;
        let (available_bytes, _) = filesystem_capacity(&self.root)
            .map_err(|_| "persistent storage capacity unavailable")?;
        if available_bytes == 0 {
            return Err("persistent storage capacity unavailable");
        }
        if let Some(metadata) = &previous {
            if metadata.storage_ref != request.storage_ref
                || metadata.scope_digest != request.scope_digest
                || metadata.uid != layout.uid
                || metadata.gid != layout.gid
                || metadata.family != layout.family
                || metadata.version != layout.version
                || metadata.os != layout.os
                || metadata.architecture != layout.architecture
                || metadata.state == "unknown"
                || (metadata.attachment.is_none()
                    && request.attachment_generation <= metadata.attachment_generation)
                || metadata.attachment.as_ref().is_some_and(|attachment| {
                    attachment.generation != request.attachment_generation
                        || attachment.sandbox_id != sandbox_id
                        || metadata.layout_digest != request.layout_digest
                })
            {
                return Err("persistent storage identity conflict");
            }
            for target in &metadata.targets {
                if !target.initialized {
                    return Err("persistent storage initialization incomplete");
                }
                verify_volume_directory(
                    &self.volume_path(&association, &target.volume_ref),
                    metadata.uid,
                    metadata.gid,
                )
                .map_err(|_| "persistent storage target unavailable")?;
            }
            if request.targets.iter().any(|binding| {
                metadata.targets.iter().any(|stored| {
                    (stored.target == binding.target) != (stored.volume_ref == binding.volume_ref)
                })
            }) {
                return Err("persistent storage target identity conflict");
            }
        }
        ctx.check_gate().map_err(|_| "persistent storage attach aborted")?;
        on_first_mutation()?;
        let mut metadata = match previous {
            Some(metadata) => metadata,
            None => self.create_association(&association, request, layout)?,
        };
        metadata.layout_digest = request.layout_digest.clone();
        metadata.attachment_generation = request.attachment_generation;
        for binding in &request.targets {
            if metadata
                .targets
                .iter()
                .any(|stored| stored.target == binding.target)
            {
                continue;
            }
            ctx.check_gate().map_err(|_| "persistent storage seed cleanup uncertain")?;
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
            self.seed_target_before(
                &association,
                &layout.digest,
                binding,
                layout.uid,
                layout.gid,
                ctx,
            )?;
            metadata
                .targets
                .iter_mut()
                .find(|stored| stored.target == binding.target)
                .expect("new target retained")
                .initialized = true;
            self.write_metadata(&association, &metadata)?;
        }
        metadata.state = "attached".to_string();
        metadata.attachment = Some(StoredAttachment {
            extensions: metadata
                .attachment
                .as_ref()
                .map_or_else(serde_json::Map::new, |attachment| {
                    attachment.extensions.clone()
                }),
            generation: request.attachment_generation,
            sandbox_id: sandbox_id.to_owned(),
        });
        self.write_metadata(&association, &metadata)?;
        Ok(request
            .targets
            .iter()
            .map(|binding| StorageMount {
                source: self.volume_path(&association, &binding.volume_ref),
                target: binding.target.clone(),
                credential: None,
            })
            .collect())
    }

    /// Reads one exact locally installed image without acquisition or build.
    #[cfg(test)]
    pub fn inspect_image(&self, digest: &str) -> Result<ImageStorageLayout, &'static str> {
        validate_digest(digest)?;
        let output = self.docker_output(&["image", "inspect", "--format", "{{json .}}", digest])?;
        parse_image_inspect(digest, &output)
    }

    /// Initializes only new targets, records attachment, and returns fixed mounts.
    #[cfg(test)]
    pub fn attach(
        &mut self,
        sandbox_id: &str,
        request: &StorageAttachmentRequest,
        layout: &ImageStorageLayout,
    ) -> Result<Vec<StorageMount>, &'static str> {
        validate_attachment_request(sandbox_id, request, layout)?;
        verify_private_directory(&self.root, self.owner_uid)
            .map_err(|_| "persistent volume root identity invalid")?;
        let association = self.association_path(&request.storage_ref);
        if path_present_nofollow(&self.purging_path(&request.storage_ref))
            .map_err(|_| "persistent storage purge lookup unavailable")?
        {
            return Err("persistent storage purge outcome unknown");
        }
        let previous = path_present_nofollow(&association)
            .map_err(|_| "persistent storage association lookup unavailable")?
            .then(|| self.read_metadata(&association))
            .transpose()?;
        let (available_bytes, _) = filesystem_capacity(&self.root)
            .map_err(|_| "persistent storage capacity unavailable")?;
        if available_bytes == 0 {
            return Err("persistent storage capacity unavailable");
        }
        if let Some(metadata) = &previous {
            if metadata.storage_ref != request.storage_ref
                || metadata.scope_digest != request.scope_digest
                || metadata.uid != layout.uid
                || metadata.gid != layout.gid
                || metadata.family != layout.family
                || metadata.version != layout.version
                || metadata.os != layout.os
                || metadata.architecture != layout.architecture
                || metadata.state == "unknown"
                || (metadata.attachment.is_none()
                    && request.attachment_generation <= metadata.attachment_generation)
                || metadata.attachment.as_ref().is_some_and(|attachment| {
                    attachment.generation != request.attachment_generation
                        || attachment.sandbox_id != sandbox_id
                        || metadata.layout_digest != request.layout_digest
                })
            {
                return Err("persistent storage identity conflict");
            }
            for target in &metadata.targets {
                if !target.initialized {
                    return Err("persistent storage initialization incomplete");
                }
                verify_volume_directory(
                    &self.volume_path(&association, &target.volume_ref),
                    metadata.uid,
                    metadata.gid,
                )
                .map_err(|_| "persistent storage target unavailable")?;
            }
            if request.targets.iter().any(|binding| {
                metadata.targets.iter().any(|stored| {
                    (stored.target == binding.target) != (stored.volume_ref == binding.volume_ref)
                })
            }) {
                return Err("persistent storage target identity conflict");
            }
        }
        let mut metadata = match previous {
            Some(metadata) => metadata,
            None => self.create_association(&association, request, layout)?,
        };
        // The first initializing write also fences purge requests for the old generation.
        metadata.layout_digest = request.layout_digest.clone();
        metadata.attachment_generation = request.attachment_generation;
        for binding in &request.targets {
            if metadata
                .targets
                .iter()
                .any(|stored| stored.target == binding.target)
            {
                continue;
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
            self.seed_target(
                &association,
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
        self.write_metadata(&association, &metadata)?;
        request
            .targets
            .iter()
            .map(|binding| {
                let source = self.volume_path(&association, &binding.volume_ref);
                verify_volume_directory(&source, layout.uid, layout.gid)
                    .map_err(|_| "persistent storage target unavailable")?;
                Ok(StorageMount {
                    source,
                    target: binding.target.clone(),
                    credential: None,
                })
            })
            .collect()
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
            let mut directory = OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
                .open(&mount.source)
                .map_err(|_| invalid)?;
            let components = relative
                .components()
                .map(|part| match part {
                    Component::Normal(name) => CString::new(name.as_bytes()).map_err(|_| invalid),
                    _ => Err(invalid),
                })
                .collect::<Result<Vec<_>, _>>()?;
            let (leaf, parents) = components.split_last().ok_or(invalid)?;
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

    /// The only writer release transition. Evaluate proof against retained attachments.
    pub(crate) fn release_writer(
        &mut self,
        proof: &crate::epoch_coordinator::WriterAbsenceProof<'_>,
    ) -> Result<(), &'static str> {
        let entries = fs::read_dir(&self.root).map_err(|_| "persistent storage root unreadable")?;
        let mut matches = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|_| "persistent storage root unreadable")?;
            let name = entry.file_name();
            let Some(name) = name
                .to_str()
                .filter(|name| crate::receipt_store::hex_id(name))
            else {
                // Only canonical association paths can own a physical writer. Leave purge tombs alone.
                continue;
            };
            let path = entry.path();
            let metadata = self.read_metadata(&path)?;
            if component_key(&metadata.storage_ref) != name {
                return Err("persistent storage association conflicts with its path");
            }
            if metadata
                .attachment
                .as_ref()
                .is_some_and(|writer| proof.covers(&writer.sandbox_id))
            {
                matches.push((path, metadata));
            }
        }
        if !proof.is_renewal() && matches.len() > 1 {
            return Err("persistent storage attachment duplicated");
        }
        for (path, mut metadata) in matches {
            metadata.attachment = None;
            if metadata.state != "unknown" {
                metadata.state = "available".to_string();
            }
            self.write_metadata(&path, &metadata)?;
            if self.read_metadata(&path)? != metadata {
                return Err("persistent storage writer detach readback conflicts");
            }
        }
        Ok(())
    }

    /// Detaches only the original association and writer after outside stop proof.
    pub(crate) fn detach_stopped_writer(
        &mut self,
        sandbox_id: &str,
        request: &StorageAttachmentRequest,
    ) -> Result<(), &'static str> {
        let (path, mut metadata) = self.read_stopped_writer(request)?;
        if metadata.attachment_generation == request.attachment_generation
            && let Some(writer) = &metadata.attachment
        {
            if writer.sandbox_id != sandbox_id {
                return Err("Sandbox physical writer conflicts with its reservation");
            }
            metadata.attachment = None;
            if metadata.state != "unknown" {
                metadata.state = "available".into();
            }
            self.write_metadata(&path, &metadata)?;
        }
        self.require_stopped_writer_detached(sandbox_id, request)
    }

    /// A historical observation can prove the original writer gone without touching a successor.
    pub(crate) fn require_stopped_writer_detached(
        &self,
        sandbox_id: &str,
        request: &StorageAttachmentRequest,
    ) -> Result<(), &'static str> {
        let (_, metadata) = self.read_stopped_writer(request)?;
        if metadata.attachment.as_ref().is_some_and(|writer| {
            writer.sandbox_id == sandbox_id || writer.generation <= request.attachment_generation
        }) {
            return Err("Sandbox original physical writer remains");
        }
        Ok(())
    }

    fn read_stopped_writer(
        &self,
        request: &StorageAttachmentRequest,
    ) -> Result<(PathBuf, StorageMetadata), &'static str> {
        let (path, metadata) = self.read_writer_association(&request.storage_ref)?;
        if metadata.scope_digest != request.scope_digest
            || metadata.attachment_generation < request.attachment_generation
            || (metadata.attachment_generation == request.attachment_generation
                && metadata.layout_digest != request.layout_digest)
        {
            return Err("Sandbox Volume identity conflicts with the original");
        }
        Ok((path, metadata))
    }

    fn read_writer_association(
        &self,
        storage_ref: &str,
    ) -> Result<(PathBuf, StorageMetadata), &'static str> {
        validate_opaque_ref(storage_ref)?;
        verify_private_directory(&self.root, self.owner_uid)
            .map_err(|_| "Sandbox Volume root unavailable")?;
        if !matches!(
            path_present_nofollow(&self.purging_path(storage_ref)),
            Ok(false)
        ) {
            return Err("Sandbox Volume purge remains unresolved");
        }
        let path = self.association_path(storage_ref);
        let metadata = self.read_metadata(&path)?;
        if metadata.storage_ref != storage_ref {
            return Err("Sandbox Volume identity conflicts with the original");
        }
        Ok((path, metadata))
    }

    /// Clears the exact writer prepared by an unsubmitted Create.
    pub(crate) fn release_unsubmitted_writer(
        &mut self,
        proof: &crate::epoch_coordinator::WriterAbsenceProof<'_>,
        request: &StorageAttachmentRequest,
    ) -> Result<(), &'static str> {
        validate_opaque_ref(&request.storage_ref)?;
        verify_private_directory(&self.root, self.owner_uid)
            .map_err(|_| "persistent storage root unreadable")?;
        let association = self.association_path(&request.storage_ref);
        let mut metadata = self.read_metadata(&association)?;
        if metadata.storage_ref != request.storage_ref
            || metadata.scope_digest != request.scope_digest
            || metadata.layout_digest != request.layout_digest
            || metadata.attachment_generation != request.attachment_generation
            || !metadata.attachment.as_ref().is_some_and(|writer| {
                writer.generation == request.attachment_generation
                    && proof.covers(&writer.sandbox_id)
            })
        {
            return Err("unsubmitted Create writer conflicts with its storage reservation");
        }
        metadata.attachment = None;
        metadata.state = "available".to_string();
        self.write_metadata(&association, &metadata)
    }

    /// Returns exact association, attachment, initialization, and capacity facts.
    pub fn inspect(&self, storage_ref: &str, expected_generation: u64) -> Value {
        self.inspect_with_lookup(storage_ref, expected_generation, path_present_nofollow)
    }

    fn inspect_with_lookup(
        &self,
        storage_ref: &str,
        expected_generation: u64,
        lookup: impl Fn(&Path) -> io::Result<bool>,
    ) -> Value {
        if validate_opaque_ref(storage_ref).is_err() || expected_generation == 0 {
            return self.inspect_result(storage_ref, "conflicted", None);
        }
        if verify_private_directory(&self.root, self.owner_uid).is_err()
            || !matches!(lookup(&self.purging_path(storage_ref)), Ok(false))
        {
            return self.inspect_result(storage_ref, "unknown", None);
        }
        let association = self.association_path(storage_ref);
        match lookup(&association) {
            Ok(true) => {}
            Ok(false) => {
                // C7 A13: re-check tomb after missing association so a concurrent purge rename
                // linearizes to "unknown" rather than falsely reporting "missing".
                if !matches!(lookup(&self.purging_path(storage_ref)), Ok(false)) {
                    return self.inspect_result(storage_ref, "unknown", None);
                }
                return self.inspect_result(storage_ref, "missing", None);
            }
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

    /// Purges one exact detached association bounded by `ExecCtx` contact-point checks before rename and deletion (D5, D9).
    #[allow(dead_code)]
    pub(crate) fn purge_with_ctx(
        &mut self,
        storage_ref: &str,
        expected_generation: u64,
        ctx: &ExecCtx,
    ) -> Result<Value, (ExecAbortReason, bool)> {
        self.purge_with_permit(storage_ref, expected_generation, || ctx.check())
    }

    /// Purges one exact detached association with contact-point permits before rename and deletion (C7, A3).
    // L4-DELETE: replace legacy callers with `purge_with_ctx`.
    pub(crate) fn purge_with_permit<E>(
        &mut self,
        storage_ref: &str,
        expected_generation: u64,
        mut take_permit: impl FnMut() -> Result<(), E>,
    ) -> Result<Value, (E, bool)> {
        if validate_opaque_ref(storage_ref).is_err() || expected_generation == 0 {
            return Ok(json!({"storageRef": storage_ref, "state": "retained"}));
        }
        let mut mutated = false;
        let state = match self.purge_detached_association_with_permit(
            storage_ref,
            expected_generation,
            &mut mutated,
            &mut take_permit,
        ) {
            Ok(Ok(state)) => state,
            Ok(Err(_)) => "unknown",
            Err(abort) => return Err((abort, mutated)),
        };
        Ok(json!({"storageRef": storage_ref, "state": state}))
    }

    fn purge_detached_association_with_permit<E>(
        &self,
        storage_ref: &str,
        expected_generation: u64,
        mutated: &mut bool,
        take_permit: &mut impl FnMut() -> Result<(), E>,
    ) -> Result<io::Result<&'static str>, E> {
        if let Err(err) = verify_private_directory(&self.root, self.owner_uid) {
            return Ok(Err(err));
        }
        let association = self.association_path(storage_ref);
        let tomb = self.purging_path(storage_ref);
        let association_present = match path_present_nofollow(&association) {
            Ok(present) => present,
            Err(err) => return Ok(Err(err)),
        };
        let tomb_present = match path_present_nofollow(&tomb) {
            Ok(present) => present,
            Err(err) => return Ok(Err(err)),
        };
        if tomb_present {
            if association_present {
                return Ok(Ok("unknown"));
            }
            if let Err(err) = verify_private_directory(&tomb, self.owner_uid) {
                return Ok(Err(err));
            }
            let Ok(metadata) = self.read_identity_metadata(&tomb) else {
                take_permit()?;
                *mutated = true;
                return Ok((|| {
                    fs::remove_dir(&tomb)?;
                    sync_purge_directory(&self.root)?;
                    Ok("purged")
                })());
            };
            if metadata.storage_ref != storage_ref
                || metadata.attachment_generation != expected_generation
                || metadata.attachment.is_some()
            {
                return Ok(Ok("unknown"));
            }
            take_permit()?;
            *mutated = true;
        } else {
            if !association_present {
                if let Err(err) = sync_purge_directory(&self.root) {
                    return Ok(Err(err));
                }
                return Ok(Ok("purged"));
            }
            let metadata = match self.read_metadata(&association) {
                Ok(metadata) => metadata,
                Err(_) => return Ok(Ok("retained")),
            };
            if metadata.storage_ref != storage_ref
                || metadata.attachment_generation != expected_generation
                || metadata.attachment.is_some()
            {
                return Ok(Ok("retained"));
            }
            // Contact point #1: check cancel, absolute deadline, and Epoch liveness immediately before rename.
            take_permit()?;
            *mutated = true;
            if fs::rename(&association, &tomb).is_err() {
                return Ok(Ok("retained"));
            }
        }
        if let Err(err) = sync_purge_directory(&self.root) {
            return Ok(Err(err));
        }
        let entries = match fs::read_dir(&tomb) {
            Ok(entries) => entries,
            Err(err) => return Ok(Err(err)),
        };
        for entry in entries {
            let entry = match entry {
                Ok(entry) => entry,
                Err(err) => return Ok(Err(err)),
            };
            if entry.file_name() == METADATA_NAME {
                continue;
            }
            // Contact point #2: re-check permit before deleting each tomb entry.
            take_permit()?;
            let res = match entry.file_type() {
                Ok(ft) if ft.is_dir() => fs::remove_dir_all(entry.path()),
                Ok(_) => fs::remove_file(entry.path()),
                Err(err) => Err(err),
            };
            if let Err(err) = res {
                return Ok(Err(err));
            }
        }
        take_permit()?;
        Ok((|| {
            sync_purge_directory(&tomb)?;
            fs::remove_file(tomb.join(METADATA_NAME))?;
            fs::remove_dir(&tomb)?;
            sync_purge_directory(&self.root)?;
            Ok("purged")
        })())
    }

    /// Purges one exact detached association, fencing partial removal by rename.
    #[cfg(test)]
    pub fn purge(&mut self, storage_ref: &str, expected_generation: u64) -> Value {
        if validate_opaque_ref(storage_ref).is_err() || expected_generation == 0 {
            return json!({"storageRef": storage_ref, "state": "retained"});
        }
        let state = self
            .purge_detached_association(storage_ref, expected_generation)
            .unwrap_or("unknown");
        json!({"storageRef": storage_ref, "state": state})
    }

    #[cfg(test)]
    fn purge_detached_association(
        &self,
        storage_ref: &str,
        expected_generation: u64,
    ) -> io::Result<&'static str> {
        verify_private_directory(&self.root, self.owner_uid)?;
        let association = self.association_path(storage_ref);
        let tomb = self.purging_path(storage_ref);
        let association_present = path_present_nofollow(&association)?;
        if path_present_nofollow(&tomb)? {
            if association_present {
                return Ok("unknown");
            }
            verify_private_directory(&tomb, self.owner_uid)?;
            let Ok(metadata) = self.read_identity_metadata(&tomb) else {
                // After identity unlink, only the empty original tomb can remain.
                // remove_dir refuses any surviving entries without a readable identity.
                fs::remove_dir(&tomb)?;
                sync_purge_directory(&self.root)?;
                return Ok("purged");
            };
            if metadata.storage_ref != storage_ref
                || metadata.attachment_generation != expected_generation
                || metadata.attachment.is_some()
            {
                return Ok("unknown");
            }
        } else {
            if !association_present {
                sync_purge_directory(&self.root)?;
                return Ok("purged");
            }
            let metadata = match self.read_metadata(&association) {
                Ok(metadata) => metadata,
                Err(_) => return Ok("retained"),
            };
            if metadata.storage_ref != storage_ref
                || metadata.attachment_generation != expected_generation
                || metadata.attachment.is_some()
            {
                return Ok("retained");
            }
            if fs::rename(&association, &tomb).is_err() {
                return Ok("retained");
            }
        }
        // Persist the rename before deleting data. Keep the generation readable until the
        // rest of the tomb has been removed and that removal has been synchronized.
        sync_purge_directory(&self.root)?;
        for entry in fs::read_dir(&tomb)? {
            let entry = entry?;
            if entry.file_name() == METADATA_NAME {
                continue;
            }
            if entry.file_type()?.is_dir() {
                fs::remove_dir_all(entry.path())?;
            } else {
                fs::remove_file(entry.path())?;
            }
        }
        sync_purge_directory(&tomb)?;
        fs::remove_file(tomb.join(METADATA_NAME))?;
        fs::remove_dir(&tomb)?;
        sync_purge_directory(&self.root)?;
        Ok("purged")
    }

    fn create_association(
        &self,
        association: &Path,
        request: &StorageAttachmentRequest,
        layout: &ImageStorageLayout,
    ) -> Result<StorageMetadata, &'static str> {
        DirBuilder::new()
            .mode(0o700)
            .create(association)
            .map_err(|_| "persistent storage association unavailable")?;
        let created = (|| {
            fs::set_permissions(association, fs::Permissions::from_mode(0o700))
                .map_err(|_| "persistent storage association unavailable")?;
            DirBuilder::new()
                .mode(0o700)
                .create(association.join("volumes"))
                .map_err(|_| "persistent storage association unavailable")?;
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
            self.write_metadata(association, &metadata)?;
            Ok(metadata)
        })();
        if created.is_err() {
            let _ = fs::remove_dir_all(association);
        }
        created
    }

    #[cfg(test)]
    fn seed_target(
        &self,
        association: &Path,
        image_digest: &str,
        binding: &StorageTargetBinding,
        uid: u32,
        gid: u32,
    ) -> Result<(), &'static str> {
        let key = component_key(&binding.volume_ref);
        let staging = association.join(format!(".seed-{key}"));
        if path_exists_nofollow(&staging) {
            return Err("persistent storage initialization incomplete");
        }
        // No request has been issued, so a missing daemon has no seed to join.
        if !self.docker_socket.try_exists().map_err(|_| "persistent storage seed container failed")? {
            return Err("persistent storage seed container failed");
        }
        DirBuilder::new()
            .mode(0o700)
            .create(&staging)
            .map_err(|_| "persistent storage staging unavailable")?;
        let seed_identity = format!("{}:{}", association.display(), binding.volume_ref);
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
            // A failed CLI call can lose the reply after the daemon accepted Create.
            // The raw seed socket is outside Sandbox ingress. Only the Epoch fence
            // can join a delayed create, even if an immediate rm sees no container.
            let _ = self.docker_status(&["rm", "--volumes", &container]);
            let _ = fs::remove_dir_all(&staging);
            return Err("persistent storage seed cleanup uncertain");
        }
        let copied = self.docker_extract_seed(&container, &binding.target, &staging);
        let removed = self.docker_status(&["rm", "--volumes", &container]);
        let root_mode = settle_seed_copy(copied, removed, &staging)?;
        if validate_seed_tree(&staging).is_err() {
            fs::remove_dir_all(&staging).map_err(|_| "persistent storage seed cleanup uncertain")?;
            return Err("persistent storage seed rejected");
        }
        if finalize_seed_root(&staging, uid, gid, root_mode).is_err() {
            fs::remove_dir_all(&staging).map_err(|_| "persistent storage seed cleanup uncertain")?;
            return Err("persistent storage finalization failed");
        }
        let volume = association.join("volumes").join(key);
        if fs::rename(&staging, &volume).is_err() {
            fs::remove_dir_all(&staging).map_err(|_| "persistent storage seed cleanup uncertain")?;
            return Err("persistent storage publication failed");
        }
        File::open(association.join("volumes"))
            .and_then(|directory| directory.sync_all())
            .map_err(|_| "persistent storage publication failed")?;
        Ok(())
    }

    #[allow(dead_code)]
    fn seed_target_with_ctx(
        &self,
        association: &Path,
        image_digest: &str,
        binding: &StorageTargetBinding,
        uid: u32,
        gid: u32,
        ctx: &ExecCtx,
    ) -> Result<(), &'static str> {
        ctx.check()
            .map_err(|_| "persistent storage seed cleanup uncertain")?;
        let key = component_key(&binding.volume_ref);
        let staging = association.join(format!(".seed-{key}"));
        if path_exists_nofollow(&staging) {
            return Err("persistent storage initialization incomplete");
        }
        // No request has been issued, so a missing daemon has no seed to join.
        if !self
            .docker_socket
            .try_exists()
            .map_err(|_| "persistent storage seed container failed")?
        {
            return Err("persistent storage seed container failed");
        }
        DirBuilder::new()
            .mode(0o700)
            .create(&staging)
            .map_err(|_| "persistent storage staging unavailable")?;
        let seed_identity = format!("{}:{}", association.display(), binding.volume_ref);
        let container = format!("openkit-seed-{}", &component_key(&seed_identity)[..24]);
        if self
            .docker_status_with_ctx(
                &[
                    "create",
                    "--pull=never",
                    "--network=none",
                    "--read-only",
                    "--name",
                    &container,
                    image_digest,
                ],
                ctx,
            )
            .is_err()
        {
            let _ = self.docker_status_with_ctx(&["rm", "--volumes", &container], ctx);
            let _ = fs::remove_dir_all(&staging);
            return Err("persistent storage seed cleanup uncertain");
        }
        let copied = self.docker_extract_seed_with_ctx(&container, &binding.target, &staging, ctx);
        let removed = self.docker_status_with_ctx(&["rm", "--volumes", &container], ctx);
        let root_mode = settle_seed_copy(copied, removed, &staging)?;
        if validate_seed_tree(&staging).is_err() {
            fs::remove_dir_all(&staging)
                .map_err(|_| "persistent storage seed cleanup uncertain")?;
            return Err("persistent storage seed rejected");
        }
        if finalize_seed_root(&staging, uid, gid, root_mode).is_err() {
            fs::remove_dir_all(&staging)
                .map_err(|_| "persistent storage seed cleanup uncertain")?;
            return Err("persistent storage finalization failed");
        }
        let volume = association.join("volumes").join(key);
        if fs::rename(&staging, &volume).is_err() {
            fs::remove_dir_all(&staging)
                .map_err(|_| "persistent storage seed cleanup uncertain")?;
            return Err("persistent storage publication failed");
        }
        File::open(association.join("volumes"))
            .and_then(|directory| directory.sync_all())
            .map_err(|_| "persistent storage publication failed")?;
        Ok(())
    }

    // L4-DELETE: replace callers with `seed_target_with_ctx`.
    fn seed_target_before(
        &self,
        association: &Path,
        image_digest: &str,
        binding: &StorageTargetBinding,
        uid: u32,
        gid: u32,
        ctx: &crate::epoch_coordinator::ExecutionContext,
    ) -> Result<(), &'static str> {
        ctx.check_gate()
            .map_err(|_| "persistent storage seed cleanup uncertain")?;
        let key = component_key(&binding.volume_ref);
        let staging = association.join(format!(".seed-{key}"));
        if path_exists_nofollow(&staging) {
            return Err("persistent storage initialization incomplete");
        }
        // No request has been issued, so a missing daemon has no seed to join.
        if !self
            .docker_socket
            .try_exists()
            .map_err(|_| "persistent storage seed container failed")?
        {
            return Err("persistent storage seed container failed");
        }
        DirBuilder::new()
            .mode(0o700)
            .create(&staging)
            .map_err(|_| "persistent storage staging unavailable")?;
        let seed_identity = format!("{}:{}", association.display(), binding.volume_ref);
        let container = format!("openkit-seed-{}", &component_key(&seed_identity)[..24]);
        if self
            .docker_status_before(
                &[
                    "create",
                    "--pull=never",
                    "--network=none",
                    "--read-only",
                    "--name",
                    &container,
                    image_digest,
                ],
                ctx,
            )
            .is_err()
        {
            let _ = self.docker_status_before(&["rm", "--volumes", &container], ctx);
            let _ = fs::remove_dir_all(&staging);
            return Err("persistent storage seed cleanup uncertain");
        }
        let copied = self.docker_extract_seed_before(&container, &binding.target, &staging, ctx);
        let removed = self.docker_status_before(&["rm", "--volumes", &container], ctx);
        let root_mode = settle_seed_copy(copied, removed, &staging)?;
        if validate_seed_tree(&staging).is_err() {
            fs::remove_dir_all(&staging)
                .map_err(|_| "persistent storage seed cleanup uncertain")?;
            return Err("persistent storage seed rejected");
        }
        if finalize_seed_root(&staging, uid, gid, root_mode).is_err() {
            fs::remove_dir_all(&staging)
                .map_err(|_| "persistent storage seed cleanup uncertain")?;
            return Err("persistent storage finalization failed");
        }
        let volume = association.join("volumes").join(key);
        if fs::rename(&staging, &volume).is_err() {
            fs::remove_dir_all(&staging)
                .map_err(|_| "persistent storage seed cleanup uncertain")?;
            return Err("persistent storage publication failed");
        }
        File::open(association.join("volumes"))
            .and_then(|directory| directory.sync_all())
            .map_err(|_| "persistent storage publication failed")?;
        Ok(())
    }

    fn association_path(&self, storage_ref: &str) -> PathBuf {
        self.root.join(component_key(storage_ref))
    }

    fn purging_path(&self, storage_ref: &str) -> PathBuf {
        self.root
            .join(format!(".purging-{}", component_key(storage_ref)))
    }

    fn volume_path(&self, association: &Path, volume_ref: &str) -> PathBuf {
        association.join("volumes").join(component_key(volume_ref))
    }

    fn read_metadata(&self, association: &Path) -> Result<StorageMetadata, &'static str> {
        verify_private_directory(association, self.owner_uid)
            .map_err(|_| "persistent storage association identity invalid")?;
        verify_private_directory(&association.join("volumes"), self.owner_uid)
            .map_err(|_| "persistent storage volume parent identity invalid")?;
        self.read_identity_metadata(association)
    }

    /// Reads the identity after its caller checks the private association or tomb directory.
    fn read_identity_metadata(&self, association: &Path) -> Result<StorageMetadata, &'static str> {
        let path = association.join(METADATA_NAME);
        let metadata =
            fs::symlink_metadata(&path).map_err(|_| "persistent storage metadata unavailable")?;
        if !metadata.file_type().is_file()
            || metadata.uid() != self.owner_uid
            || metadata.mode() & 0o777 != 0o600
            || metadata.len() > 512 * 1024
        {
            return Err("persistent storage metadata identity invalid");
        }
        let mut bytes = Vec::with_capacity(metadata.len() as usize);
        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)
            .and_then(|mut file| file.read_to_end(&mut bytes))
            .map_err(|_| "persistent storage metadata unavailable")?;
        decode_metadata(&bytes)
    }

    fn write_metadata(
        &self,
        association: &Path,
        metadata: &StorageMetadata,
    ) -> Result<(), &'static str> {
        verify_private_directory(association, self.owner_uid)
            .map_err(|_| "persistent storage association identity invalid")?;
        let bytes = encode_metadata(metadata)?;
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
        let (state, available_bytes, total_bytes) = match filesystem_capacity(&self.root) {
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

    #[allow(dead_code)]
    fn docker_status_with_ctx(
        &self,
        arguments: &[&str],
        ctx: &ExecCtx,
    ) -> Result<(), &'static str> {
        ctx.check().map_err(|_| "private Docker command aborted")?;
        let child = self
            .docker_command()
            .args(arguments)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .process_group(0)
            .spawn()
            .map_err(|_| "private Docker command failed")?;
        let registered = ctx
            .register_child(child, true)
            .map_err(|_| "private Docker command aborted")?;
        let status = registered
            .wait_blocking()
            .map_err(|_| "private Docker command aborted")?;
        if status.success() {
            Ok(())
        } else {
            Err("private Docker command failed")
        }
    }

    fn docker_output_with_ctx(
        &self,
        arguments: &[&str],
        ctx: &ExecCtx,
    ) -> Result<Vec<u8>, &'static str> {
        ctx.check()
            .map_err(|_| "private Docker inspection aborted")?;
        let mut child = self
            .docker_command()
            .args(arguments)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .process_group(0)
            .spawn()
            .map_err(|_| "private Docker inspection failed")?;
        let stdout = child
            .stdout
            .take()
            .ok_or("private Docker inspection failed")?;
        let registered = ctx
            .register_child(child, true)
            .map_err(|_| "private Docker inspection aborted")?;
        let reader = NonBlockingPipeReader::new(stdout, || {
            ctx.check().map_err(|_| ())?;
            Ok(ctx.remaining())
        })
        .map_err(|_| "private Docker inspection failed")?;
        let output = read_bounded(reader, MAX_DOCKER_INSPECT_BYTES);
        let status = registered
            .wait_blocking()
            .map_err(|_| "private Docker inspection failed")?;
        if !status.success() {
            return Err("private Docker inspection failed");
        }
        output.map_err(|_| "private Docker inspection failed")
    }

    #[allow(dead_code)]
    fn docker_extract_seed_with_ctx(
        &self,
        container: &str,
        target: &str,
        staging: &Path,
        ctx: &ExecCtx,
    ) -> Result<u32, SeedCopyFailure> {
        if ctx.check().is_err() {
            return Err(SeedCopyFailure::CopyFailed);
        }
        let source = format!("{container}:{target}/.");
        let mut command = self.docker_command();
        command.args(["cp", "--archive", &source, "-"]);
        let mut child = command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .process_group(0)
            .spawn()
            .map_err(|_| SeedCopyFailure::CopyFailed)?;
        let stdout = child.stdout.take().ok_or(SeedCopyFailure::CopyFailed)?;
        let registered = ctx
            .register_child(child, true)
            .map_err(|_| SeedCopyFailure::CopyFailed)?;
        let reader = NonBlockingPipeReader::new(stdout, || {
            ctx.check().map_err(|_| ())?;
            Ok(ctx.remaining())
        })
        .map_err(|_| SeedCopyFailure::CopyFailed)?;
        let extracted = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            extract_seed_archive(reader, staging)
        }));
        let status = registered.wait_blocking();
        let extracted = extracted.map_err(|_| SeedCopyFailure::ExtractorPanicked)?;
        let exit = status.map_err(|_| SeedCopyFailure::CopyFailed)?;
        if !exit.success() {
            return Err(SeedCopyFailure::CopyFailed);
        }
        extracted.map_err(|_| SeedCopyFailure::ArchiveRefused)
    }

    // L4-DELETE: replace callers with `docker_status_with_ctx`.
    fn docker_status_before(
        &self,
        arguments: &[&str],
        ctx: &crate::epoch_coordinator::ExecutionContext,
    ) -> Result<(), &'static str> {
        ctx.check_gate().map_err(|_| "private Docker command aborted")?;
        let mut child = self
            .docker_command()
            .args(arguments)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|_| "private Docker command failed")?;
        wait_child_cancellable(&mut child, ctx)
    }

    // L4-DELETE: replace callers with `docker_output_with_ctx`.
    fn docker_output_before(
        &self,
        arguments: &[&str],
        ctx: &crate::epoch_coordinator::ExecutionContext,
    ) -> Result<Vec<u8>, &'static str> {
        ctx.check_gate()
            .map_err(|_| "private Docker inspection aborted")?;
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
        let reader = NonBlockingPipeReader::new(stdout, || {
            ctx.check_gate().map_err(|_| ())?;
            let rem = ctx.remaining();
            if rem.is_zero() { Err(()) } else { Ok(rem) }
        })
        .map_err(|_| "private Docker inspection failed")?;
        let output = read_bounded(reader, MAX_DOCKER_INSPECT_BYTES);
        if wait_child_cancellable(&mut child, ctx).is_err() {
            return Err("private Docker inspection failed");
        }
        output.map_err(|_| "private Docker inspection failed")
    }

    // L4-DELETE: replace callers with `docker_extract_seed_with_ctx`.
    fn docker_extract_seed_before(
        &self,
        container: &str,
        target: &str,
        staging: &Path,
        ctx: &crate::epoch_coordinator::ExecutionContext,
    ) -> Result<u32, SeedCopyFailure> {
        if ctx.check_gate().is_err() {
            return Err(SeedCopyFailure::CopyFailed);
        }
        let source = format!("{container}:{target}/.");
        let mut command = self.docker_command();
        command.args(["cp", "--archive", &source, "-"]);
        let mut child = command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|_| SeedCopyFailure::CopyFailed)?;
        let stdout = child.stdout.take().ok_or(SeedCopyFailure::CopyFailed)?;
        let reader = NonBlockingPipeReader::new(stdout, || {
            ctx.check_gate().map_err(|_| ())?;
            let rem = ctx.remaining();
            if rem.is_zero() { Err(()) } else { Ok(rem) }
        })
        .map_err(|_| SeedCopyFailure::CopyFailed)?;
        let extracted = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            extract_seed_archive(reader, staging)
        }));
        let status = wait_child_cancellable(&mut child, ctx);
        let extracted = extracted.map_err(|_| SeedCopyFailure::ExtractorPanicked)?;
        status.map_err(|_| SeedCopyFailure::CopyFailed)?;
        extracted.map_err(|_| SeedCopyFailure::ArchiveRefused)
    }

    #[cfg(test)]
    fn docker_status(&self, arguments: &[&str]) -> Result<(), &'static str> {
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

    #[cfg(test)]
    fn docker_output(&self, arguments: &[&str]) -> Result<Vec<u8>, &'static str> {
        let deadline = ExecDeadline::from_std_deadline(Instant::now() + DOCKER_TIMEOUT);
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
        let reader = NonBlockingPipeReader::new(stdout, || {
            deadline.check().map_err(|_| ())?;
            Ok(deadline.remaining())
        })
        .map_err(|_| "private Docker inspection failed")?;
        let output = read_bounded(reader, MAX_DOCKER_INSPECT_BYTES);
        if wait_child(&mut child, DOCKER_TIMEOUT).is_err() {
            return Err("private Docker inspection failed");
        }
        output.map_err(|_| "private Docker inspection failed")
    }

    #[cfg(test)]
    fn docker_extract_seed(
        &self,
        container: &str,
        target: &str,
        staging: &Path,
    ) -> Result<u32, SeedCopyFailure> {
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

/// Single-thread non-blocking pipe reader that polls in bounded slices under a cancellation/deadline gate.
struct NonBlockingPipeReader<R, F> {
    inner: R,
    check_remaining: F,
}

impl<R: AsRawFd + Read, F: Fn() -> Result<Duration, ()>> NonBlockingPipeReader<R, F> {
    fn new(inner: R, check_remaining: F) -> io::Result<Self> {
        let fd = inner.as_raw_fd();
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if flags < 0 {
            return Err(io::Error::last_os_error());
        }
        if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            inner,
            check_remaining,
        })
    }
}

impl<R: AsRawFd + Read, F: Fn() -> Result<Duration, ()>> Read for NonBlockingPipeReader<R, F> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        loop {
            let remaining = (self.check_remaining)()
                .map_err(|()| io::Error::new(io::ErrorKind::TimedOut, "pipe reader aborted"))?;
            match self.inner.read(buf) {
                Ok(n) => return Ok(n),
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => {
                    let wait_ms = remaining
                        .min(Duration::from_millis(10))
                        .as_millis()
                        .clamp(1, 10) as libc::c_int;
                    let mut pfd = libc::pollfd {
                        fd: self.inner.as_raw_fd(),
                        events: libc::POLLIN,
                        revents: 0,
                    };
                    let rc = unsafe { libc::poll(&mut pfd, 1, wait_ms) };
                    if rc < 0 {
                        let err = io::Error::last_os_error();
                        if err.kind() == io::ErrorKind::Interrupted {
                            continue;
                        }
                        return Err(err);
                    }
                }
                Err(err) => return Err(err),
            }
        }
    }
}

/// Immutable dependency bundle passed to storage attempt workers (D2).
#[allow(dead_code)]
#[derive(Clone)]
pub(crate) struct StorageWorkerDeps {
    pub store: PersistentVolumeStore,
    /// Snapshot of attached physical sandbox names -> incarnation IDs captured by `HostControl` at dispatch time.
    pub incarnation_by_sandbox_name: BTreeMap<String, String>,
}

#[allow(dead_code)]
fn storage_abort_result(
    started: bool,
    mutating: bool,
    reason: ExecAbortReason,
    returns: AttemptReturns,
) -> AttemptWorkResult {
    if started && mutating {
        let what = match reason {
            ExecAbortReason::Cancelled => "cancelled_after_contact",
            ExecAbortReason::DeadlineExceeded => "deadline_exceeded_after_contact",
            ExecAbortReason::EpochFailed => "epoch_failed_after_contact",
        };
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Unknown {
                what: what.to_string(),
                inspection: "inspect_host_state".to_string(),
                detail: None,
            },
            returns,
            residue: AttemptResidue::Unknown,
            proof: None,
        };
    }
    let cause = match reason {
        ExecAbortReason::Cancelled => "cancelled",
        ExecAbortReason::DeadlineExceeded => "deadline_exceeded",
        ExecAbortReason::EpochFailed => "epoch_failed",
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

#[allow(dead_code)]
fn returns_from_loans(loans: AttemptLoans) -> AttemptReturns {
    AttemptReturns {
        sandbox_id: loans.sandbox_id,
        carrier: loans.carrier,
        bridge: loans.bridge,
        late_native_id: None,
        cleanup_facts: None,
    }
}

/// Attempt worker for `storage.inspect` matching frozen L0 `AttemptRuntime::spawn` shape (D2, D5).
#[allow(dead_code)]
pub(crate) async fn run_storage_inspect_attempt(
    deps: StorageWorkerDeps,
    grant: AttemptGrant,
    loans: AttemptLoans,
    handle: AttemptHandle,
) -> AttemptWorkResult {
    let returns = returns_from_loans(loans);
    let spec = match parse_storage_spec(&grant.spec) {
        Ok(spec) if spec.operation == HostStorageOperation::Inspect => spec,
        Ok(_) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "storage.inspect worker received non-inspect spec".to_string(),
                    residue: FailureResidue::None,
                    detail: Some(json!({ "failureCode": "effect_failed" })),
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
                    detail: Some(json!({ "failureCode": "effect_failed" })),
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            };
        }
    };
    if let Err(reason) = grant.ctx.check() {
        return storage_abort_result(false, false, reason, returns);
    }
    let store = deps.store;
    let storage_ref = spec.storage_ref;
    let attachment_generation = spec.attachment_generation;
    let ctx_for_inspect = grant.ctx.clone();
    let inspected = handle
        .run_blocking("storage.inspect", move || {
            ctx_for_inspect.check()?;
            Ok::<_, ExecAbortReason>(store.inspect(&storage_ref, attachment_generation))
        })
        .await;
    let mut inspection = match inspected {
        Ok(Ok(inspection)) => inspection,
        Ok(Err(reason)) => return storage_abort_result(false, false, reason, returns),
        Err(_) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "storage inspect worker task panicked".to_string(),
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
        return storage_abort_result(false, false, reason, returns);
    }
    if let Some(name) = inspection["attachment"]["sandboxId"].as_str() {
        match deps.incarnation_by_sandbox_name.get(name) {
            Some(incarnation_id) => {
                inspection["attachment"]["sandboxId"] = json!(incarnation_id);
                AttemptWorkResult {
                    outcome: ExecutorOutcome::Succeeded { result: inspection },
                    returns,
                    residue: AttemptResidue::None,
                    proof: None,
                }
            }
            None => AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "storage attachment identity unproved".to_string(),
                    residue: FailureResidue::None,
                    detail: Some(json!({ "failureCode": "effect_failed" })),
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            },
        }
    } else {
        AttemptWorkResult {
            outcome: ExecutorOutcome::Succeeded { result: inspection },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        }
    }
}

/// Attempt worker for `storage.purge` matching frozen L0 `AttemptRuntime::spawn` shape (D2, D5, D6, D9).
#[allow(dead_code)]
pub(crate) async fn run_storage_purge_attempt(
    deps: StorageWorkerDeps,
    grant: AttemptGrant,
    loans: AttemptLoans,
    handle: AttemptHandle,
) -> AttemptWorkResult {
    let returns = returns_from_loans(loans);
    let spec = match parse_storage_spec(&grant.spec) {
        Ok(spec) if spec.operation == HostStorageOperation::Purge => spec,
        Ok(_) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "storage.purge worker received non-purge spec".to_string(),
                    residue: FailureResidue::None,
                    detail: Some(json!({ "failureCode": "effect_failed" })),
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
                    detail: Some(json!({ "failureCode": "effect_failed" })),
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            };
        }
    };
    let mut store = deps.store;
    let storage_ref = spec.storage_ref;
    let attachment_generation = spec.attachment_generation;
    let ctx_for_purge = grant.ctx.clone();
    let disposition = match handle
        .run_blocking("storage.purge", move || {
            GuardedMutation::guarded::<std::sync::Mutex<crate::receipt_store::ReceiptStore>, _, _, _, _>(
                &ctx_for_purge,
                None,
                None,
                |_ctx| ValidateDecision::Proceed(()),
                move |ctx, ()| match store.purge_with_ctx(&storage_ref, attachment_generation, ctx) {
                    Ok(result) => IssueResult::Proved {
                        value: Ok(result),
                        settlement: None,
                    },
                    Err((abort, false)) => IssueResult::Proved {
                        value: Err(abort),
                        settlement: None,
                    },
                    Err((abort, true)) => {
                        let what = match abort {
                            ExecAbortReason::Cancelled => "cancelled_after_contact",
                            ExecAbortReason::DeadlineExceeded => "deadline_exceeded_after_contact",
                            ExecAbortReason::EpochFailed => "epoch_failed_after_contact",
                        };
                        IssueResult::Uncertain {
                            what: what.to_string(),
                            inspection: "inspect_host_state".to_string(),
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
                    what: "storage worker task panicked".to_string(),
                    inspection: "inspect_host_state".to_string(),
                    detail: None,
                },
                returns,
                residue: AttemptResidue::Unknown,
                proof: None,
            };
        }
    };
    match disposition.into_kind() {
        DispositionKind::ProvedOutcome {
            value: Some(Ok(result)),
            ..
        } => AttemptWorkResult {
            outcome: ExecutorOutcome::Succeeded { result },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        },
        DispositionKind::ProvedOutcome {
            value: Some(Err(abort)),
            ..
        } => storage_abort_result(false, true, abort, returns),
        DispositionKind::NoIssue { abort: Some(reason), .. } => {
            storage_abort_result(false, true, reason, returns)
        }
        DispositionKind::NoIssue { cause, .. } => AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause,
                residue: FailureResidue::None,
                detail: Some(json!({ "failureCode": "effect_failed" })),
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
                what: "storage.purge returned empty outcome".to_string(),
                inspection: "inspect_host_state".to_string(),
                detail: None,
            },
            returns,
            residue: AttemptResidue::Unknown,
            proof: None,
        },
    }
}

/// Unified dispatcher for storage objects (`storage.inspect` / `storage.purge`) matching L0 `AttemptRuntime::spawn`.
#[allow(dead_code)]
pub(crate) async fn run_storage_attempt(
    deps: StorageWorkerDeps,
    grant: AttemptGrant,
    loans: AttemptLoans,
    handle: AttemptHandle,
) -> AttemptWorkResult {
    match parse_storage_spec(&grant.spec) {
        Ok(spec) if spec.operation == HostStorageOperation::Inspect => {
            run_storage_inspect_attempt(deps, grant, loans, handle).await
        }
        Ok(spec) if spec.operation == HostStorageOperation::Purge => {
            run_storage_purge_attempt(deps, grant, loans, handle).await
        }
        Err(reason) => AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: reason.to_string(),
                residue: FailureResidue::None,
                detail: Some(json!({ "failureCode": "effect_failed" })),
            },
            returns: returns_from_loans(loans),
            residue: AttemptResidue::None,
            proof: None,
        },
        Ok(_) => AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: "unsupported storage operation".to_string(),
                residue: FailureResidue::None,
                detail: Some(json!({ "failureCode": "effect_failed" })),
            },
            returns: returns_from_loans(loans),
            residue: AttemptResidue::None,
            proof: None,
        },
    }
}

/// Owns process start and bounded single-thread archive extraction for one seed copy.
#[cfg(test)]
fn extract_seed_from_command(
    command: &mut Command,
    staging: &Path,
    limit: Duration,
) -> Result<u32, SeedCopyFailure> {
    let deadline = ExecDeadline::from_std_deadline(Instant::now() + limit);
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|_| SeedCopyFailure::CopyFailed)?;
    let stdout = child.stdout.take().ok_or(SeedCopyFailure::CopyFailed)?;
    let reader = NonBlockingPipeReader::new(stdout, || {
        deadline.check().map_err(|_| ())?;
        Ok(deadline.remaining())
    })
    .map_err(|_| SeedCopyFailure::CopyFailed)?;
    let extracted = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        extract_seed_archive(reader, staging)
    }));
    let status = wait_child(&mut child, limit);
    let extracted = extracted.map_err(|_| SeedCopyFailure::ExtractorPanicked)?;
    status.map_err(|_| SeedCopyFailure::CopyFailed)?;
    extracted.map_err(|_| SeedCopyFailure::ArchiveRefused)
}

/// Keeps a normal archive refusal distinct from backend failure and an unwound extractor.
#[derive(Debug, PartialEq, Eq)]
enum SeedCopyFailure {
    /// The bounded extractor returned a refusal after a successful Docker copy.
    ArchiveRefused,
    /// Docker spawn, stdout acquisition, completion or timeout was not successful.
    CopyFailed,
    /// The extractor did not return a classified result.
    ExtractorPanicked,
}

/// A failed copy is effect-local only after both disposable resources are gone.
fn settle_seed_copy(
    copied: Result<u32, SeedCopyFailure>,
    removed: Result<(), &'static str>,
    staging: &Path,
) -> Result<u32, &'static str> {
    match (copied, removed) {
        (Ok(root_mode), Ok(())) => Ok(root_mode),
        (Err(cause), Ok(())) => {
            fs::remove_dir_all(staging).map_err(|_| "persistent storage seed cleanup uncertain")?;
            Err(match cause {
                SeedCopyFailure::ArchiveRefused => IMAGE_SEED_REJECTED,
                SeedCopyFailure::CopyFailed => IMAGE_SEED_COPY_FAILED,
                SeedCopyFailure::ExtractorPanicked => IMAGE_SEED_EXTRACTION_FAILED,
            })
        }
        (_, Err(_)) => {
            let _ = fs::remove_dir_all(staging);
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

/// Reports definite absence separately from unreadable or obstructed storage metadata.
fn path_present_nofollow(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn path_exists_nofollow(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// Persists rename and removal boundaries without following a replacement symlink.
fn sync_purge_directory(path: &Path) -> io::Result<()> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(path)?
        .sync_all()
}

fn verify_private_directory(path: &Path, uid: u32) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.file_type().is_dir() || metadata.uid() != uid || metadata.mode() & 0o777 != 0o700 {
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
                set_seed_owner(&destination, uid, gid)?;
                fs::set_permissions(&destination, fs::Permissions::from_mode(mode))?;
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
        set_seed_owner(&directory.path, directory.uid, directory.gid)?;
        fs::set_permissions(&directory.path, fs::Permissions::from_mode(directory.mode))?;
        File::open(&directory.path)?.sync_all()?;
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

fn finalize_seed_root(path: &Path, uid: u32, gid: u32, mode: u32) -> io::Result<()> {
    set_seed_owner(path, uid, gid)?;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
    File::open(path)?.sync_all()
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
    // Byte quarantine can coexist with a known writer. Only a physical proof clears the writer.
    let attachment_consistent = match (&attachment, state.as_str()) {
        (Some(attachment), "attached" | "unknown") => {
            attachment.generation == attachment_generation
        }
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

fn wait_child_cancellable(
    child: &mut Child,
    ctx: &crate::epoch_coordinator::ExecutionContext,
) -> Result<(), &'static str> {
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(_)) => return Err("private Docker command failed"),
            Ok(None) => {
                if ctx.check_gate().is_err() {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("private Docker command aborted");
                }
                let rem = ctx.remaining();
                if rem.is_zero() {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("private Docker command timed out");
                }
                sleep(Duration::from_millis(10).min(rem));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("private Docker command failed");
            }
        }
    }
}

#[cfg(test)]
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
    use std::sync::Arc;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::thread;
    use std::time::{SystemTime, UNIX_EPOCH};

    use crate::attempt_runtime::{AttemptRuntime, LaneConfig, SpawnOutcome};
    use crate::exec_ctx::{EpochCancelToken, OwnerBudget, SystemClock};
    use crate::host_control::{AttemptId, AttemptKey, AttemptOp};
    use crate::object_contract::HostObjectKind;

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

    /// Returns the observed layout of the controlled registry fixture for the Core peer.
    #[cfg(target_os = "linux")]
    pub(crate) fn prepared_layout(digest: &str) -> ImageStorageLayout {
        ImageStorageLayout {
            digest: digest.to_owned(),
            release_identity: json!({"sourceCommit": "a".repeat(40), "releaseTag": null}),
            architecture: crate::image_acquisition::host_oci_platform()
                .unwrap()
                .1
                .into(),
            ..stored_layout()
        }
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
        let mut metadata = store
            .create_association(&association, &request, &layout)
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
        finalize_seed_root(&root, uid, gid, root_mode).unwrap();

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
                settle_seed_copy(Err(SeedCopyFailure::ArchiveRefused), removed, &root),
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
            settle_seed_copy(Err(SeedCopyFailure::CopyFailed), Ok(()), &missing_staging),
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
            let outcome = settle_seed_copy(copied, removed, &root);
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
            settle_seed_copy(copied, Err("injected container removal failure"), &root),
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
                settle_seed_copy(copied, Ok(()), &root),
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
        let mounts = reopened.attach("sandbox-one", &request, &layout).unwrap();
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

    #[test]
    fn obstructed_volume_root_does_not_prove_association_absence() {
        let root = temporary_root();
        let store = test_store(&root);
        fs::remove_dir(&root).unwrap();
        fs::write(&root, b"obstructed storage root").unwrap();

        let inspection = store.inspect("absent-ref", 1);

        assert_eq!(fs::read(&root).unwrap(), b"obstructed storage root");
        fs::remove_file(root).unwrap();
        assert_eq!(inspection["state"], "unknown");
    }

    #[test]
    fn lookup_eio_cannot_become_missing_even_with_healthy_capacity() {
        let root = temporary_root();
        let store = test_store(&root);
        for failure in [
            store.purging_path("absent-ref"),
            store.association_path("absent-ref"),
        ] {
            let inspected = store.inspect_with_lookup("absent-ref", 1, |path| {
                if path == failure {
                    Err(io::Error::from_raw_os_error(libc::EIO))
                } else {
                    path_present_nofollow(path)
                }
            });
            assert_eq!(inspected["state"], "unknown");
            assert!(inspected["capacity"]["availableBytes"].as_u64().unwrap() > 0);
        }
        assert_eq!(store.inspect("absent-ref", 1)["state"], "missing");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        fs::remove_dir(root).unwrap();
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
        let mounts = reopened.attach("sandbox-one", &request, &layout).unwrap();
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
            reopened.attach("sandbox-one", &changed_request, &changed_layout),
            Err("persistent storage identity conflict")
        );
        assert_eq!(fs::read(&path).unwrap(), original_metadata);

        reopened
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some("sandbox-one"),
            ))
            .unwrap();
        changed_request.attachment_generation = 4;
        let successor = reopened.attach("sandbox-next", &changed_request, &changed_layout);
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
        let corrupt = store.association_path("unrelated-corrupt");
        fs::create_dir(&corrupt).unwrap();
        fs::write(volume.join("retained.txt"), b"retained work").unwrap();

        let proof = crate::epoch_coordinator::WriterAbsenceProof::fixture(None);
        assert!(store.release_writer(&proof).is_err());
        assert_eq!(store.inspect("storage-one", 3)["state"], "attached");
        fs::remove_dir(&corrupt).unwrap();
        store.release_writer(&proof).unwrap();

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
            .attach("sandbox-next", &request, &layout)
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

    #[test]
    fn exact_detach_skips_unrelated_unreadable_associations() {
        let root = temporary_root();
        let mut store = test_store(&root);
        stored_association(&store, "storage-one", "sandbox-one", 3);
        fs::create_dir(store.association_path("unrelated-corrupt")).unwrap();

        let request = StorageAttachmentRequest {
            storage_ref: "storage-one".into(),
            scope_digest: digest('b'),
            attachment_generation: 3,
            layout_digest: stored_layout().layout_digest(),
            targets: vec![StorageTargetBinding {
                target: "/workspace".into(),
                volume_ref: "storage-one-volume".into(),
            }],
        };
        store
            .detach_stopped_writer("sandbox-one", &request)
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

        assert!(
            store
                .create_association(&association, &request, &layout)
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
    fn inv_1049_purge_replays_after_identity_unlink_from_an_empty_tomb() {
        let root = temporary_root();
        let mut store = test_store(&root);
        let tomb = store.purging_path("storage-subject");
        DirBuilder::new().mode(0o700).create(&tomb).unwrap();
        let (other, other_volume) = stored_association(&store, "storage-other", "sandbox-other", 9);
        fs::write(other_volume.join("retain.txt"), b"other generation").unwrap();

        assert_eq!(store.purge("storage-subject", 4)["state"], "purged");
        assert!(!path_exists_nofollow(&tomb));
        assert_eq!(store.purge("storage-subject", 4)["state"], "purged");
        assert!(other.is_dir());
        assert_eq!(
            fs::read(other_volume.join("retain.txt")).unwrap(),
            b"other generation"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn inv_1049_purge_resumes_with_identity_after_volume_parent_removal() {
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
        fs::remove_dir_all(tomb.join("volumes")).unwrap();

        assert_eq!(store.purge("storage-subject", 3)["state"], "unknown");
        assert!(tomb.join(METADATA_NAME).is_file());
        assert_eq!(store.purge("storage-subject", 4)["state"], "purged");
        assert!(!path_exists_nofollow(&tomb));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn inv_1049_interrupted_additive_seed_fences_the_prior_purge_generation() {
        let root = temporary_root();
        let mut store =
            PersistentVolumeStore::open_at(root.clone(), root.join("never-created.sock"), unsafe {
                libc::geteuid()
            })
            .unwrap();
        let (association, old_volume) =
            stored_association(&store, "storage-subject", "sandbox-old", 4);
        fs::write(old_volume.join("retain.txt"), b"existing bytes").unwrap();
        store
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some("sandbox-old"),
            ))
            .unwrap();
        let mut layout = stored_layout();
        layout.targets.insert(0, "/sandbox".into());
        let request = StorageAttachmentRequest {
            storage_ref: "storage-subject".into(),
            scope_digest: digest('b'),
            attachment_generation: 5,
            layout_digest: layout.layout_digest(),
            targets: vec![
                StorageTargetBinding {
                    target: "/sandbox".into(),
                    volume_ref: "storage-added-volume".into(),
                },
                StorageTargetBinding {
                    target: "/workspace".into(),
                    volume_ref: "storage-subject-volume".into(),
                },
            ],
        };

        // The absent private socket stops seeding after the checkpoint.
        assert_eq!(
            store.attach("sandbox-next", &request, &layout).unwrap_err(),
            "persistent storage seed container failed"
        );
        let stored = store.read_metadata(&association).unwrap();
        assert_eq!(stored.state, "initializing");
        assert_eq!(stored.attachment_generation, 5);
        assert!(stored.attachment.is_none());
        assert_eq!(store.purge("storage-subject", 4)["state"], "retained");
        assert_eq!(
            fs::read(old_volume.join("retain.txt")).unwrap(),
            b"existing bytes"
        );
        assert_eq!(store.purge("storage-subject", 5)["state"], "purged");
        assert!(!path_exists_nofollow(&association));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn inspect_distinguishes_intact_detached_surviving_purging_tomb_and_removed_volume() {
        let root = temporary_root();
        let mut store = test_store(&root);
        let (association, volume) = stored_association(&store, "storage-hp28", "sandbox-hp28", 6);
        fs::write(volume.join("retained.txt"), b"intact").unwrap();
        store
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some("sandbox-hp28"),
            ))
            .unwrap();

        let intact = store.inspect("storage-hp28", 6);
        assert_eq!(intact["state"], "available");
        assert!(intact["attachment"].is_null());
        assert_eq!(intact["targets"][0]["initialized"], true);

        let tomb = store.purging_path("storage-hp28");
        fs::rename(&association, &tomb).unwrap();
        // A lost inventory cannot authorize completion. Reopen the actual
        // store while the purge tomb is present and consult the owner again.
        drop(store);
        let mut store = test_store(&root);
        let fenced = store.inspect("storage-hp28", 6);
        assert_eq!(fenced["state"], "unknown");
        assert!(path_exists_nofollow(&tomb));

        assert_eq!(store.purge("storage-hp28", 6)["state"], "purged");
        assert!(!path_exists_nofollow(&tomb));
        let removed = store.inspect("storage-hp28", 6);
        assert_eq!(removed["state"], "missing");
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

    #[test]
    fn c7_a13_inspect_linearizes_concurrent_purge_rename_to_unknown() {
        let root = std::env::temp_dir().join(format!(
            "openkit-c7-a13-inspect-rename-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let store = test_store(&root);
        let (_, _vol) = stored_association(&store, "storage-race", "sbx-1", 1);
        let association = store.association_path("storage-race");
        let tomb = store.purging_path("storage-race");
        let tomb_calls = std::cell::Cell::new(0_usize);
        let state = store.inspect_with_lookup("storage-race", 1, |path| {
            if path == tomb {
                let count = tomb_calls.get() + 1;
                tomb_calls.set(count);
                if count == 1 {
                    // First check: purge has not renamed yet.
                    return Ok(false);
                }
                // Second re-check after association disappeared: tomb now exists!
                return Ok(true);
            }
            if path == association {
                // Concurrent purge renamed association -> tomb between the two lookups.
                return Ok(false);
            }
            path_present_nofollow(path)
        });
        assert_eq!(state["state"], "unknown");
        assert_eq!(tomb_calls.get(), 2);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn c7_a3_purge_with_permit_abort_before_rename_leaves_association_intact() {
        let root = std::env::temp_dir().join(format!(
            "openkit-c7-a3-purge-permit-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let mut store = test_store(&root);
        let (_, vol) = stored_association(&store, "storage-keep", "sbx-1", 1);
        store
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some("sbx-1"),
            ))
            .unwrap();
        let file = vol.join("data.txt");
        fs::write(&file, b"kept").unwrap();
        let result = store.purge_with_permit("storage-keep", 1, || {
            Err(crate::epoch_coordinator::GateAbort::Cancelled)
        });
        assert_eq!(
            result,
            Err((crate::epoch_coordinator::GateAbort::Cancelled, false))
        );
        assert_eq!(fs::read(&file).unwrap(), b"kept");
        assert_eq!(store.inspect("storage-keep", 1)["state"], "available");
        fs::remove_dir_all(&root).unwrap();
    }

    fn test_storage_grant(
        object_id: &str,
        attempt: u64,
        spec: Value,
        budget_ms: u64,
    ) -> (AttemptGrant, crate::exec_ctx::AttemptCancelHandle) {
        let clock: Arc<dyn crate::exec_ctx::Clock> = Arc::new(SystemClock::new());
        let epoch = EpochCancelToken::new();
        let now = clock.now();
        let budget = OwnerBudget::new(budget_ms, None, None);
        let deadline_at = budget.deadline_from(now);
        let cancel = crate::exec_ctx::AttemptCancelHandle::new();
        let attempt_id = AttemptId::for_test(attempt);
        let ctx = ExecCtx::bind(attempt_id, budget, now, clock, cancel.clone(), epoch);
        let grant = AttemptGrant {
            key: AttemptKey::new(object_id, attempt_id),
            kind: HostObjectKind::Storage,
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
    async fn l4b_storage_inspect_resolves_incarnation_from_snapshot_and_fails_on_unproved() {
        let root = temporary_root();
        let store = test_store(&root);
        let _ = stored_association(&store, "storage-snap", "sbx-phys-1", 1);

        let (runtime, mut exit_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
        let mut incarnations = BTreeMap::new();
        incarnations.insert("sbx-phys-1".to_string(), "inc-abc-123".to_string());
        let deps = StorageWorkerDeps {
            store: store.clone(),
            incarnation_by_sandbox_name: incarnations,
        };
        let (grant, _cancel) = test_storage_grant(
            "storage-inspect-ok",
            1,
            json!({
                "operation": "inspect",
                "storageRef": "storage-snap",
                "attachmentGeneration": 1
            }),
            5_000,
        );
        assert!(matches!(
            runtime.spawn(grant, AttemptLoans::default(), move |g, l, h| {
                run_storage_inspect_attempt(deps, g, l, h)
            }),
            SpawnOutcome::Registered { .. }
        ));
        let notice = exit_rx.recv().await.expect("exit notice");
        match notice.outcome {
            ExecutorOutcome::Succeeded { result } => {
                assert_eq!(result["state"], "attached");
                assert_eq!(result["attachment"]["sandboxId"], "inc-abc-123");
            }
            other => panic!("expected Succeeded, got {other:?}"),
        }
        assert_eq!(notice.residue, AttemptResidue::None);

        // Missing incarnation mapping fails closed with FailureResidue::None.
        let deps_missing = StorageWorkerDeps {
            store,
            incarnation_by_sandbox_name: BTreeMap::new(),
        };
        let (grant_missing, _cancel2) = test_storage_grant(
            "storage-inspect-missing",
            2,
            json!({
                "operation": "inspect",
                "storageRef": "storage-snap",
                "attachmentGeneration": 1
            }),
            5_000,
        );
        assert!(matches!(
            runtime.spawn(grant_missing, AttemptLoans::default(), move |g, l, h| {
                run_storage_inspect_attempt(deps_missing, g, l, h)
            }),
            SpawnOutcome::Registered { .. }
        ));
        let notice_missing = exit_rx.recv().await.expect("exit notice");
        assert!(matches!(
            notice_missing.outcome,
            ExecutorOutcome::Failed {
                ref cause,
                residue: FailureResidue::None,
                ..
            } if cause == "storage attachment identity unproved"
        ));
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn l4b_storage_purge_pre_cancel_preserves_data_and_success_removes_association() {
        let root = temporary_root();
        let mut store = test_store(&root);
        let (_, vol) = stored_association(&store, "storage-purge-worker", "sbx-1", 1);
        store
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some("sbx-1"),
            ))
            .unwrap();
        let file = vol.join("keep.txt");
        fs::write(&file, b"hello").unwrap();

        let (runtime, mut exit_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));

        // Pre-cancelled purge leaves association intact with FailureResidue::None.
        let (grant_cancel, cancel) = test_storage_grant(
            "storage-purge-cancel",
            1,
            json!({
                "operation": "purge",
                "storageRef": "storage-purge-worker",
                "attachmentGeneration": 1
            }),
            5_000,
        );
        cancel.cancel();
        let deps_cancel = StorageWorkerDeps {
            store: store.clone(),
            incarnation_by_sandbox_name: BTreeMap::new(),
        };
        assert!(matches!(
            runtime.spawn(grant_cancel, AttemptLoans::default(), move |g, l, h| {
                run_storage_purge_attempt(deps_cancel, g, l, h)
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
            } if cause == "cancelled"
        ));
        assert_eq!(notice.residue, AttemptResidue::None);
        assert_eq!(fs::read(&file).unwrap(), b"hello");

        // Uncancelled purge removes the detached association cleanly.
        let (grant_ok, _cancel2) = test_storage_grant(
            "storage-purge-ok",
            2,
            json!({
                "operation": "purge",
                "storageRef": "storage-purge-worker",
                "attachmentGeneration": 1
            }),
            5_000,
        );
        let deps_ok = StorageWorkerDeps {
            store: store.clone(),
            incarnation_by_sandbox_name: BTreeMap::new(),
        };
        assert!(matches!(
            runtime.spawn(grant_ok, AttemptLoans::default(), move |g, l, h| {
                run_storage_purge_attempt(deps_ok, g, l, h)
            }),
            SpawnOutcome::Registered { .. }
        ));
        let notice_ok = exit_rx.recv().await.expect("exit notice");
        assert!(matches!(
            notice_ok.outcome,
            ExecutorOutcome::Succeeded { ref result } if result["state"] == "purged"
        ));
        assert_eq!(store.inspect("storage-purge-worker", 1)["state"], "missing");
        let _ = fs::remove_dir_all(&root);
    }
}
