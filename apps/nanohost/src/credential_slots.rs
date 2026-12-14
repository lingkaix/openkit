//! Execution-host NanoHost Token slot-pair owner.
//!
//! Owns the stable A/B credential slots outside Runtime Epoch identity: writing
//! and reading `0600` service credential files and their non-secret companion
//! metadata, and selecting the usable higher issuance-generation material for
//! the configured NanoHost identity and deployment.
//!
//! This module is the S-2b-2 credential owner under the NanoCore-session role
//! boundary. It does not open a NanoCore session, perform TLS, fall back after
//! authentication rejection, search outside the two declared slots, or invent a
//! second secret format.
//!
//! `select_usable_credential` is called from the NanoHost session loop. Write
//! helpers remain available to that owner and to tests.

#![allow(dead_code)]

use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use crate::attempt_runtime::{AttemptHandle, JoinTicket};
use crate::staging::{SecretBuf, SecretBufError, StagedTempDir};

/// Declared execution-host credential slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CredentialSlot {
    /// Slot A.
    A,
    /// Slot B.
    B,
}

/// Fixed deployment-configured paths for the stable slot pair and companions.
///
/// Slot locations are stable configuration and are not part of epoch identity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlotPairPaths {
    /// Raw secret path for slot A (`0600` service credential file).
    pub slot_a_secret: PathBuf,
    /// Non-secret companion metadata path for slot A.
    pub slot_a_companion: PathBuf,
    /// Raw secret path for slot B (`0600` service credential file).
    pub slot_b_secret: PathBuf,
    /// Non-secret companion metadata path for slot B.
    pub slot_b_companion: PathBuf,
}

/// Configured NanoHost identity and deployment used to filter companion metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CredentialSelectionContext {
    /// Configured NanoHost identity id.
    pub identity_id: String,
    /// Declared deployment id.
    pub deployment_id: String,
}

/// Result of runtime credential selection at connection time.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SelectedCredential {
    /// Exactly one usable slot's material for presentation on the next attempt.
    Usable {
        /// Selected slot.
        slot: CredentialSlot,
        /// Token id from companion metadata.
        token_id: String,
        /// Issuance generation from companion metadata.
        issuance_generation: u64,
        /// Raw `okt_` secret from the selected slot.
        secret: String,
    },
    /// Both slots empty or ambiguous; the NanoHost remains non-ready.
    Empty,
}

/// Result of runtime credential selection at connection time using `SecretBuf` custody (D8).
#[derive(Debug)]
pub(crate) enum SelectedSecretCredential {
    /// Exactly one usable slot's material; secret stays in `SecretBuf` until final delivery.
    Usable {
        slot: CredentialSlot,
        token_id: String,
        issuance_generation: u64,
        secret: SecretBuf,
    },
    /// Both slots empty or ambiguous; the NanoHost remains non-ready.
    Empty,
}

/// Companion metadata on-disk projection (non-secret; no hash).
///
/// Line-oriented UTF-8 with exactly these keys, one `key=value` per line:
/// `token_id`, `issuance_generation`, `identity_id`, `deployment_id`.
/// Companion metadata is an ordering hint only; NanoCore verification remains
/// the sole authority.
pub const COMPANION_TOKEN_ID_KEY: &str = "token_id";
/// Issuance generation companion key.
pub const COMPANION_ISSUANCE_GENERATION_KEY: &str = "issuance_generation";
/// Owning NanoHost identity companion key.
pub const COMPANION_IDENTITY_ID_KEY: &str = "identity_id";
/// Declared deployment companion key.
pub const COMPANION_DEPLOYMENT_ID_KEY: &str = "deployment_id";

/// Required file mode for file-backed secret and companion material.
const REQUIRED_FILE_MODE: u32 = 0o600;

/// Parsed non-secret companion fields used for usability and ordering.
#[derive(Debug, Clone, PartialEq, Eq)]
struct CompanionMetadata {
    token_id: String,
    issuance_generation: u64,
    identity_id: String,
    deployment_id: String,
}

/// Usable material loaded from exactly one declared slot under `SecretBuf` custody (D8).
#[derive(Debug)]
struct UsableSlotMaterial {
    slot: CredentialSlot,
    token_id: String,
    issuance_generation: u64,
    secret: SecretBuf,
}

/// Reads both declared slots and returns only the usable higher-generation
/// credential inside `SecretBuf` (D8). Unselected or mismatched slot secrets are
/// synchronously zeroed on drop.
pub(crate) fn select_usable_credential_secret(
    paths: &SlotPairPaths,
    context: &CredentialSelectionContext,
) -> SelectedSecretCredential {
    let Ok(_lock) = SlotPairLock::acquire(paths) else {
        return SelectedSecretCredential::Empty;
    };
    #[cfg(unix)]
    let service_uid = unsafe { libc::geteuid() };
    #[cfg(not(unix))]
    let service_uid = 0;
    let slot_a = load_usable_slot(
        CredentialSlot::A,
        &paths.slot_a_secret,
        &paths.slot_a_companion,
        context,
        service_uid,
    );
    let slot_b = load_usable_slot(
        CredentialSlot::B,
        &paths.slot_b_secret,
        &paths.slot_b_companion,
        context,
        service_uid,
    );
    select_from_usable_slots(slot_a, slot_b)
}

// L4-DELETE: superseded by `select_usable_credential_secret` returning `SecretBuf`
/// Reads both declared slots and returns only the usable higher-generation
/// credential for the configured identity and deployment.
///
/// Selection rules (accepted owner):
/// - Read only the two declared slot paths; search nowhere else.
/// - A slot is usable only when its secret and companion are regular non-link
///   files owned by the effective service user with mode exactly `0600`,
///   companion metadata parses, identity/deployment match context, and
///   the secret is raw `okt_` material.
/// - Missing, malformed, wrong-identity, wrong-deployment, or
///   generation-ambiguous companion metadata is treated as empty for that slot.
/// - Generation comes only from companion metadata, never mtime, filename, or
///   content length.
/// - When two usable slots share the same generation, the result is `Empty`.
/// - This function does not fall back to the other slot after a later
///   authentication rejection; callers present at most the selected material.
pub fn select_usable_credential(
    paths: &SlotPairPaths,
    context: &CredentialSelectionContext,
) -> SelectedCredential {
    match select_usable_credential_secret(paths, context) {
        SelectedSecretCredential::Empty => SelectedCredential::Empty,
        SelectedSecretCredential::Usable {
            slot,
            token_id,
            issuance_generation,
            secret,
        } => {
            let Ok(sealed) = secret.seal_for_delivery() else {
                return SelectedCredential::Empty;
            };
            let Ok(text) = sealed.as_str() else {
                return SelectedCredential::Empty;
            };
            SelectedCredential::Usable {
                slot,
                token_id,
                issuance_generation,
                secret: text.to_owned(),
            }
        }
    }
}

/// Chooses among at most two independently loaded usable slots.
/// Any unselected slot's `SecretBuf` drops immediately and zeroes synchronously.
fn select_from_usable_slots(
    slot_a: Option<UsableSlotMaterial>,
    slot_b: Option<UsableSlotMaterial>,
) -> SelectedSecretCredential {
    match (slot_a, slot_b) {
        (None, None) => SelectedSecretCredential::Empty,
        (Some(only), None) | (None, Some(only)) => SelectedSecretCredential::Usable {
            slot: only.slot,
            token_id: only.token_id,
            issuance_generation: only.issuance_generation,
            secret: only.secret,
        },
        (Some(a), Some(b)) => {
            if a.issuance_generation == b.issuance_generation {
                SelectedSecretCredential::Empty
            } else if a.issuance_generation > b.issuance_generation {
                SelectedSecretCredential::Usable {
                    slot: a.slot,
                    token_id: a.token_id,
                    issuance_generation: a.issuance_generation,
                    secret: a.secret,
                }
            } else {
                SelectedSecretCredential::Usable {
                    slot: b.slot,
                    token_id: b.token_id,
                    issuance_generation: b.issuance_generation,
                    secret: b.secret,
                }
            }
        }
    }
}

/// Loads one declared slot; any usability failure yields `None` (empty) and zeroes the secret.
fn load_usable_slot(
    slot: CredentialSlot,
    secret_path: &Path,
    companion_path: &Path,
    context: &CredentialSelectionContext,
    service_uid: u32,
) -> Option<UsableSlotMaterial> {
    let secret = read_service_slot_secret(secret_path, service_uid)?;
    let valid_secret = secret
        .with_unsealed_bytes(usable_okt_secret_bytes)
        .unwrap_or(false);
    if !valid_secret {
        return None;
    }
    let companion =
        parse_companion_metadata(&read_service_slot_file(companion_path, service_uid)?)?;
    if companion.identity_id != context.identity_id
        || companion.deployment_id != context.deployment_id
    {
        return None;
    }
    Some(UsableSlotMaterial {
        slot,
        token_id: companion.token_id,
        issuance_generation: companion.issuance_generation,
        secret,
    })
}

/// Opens only the declared regular service-owned `0600` inode and reads secret bytes into `SecretBuf`.
fn read_service_slot_secret(path: &Path, service_uid: u32) -> Option<SecretBuf> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let mut file = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open(path)
            .ok()?;
        let metadata = file.metadata().ok()?;
        if !metadata.is_file()
            || metadata.uid() != service_uid
            || metadata.mode() & 0o7777 != REQUIRED_FILE_MODE
        {
            return None;
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).ok()?;
        Some(SecretBuf::new(bytes))
    }
    #[cfg(not(unix))]
    {
        let _ = (path, service_uid);
        None
    }
}

/// Opens only the declared regular service-owned `0600` inode and reads non-secret companion UTF-8.
///
/// No-follow opening prevents path substitution from redirecting the read. Nonblocking
/// opening lets non-regular entries such as FIFOs fail validation without waiting for a writer.
fn read_service_slot_file(path: &Path, service_uid: u32) -> Option<String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let mut file = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open(path)
            .ok()?;
        let metadata = file.metadata().ok()?;
        if !metadata.is_file()
            || metadata.uid() != service_uid
            || metadata.mode() & 0o7777 != REQUIRED_FILE_MODE
        {
            return None;
        }
        let mut contents = String::new();
        file.read_to_string(&mut contents).ok()?;
        Some(contents)
    }
    #[cfg(not(unix))]
    {
        let _ = (path, service_uid);
        None
    }
}

/// Returns whether `secret` bytes form one presentable raw `okt_` token.
fn usable_okt_secret_bytes(secret: &[u8]) -> bool {
    let Some(body) = secret.strip_prefix(b"okt_") else {
        return false;
    };
    !body.is_empty() && secret.iter().all(|byte| byte.is_ascii_graphic())
}

/// Parses the frozen std-only companion projection.
fn parse_companion_metadata(contents: &str) -> Option<CompanionMetadata> {
    let mut token_id: Option<String> = None;
    let mut issuance_generation: Option<u64> = None;
    let mut identity_id: Option<String> = None;
    let mut deployment_id: Option<String> = None;

    for line in contents.lines() {
        if line.is_empty() {
            continue;
        }
        let (key, value) = line.split_once('=')?;
        match key {
            COMPANION_TOKEN_ID_KEY => {
                if token_id.is_some() || value.is_empty() {
                    return None;
                }
                token_id = Some(value.to_string());
            }
            COMPANION_ISSUANCE_GENERATION_KEY => {
                if issuance_generation.is_some() {
                    return None;
                }
                issuance_generation = Some(value.parse().ok()?);
            }
            COMPANION_IDENTITY_ID_KEY => {
                if identity_id.is_some() || value.is_empty() {
                    return None;
                }
                identity_id = Some(value.to_string());
            }
            COMPANION_DEPLOYMENT_ID_KEY => {
                if deployment_id.is_some() || value.is_empty() {
                    return None;
                }
                deployment_id = Some(value.to_string());
            }
            _ => return None,
        }
    }

    Some(CompanionMetadata {
        token_id: token_id?,
        issuance_generation: issuance_generation?,
        identity_id: identity_id?,
        deployment_id: deployment_id?,
    })
}

/// Material written once into a named execution-host credential slot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlotWriteMaterial {
    /// Durable Token id recorded in companion metadata.
    pub token_id: String,
    /// Issuance generation recorded in companion metadata.
    pub issuance_generation: u64,
    /// Owning NanoHost identity id.
    pub identity_id: String,
    /// Declared deployment id.
    pub deployment_id: String,
    /// Raw `okt_` secret written to the slot secret file.
    pub secret: String,
}

/// Error returned when a named slot write cannot be proved.
#[derive(Debug)]
pub struct SlotWriteError {
    /// Stable failure reason without secret material.
    pub message: String,
}

impl std::fmt::Display for SlotWriteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for SlotWriteError {}

/// Material written once into a named execution-host credential slot under `SecretBuf` custody (D8).
#[derive(Debug)]
pub(crate) struct SlotSecretWriteMaterial {
    /// Durable Token id recorded in companion metadata.
    pub token_id: String,
    /// Issuance generation recorded in companion metadata.
    pub issuance_generation: u64,
    /// Owning NanoHost identity id.
    pub identity_id: String,
    /// Declared deployment id.
    pub deployment_id: String,
    /// Raw `okt_` secret held in `SecretBuf` until the final delivery gate.
    pub secret: SecretBuf,
}

/// Writes raw `SecretBuf` and companion metadata into one declared slot at mode `0600` using
/// `StagedTempDir` staging (D8).
///
/// Validates the unsealed secret before sealing, seals only at final delivery (zeroing the
/// `SecretBuf` and dropping `SealedSecret` immediately after writing), and schedules each
/// `StagedTempDir` on `cleanup_handle` off-loop when running inside an attempt (or removes
/// them synchronously when `cleanup_handle` is `None`).
pub(crate) fn write_credential_slot_secret(
    paths: &SlotPairPaths,
    slot: CredentialSlot,
    material: SlotSecretWriteMaterial,
    cleanup_handle: Option<&AttemptHandle>,
) -> Result<Vec<JoinTicket>, SlotWriteError> {
    if material.issuance_generation == 0 {
        return Err(SlotWriteError {
            message: "credential slot write requires a positive issuance generation".to_string(),
        });
    }
    match material.secret.with_unsealed_bytes(usable_okt_secret_bytes) {
        Ok(true) => {}
        Ok(false) => {
            return Err(SlotWriteError {
                message: "credential slot write requires raw okt_ secret material".to_string(),
            });
        }
        Err(SecretBufError::Zeroed) => {
            return Err(SlotWriteError {
                message: "credential slot secret was zeroed before delivery".to_string(),
            });
        }
        Err(SecretBufError::AlreadySealed) => {
            return Err(SlotWriteError {
                message: "credential slot secret was already sealed".to_string(),
            });
        }
    }

    let (secret_path, companion_path) = match slot {
        CredentialSlot::A => (&paths.slot_a_secret, &paths.slot_a_companion),
        CredentialSlot::B => (&paths.slot_b_secret, &paths.slot_b_companion),
    };
    let companion = format!(
        "{COMPANION_TOKEN_ID_KEY}={}\n\
         {COMPANION_ISSUANCE_GENERATION_KEY}={}\n\
         {COMPANION_IDENTITY_ID_KEY}={}\n\
         {COMPANION_DEPLOYMENT_ID_KEY}={}\n",
        material.token_id,
        material.issuance_generation,
        material.identity_id,
        material.deployment_id
    );

    #[cfg(unix)]
    {
        let companion_staged = stage_mode_0600_bytes(companion_path, companion.as_bytes())
            .map_err(|message| SlotWriteError { message })?;
        // Seal strictly at the final delivery gate; source `SecretBuf` is zeroed simultaneously.
        let sealed = match material.secret.seal_for_delivery() {
            Ok(sealed) => sealed,
            Err(err) => {
                let _ =
                    cleanup_stage_dirs(vec![companion_staged.into_cleanup_stage()], cleanup_handle);
                return Err(SlotWriteError {
                    message: format!("credential slot secret unavailable at delivery: {err}"),
                });
            }
        };
        let secret_staged = match stage_mode_0600_bytes(secret_path, sealed.as_bytes()) {
            Ok(staged) => {
                drop(sealed);
                staged
            }
            Err(message) => {
                drop(sealed);
                let _ =
                    cleanup_stage_dirs(vec![companion_staged.into_cleanup_stage()], cleanup_handle);
                return Err(SlotWriteError { message });
            }
        };
        let (publish_result, cleanup_dirs) = publish_staged_pair(
            paths,
            secret_path,
            secret_staged,
            companion_path,
            companion_staged,
        );
        let tickets = cleanup_stage_dirs(cleanup_dirs, cleanup_handle);
        publish_result?;
        Ok(tickets)
    }
    #[cfg(not(unix))]
    {
        let _ = (secret_path, companion_path, companion, cleanup_handle);
        Err(SlotWriteError {
            message: "credential slot write requires unix 0600 file semantics".to_string(),
        })
    }
}

#[cfg(unix)]
fn cleanup_stage_dirs(
    stages: Vec<StagedTempDir>,
    cleanup_handle: Option<&AttemptHandle>,
) -> Vec<JoinTicket> {
    let mut tickets = Vec::new();
    for stage in stages {
        if let Some(handle) = cleanup_handle {
            if let Some(ticket) = handle.cleanup(stage) {
                tickets.push(ticket);
            }
        } else {
            let _ = stage.remove_now();
        }
    }
    tickets
}

// L4-DELETE: superseded by `write_credential_slot_secret` taking `SlotSecretWriteMaterial` (`SecretBuf`)
/// Writes raw secret and companion metadata into one declared slot at mode `0600`.
///
/// This is the execution-host same-owner delivery surface that matches
/// `select_usable_credential` readability rules. Callers that cannot prove the
/// write MUST leave the Token unusable.
///
/// # Errors
///
/// Returns [`SlotWriteError`] when the secret is not `okt_` material or either
/// file write / mode set fails.
pub fn write_credential_slot(
    paths: &SlotPairPaths,
    slot: CredentialSlot,
    material: &SlotWriteMaterial,
) -> Result<(), SlotWriteError> {
    if !material.secret.starts_with("okt_") || material.secret.is_empty() {
        return Err(SlotWriteError {
            message: "credential slot write requires raw okt_ secret material".to_string(),
        });
    }
    write_credential_slot_secret(
        paths,
        slot,
        SlotSecretWriteMaterial {
            token_id: material.token_id.clone(),
            issuance_generation: material.issuance_generation,
            identity_id: material.identity_id.clone(),
            deployment_id: material.deployment_id.clone(),
            secret: SecretBuf::from_string(material.secret.clone()),
        },
        None,
    )?;
    Ok(())
}

/// Publishes a staged secret and companion as one pair, returning their `StagedTempDir`s
/// for off-loop or synchronous cleanup regardless of success or failure.
///
/// The process-shared slot lock covers companion invalidation and both renames.
/// The old companion is removed before the secret is replaced, so a writer that
/// dies between the renames leaves a secret with no valid companion. A reader
/// treats that slot as unusable. Failure to remove the old companion happens
/// before the secret is touched.
#[cfg(unix)]
fn publish_staged_pair(
    paths: &SlotPairPaths,
    secret_path: &Path,
    mut secret_staged: StagedSlotFile,
    companion_path: &Path,
    mut companion_staged: StagedSlotFile,
) -> (Result<(), SlotWriteError>, Vec<StagedTempDir>) {
    let result = (|| {
        let _lock = SlotPairLock::acquire(paths)?;
        before_companion_invalidation();
        remove_published_file(companion_path)?;
        secret_staged
            .publish(secret_path)
            .map_err(|message| SlotWriteError { message })?;
        between_pair_publication();
        if companion_publication_rejected() {
            remove_published_file(secret_path)?;
            return Err(SlotWriteError {
                message: "credential companion publication failed".to_string(),
            });
        }
        if let Err(message) = companion_staged.publish(companion_path) {
            remove_published_file(secret_path)?;
            return Err(SlotWriteError { message });
        }
        Ok(())
    })();
    (
        result,
        vec![
            secret_staged.into_cleanup_stage(),
            companion_staged.into_cleanup_stage(),
        ],
    )
}

fn before_companion_invalidation() {
    #[cfg(all(test, unix))]
    tests::before_companion_invalidation();
}

fn between_pair_publication() {
    #[cfg(all(test, unix))]
    tests::between_pair_publication();
}

fn companion_publication_rejected() -> bool {
    #[cfg(all(test, unix))]
    {
        tests::companion_publication_rejected()
    }
    #[cfg(not(all(test, unix)))]
    {
        false
    }
}

/// Removes one published slot file. Absence is success; any other error is returned.
fn remove_published_file(path: &Path) -> Result<(), SlotWriteError> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(SlotWriteError {
            message: format!("credential slot cleanup failed: {error}"),
        }),
    }
}

/// Service state directory that stays writable when the credential sink is not.
///
/// This is the same durable NanoHost directory as the rebuild-fence marker. The
/// slot lock lives here so selection does not need to create a file beside the
/// credential sink, which may be a read-only facility or bind mount.
const NANOHOST_STATE_DIRECTORY: &str = "/var/lib/openkit/nanohost";

/// Stable lock file name. The file is created once and never replaced or removed.
const CREDENTIAL_SLOT_LOCK_FILE_NAME: &str = ".nanohost-credential-slot.lock";

/// Directory that owns the shared slot lock for this process.
///
/// Production uses [`NANOHOST_STATE_DIRECTORY`]. Tests use one private directory
/// under the temp dir so they never create the lock on the host state root.
fn credential_slot_lock_directory() -> PathBuf {
    #[cfg(test)]
    {
        std::env::temp_dir().join("nanohost-credential-slot-lock")
    }
    #[cfg(not(test))]
    {
        PathBuf::from(NANOHOST_STATE_DIRECTORY)
    }
}

/// Exclusive lock on the stable service-state slot file.
///
/// Delivery, clearing, and runtime selection in any process take this same
/// mode-`0600` file. The credential sink directory is not used and is not made
/// writable. A caller that cannot take the lock must not read or publish a slot.
struct SlotPairLock {
    file: File,
}

impl SlotPairLock {
    fn acquire(paths: &SlotPairPaths) -> Result<Self, SlotWriteError> {
        // The guarded pair identifies the operation. The lock file does not
        // live beside those paths.
        let _ = paths;
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            use std::os::unix::io::AsRawFd;
            let directory = credential_slot_lock_directory();
            fs::create_dir_all(&directory).map_err(|error| SlotWriteError {
                message: error.to_string(),
            })?;
            let lock_path = directory.join(CREDENTIAL_SLOT_LOCK_FILE_NAME);
            let file = fs::OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .mode(REQUIRED_FILE_MODE)
                .open(&lock_path)
                .map_err(|error| SlotWriteError {
                    message: error.to_string(),
                })?;
            let mut permissions = file
                .metadata()
                .map_err(|error| SlotWriteError {
                    message: error.to_string(),
                })?
                .permissions();
            permissions.set_mode(REQUIRED_FILE_MODE);
            fs::set_permissions(&lock_path, permissions).map_err(|error| SlotWriteError {
                message: error.to_string(),
            })?;
            let locked = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) };
            if locked != 0 {
                Err(SlotWriteError {
                    message: std::io::Error::last_os_error().to_string(),
                })
            } else {
                Ok(Self { file })
            }
        }
        #[cfg(not(unix))]
        {
            let _ = paths;
            Err(SlotWriteError {
                message: "credential slot lock requires unix flock".to_string(),
            })
        }
    }
}

impl Drop for SlotPairLock {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::unix::io::AsRawFd;
            unsafe {
                libc::flock(self.file.as_raw_fd(), libc::LOCK_UN);
            }
        }
    }
}

/// A mode-`0600` file staged inside an owner-private `StagedTempDir` that becomes the
/// destination only after [`StagedSlotFile::publish`].
#[cfg(unix)]
struct StagedSlotFile {
    dir: StagedTempDir,
    file_name: String,
}

#[cfg(unix)]
impl StagedSlotFile {
    fn publish(&mut self, path: &Path) -> Result<(), String> {
        self.dir
            .publish_file(&self.file_name, path)
            .map_err(|error| error.to_string())
    }

    fn into_cleanup_stage(self) -> StagedTempDir {
        self.dir
    }
}

/// Stages bytes in a new mode-`0600` file inside a `StagedTempDir` beside `path` without
/// publishing it.
///
/// An existing inode is not truncated in place, so a permissive mode cannot
/// observe the new bytes before the mode is `0600`.
#[cfg(unix)]
fn stage_mode_0600_bytes(path: &Path, bytes: &[u8]) -> Result<StagedSlotFile, String> {
    use std::os::unix::fs::PermissionsExt;

    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let base_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty() && !name.contains('/') && *name != "." && *name != "..")
        .ok_or_else(|| "credential slot path has invalid file name".to_string())?;
    let dir = StagedTempDir::create(parent, ".slot-stage").map_err(|error| error.to_string())?;
    let staged_path = dir
        .stage_file(base_name, bytes)
        .map_err(|error| error.to_string())?;
    let mut permissions = fs::metadata(&staged_path)
        .map_err(|error| error.to_string())?
        .permissions();
    permissions.set_mode(REQUIRED_FILE_MODE);
    fs::set_permissions(&staged_path, permissions).map_err(|error| error.to_string())?;
    Ok(StagedSlotFile {
        dir,
        file_name: base_name.to_owned(),
    })
}

/// Clears one declared credential slot so it no longer holds usable material.
///
/// Removes the slot's secret and companion files when present. Missing paths are
/// treated as already cleared. Used after rotation cutover (clear predecessor)
/// or abort (clear successor) so exactly one slot remains usable at steady state.
///
/// # Errors
///
/// Returns [`SlotWriteError`] when an existing path cannot be removed.
pub fn clear_credential_slot(
    paths: &SlotPairPaths,
    slot: CredentialSlot,
) -> Result<(), SlotWriteError> {
    let (secret_path, companion_path) = match slot {
        CredentialSlot::A => (&paths.slot_a_secret, &paths.slot_a_companion),
        CredentialSlot::B => (&paths.slot_b_secret, &paths.slot_b_companion),
    };
    let _lock = SlotPairLock::acquire(paths)?;
    for path in [secret_path, companion_path] {
        remove_published_file(path)?;
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::SystemTime;

    thread_local! {
        static PAIR_PUBLICATION_HOOK: RefCell<Option<Box<dyn FnOnce()>>> = RefCell::new(None);
        static BEFORE_INVALIDATION_HOOK: RefCell<Option<Box<dyn FnOnce()>>> = RefCell::new(None);
        static REJECT_COMPANION_PUBLICATION: Cell<bool> = const { Cell::new(false) };
    }

    pub(super) fn between_pair_publication() {
        let hook = PAIR_PUBLICATION_HOOK.with(|hook| hook.borrow_mut().take());
        if let Some(hook) = hook {
            hook();
        }
    }

    pub(super) fn before_companion_invalidation() {
        let hook = BEFORE_INVALIDATION_HOOK.with(|hook| hook.borrow_mut().take());
        if let Some(hook) = hook {
            hook();
        }
    }

    pub(super) fn companion_publication_rejected() -> bool {
        REJECT_COMPANION_PUBLICATION.with(|flag| flag.replace(false))
    }

    fn reject_next_companion_publication() {
        REJECT_COMPANION_PUBLICATION.with(|flag| flag.set(true));
    }

    fn install_pair_publication_hook(hook: impl FnOnce() + 'static) {
        PAIR_PUBLICATION_HOOK.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
    }

    fn install_before_invalidation_hook(hook: impl FnOnce() + 'static) {
        BEFORE_INVALIDATION_HOOK.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
    }

    struct ClearPairHook;
    impl Drop for ClearPairHook {
        fn drop(&mut self) {
            PAIR_PUBLICATION_HOOK.with(|hook| {
                hook.borrow_mut().take();
            });
            BEFORE_INVALIDATION_HOOK.with(|hook| {
                hook.borrow_mut().take();
            });
            REJECT_COMPANION_PUBLICATION.with(|flag| flag.set(false));
        }
    }

    const IDENTITY: &str = "nanohost_test_identity";
    const DEPLOYMENT: &str = "deployment_test";
    const SECRET_A: &str = "okt_FAKE_ca09";
    const SECRET_B: &str = "okt_FAKE_b933";
    static FIXTURE_SEQ: AtomicU64 = AtomicU64::new(0);

    struct Fixture {
        root: PathBuf,
        paths: SlotPairPaths,
        context: CredentialSelectionContext,
    }

    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!(
                "nanohost-credential-slots-{}-{}-{}",
                std::process::id(),
                FIXTURE_SEQ.fetch_add(1, Ordering::Relaxed),
                SystemTime::now()
                    .duration_since(SystemTime::UNIX_EPOCH)
                    .expect("clock")
                    .as_nanos()
            ));
            fs::create_dir_all(&root).expect("temp slot root");
            let paths = SlotPairPaths {
                slot_a_secret: root.join("A.token"),
                slot_a_companion: root.join("A.meta"),
                slot_b_secret: root.join("B.token"),
                slot_b_companion: root.join("B.meta"),
            };
            Self {
                root,
                paths,
                context: CredentialSelectionContext {
                    identity_id: IDENTITY.to_string(),
                    deployment_id: DEPLOYMENT.to_string(),
                },
            }
        }

        fn write_companion(path: &Path, token_id: &str, generation: u64) {
            write_mode(
                path,
                0o600,
                &format!(
                    "{COMPANION_TOKEN_ID_KEY}={token_id}\n\
                     {COMPANION_ISSUANCE_GENERATION_KEY}={generation}\n\
                     {COMPANION_IDENTITY_ID_KEY}={IDENTITY}\n\
                     {COMPANION_DEPLOYMENT_ID_KEY}={DEPLOYMENT}\n"
                ),
            );
        }

        fn write_usable_slot(
            &self,
            slot: CredentialSlot,
            token_id: &str,
            generation: u64,
            secret: &str,
        ) {
            let (secret_path, companion_path) = match slot {
                CredentialSlot::A => (&self.paths.slot_a_secret, &self.paths.slot_a_companion),
                CredentialSlot::B => (&self.paths.slot_b_secret, &self.paths.slot_b_companion),
            };
            write_mode(secret_path, 0o600, secret);
            Self::write_companion(companion_path, token_id, generation);
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn write_mode(path: &Path, mode: u32, contents: &str) {
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(mode)
            .open(path)
            .expect("open credential fixture");
        file.write_all(contents.as_bytes())
            .expect("write credential fixture");
        let mut permissions = file.metadata().expect("metadata").permissions();
        permissions.set_mode(mode);
        fs::set_permissions(path, permissions).expect("chmod credential fixture");
    }

    #[test]
    fn refuses_symbolic_links_for_secret_and_companion() {
        use std::os::unix::fs::symlink;
        for companion in [false, true] {
            let fixture = Fixture::new();
            fixture.write_usable_slot(CredentialSlot::A, "tok_a", 1, SECRET_A);
            let path = if companion {
                &fixture.paths.slot_a_companion
            } else {
                &fixture.paths.slot_a_secret
            };
            let target = fixture.root.join("linked-material");
            fs::rename(path, &target).unwrap();
            symlink(target, path).unwrap();
            assert_eq!(
                select_usable_credential(&fixture.paths, &fixture.context),
                SelectedCredential::Empty
            );
        }
    }

    #[test]
    fn refuses_special_permission_bits_on_secret_and_companion() {
        for companion in [false, true] {
            let fixture = Fixture::new();
            fixture.write_usable_slot(CredentialSlot::A, "tok_a", 1, SECRET_A);
            let path = if companion {
                &fixture.paths.slot_a_companion
            } else {
                &fixture.paths.slot_a_secret
            };
            fs::set_permissions(path, fs::Permissions::from_mode(0o4600)).unwrap();
            assert_eq!(
                select_usable_credential(&fixture.paths, &fixture.context),
                SelectedCredential::Empty
            );
        }
    }

    #[test]
    fn refuses_slot_material_owned_by_another_service_account() {
        use std::os::unix::fs::MetadataExt;
        let fixture = Fixture::new();
        fixture.write_usable_slot(CredentialSlot::A, "tok_a", 1, SECRET_A);
        let actual_owner = fs::metadata(&fixture.paths.slot_a_secret).unwrap().uid();
        // Compare a real file's owner with a distinct service identity without requiring root.
        assert!(
            load_usable_slot(
                CredentialSlot::A,
                &fixture.paths.slot_a_secret,
                &fixture.paths.slot_a_companion,
                &fixture.context,
                actual_owner.wrapping_add(1)
            )
            .is_none()
        );
    }

    #[test]
    fn selects_higher_issuance_generation_when_both_slots_usable() {
        let fixture = Fixture::new();
        fixture.write_usable_slot(CredentialSlot::A, "tok_a", 1, SECRET_A);
        fixture.write_usable_slot(CredentialSlot::B, "tok_b", 2, SECRET_B);

        let selected = select_usable_credential(&fixture.paths, &fixture.context);
        assert_eq!(
            selected,
            SelectedCredential::Usable {
                slot: CredentialSlot::B,
                token_id: "tok_b".to_string(),
                issuance_generation: 2,
                secret: SECRET_B.to_string(),
            },
            "must present only the usable higher-generation slot"
        );
    }

    #[test]
    fn newline_or_bare_prefix_cannot_shadow_a_usable_lower_generation_slot() {
        let fixture = Fixture::new();
        fixture.write_usable_slot(CredentialSlot::A, "tok_a", 1, SECRET_A);
        for rejected in [
            format!("{SECRET_B}\n"),
            format!("{SECRET_B}\r\n"),
            format!("{SECRET_B} "),
            "okt_\u{0001}body".to_string(),
            "okt_".to_string(),
        ] {
            fixture.write_usable_slot(CredentialSlot::B, "tok_b", 2, &rejected);
            let selected = select_usable_credential(&fixture.paths, &fixture.context);
            assert_eq!(
                selected,
                SelectedCredential::Usable {
                    slot: CredentialSlot::A,
                    token_id: "tok_a".to_string(),
                    issuance_generation: 1,
                    secret: SECRET_A.to_string(),
                },
                "rejected secret {rejected:?} must not shadow slot A"
            );
        }
        fixture.write_usable_slot(CredentialSlot::A, "tok_only", 4, "okt_");
        fs::remove_file(&fixture.paths.slot_b_secret).unwrap();
        fs::remove_file(&fixture.paths.slot_b_companion).unwrap();
        assert_eq!(
            select_usable_credential(&fixture.paths, &fixture.context),
            SelectedCredential::Empty,
            "a bare okt_ prefix is not a presentable credential"
        );
    }

    #[test]
    fn treats_wrong_identity_or_deployment_companion_as_empty_and_uses_other_usable_slot() {
        let fixture = Fixture::new();
        fixture.write_usable_slot(CredentialSlot::A, "tok_a", 1, SECRET_A);
        write_mode(&fixture.paths.slot_b_secret, 0o600, SECRET_B);
        write_mode(
            &fixture.paths.slot_b_companion,
            0o600,
            &format!(
                "{COMPANION_TOKEN_ID_KEY}=tok_b\n\
                 {COMPANION_ISSUANCE_GENERATION_KEY}=9\n\
                 {COMPANION_IDENTITY_ID_KEY}=other_identity\n\
                 {COMPANION_DEPLOYMENT_ID_KEY}={DEPLOYMENT}\n"
            ),
        );

        let selected = select_usable_credential(&fixture.paths, &fixture.context);
        assert_eq!(
            selected,
            SelectedCredential::Usable {
                slot: CredentialSlot::A,
                token_id: "tok_a".to_string(),
                issuance_generation: 1,
                secret: SECRET_A.to_string(),
            },
            "wrong-identity companion must be empty; remaining usable slot wins"
        );

        write_mode(
            &fixture.paths.slot_b_companion,
            0o600,
            &format!(
                "{COMPANION_TOKEN_ID_KEY}=tok_b\n\
                 {COMPANION_ISSUANCE_GENERATION_KEY}=9\n\
                 {COMPANION_IDENTITY_ID_KEY}={IDENTITY}\n\
                 {COMPANION_DEPLOYMENT_ID_KEY}=other_deployment\n"
            ),
        );
        let selected = select_usable_credential(&fixture.paths, &fixture.context);
        assert_eq!(
            selected,
            SelectedCredential::Usable {
                slot: CredentialSlot::A,
                token_id: "tok_a".to_string(),
                issuance_generation: 1,
                secret: SECRET_A.to_string(),
            },
            "wrong-deployment companion must be empty; remaining usable slot wins"
        );
    }

    #[test]
    fn treats_missing_malformed_or_ambiguous_generation_as_empty() {
        let fixture = Fixture::new();
        fixture.write_usable_slot(CredentialSlot::A, "tok_a", 3, SECRET_A);

        // Missing companion on B with a secret present → B empty; A wins.
        write_mode(&fixture.paths.slot_b_secret, 0o600, SECRET_B);
        let selected = select_usable_credential(&fixture.paths, &fixture.context);
        assert_eq!(
            selected,
            SelectedCredential::Usable {
                slot: CredentialSlot::A,
                token_id: "tok_a".to_string(),
                issuance_generation: 3,
                secret: SECRET_A.to_string(),
            },
            "missing companion metadata must treat the slot as empty"
        );

        // Malformed companion on B.
        write_mode(
            &fixture.paths.slot_b_companion,
            0o600,
            "not-valid-companion\n",
        );
        let selected = select_usable_credential(&fixture.paths, &fixture.context);
        assert_eq!(
            selected,
            SelectedCredential::Usable {
                slot: CredentialSlot::A,
                token_id: "tok_a".to_string(),
                issuance_generation: 3,
                secret: SECRET_A.to_string(),
            },
            "malformed companion metadata must treat the slot as empty"
        );

        // Equal generations on two usable slots → ambiguous → Empty.
        fixture.write_usable_slot(CredentialSlot::B, "tok_b", 3, SECRET_B);
        let selected = select_usable_credential(&fixture.paths, &fixture.context);
        assert_eq!(
            selected,
            SelectedCredential::Empty,
            "equal issuance generations across two usable slots are generation-ambiguous"
        );
    }

    #[test]
    fn resolves_generation_from_companion_metadata_not_filename_or_length() {
        let fixture = Fixture::new();
        // Paths are the fixed declared pair (filename must not imply generation).
        // The lower-generation secret is intentionally longer so content length
        // cannot be used as a generation proxy. mtime is not an input to the
        // accepted selection rule and MUST NOT be consulted by the builder.
        fixture.write_usable_slot(CredentialSlot::A, "tok_a", 5, SECRET_A);
        fixture.write_usable_slot(
            CredentialSlot::B,
            "tok_b",
            1,
            &format!("{SECRET_B}_padded_length_must_not_imply_generation"),
        );

        let selected = select_usable_credential(&fixture.paths, &fixture.context);
        assert_eq!(
            selected,
            SelectedCredential::Usable {
                slot: CredentialSlot::A,
                token_id: "tok_a".to_string(),
                issuance_generation: 5,
                secret: SECRET_A.to_string(),
            },
            "generation must come from companion metadata, not filename or content length"
        );
    }

    #[test]
    fn treats_non_0600_secret_or_companion_as_unusable() {
        let fixture = Fixture::new();
        fixture.write_usable_slot(CredentialSlot::A, "tok_a", 1, SECRET_A);
        write_mode(&fixture.paths.slot_b_secret, 0o644, SECRET_B);
        Fixture::write_companion(&fixture.paths.slot_b_companion, "tok_b", 9);

        let selected = select_usable_credential(&fixture.paths, &fixture.context);
        assert_eq!(
            selected,
            SelectedCredential::Usable {
                slot: CredentialSlot::A,
                token_id: "tok_a".to_string(),
                issuance_generation: 1,
                secret: SECRET_A.to_string(),
            },
            "wrong-mode secret must be unusable even with higher companion generation"
        );

        write_mode(&fixture.paths.slot_b_secret, 0o600, SECRET_B);
        write_mode(
            &fixture.paths.slot_b_companion,
            0o644,
            &format!(
                "{COMPANION_TOKEN_ID_KEY}=tok_b\n\
                 {COMPANION_ISSUANCE_GENERATION_KEY}=9\n\
                 {COMPANION_IDENTITY_ID_KEY}={IDENTITY}\n\
                 {COMPANION_DEPLOYMENT_ID_KEY}={DEPLOYMENT}\n"
            ),
        );
        let selected = select_usable_credential(&fixture.paths, &fixture.context);
        assert_eq!(
            selected,
            SelectedCredential::Usable {
                slot: CredentialSlot::A,
                token_id: "tok_a".to_string(),
                issuance_generation: 1,
                secret: SECRET_A.to_string(),
            },
            "wrong-mode companion must be unusable"
        );
    }

    #[test]
    fn returns_empty_when_both_slots_absent() {
        let fixture = Fixture::new();
        let selected = select_usable_credential(&fixture.paths, &fixture.context);
        assert_eq!(
            selected,
            SelectedCredential::Empty,
            "both slots empty keeps the NanoHost non-ready"
        );
    }

    #[test]
    fn does_not_consult_material_outside_the_declared_slot_pair() {
        let fixture = Fixture::new();
        fixture.write_usable_slot(CredentialSlot::A, "tok_a", 1, SECRET_A);

        // Higher-generation decoy beside the declared pair must be ignored.
        let decoy_secret = fixture.root.join("C.token");
        let decoy_companion = fixture.root.join("C.meta");
        write_mode(&decoy_secret, 0o600, SECRET_B);
        Fixture::write_companion(&decoy_companion, "tok_decoy", 99);

        let selected = select_usable_credential(&fixture.paths, &fixture.context);
        assert_eq!(
            selected,
            SelectedCredential::Usable {
                slot: CredentialSlot::A,
                token_id: "tok_a".to_string(),
                issuance_generation: 1,
                secret: SECRET_A.to_string(),
            },
            "selection must not search outside the two declared slots"
        );
    }

    #[test]
    fn write_credential_slot_proves_named_slot_and_companion_at_declared_paths() {
        let fixture = Fixture::new();
        write_credential_slot(
            &fixture.paths,
            CredentialSlot::A,
            &SlotWriteMaterial {
                token_id: "tok_written".to_string(),
                issuance_generation: 7,
                identity_id: IDENTITY.to_string(),
                deployment_id: DEPLOYMENT.to_string(),
                secret: SECRET_A.to_string(),
            },
        )
        .expect("named slot write must succeed");

        let selected = select_usable_credential(&fixture.paths, &fixture.context);
        assert_eq!(
            selected,
            SelectedCredential::Usable {
                slot: CredentialSlot::A,
                token_id: "tok_written".to_string(),
                issuance_generation: 7,
                secret: SECRET_A.to_string(),
            },
            "write helper must install secret+companion selectable at the declared A path"
        );
        assert_eq!(
            fs::metadata(&fixture.paths.slot_a_secret)
                .expect("secret metadata")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(&fixture.paths.slot_a_companion)
                .expect("companion metadata")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }

    #[test]
    fn write_credential_slot_replaces_a_permissive_inode_instead_of_truncating_it() {
        use std::os::unix::fs::MetadataExt;

        let fixture = Fixture::new();
        write_mode(&fixture.paths.slot_a_secret, 0o644, "visible-before-write");
        let previous = fs::metadata(&fixture.paths.slot_a_secret).expect("existing secret");
        assert_eq!(previous.permissions().mode() & 0o777, 0o644);
        write_credential_slot(
            &fixture.paths,
            CredentialSlot::A,
            &SlotWriteMaterial {
                token_id: "tok_replaced".to_string(),
                issuance_generation: 3,
                identity_id: IDENTITY.to_string(),
                deployment_id: DEPLOYMENT.to_string(),
                secret: SECRET_A.to_string(),
            },
        )
        .expect("atomic slot write");
        let current = fs::metadata(&fixture.paths.slot_a_secret).expect("replaced secret");
        assert_ne!(
            current.ino(),
            previous.ino(),
            "the permissive inode must not receive the new secret bytes"
        );
        assert_eq!(current.permissions().mode() & 0o777, 0o600);
        assert_eq!(
            fs::read_to_string(&fixture.paths.slot_a_secret).unwrap(),
            SECRET_A
        );
    }

    #[test]
    fn clear_credential_slot_leaves_exactly_one_usable_slot_after_cutover() {
        let fixture = Fixture::new();
        write_credential_slot(
            &fixture.paths,
            CredentialSlot::A,
            &SlotWriteMaterial {
                token_id: "tok_pred".to_string(),
                issuance_generation: 1,
                identity_id: IDENTITY.to_string(),
                deployment_id: DEPLOYMENT.to_string(),
                secret: SECRET_A.to_string(),
            },
        )
        .expect("predecessor slot write");
        write_credential_slot(
            &fixture.paths,
            CredentialSlot::B,
            &SlotWriteMaterial {
                token_id: "tok_succ".to_string(),
                issuance_generation: 2,
                identity_id: IDENTITY.to_string(),
                deployment_id: DEPLOYMENT.to_string(),
                secret: SECRET_B.to_string(),
            },
        )
        .expect("successor slot write");

        clear_credential_slot(&fixture.paths, CredentialSlot::A)
            .expect("predecessor clear after cutover");

        let selected = select_usable_credential(&fixture.paths, &fixture.context);
        assert_eq!(
            selected,
            SelectedCredential::Usable {
                slot: CredentialSlot::B,
                token_id: "tok_succ".to_string(),
                issuance_generation: 2,
                secret: SECRET_B.to_string(),
            },
            "after cutover clear, exactly the successor slot remains usable"
        );
        assert!(!fixture.paths.slot_a_secret.exists());
        assert!(!fixture.paths.slot_a_companion.exists());
    }

    #[test]
    fn incomplete_companion_publication_leaves_the_old_slot_unusable() {
        let _clear = ClearPairHook;
        let fixture = Fixture::new();
        fixture.write_usable_slot(CredentialSlot::A, "old-token", 1, SECRET_A);
        reject_next_companion_publication();
        let error = write_credential_slot(
            &fixture.paths,
            CredentialSlot::A,
            &SlotWriteMaterial {
                token_id: "new-token".to_string(),
                issuance_generation: 2,
                identity_id: IDENTITY.to_string(),
                deployment_id: DEPLOYMENT.to_string(),
                secret: "okt_testc".to_string(),
            },
        )
        .expect_err("companion publication must fail");
        assert_eq!(error.message, "credential companion publication failed");
        assert_eq!(
            select_usable_credential(&fixture.paths, &fixture.context),
            SelectedCredential::Empty
        );
        assert!(!fixture.paths.slot_a_secret.exists());
    }

    fn paths_under(root: &Path) -> SlotPairPaths {
        SlotPairPaths {
            slot_a_secret: root.join("A.token"),
            slot_a_companion: root.join("A.meta"),
            slot_b_secret: root.join("B.token"),
            slot_b_companion: root.join("B.meta"),
        }
    }

    fn test_context() -> CredentialSelectionContext {
        CredentialSelectionContext {
            identity_id: IDENTITY.to_string(),
            deployment_id: DEPLOYMENT.to_string(),
        }
    }

    fn replacement_material() -> SlotWriteMaterial {
        SlotWriteMaterial {
            token_id: "new-token".to_string(),
            issuance_generation: 2,
            identity_id: IDENTITY.to_string(),
            deployment_id: DEPLOYMENT.to_string(),
            secret: "okt_testc".to_string(),
        }
    }

    fn spawn_slot_child(test_name: &str, role: &str, root: &Path) -> std::process::Child {
        std::process::Command::new(std::env::current_exe().expect("test executable"))
            .arg(test_name)
            .arg("--exact")
            .env("NANOHOS_SLOT_CHILD", role)
            .env("NANOHOS_SLOT_DIR", root)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("slot child")
    }

    #[test]
    fn cross_process_selector_between_renames_waits_for_the_complete_pair() {
        if std::env::var("NANOHOS_SLOT_CHILD").ok().as_deref() == Some("select") {
            let root = PathBuf::from(std::env::var("NANOHOS_SLOT_DIR").expect("slot dir"));
            let paths = paths_under(&root);
            fs::write(root.join("child-entered"), b"1").expect("child entered");
            let selected = select_usable_credential(&paths, &test_context());
            let line = match selected {
                SelectedCredential::Usable { token_id, .. } => format!("token={token_id}"),
                SelectedCredential::Empty => "empty".to_string(),
            };
            fs::write(root.join("child-result"), line).expect("child result");
            return;
        }
        let _clear = ClearPairHook;
        let fixture = Fixture::new();
        fixture.write_usable_slot(CredentialSlot::A, "old-token", 1, SECRET_A);
        let root = fixture.root.clone();
        let child_slot = Arc::new(Mutex::new(None));
        let child_for_hook = Arc::clone(&child_slot);
        let hook_root = root.clone();
        install_pair_publication_hook(move || {
            let child = spawn_slot_child(
                "credential_slots::tests::cross_process_selector_between_renames_waits_for_the_complete_pair",
                "select",
                &hook_root,
            );
            *child_for_hook
                .lock()
                .unwrap_or_else(|error| error.into_inner()) = Some(child);
            while !hook_root.join("child-entered").is_file() {
                std::thread::yield_now();
            }
        });
        write_credential_slot(&fixture.paths, CredentialSlot::A, &replacement_material())
            .expect("complete pair publication");
        let mut child = child_slot
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take()
            .expect("selector child");
        let status = child.wait().expect("selector wait");
        assert!(status.success());
        assert_eq!(
            fs::read_to_string(root.join("child-result")).expect("selector result"),
            "token=new-token"
        );
    }

    #[test]
    fn read_only_parent_blocks_publication_before_the_secret_is_replaced() {
        let _clear = ClearPairHook;
        let fixture = Fixture::new();
        fixture.write_usable_slot(CredentialSlot::A, "old-token", 1, SECRET_A);
        let root = fixture.root.clone();
        struct RestoreMode(PathBuf);
        impl Drop for RestoreMode {
            fn drop(&mut self) {
                let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o755));
            }
        }
        let _restore = RestoreMode(root.clone());
        install_before_invalidation_hook(move || {
            fs::set_permissions(&root, fs::Permissions::from_mode(0o555))
                .expect("read-only parent");
        });
        let error =
            write_credential_slot(&fixture.paths, CredentialSlot::A, &replacement_material())
                .expect_err("cleanup must fail before secret replacement");
        assert!(error.message.contains("credential slot cleanup failed"));
        assert_eq!(
            fs::read_to_string(&fixture.paths.slot_a_secret).expect("old secret"),
            SECRET_A
        );
        assert!(
            fs::read_to_string(&fixture.paths.slot_a_companion)
                .expect("old companion")
                .contains("token_id=old-token")
        );
        assert_eq!(
            select_usable_credential(&fixture.paths, &fixture.context),
            SelectedCredential::Usable {
                slot: CredentialSlot::A,
                token_id: "old-token".to_string(),
                issuance_generation: 1,
                secret: SECRET_A.to_string(),
            }
        );
    }

    #[test]
    fn writer_exit_between_renames_leaves_the_slot_unusable() {
        if std::env::var("NANOHOS_SLOT_CHILD").ok().as_deref() == Some("die") {
            let root = PathBuf::from(std::env::var("NANOHOS_SLOT_DIR").expect("slot dir"));
            let paths = paths_under(&root);
            install_pair_publication_hook(|| std::process::exit(0));
            let _ = write_credential_slot(&paths, CredentialSlot::A, &replacement_material());
            std::process::exit(2);
        }
        let fixture = Fixture::new();
        fixture.write_usable_slot(CredentialSlot::A, "old-token", 1, SECRET_A);
        let mut child = spawn_slot_child(
            "credential_slots::tests::writer_exit_between_renames_leaves_the_slot_unusable",
            "die",
            &fixture.root,
        );
        let status = child.wait().expect("writer wait");
        assert!(status.success());
        assert_eq!(
            select_usable_credential(&fixture.paths, &fixture.context),
            SelectedCredential::Empty
        );
        assert!(
            !fixture.paths.slot_a_companion.exists(),
            "the old companion must not remain beside the replaced secret"
        );
    }

    #[test]
    fn read_only_directory_slot_without_sidecar_stays_usable() {
        let fixture = Fixture::new();
        fixture.write_usable_slot(CredentialSlot::A, "kept-token", 1, SECRET_A);
        let sidecar = fixture.root.join(CREDENTIAL_SLOT_LOCK_FILE_NAME);
        assert!(
            !sidecar.exists(),
            "the credential directory starts without a sidecar lock"
        );
        struct RestoreMode(PathBuf);
        impl Drop for RestoreMode {
            fn drop(&mut self) {
                let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o755));
            }
        }
        let _restore = RestoreMode(fixture.root.clone());
        fs::set_permissions(&fixture.root, fs::Permissions::from_mode(0o500))
            .expect("read-only credential directory");

        assert_eq!(
            select_usable_credential(&fixture.paths, &fixture.context),
            SelectedCredential::Usable {
                slot: CredentialSlot::A,
                token_id: "kept-token".to_string(),
                issuance_generation: 1,
                secret: SECRET_A.to_string(),
            }
        );
        assert!(
            !sidecar.exists(),
            "selection must not create a lock in the credential directory"
        );
        let lock = credential_slot_lock_directory().join(CREDENTIAL_SLOT_LOCK_FILE_NAME);
        let mode = fs::metadata(&lock)
            .expect("service-state slot lock")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600, "the shared slot lock stays mode 0600");
    }

    #[test]
    fn select_usable_credential_secret_returns_secret_buf_and_zeroes_on_seal_and_drop() {
        let fixture = Fixture::new();
        fixture.write_usable_slot(CredentialSlot::A, "tok_a", 1, SECRET_A);
        fixture.write_usable_slot(CredentialSlot::B, "tok_b", 2, SECRET_B);

        let selected = select_usable_credential_secret(&fixture.paths, &fixture.context);
        let SelectedSecretCredential::Usable {
            slot,
            token_id,
            issuance_generation,
            secret,
        } = selected
        else {
            panic!("expected Usable SecretBuf credential");
        };
        assert_eq!(slot, CredentialSlot::B);
        assert_eq!(token_id, "tok_b");
        assert_eq!(issuance_generation, 2);
        let observer = secret.wipe_observer();
        assert!(!observer.is_wiped());
        secret
            .with_unsealed_bytes(|bytes| assert_eq!(bytes, SECRET_B.as_bytes()))
            .expect("unsealed bytes readable before delivery");
        let sealed = secret.seal_for_delivery().expect("seal once at delivery");
        assert_eq!(sealed.as_bytes(), SECRET_B.as_bytes());
        assert!(observer.is_wiped());
        assert!(secret.is_sealed());
        drop(sealed);

        // Generation tie returns Empty (both loaded SecretBufs dropped and zeroed).
        fixture.write_usable_slot(CredentialSlot::A, "tok_a", 2, SECRET_A);
        assert!(matches!(
            select_usable_credential_secret(&fixture.paths, &fixture.context),
            SelectedSecretCredential::Empty
        ));
    }

    #[tokio::test]
    async fn write_credential_slot_secret_seals_at_delivery_and_cleans_staged_dirs_off_loop() {
        use crate::attempt_runtime::{AttemptRuntime, AttemptWorkResult, LaneConfig, SpawnOutcome};
        use crate::exec_ctx::{
            AttemptCancelHandle, Clock, EpochCancelToken, ExecCtx, ManualClock, OwnerBudget,
        };
        use crate::host_control::{AttemptGrant, AttemptId, AttemptKey, AttemptOp, AttemptResidue};
        use crate::host_kernel::ExecutorOutcome;
        use crate::object_contract::HostObjectKind;

        let fixture = Fixture::new();

        // 1. Pre-zeroed SecretBuf fails closed without writing slot files.
        let withdrawn = SecretBuf::from_string(SECRET_A.to_owned());
        withdrawn.zero_now();
        let err = write_credential_slot_secret(
            &fixture.paths,
            CredentialSlot::A,
            SlotSecretWriteMaterial {
                token_id: "tok_withdrawn".to_owned(),
                issuance_generation: 1,
                identity_id: IDENTITY.to_owned(),
                deployment_id: DEPLOYMENT.to_owned(),
                secret: withdrawn,
            },
            None,
        )
        .err()
        .expect("zeroed secret must be refused");
        assert!(err.message.contains("zeroed"));
        assert!(!fixture.paths.slot_a_secret.exists());

        // 2. Invalid secret fails before sealing and leaves no files.
        let invalid = SecretBuf::from_string("not-okt-prefix".to_owned());
        let invalid_view = invalid.revocable_view();
        let invalid_obs = invalid.wipe_observer();
        assert!(
            write_credential_slot_secret(
                &fixture.paths,
                CredentialSlot::A,
                SlotSecretWriteMaterial {
                    token_id: "tok_bad".to_owned(),
                    issuance_generation: 1,
                    identity_id: IDENTITY.to_owned(),
                    deployment_id: DEPLOYMENT.to_owned(),
                    secret: invalid,
                },
                None,
            )
            .is_err()
        );
        assert!(!invalid_view.is_sealed(), "invalid secret must not be sealed");
        assert!(invalid_obs.is_wiped(), "dropped invalid secret must be zeroed");

        // 3. Valid SecretBuf seals at delivery and schedules StagedTempDirs off-loop via AttemptRuntime.
        let (runtime, mut done_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
        let clock = Arc::new(ManualClock::new(0));
        let budget = OwnerBudget::new(5_000, None, None);
        let admitted_at = clock.now();
        let deadline_at = budget.deadline_from(admitted_at);
        let attempt_id = AttemptId::for_test(55);
        let grant = AttemptGrant {
            key: AttemptKey::new("slot-write-obj", attempt_id),
            kind: HostObjectKind::Transfer,
            op: AttemptOp::StartObject,
            spec: serde_json::json!({}),
            budget,
            admitted_at,
            deadline_at,
            ctx: ExecCtx::bind_deadline(
                attempt_id,
                deadline_at,
                clock,
                AttemptCancelHandle::new(),
                EpochCancelToken::new(),
            ),
            sandbox_facts: None,
        };

        let paths = fixture.paths.clone();
        let secret = SecretBuf::from_string(SECRET_A.to_owned());
        let observer = secret.wipe_observer();
        let view = secret.revocable_view();
        let outcome = runtime.spawn(grant, Default::default(), move |_grant, _loans, handle| async move {
            let tickets = write_credential_slot_secret(
                &paths,
                CredentialSlot::A,
                SlotSecretWriteMaterial {
                    token_id: "tok_offloop".to_owned(),
                    issuance_generation: 4,
                    identity_id: IDENTITY.to_owned(),
                    deployment_id: DEPLOYMENT.to_owned(),
                    secret,
                },
                Some(&handle),
            )
            .expect("write_credential_slot_secret off-loop");
            assert_eq!(tickets.len(), 2, "both staged dirs scheduled as cleanup stages");
            for ticket in tickets {
                let _ = ticket.mark_joined(true, None);
            }
            AttemptWorkResult::simple(
                ExecutorOutcome::Succeeded {
                    result: serde_json::json!({}),
                },
                AttemptResidue::None,
            )
        });
        assert!(matches!(outcome, SpawnOutcome::Registered { .. }));

        let notice = done_rx
            .recv()
            .await
            .expect("AttemptExited emitted after off-loop staged dir cleanup");
        assert_eq!(notice.key.attempt_id.as_u64(), 55);
        assert!(view.is_sealed(), "delivered secret must be sealed");
        assert!(observer.is_wiped(), "delivered secret buffer must be wiped");

        // Verify no leftover .slot-stage-* directories remain under fixture.root.
        let leftover_stages: Vec<_> = fs::read_dir(&fixture.root)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains("slot-stage"))
            .collect();
        assert!(
            leftover_stages.is_empty(),
            "all StagedTempDirs must be removed before AttemptExited: {leftover_stages:?}"
        );

        // Verify installed slot is selectable.
        let selected = select_usable_credential_secret(&fixture.paths, &fixture.context);
        match selected {
            SelectedSecretCredential::Usable {
                slot,
                token_id,
                issuance_generation,
                secret,
            } => {
                assert_eq!(slot, CredentialSlot::A);
                assert_eq!(token_id, "tok_offloop");
                assert_eq!(issuance_generation, 4);
                secret
                    .with_unsealed_bytes(|b| assert_eq!(b, SECRET_A.as_bytes()))
                    .unwrap();
            }
            SelectedSecretCredential::Empty => panic!("expected installed slot to be usable"),
        }
    }
}
