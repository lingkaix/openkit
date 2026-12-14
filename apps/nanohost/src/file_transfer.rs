//! Request-private file carriage with bounded buffers and occupied-disk admission.

use std::fs::{self, File, OpenOptions};
use std::future::Future;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::attempt_runtime::{AttemptHandle, AttemptWorkResult};
use crate::exec_ctx::{ExecAbortReason, ExecCtx};
use crate::guarded_mutation::{DispositionKind, GuardedMutation, IssueResult, ValidateDecision};
use crate::host_control::{
    AttemptGrant, AttemptKey, AttemptLoans, AttemptResidue, AttemptReturns, PublicationDecision,
    PublicationProposal, SandboxFacts,
};
use crate::host_kernel::ExecutorOutcome;
use crate::nanocore_session::RawImportEntry;
use crate::object_contract::{
    FailureResidue, HostTransferExportPresence, HostTransferExportPurpose, HostTransferObjectSpec,
    parse_transfer_spec,
};
use crate::openshell_address::{
    AddressError, BoundAddress, GATEWAY_WORKSPACE, IncarnationRow, ProviderScope,
};
use crate::openshell_client::NanoHostOpenShellClient;
use crate::openshell_provider::ProviderRefusal;
use crate::openshell_provider_delivery::StaticProviderBinding;
use crate::sandbox_bridge::{
    EffectCarriage, FILE_EFFECT_MAX_BYTES, FileEffectKind, FileEffectPresence, FileEffectRequest,
    ImportEntry, RetainedExportResult, read_import_staging, stage_export,
};
use crate::staging::{RevocableView, SealedSecret, SecretBuf, StagedTempDir, scrub_slice};

/// All import/export buffers use this bound independently of total file length.
pub const CHUNK_BYTES: usize = 65_536;
/// Decimal maximum for one admitted source file.
pub const FILE_BYTES: u64 = 1_000_000_000;
/// Terminal capture and non-file snapshot inputs keep their existing ceiling.
pub const EVIDENCE_BYTES: u64 = 256 * 1024 * 1024;
const RESERVE_BYTES: u64 = 1_000_000_000;
static RESERVED_BYTES: Mutex<u64> = Mutex::new(0);

/// A private partial file. Drop removes its complete request directory on every exit,
/// and scrubs/truncates any unsealed anonymous memory stage before closing its descriptor.
pub struct FileStage {
    file: File,
    directory: Option<PathBuf>,
    length: u64,
    maximum: u64,
    remaining: u64,
    sealed: bool,
    digest: Sha256,
}

impl FileStage {
    /// Reserves worst-case overlap before the first body write, on the supplied local disk.
    pub fn create(root: &Path, maximum: u64, overlap: u64) -> io::Result<Self> {
        let mut parent = PathBuf::new();
        for component in root.components() {
            parent.push(component);
            if !parent.exists() {
                match fs::DirBuilder::new().mode(0o700).create(&parent) {
                    Ok(()) => (),
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
                    Err(error) => return Err(error),
                }
            }
            if !fs::symlink_metadata(&parent)?.file_type().is_dir() {
                return Err(invalid());
            }
        }
        let directory_fd = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(root)?;
        let wanted = maximum
            .checked_add(overlap)
            .and_then(|bytes| bytes.checked_add(65_536))
            .ok_or_else(invalid)?;
        let mut reserved = RESERVED_BYTES.lock().map_err(|_| invalid())?;
        let next_reserved = reserved.checked_add(wanted).ok_or_else(invalid)?;
        require_capacity(&directory_fd, next_reserved)?;
        let mut random = [0_u8; 24];
        SystemRandom::new()
            .fill(&mut random)
            .map_err(|_| invalid())?;
        let directory = root.join(
            random
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>(),
        );
        fs::DirBuilder::new().mode(0o700).create(&directory)?;
        let file = match OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(directory.join("partial"))
        {
            Ok(file) => file,
            Err(error) => {
                let _ = fs::remove_dir(&directory);
                return Err(error);
            }
        };
        *reserved = next_reserved;
        Ok(Self {
            file,
            directory: Some(directory),
            length: 0,
            maximum,
            remaining: wanted,
            sealed: false,
            digest: Sha256::new(),
        })
    }

    /// Stages credential carriage only in a sealed anonymous memory inode.
    /// No disk reservation or pathname is created for this private branch.
    pub fn create_memory(maximum: u64) -> io::Result<Self> {
        if maximum > EVIDENCE_BYTES {
            return Err(invalid());
        }
        let raw = unsafe {
            libc::memfd_create(
                c"openkit-private-import".as_ptr(),
                libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING,
            )
        };
        if raw < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            file: unsafe { File::from_raw_fd(raw) },
            directory: None,
            length: 0,
            maximum,
            remaining: 0,
            sealed: false,
            digest: Sha256::new(),
        })
    }

    /// Verifies a complete source before a helper or a retained result can use it.
    pub fn complete(mut self, expected: Option<(u64, &str)>) -> io::Result<VerifiedFile> {
        self.file.sync_all()?;
        if let Some(directory) = &self.directory {
            require_capacity(
                &File::open(directory)?,
                *RESERVED_BYTES.lock().map_err(|_| invalid())?,
            )?;
        }
        let digest = format!("sha256:{:x}", self.digest.clone().finalize());
        if expected.is_some_and(|(length, hash)| length != self.length || hash != digest) {
            return Err(invalid());
        }
        self.file.seek(SeekFrom::Start(0))?;
        if let Some(directory) = &self.directory {
            fs::rename(directory.join("partial"), directory.join("payload"))?;
            File::open(directory)?.sync_all()?;
        } else {
            if unsafe {
                libc::fcntl(
                    self.file.as_raw_fd(),
                    libc::F_ADD_SEALS,
                    libc::F_SEAL_WRITE
                        | libc::F_SEAL_GROW
                        | libc::F_SEAL_SHRINK
                        | libc::F_SEAL_SEAL,
                )
            } != 0
            {
                return Err(invalid());
            }
            self.sealed = true;
        }
        Ok(VerifiedFile {
            stage: self,
            digest,
            revoked: Arc::new(AtomicBool::new(false)),
        })
    }

    /// Returns actual bytes, used to refuse nonempty optional absence or helper refusal.
    pub fn length(&self) -> u64 {
        self.length
    }

    /// Verifies a complete source while deferring anonymous memory seals until delivery gate entry (G1/G2).
    pub fn complete_unsealed(mut self, expected: Option<(u64, &str)>) -> io::Result<VerifiedFile> {
        self.file.sync_all()?;
        if let Some(directory) = &self.directory {
            require_capacity(
                &File::open(directory)?,
                *RESERVED_BYTES.lock().map_err(|_| invalid())?,
            )?;
        }
        let digest = format!("sha256:{:x}", self.digest.clone().finalize());
        if expected.is_some_and(|(length, hash)| length != self.length || hash != digest) {
            return Err(invalid());
        }
        self.file.seek(SeekFrom::Start(0))?;
        if let Some(directory) = &self.directory {
            fs::rename(directory.join("partial"), directory.join("payload"))?;
            File::open(directory)?.sync_all()?;
        }
        Ok(VerifiedFile {
            stage: self,
            digest,
            revoked: Arc::new(AtomicBool::new(false)),
        })
    }

    /// Verifies an unsealed anonymous memory stage and binds synchronous wipe+truncate revocation
    /// to `ctx` immediately upon receipt so withdrawal wipes received material before publication (R9 / B5).
    pub(crate) fn complete_unsealed_with_ctx(
        self,
        ctx: &ExecCtx,
        expected: Option<(u64, &str)>,
    ) -> io::Result<VerifiedFile> {
        let verified = self.complete_unsealed(expected)?;
        if verified.stage.directory.is_none() {
            let mut file_for_wipe = verified.stage.file.try_clone()?;
            let length = verified.stage.length;
            let revoked = Arc::clone(&verified.revoked);
            ctx.register_on_cancel(move || {
                revoked.store(true, Ordering::SeqCst);
                scrub_and_truncate_memfd(&mut file_for_wipe, length);
            });
        }
        Ok(verified)
    }
}

fn scrub_and_truncate_memfd(file: &mut File, length: u64) {
    if length > 0 && file.seek(SeekFrom::Start(0)).is_ok() {
        let zeros = [0_u8; CHUNK_BYTES];
        let mut left = length;
        while left > 0 {
            let chunk = left.min(zeros.len() as u64) as usize;
            if file.write_all(&zeros[..chunk]).is_err() {
                break;
            }
            left -= chunk as u64;
        }
    }
    let _ = file.set_len(0);
}

impl Write for FileStage {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > CHUNK_BYTES || bytes.len() as u64 > self.maximum - self.length {
            return Err(invalid());
        }
        let written = self.file.write(bytes)?;
        self.digest.update(&bytes[..written]);
        self.length += written as u64;
        if self.directory.is_some() {
            self.remaining -= written as u64;
            *RESERVED_BYTES.lock().map_err(|_| invalid())? -= written as u64;
        }
        Ok(written)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

impl Drop for FileStage {
    fn drop(&mut self) {
        // Unproved cleanup keeps the remaining reservation. Restart observes occupied disk.
        if let Some(directory) = &self.directory {
            if fs::remove_dir_all(directory).is_ok()
                && let Ok(mut reserved) = RESERVED_BYTES.lock()
            {
                *reserved -= self.remaining;
            }
        } else if !self.sealed && self.length > 0 {
            // Scrub and truncate unsealed anonymous memory staging immediately on cancellation/drop (A7).
            if self.file.metadata().is_ok_and(|meta| meta.len() > 0) {
                scrub_and_truncate_memfd(&mut self.file, self.length);
            } else {
                let _ = self.file.set_len(0);
            }
        }
    }
}

/// Complete exact body retained on disk. This is transient carriage, never product acceptance.
pub struct VerifiedFile {
    stage: FileStage,
    digest: String,
    revoked: Arc<AtomicBool>,
}

impl VerifiedFile {
    /// Reopens and rehashes the same single-link regular file before each delivery attempt.
    pub fn reader(&self) -> io::Result<File> {
        if self.revoked.load(Ordering::SeqCst) {
            return Err(invalid());
        }
        let mut file = if let Some(directory) = &self.stage.directory {
            OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW)
                .open(directory.join("payload"))?
        } else {
            self.stage.file.try_clone()?
        };
        file.seek(SeekFrom::Start(0))?;
        let before = file.metadata()?;
        if !before.is_file()
            || before.nlink() != if self.stage.directory.is_some() { 1 } else { 0 }
            || before.len() != self.length()
        {
            return Err(invalid());
        }
        let mut hash = Sha256::new();
        let mut buffer = [0_u8; CHUNK_BYTES];
        let mut read = 0_u64;
        while read < self.length() {
            let wanted = (self.length() - read).min(CHUNK_BYTES as u64) as usize;
            let count = file.read(&mut buffer[..wanted])?;
            if count == 0 {
                return Err(invalid());
            }
            hash.update(&buffer[..count]);
            read += count as u64;
        }
        let after = file.metadata()?;
        if before.dev() != after.dev()
            || before.ino() != after.ino()
            || after.len() != before.len()
            || after.nlink() != before.nlink()
            || before.mtime() != after.mtime()
            || before.mtime_nsec() != after.mtime_nsec()
            || before.ctime() != after.ctime()
            || before.ctime_nsec() != after.ctime_nsec()
            || format!("sha256:{:x}", hash.finalize()) != self.digest
        {
            return Err(invalid());
        }
        file.seek(SeekFrom::Start(0))?;
        Ok(file)
    }
    /// Actual immutable body size.
    pub fn length(&self) -> u64 {
        self.stage.length
    }
    /// Digest of the exact body, independent of transfer framing.
    pub fn digest(&self) -> &str {
        &self.digest
    }

    /// Applies immutable seals to an unsealed anonymous memory inode immediately before delivery (G1/G2).
    pub fn seal_for_delivery(&mut self) -> io::Result<()> {
        if self.revoked.load(Ordering::SeqCst) {
            return Err(invalid());
        }
        if self.stage.directory.is_some() || self.stage.sealed {
            return Ok(());
        }
        if unsafe {
            libc::fcntl(
                self.stage.file.as_raw_fd(),
                libc::F_ADD_SEALS,
                libc::F_SEAL_WRITE
                    | libc::F_SEAL_GROW
                    | libc::F_SEAL_SHRINK
                    | libc::F_SEAL_SEAL,
            )
        } != 0
        {
            return Err(invalid());
        }
        self.stage.sealed = true;
        Ok(())
    }
}

fn invalid() -> io::Error {
    io::Error::other("File carriage integrity verification failed.")
}

/// Includes outstanding overlap and current occupied disk before accepting a private copy.
fn require_capacity(directory: &File, reserved: u64) -> io::Result<()> {
    let mut state = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // The descriptor pins the checked directory; the kernel initializes statvfs on success.
    if unsafe { libc::fstatvfs(directory.as_raw_fd(), state.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let state = unsafe { state.assume_init() };
    let available = u128::from(state.f_bavail) * u128::from(state.f_frsize);
    if available < u128::from(RESERVE_BYTES) + u128::from(reserved) {
        return Err(io::Error::other("File carriage capacity unavailable."));
    }
    Ok(())
}

/// Scrubs all string bytes inside a JSON value in place before drop (D8).
#[allow(dead_code)]
fn scrub_json_value(value: &mut Value) {
    match value {
        Value::String(text) => {
            // SAFETY: replacing every byte with `0` keeps valid UTF-8.
            let bytes = unsafe { text.as_bytes_mut() };
            scrub_slice(bytes);
            text.clear();
        }
        Value::Array(items) => {
            for item in items {
                scrub_json_value(item);
            }
        }
        Value::Object(map) => {
            for (_, v) in map.iter_mut() {
                scrub_json_value(v);
            }
        }
        _ => {}
    }
}

/// Proves an admitted standing Sandbox incarnation natively async under `ExecCtx` (D2, D5).
/// All blocking/async work stays on the bounded worker lanes with explicit `ExecCtx` cancellation.
#[allow(dead_code)]
pub(crate) async fn prove_sandbox_with_ctx(
    client: &NanoHostOpenShellClient,
    physical_epoch: &str,
    facts: &SandboxFacts,
    ctx: &ExecCtx,
) -> Result<openshell_sdk::SandboxRef, AddressError> {
    if ctx.check().is_err() {
        return Err(AddressError::Unknown);
    }
    let expected_name = crate::openshell_address::sandbox_name(&facts.incarnation_id)?;
    let scope = ProviderScope {
        gateway: client.endpoint(),
        workspace: GATEWAY_WORKSPACE,
        host_epoch: physical_epoch,
    };
    let mut rows = [IncarnationRow {
        scope,
        incarnation: &facts.incarnation_id,
        mapping_version: 1,
        create_intent: &facts.sandbox_binding_ref,
        native_id: facts.native_id.as_deref(),
        attachment_generation: facts.storage.attachment_generation,
        stopped: false,
    }];
    let address = BoundAddress::from_rows(scope, &mut rows, &facts.incarnation_id)?;
    let observed = client
        .inspect_incarnation_with_ctx(ctx, &address)
        .await?
        .ok_or(AddressError::Unknown)?;
    if observed.phase != openshell_sdk::SandboxPhase::Ready || observed.name != expected_name {
        return Err(AddressError::Conflict);
    }
    Ok(observed)
}

/// Classified error from interactive Sandbox helper execution during file transfer.
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TransferExecError {
    Aborted(ExecAbortReason),
    /// R6 / B2: local pre-send validation/staging refusal proved before any helper RPC was sent.
    LocalPreSendRefusal,
    BackendFailed,
}

/// Owner-loop D7 publication bridge for `transfer.import` static provider material (Ruling 3).
#[allow(dead_code)]
pub(crate) trait ProviderPublisher: Send + Sync {
    fn publish<'a>(
        &'a self,
        key: AttemptKey,
        proposal: PublicationProposal,
    ) -> Pin<Box<dyn Future<Output = PublicationDecision> + Send + 'a>>;

    /// H-P4 / H-P5: fences and invalidates the physical Epoch on unproved shared backend write.
    fn invalidate_epoch(&self, _reason: String) {}
}

/// Owner-side secret registration hook binding a worker's `SecretBuf` under `grant.key` (D8 / Ruling 3).
#[allow(dead_code)]
pub(crate) trait SecretRegistrar: Send + Sync {
    fn register_secret(&self, key: AttemptKey, buf: SecretBuf) -> RevocableView;
}

/// Async transport hook fetching `transfer.import` bytes bounded by `ExecCtx`.
#[allow(dead_code)]
pub(crate) trait TransferImportFetcher: Send + Sync {
    fn fetch_import<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        object_id: &'a str,
        staging_root: &'a Path,
    ) -> Pin<Box<dyn Future<Output = Result<(RawImportEntry, Option<Value>), &'static str>> + Send + 'a>>;
}

/// Production H2 implementation of `TransferImportFetcher`.
#[allow(dead_code)]
#[derive(Clone)]
pub(crate) struct H2TransferImportFetcher {
    pub authority: String,
    pub sender: h2::client::SendRequest<Bytes>,
}

impl TransferImportFetcher for H2TransferImportFetcher {
    fn fetch_import<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        object_id: &'a str,
        staging_root: &'a Path,
    ) -> Pin<Box<dyn Future<Output = Result<(RawImportEntry, Option<Value>), &'static str>> + Send + 'a>> {
        let authority = self.authority.clone();
        let mut sender = self.sender.clone();
        Box::pin(async move {
            crate::nanocore_session::fetch_transfer_import_bytes_with_ctx(
                ctx,
                &authority,
                &mut sender,
                object_id,
                staging_root,
                false,
            )
            .await
        })
    }
}

/// Async transport hook uploading `transfer.export` bytes bounded by `ExecCtx`.
#[allow(dead_code)]
pub(crate) trait TransferExportUploader: Send + Sync {
    fn upload_export<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        object_id: &'a str,
        max_byte_length: u64,
        retained: &'a RetainedExportResult,
    ) -> Pin<Box<dyn Future<Output = Result<(), &'static str>> + Send + 'a>>;
}

/// Production H2 implementation of `TransferExportUploader`.
#[allow(dead_code)]
#[derive(Clone)]
pub(crate) struct H2TransferExportUploader {
    pub authority: String,
    pub sender: h2::client::SendRequest<Bytes>,
}

impl TransferExportUploader for H2TransferExportUploader {
    fn upload_export<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        object_id: &'a str,
        max_byte_length: u64,
        retained: &'a RetainedExportResult,
    ) -> Pin<Box<dyn Future<Output = Result<(), &'static str>> + Send + 'a>> {
        let authority = self.authority.clone();
        let mut sender = self.sender.clone();
        Box::pin(async move {
            crate::nanocore_session::upload_transfer_export_bytes_with_ctx(
                ctx,
                &authority,
                &mut sender,
                object_id,
                max_byte_length,
                retained,
            )
            .await
        })
    }
}

/// Proved Sandbox identity returned by `SandboxTransferClient::prove_sandbox`.
#[allow(dead_code)]
#[derive(Clone)]
pub(crate) struct ProvedSandbox {
    pub id: String,
    pub name: String,
    pub raw: Option<openshell_sdk::SandboxRef>,
}

/// Sandbox client operations used by `transfer.import`, `transfer.export`, and `transfer.collect` workers.
#[allow(dead_code)]
pub(crate) trait SandboxTransferClient: Send + Sync {
    fn prove_sandbox<'a>(
        &'a self,
        facts: &'a SandboxFacts,
        ctx: &'a ExecCtx,
    ) -> Pin<Box<dyn Future<Output = Result<ProvedSandbox, AddressError>> + Send + 'a>>;

    fn activate_static_provider<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        sandbox: &'a ProvedSandbox,
        prior: &'a [StaticProviderBinding],
        binding: &'a StaticProviderBinding,
        material: &'a RevocableView,
    ) -> Pin<
        Box<
            dyn Future<Output = Result<Value, crate::openshell_client::StaticProviderActivationError>>
                + Send
                + 'a,
        >,
    >;

    fn observe_credential_mounts<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        sandbox_id: &'a str,
        sandbox_name: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Value>, ExecAbortReason>> + Send + 'a>>;

    fn exec_credential_verify<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        sandbox_name: &'a str,
        command: &'a [String],
        sealed: SealedSecret,
        expected_len: usize,
    ) -> Pin<Box<dyn Future<Output = Result<(i32, Vec<u8>), TransferExecError>> + Send + 'a>>;

    fn exec_import_entry<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        sandbox_name: &'a str,
        command: &'a [String],
        entry: &'a ImportEntry,
        request: &'a FileEffectRequest,
        expected_len: usize,
    ) -> Pin<Box<dyn Future<Output = Result<(i32, Vec<u8>), TransferExecError>> + Send + 'a>>;

    fn exec_export_file<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        sandbox_name: &'a str,
        command: &'a [String],
        stage: &'a mut FileStage,
        output_limit: usize,
    ) -> Pin<Box<dyn Future<Output = Result<(i32, usize), TransferExecError>> + Send + 'a>>;
}

/// Production OpenShell-backed implementation of `SandboxTransferClient` using native async `ExecCtx` calls.
#[allow(dead_code)]
#[derive(Clone)]
pub(crate) struct OpenShellTransferClient {
    pub client: NanoHostOpenShellClient,
    pub physical_epoch: String,
    pub docker_socket: PathBuf,
}

impl SandboxTransferClient for OpenShellTransferClient {
    fn prove_sandbox<'a>(
        &'a self,
        facts: &'a SandboxFacts,
        ctx: &'a ExecCtx,
    ) -> Pin<Box<dyn Future<Output = Result<ProvedSandbox, AddressError>> + Send + 'a>> {
        Box::pin(async move {
            let observed =
                prove_sandbox_with_ctx(&self.client, &self.physical_epoch, facts, ctx).await?;
            Ok(ProvedSandbox {
                id: observed.id.clone(),
                name: observed.name.clone(),
                raw: Some(observed),
            })
        })
    }

    fn activate_static_provider<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        sandbox: &'a ProvedSandbox,
        prior: &'a [StaticProviderBinding],
        binding: &'a StaticProviderBinding,
        material: &'a RevocableView,
    ) -> Pin<
        Box<
            dyn Future<Output = Result<Value, crate::openshell_client::StaticProviderActivationError>>
                + Send
                + 'a,
        >,
    > {
        Box::pin(async move {
            let Some(raw) = sandbox.raw.as_ref() else {
                return Err(
                    crate::openshell_client::StaticProviderActivationError::PreWriteRefused(
                        ProviderRefusal::NativeUnproved,
                    ),
                );
            };
            self.client
                .activate_static_provider_with_ctx(ctx, raw, prior, binding, material)
                .await
        })
    }

    fn observe_credential_mounts<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        sandbox_id: &'a str,
        sandbox_name: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Value>, ExecAbortReason>> + Send + 'a>> {
        Box::pin(async move {
            ctx.run_cancellable(crate::resource_summary::observe_credential_mounts(
                ctx,
                &self.docker_socket,
                sandbox_id,
                sandbox_name,
            ))
            .await
        })
    }

    fn exec_credential_verify<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        sandbox_name: &'a str,
        command: &'a [String],
        sealed: SealedSecret,
        expected_len: usize,
    ) -> Pin<Box<dyn Future<Output = Result<(i32, Vec<u8>), TransferExecError>> + Send + 'a>> {
        Box::pin(async move {
            let len = sealed.len();
            let mut cursor = io::Cursor::new(sealed.as_bytes());
            let mut ack = Vec::new();
            let res = self
                .client
                .exec_sandbox_interactive_with_ctx(
                    ctx,
                    sandbox_name,
                    command,
                    &mut cursor,
                    len,
                    &mut ack,
                    expected_len,
                )
                .await;
            drop(sealed);
            match res {
                Ok(out) => Ok((out.exit_status, ack)),
                Err(_) => match ctx.check() {
                    Err(abort) => Err(TransferExecError::Aborted(abort)),
                    Ok(()) => Err(TransferExecError::BackendFailed),
                },
            }
        })
    }

    fn exec_import_entry<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        sandbox_name: &'a str,
        command: &'a [String],
        entry: &'a ImportEntry,
        request: &'a FileEffectRequest,
        expected_len: usize,
    ) -> Pin<Box<dyn Future<Output = Result<(i32, Vec<u8>), TransferExecError>> + Send + 'a>> {
        Box::pin(async move {
            let mut source_file = match entry {
                ImportEntry::File { file, .. } => match read_import_staging(file, request) {
                    Ok(source) => Some(source),
                    Err(_) => return Err(TransferExecError::LocalPreSendRefusal),
                },
                ImportEntry::Directory => None,
            };
            let mut empty_source = io::empty();
            let source: &mut (dyn Read + Send) = match source_file.as_mut() {
                Some(file) => file,
                None => &mut empty_source,
            };
            let mut ack = Vec::new();
            let res = self
                .client
                .exec_sandbox_interactive_with_ctx(
                    ctx,
                    sandbox_name,
                    command,
                    source,
                    request.byte_length as usize,
                    &mut ack,
                    expected_len,
                )
                .await;
            match res {
                Ok(out) => Ok((out.exit_status, ack)),
                Err(_) => match ctx.check() {
                    Err(abort) => Err(TransferExecError::Aborted(abort)),
                    Ok(()) => Err(TransferExecError::BackendFailed),
                },
            }
        })
    }

    fn exec_export_file<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        sandbox_name: &'a str,
        command: &'a [String],
        stage: &'a mut FileStage,
        output_limit: usize,
    ) -> Pin<Box<dyn Future<Output = Result<(i32, usize), TransferExecError>> + Send + 'a>> {
        Box::pin(async move {
            let mut empty = io::empty();
            let res = self
                .client
                .exec_sandbox_interactive_with_ctx(
                    ctx,
                    sandbox_name,
                    command,
                    &mut empty,
                    0,
                    stage,
                    output_limit,
                )
                .await;
            match res {
                Ok(out) => Ok((out.exit_status, out.stdout_bytes)),
                Err(_) => match ctx.check() {
                    Err(abort) => Err(TransferExecError::Aborted(abort)),
                    Ok(()) => Err(TransferExecError::BackendFailed),
                },
            }
        })
    }
}

/// Cloneable dependency bundle for `transfer.import` attempt workers (D2).
#[allow(dead_code)]
#[derive(Clone)]
pub(crate) struct TransferImportWorkerDeps {
    pub sandbox_client: Arc<dyn SandboxTransferClient>,
    pub fetcher: Option<Arc<dyn TransferImportFetcher>>,
    pub provider_publisher: Option<Arc<dyn ProviderPublisher>>,
    pub secret_registrar: Option<Arc<dyn SecretRegistrar>>,
    pub prior_static_providers: Vec<StaticProviderBinding>,
    pub file_staging_root: PathBuf,
}

/// Cloneable dependency bundle for `transfer.export` attempt workers (D2).
#[allow(dead_code)]
#[derive(Clone)]
pub(crate) struct TransferExportWorkerDeps {
    pub sandbox_client: Arc<dyn SandboxTransferClient>,
    pub uploader: Option<Arc<dyn TransferExportUploader>>,
    pub file_staging_root: PathBuf,
}

#[allow(dead_code)]
fn transfer_returns(loans: AttemptLoans) -> AttemptReturns {
    AttemptReturns {
        sandbox_id: loans.sandbox_id,
        carrier: loans.carrier,
        bridge: loans.bridge,
        late_native_id: None,
        cleanup_facts: None,
    }
}

#[allow(dead_code)]
fn transfer_abort_result(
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
fn register_or_local_secret(
    registrar: &Option<Arc<dyn SecretRegistrar>>,
    key: &AttemptKey,
    buf: SecretBuf,
) -> (Option<SecretBuf>, RevocableView) {
    if let Some(registrar) = registrar {
        (None, registrar.register_secret(key.clone(), buf))
    } else {
        let view = buf.revocable_view();
        (Some(buf), view)
    }
}

#[allow(dead_code)]
fn read_verified_file_into_secret(file: &VerifiedFile, max_len: u64) -> Result<SecretBuf, &'static str> {
    if file.length() == 0 || file.length() > max_len {
        return Err("reference.import carriage length invalid");
    }
    let expected_len = usize::try_from(file.length()).map_err(|_| "reference.import carriage invalid")?;
    let mut reader = file.reader().map_err(|_| "reference.import sealed body invalid")?;
    let mut raw = vec![0_u8; expected_len];
    if reader.read_exact(&mut raw).is_err() {
        scrub_slice(&mut raw);
        return Err("reference.import body incomplete");
    }
    Ok(SecretBuf::new(raw))
}

/// Attempt worker for `transfer.import` (static provider, runtime-credential, regular file/dir)
/// matching frozen L0 `AttemptRuntime::spawn` shape (D2, D5, D6, D7, D8, Ruling 3).
#[allow(dead_code)]
pub(crate) async fn run_transfer_import_attempt(
    deps: TransferImportWorkerDeps,
    grant: AttemptGrant,
    mut loans: AttemptLoans,
    handle: AttemptHandle,
) -> AttemptWorkResult {
    let (
        incarnation_id,
        attachment_generation,
        slot,
        relative_path,
        expected_entry_kind,
        expected_executable,
        expected_byte_length,
        expected_sha256,
        expected_has_provider_binding,
    ) = match parse_transfer_spec(&grant.spec) {
        Ok(HostTransferObjectSpec::Import {
            incarnation_id,
            attachment_generation,
            slot,
            relative_path,
            entry_kind,
            executable,
            byte_length,
            sha256,
            has_provider_binding,
            ..
        }) => (
            incarnation_id,
            attachment_generation,
            slot,
            relative_path,
            entry_kind,
            executable,
            byte_length,
            sha256,
            has_provider_binding,
        ),
            Ok(_) => {
                return AttemptWorkResult {
                    outcome: ExecutorOutcome::Failed {
                        cause: "transfer.import worker received non-import spec".to_string(),
                        residue: FailureResidue::None,
                        detail: Some(json!({ "failureCode": "effect_failed" })),
                    },
                    returns: transfer_returns(loans),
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
                    returns: transfer_returns(loans),
                    residue: AttemptResidue::None,
                    proof: None,
                };
            }
        };

    if let Err(reason) = grant.ctx.check() {
        return transfer_abort_result(false, true, reason, transfer_returns(loans));
    }
    let Some(fetcher) = deps.fetcher.clone() else {
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: "transfer.import session unavailable".to_string(),
                residue: FailureResidue::None,
                detail: Some(json!({ "failureCode": "effect_failed" })),
            },
            returns: transfer_returns(loans),
            residue: AttemptResidue::None,
            proof: None,
        };
    };

    let staged_dir = match StagedTempDir::create(&deps.file_staging_root, "transfer-import") {
        Ok(dir) => dir,
        Err(_) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "transfer.import staging unavailable".to_string(),
                    residue: FailureResidue::None,
                    detail: Some(json!({ "failureCode": "effect_failed" })),
                },
                returns: transfer_returns(loans),
                residue: AttemptResidue::None,
                proof: None,
            };
        }
    };
    let staging_path = staged_dir.path().to_path_buf();

    let fetched = fetcher
        .fetch_import(&grant.ctx, &grant.key.object_id, &staging_path)
        .await;
    let (mut file_data, mut raw_provider_binding) = match fetched {
        Ok(fetched) => fetched,
        Err(reason) => {
            let _ = handle.cleanup(staged_dir);
            if let Err(abort) = grant.ctx.check() {
                return transfer_abort_result(false, true, abort, transfer_returns(loans));
            }
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: reason.to_string(),
                    residue: FailureResidue::None,
                    detail: Some(json!({ "failureCode": "effect_failed" })),
                },
                returns: transfer_returns(loans),
                residue: AttemptResidue::None,
                proof: None,
            };
        }
    };

    // H-P5 / B6: verify EVERY admitted constraint (metadata, entry kind, executable flag,
    // provider binding presence, byte length, and sha256 when specified) BEFORE any Sandbox RPC.
    let provider_binding_matches = match expected_has_provider_binding {
        Some(true) => raw_provider_binding.is_some(),
        Some(false) => raw_provider_binding.is_none(),
        None => true,
    };
    let entry_matches = match &file_data.entry {
        ImportEntry::File { executable, file } => {
            expected_entry_kind == crate::object_contract::HostTransferEntryKind::File
                && expected_executable.is_none_or(|exp| *executable == exp)
                && expected_byte_length.is_none_or(|exp| file.length() == exp)
                && expected_sha256
                    .as_deref()
                    .is_none_or(|exp| file.digest() == exp)
        }
        ImportEntry::Directory => {
            expected_entry_kind == crate::object_contract::HostTransferEntryKind::Directory
                && expected_sha256.is_none()
                && expected_byte_length.is_none_or(|exp| exp == 0)
        }
    };
    if file_data.incarnation_id != incarnation_id
        || file_data.attachment_generation != attachment_generation
        || file_data.slot != slot
        || file_data.relative_path != PathBuf::from(&relative_path)
        || !provider_binding_matches
        || !entry_matches
    {
        if let Some(meta) = raw_provider_binding.as_mut() {
            scrub_json_value(meta);
        }
        drop(file_data);
        let _ = handle.cleanup(staged_dir);
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: "transfer.import stream metadata disagrees with spec".to_string(),
                residue: FailureResidue::None,
                detail: Some(json!({ "failureCode": "effect_failed" })),
            },
            returns: transfer_returns(loans),
            residue: AttemptResidue::None,
            proof: None,
        };
    }

    let Some(facts) = grant.sandbox_facts.clone() else {
        if let Some(meta) = raw_provider_binding.as_mut() {
            scrub_json_value(meta);
        }
        drop(file_data);
        let _ = handle.cleanup(staged_dir);
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: "reference.import attachment binding refused".to_string(),
                residue: FailureResidue::None,
                detail: Some(json!({ "failureCode": "effect_failed" })),
            },
            returns: transfer_returns(loans),
            residue: AttemptResidue::None,
            proof: None,
        };
    };
    if facts.incarnation_id != incarnation_id
        || facts.storage.attachment_generation != attachment_generation
    {
        if let Some(meta) = raw_provider_binding.as_mut() {
            scrub_json_value(meta);
        }
        drop(file_data);
        let _ = handle.cleanup(staged_dir);
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: "reference.import attachment binding refused".to_string(),
                residue: FailureResidue::None,
                detail: Some(json!({ "failureCode": "effect_failed" })),
            },
            returns: transfer_returns(loans),
            residue: AttemptResidue::None,
            proof: None,
        };
    }

    // Native async Sandbox proof before any mutation; zero `block_in_place`.
    let sandbox = match deps.sandbox_client.prove_sandbox(&facts, &grant.ctx).await {
        Ok(sandbox) => sandbox,
        Err(_) => {
            if let Some(meta) = raw_provider_binding.as_mut() {
                scrub_json_value(meta);
            }
            drop(file_data);
            let _ = handle.cleanup(staged_dir);
            if let Err(abort) = grant.ctx.check() {
                return transfer_abort_result(false, true, abort, transfer_returns(loans));
            }
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "reference.import attachment binding refused".to_string(),
                    residue: FailureResidue::None,
                    detail: Some(json!({ "failureCode": "effect_failed" })),
                },
                returns: transfer_returns(loans),
                residue: AttemptResidue::None,
                proof: None,
            };
        }
    };

    enum ImportWorkOutcome {
        Succeeded(Value),
        PreContactFailed(&'static str),
        PreContactAborted(ExecAbortReason),
        PostContactUnproved(&'static str),
        PostContactPresentResidue(&'static str),
        EpochFault(String),
    }

    let started = Arc::new(AtomicBool::new(false));
    let work_outcome = if let Some(mut metadata) = raw_provider_binding {
        // Sub-path A: Static provider delivery (D7 publish + D8 SecretBuf + native async activation).
        let prepared: Result<(StaticProviderBinding, SecretBuf, u64), &'static str> = (|| {
            if grant.ctx.check().is_err() {
                return Err("reference.import Provider aborted before contact");
            }
            let binding = crate::openshell_provider_delivery::prepare_static_binding(&metadata)
                .map_err(|_| "reference.import Provider intent invalid")?;
            if metadata.get("expectedReceiptId").is_some() {
                return Err("reference.import Provider replacement unavailable");
            }
            let file = match &file_data.entry {
                ImportEntry::File {
                    executable: false,
                    file,
                } if file.length() > 0 && file.length() <= 1024 * 1024 => file,
                _ => return Err("reference.import Provider carriage invalid"),
            };
            let req = FileEffectRequest {
                artifact_submission: false,
                request_id: grant.key.object_id.clone(),
                sandbox_id: sandbox.name.clone(),
                slot: "runtime-credential".into(),
                relative_path: file_data.relative_path.clone(),
                sha256: file.digest().into(),
                byte_length: file.length(),
                kind: FileEffectKind::ImportReference { executable: false },
                presence: FileEffectPresence::Required,
            };
            req.validate()
                .map_err(|_| "reference.import Provider address invalid")?;
            let mut source = read_import_staging(file, &req)
                .map_err(|_| "reference.import Provider sealed body invalid")?;
            let mut bytes = vec![0_u8; file.length() as usize];
            if source.read_exact(&mut bytes).is_err() {
                scrub_slice(&mut bytes);
                return Err("reference.import Provider body incomplete");
            }
            let text = match String::from_utf8(bytes) {
                Ok(text) => text,
                Err(err) => {
                    let mut raw = err.into_bytes();
                    scrub_slice(&mut raw);
                    return Err("reference.import Provider material encoding invalid");
                }
            };
            let byte_length = file.length();
            Ok((binding, SecretBuf::from_string(text), byte_length))
        })();
        scrub_json_value(&mut metadata);
        drop(file_data.entry);

        match prepared {
            Err(reason) => {
                if let Err(abort) = grant.ctx.check() {
                    ImportWorkOutcome::PreContactAborted(abort)
                } else {
                    ImportWorkOutcome::PreContactFailed(reason)
                }
            }
            Ok((binding, secret_buf, byte_length)) => {
                let (_owned_guard, secret_view) =
                    register_or_local_secret(&deps.secret_registrar, &grant.key, secret_buf);
                if let Some(publisher) = deps.provider_publisher.clone() {
                    let sandbox_client = Arc::clone(&deps.sandbox_client);
                    let prior = deps.prior_static_providers.clone();
                    let sandbox_id_for_pub = facts.sandbox_id.clone();
                    let key_for_pub = grant.key.clone();
                    let started_flag = Arc::clone(&started);
                    let rel_path = file_data.relative_path.clone();
                    let inc_id = facts.incarnation_id.clone();
                    let sandbox_for_act = sandbox.clone();
                    let view_for_issue = secret_view.clone();

                    let view_for_validate = secret_view.clone();
                    let publisher_for_fault = Arc::clone(&publisher);
                    let disposition = GuardedMutation::guarded_async::<
                        crate::receipt_store::SharedReceiptStore,
                        _,
                        _,
                        _,
                        _,
                        _,
                        _,
                    >(
                        &grant.ctx,
                        None,
                        None,
                        move |_ctx| async move {
                            // Verify the attempt's registered secret has not been revoked/wiped.
                            match view_for_validate.with_unsealed_bytes(|b| std::str::from_utf8(b).is_ok()) {
                                Ok(true) => ValidateDecision::Proceed(()),
                                Ok(false) => ValidateDecision::Refused {
                                    cause: "reference.import Provider material encoding invalid"
                                        .to_string(),
                                },
                                Err(_) => ValidateDecision::Refused {
                                    cause: "reference.import Provider secret revoked".to_string(),
                                },
                            }
                        },
                        move |ctx, ()| {
                            let ctx = ctx.clone();
                            async move {
                                if let Err(abort) = ctx.check() {
                                    view_for_issue.zero_now();
                                    return IssueResult::Proved {
                                        value: ImportWorkOutcome::PreContactAborted(abort),
                                        settlement: None,
                                    };
                                }
                                // H-P5: pass revocable view directly to Gateway activation;
                                // DO NOT copy secret or publish to HostControl until activation proves!
                                let activated = sandbox_client
                                    .activate_static_provider(
                                        &ctx,
                                        &sandbox_for_act,
                                        &prior,
                                        &binding,
                                        &view_for_issue,
                                    )
                                    .await;
                                match activated {
                                    Ok(proof) => {
                                        started_flag.store(true, Ordering::SeqCst);
                                        if let Err(abort) = ctx.check() {
                                            view_for_issue.zero_now();
                                            return IssueResult::Proved {
                                                value: ImportWorkOutcome::PostContactUnproved(
                                                    match abort {
                                                        ExecAbortReason::EpochFailed => {
                                                            "reference.import Provider epoch invalidated"
                                                        }
                                                        _ => "reference.import failed or unknown",
                                                    },
                                                ),
                                                settlement: None,
                                            };
                                        }
                                        // H-P5: move resident material to HostControl ONLY after
                                        // activation proof and behind a valid final permit.
                                        let material = match view_for_issue.take_for_standing_commit()
                                        {
                                            Ok(buf) => buf,
                                            Err(_) => {
                                                return IssueResult::Proved {
                                                    value: ImportWorkOutcome::PostContactUnproved(
                                                        "reference.import Provider secret revoked",
                                                    ),
                                                    settlement: None,
                                                };
                                            }
                                        };
                                        let proposal = PublicationProposal::NewProviderMaterial {
                                            sandbox_id: sandbox_id_for_pub,
                                            binding: binding.clone(),
                                            material,
                                        };
                                        match publisher.publish(key_for_pub, proposal).await {
                                            PublicationDecision::Accepted => IssueResult::Proved {
                                                value: ImportWorkOutcome::Succeeded(json!({
                                                    "byteLength": byte_length,
                                                    "reference": format!(
                                                        "sandbox://{}/runtime-credential/{}",
                                                        inc_id,
                                                        rel_path.display()
                                                    ),
                                                    "providerProtection": proof,
                                                })),
                                                settlement: None,
                                            },
                                            PublicationDecision::Revoked(_) => IssueResult::Proved {
                                                value: ImportWorkOutcome::PostContactUnproved(
                                                    "reference.import Provider publication revoked",
                                                ),
                                                settlement: None,
                                            },
                                        }
                                    }
                                    Err(
                                        crate::openshell_client::StaticProviderActivationError::PreWriteRefused(
                                            _,
                                        ),
                                    ) => {
                                        // H-P5 / B7: preflight refused BEFORE any provider write;
                                        // wipe this attempt's material, retain nothing, Epoch stays healthy.
                                        view_for_issue.zero_now();
                                        if let Err(abort) = ctx.check() {
                                            return IssueResult::Proved {
                                                value: ImportWorkOutcome::PreContactAborted(abort),
                                                settlement: None,
                                            };
                                        }
                                        IssueResult::Proved {
                                            value: ImportWorkOutcome::PreContactFailed(
                                                "reference.import Provider preflight refused",
                                            ),
                                            settlement: None,
                                        }
                                    }
                                    Err(
                                        crate::openshell_client::StaticProviderActivationError::PostWriteUnproved(
                                            _,
                                        ),
                                    ) => {
                                        // H-P4 / H-P5 / B8: Gateway provider write was sent and
                                        // unproved; wipe attempt material and fence the Epoch.
                                        started_flag.store(true, Ordering::SeqCst);
                                        view_for_issue.zero_now();
                                        IssueResult::EpochFault {
                                            reason: "provider_write_unproved".to_owned(),
                                        }
                                    }
                                }
                            }
                        },
                    )
                    .await;
                    secret_view.zero_now();
                    match disposition.into_kind() {
                        DispositionKind::ProvedOutcome { value: Some(out), .. } => out,
                        DispositionKind::NoIssue { abort: Some(abort), .. } => {
                            ImportWorkOutcome::PreContactAborted(abort)
                        }
                        DispositionKind::NoIssue { .. } => {
                            ImportWorkOutcome::PreContactFailed("reference.import Provider refused")
                        }
                        DispositionKind::EpochFault { reason } => {
                            // R7 / B3: close the single shared Epoch permit FIRST, then notify owner.
                            grant.ctx.invalidate_epoch(reason.clone());
                            publisher_for_fault.invalidate_epoch(reason.clone());
                            ImportWorkOutcome::EpochFault(reason)
                        }
                        DispositionKind::PendingRecovery { .. }
                        | DispositionKind::PartialWork { .. }
                        | DispositionKind::ProvedOutcome { value: None, .. } => {
                            ImportWorkOutcome::PostContactUnproved(
                                "reference.import failed or unknown",
                            )
                        }
                    }
                } else {
                    ImportWorkOutcome::PreContactFailed("reference.import Provider publisher unavailable")
                }
            }
        }
    } else if matches!(
        file_data.slot.as_str(),
        "runtime-credential" | "runtime-credential-replace"
    ) {
        // Sub-path B: Runtime credential delivery into lent `loans.carrier` via D8 `SecretBuf` / `RevocableView`.
        let extracted: Result<(SecretBuf, SecretBuf, String, u64), &'static str> = match &file_data.entry {
            ImportEntry::File {
                executable: false,
                file,
            } => {
                let digest = file.digest().to_string();
                let len = file.length();
                read_verified_file_into_secret(file, FILE_BYTES).and_then(|deliver_buf| {
                    let verify_buf = deliver_buf
                        .try_duplicate_revocable()
                        .map_err(|_| "reference.import secret revoked")?;
                    Ok((deliver_buf, verify_buf, digest, len))
                })
            }
            _ => Err("reference.import credential carriage invalid"),
        };
        drop(file_data.entry);

        match extracted {
            Err(reason) => {
                if let Err(abort) = grant.ctx.check() {
                    ImportWorkOutcome::PreContactAborted(abort)
                } else {
                    ImportWorkOutcome::PreContactFailed(reason)
                }
            }
            Ok((deliver_buf, verify_buf, expected_digest, byte_length)) => {
                let (_d_guard, deliver_view) =
                    register_or_local_secret(&deps.secret_registrar, &grant.key, deliver_buf);
                let (_v_guard, verify_view) =
                    register_or_local_secret(&deps.secret_registrar, &grant.key, verify_buf);
                if let Some(mut carrier) = loans.carrier.take() {
                    if let Err(abort) = grant.ctx.check() {
                        loans.carrier = Some(carrier);
                        deliver_view.zero_now();
                        verify_view.zero_now();
                        ImportWorkOutcome::PreContactAborted(abort)
                    } else {
                        // Validate replacement path components BEFORE mutating the inode.
                        let replace_parts: Result<Option<(String, String, String)>, &'static str> =
                            if file_data.slot == "runtime-credential-replace" {
                                let components = file_data
                                    .relative_path
                                    .iter()
                                    .map(|value| {
                                        value.to_str().ok_or("credential replacement path invalid")
                                    })
                                    .collect::<Result<Vec<_>, _>>();
                                match components {
                                    Ok(parts)
                                        if parts.len() == 3
                                            && parts.iter().all(|v| {
                                                v.len() == 64
                                                    && v.bytes().all(|b| {
                                                        b.is_ascii_hexdigit()
                                                            && !b.is_ascii_uppercase()
                                                    })
                                            }) =>
                                    {
                                        Ok(Some((
                                            parts[0].to_string(),
                                            parts[1].to_string(),
                                            parts[2].to_string(),
                                        )))
                                    }
                                    _ => Err("credential replacement path invalid"),
                                }
                            } else {
                                Ok(None)
                            };
                        match replace_parts {
                            Err(reason) => {
                                loans.carrier = Some(carrier);
                                deliver_view.zero_now();
                                verify_view.zero_now();
                                ImportWorkOutcome::PreContactFailed(reason)
                            }
                            Ok(replace_parts) => {
                                started.store(true, Ordering::SeqCst);
                                let sandbox_name_for_deliver = sandbox.name.clone();
                                let rel_path_for_deliver = file_data.relative_path.clone();
                                let view_for_deliver = deliver_view.clone();
                                let digest_for_deliver = expected_digest.clone();
                                let deliver_res = handle
                                    .run_blocking("transfer.import.credential", move || {
                                        let res = match replace_parts {
                                            Some((addr, expected_rcpt, rcpt)) => carrier
                                                .replace_secret(
                                                    &sandbox_name_for_deliver,
                                                    Path::new(&addr),
                                                    &expected_rcpt,
                                                    &rcpt,
                                                    &view_for_deliver,
                                                    &digest_for_deliver,
                                                ),
                                            None => carrier.import_secret(
                                                &sandbox_name_for_deliver,
                                                &rel_path_for_deliver,
                                                &view_for_deliver,
                                                &digest_for_deliver,
                                            ),
                                        };
                                        (carrier, res)
                                    })
                                    .await;
                                deliver_view.zero_now();
                                let delivered = match deliver_res {
                                    Ok((returned_carrier, res)) => {
                                        loans.carrier = Some(returned_carrier);
                                        res
                                    }
                                    Err(_) => {
                                        verify_view.zero_now();
                                        return {
                                            let _ = handle.cleanup(staged_dir);
                                            AttemptWorkResult {
                                                outcome: ExecutorOutcome::Unknown {
                                                    what: "transfer.import credential worker panicked"
                                                        .to_string(),
                                                    inspection: "inspect_sandbox_state".to_string(),
                                                    detail: None,
                                                },
                                                returns: transfer_returns(loans),
                                                residue: AttemptResidue::Unknown,
                                                proof: None,
                                            }
                                        };
                                    }
                                };
                                match delivered {
                                    Err(_) => {
                                        verify_view.zero_now();
                                        ImportWorkOutcome::PostContactPresentResidue(
                                            "reference.import failed or unknown",
                                        )
                                    }
                                    Ok(mount) => {
                                        let rows = match deps
                                            .sandbox_client
                                            .observe_credential_mounts(
                                                &grant.ctx,
                                                &sandbox.id,
                                                &sandbox.name,
                                            )
                                            .await
                                        {
                                            Ok(Some(rows)) => Ok(rows),
                                            Ok(None) => Err(ImportWorkOutcome::PostContactPresentResidue(
                                                "reference.import failed or unknown",
                                            )),
                                            Err(_) => Err(ImportWorkOutcome::PostContactUnproved(
                                                "reference.import failed or unknown",
                                            )),
                                        };
                                        match rows {
                                            Err(out) => {
                                                verify_view.zero_now();
                                                out
                                            }
                                            Ok(rows) => {
                                                let verified_mounts = loans
                                                    .carrier
                                                    .as_ref()
                                                    .is_some_and(|c| c.verify_mounts(&rows).is_ok());
                                                if !verified_mounts {
                                                    verify_view.zero_now();
                                                    ImportWorkOutcome::PostContactPresentResidue(
                                                        "reference.import failed or unknown",
                                                    )
                                                } else {
                                                    let command = vec![
                                                        "/usr/local/bin/openkit-file-effect"
                                                            .to_string(),
                                                        "credential.verify".to_string(),
                                                        "--path".to_string(),
                                                        mount.target().to_string(),
                                                        "--length".to_string(),
                                                        byte_length.to_string(),
                                                    ];
                                                    let expected = b"OPENKIT_CREDENTIAL_MOUNT_V1\n";
                                                    match verify_view.seal_for_delivery() {
                                                        Err(_) => ImportWorkOutcome::PostContactUnproved(
                                                            "reference.import failed or unknown",
                                                        ),
                                                        Ok(sealed_verify) => match deps
                                                            .sandbox_client
                                                            .exec_credential_verify(
                                                                &grant.ctx,
                                                                &sandbox.name,
                                                                &command,
                                                                sealed_verify,
                                                                expected.len(),
                                                            )
                                                            .await
                                                        {
                                                            Ok((0, ack)) if ack == expected => {
                                                                let carriage = EffectCarriage::reference(
                                                                    &grant.key.object_id,
                                                                    &format!(
                                                                        "sandbox://{}/{}/{}",
                                                                        facts.incarnation_id,
                                                                        file_data.slot,
                                                                        file_data
                                                                            .relative_path
                                                                            .display()
                                                                    ),
                                                                    byte_length,
                                                                );
                                                                match carriage.and_then(|c| {
                                                                    let len = c.byte_length();
                                                                    c.complete().map(|r| (len, r.to_owned()))
                                                                }) {
                                                                    Ok((len, reference)) => {
                                                                        ImportWorkOutcome::Succeeded(json!({
                                                                            "byteLength": len,
                                                                            "reference": reference,
                                                                            "credentialProtection": {
                                                                                "ephemeral": true,
                                                                                "outsideRetainedStorage": true,
                                                                                "excludedFromCapture": true,
                                                                                "excludedFromExport": true
                                                                            }
                                                                        }))
                                                                    }
                                                                    Err(_) => ImportWorkOutcome::PostContactUnproved(
                                                                        "reference.import failed or unknown",
                                                                    ),
                                                                }
                                                            }
                                                            Err(TransferExecError::LocalPreSendRefusal) => {
                                                                ImportWorkOutcome::PreContactFailed(
                                                                    "reference.import local staging refused",
                                                                )
                                                            }
                                                            Ok(_) | Err(TransferExecError::BackendFailed) => {
                                                                ImportWorkOutcome::PostContactPresentResidue(
                                                                    "reference.import failed or unknown",
                                                                )
                                                            }
                                                            Err(TransferExecError::Aborted(_)) => {
                                                                ImportWorkOutcome::PostContactUnproved(
                                                                    "reference.import failed or unknown",
                                                                )
                                                            }
                                                        },
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                } else {
                    deliver_view.zero_now();
                    verify_view.zero_now();
                    ImportWorkOutcome::PreContactFailed("credential binding unavailable")
                }
            }
        }
    } else {
        // Sub-path C: Regular file or directory import via native async `exec_sandbox_interactive_with_ctx`.
        let (sha256, byte_length, kind) = match &mut file_data.entry {
            ImportEntry::File { executable, file } => {
                if file.seal_for_delivery().is_err() {
                    let _ = handle.cleanup(staged_dir);
                    return AttemptWorkResult {
                        outcome: ExecutorOutcome::Failed {
                            cause: "transfer.import staging seal failed".to_string(),
                            residue: FailureResidue::None,
                            detail: Some(json!({ "failureCode": "effect_failed" })),
                        },
                        returns: transfer_returns(loans),
                        residue: AttemptResidue::None,
                        proof: None,
                    };
                }
                (
                    file.digest().to_string(),
                    file.length(),
                    FileEffectKind::ImportReference {
                        executable: *executable,
                    },
                )
            }
            ImportEntry::Directory => (String::new(), 0, FileEffectKind::ImportDirectory),
        };
        let request = FileEffectRequest {
            artifact_submission: false,
            request_id: grant.key.object_id.clone(),
            sandbox_id: sandbox.name.clone(),
            slot: file_data.slot.clone(),
            relative_path: file_data.relative_path.clone(),
            sha256,
            byte_length,
            kind,
            presence: FileEffectPresence::Required,
        };
        if request.validate().is_err() {
            ImportWorkOutcome::PreContactFailed("reference.import request rejected")
        } else if let Ok(command) = request.helper_command() {
            let expected = if kind == FileEffectKind::ImportDirectory {
                String::new()
            } else {
                format!("{} {}\n", request.sha256, request.byte_length)
            };
            let sandbox_client = Arc::clone(&deps.sandbox_client);
            let started_flag = Arc::clone(&started);
            let entry = file_data.entry;
            let inc_id = facts.incarnation_id.clone();
            let sandbox_name = sandbox.name.clone();
            let disposition = GuardedMutation::guarded_async::<
                crate::receipt_store::SharedReceiptStore,
                _,
                _,
                _,
                _,
                _,
                _,
            >(
                &grant.ctx,
                None,
                None,
                |_ctx| async { ValidateDecision::Proceed(()) },
                move |ctx, ()| {
                    let ctx = ctx.clone();
                    async move {
                        let res = sandbox_client
                            .exec_import_entry(
                                &ctx,
                                &sandbox_name,
                                &command,
                                &entry,
                                &request,
                                expected.len(),
                            )
                            .await;
                        match res {
                            Err(TransferExecError::LocalPreSendRefusal) => {
                                // R6 / B2: proved local refusal before any helper RPC left the Host.
                                IssueResult::ProvedPreDispatchFailure {
                                    cause: "local_import_staging_refused".to_owned(),
                                    storage_evidence: crate::receipt_store::StorageEvidence::NotTouched,
                                    outcome_digest: String::new(),
                                }
                            }
                            Ok((0, ack)) if ack == expected.as_bytes() => {
                                started_flag.store(true, Ordering::SeqCst);
                                let carriage = EffectCarriage::reference(
                                    &request.request_id,
                                    &format!(
                                        "sandbox://{}/{}/{}",
                                        inc_id,
                                        request.slot,
                                        request.relative_path.display()
                                    ),
                                    request.byte_length,
                                );
                                match carriage.and_then(|c| {
                                    let len = c.byte_length();
                                    c.complete().map(|r| (len, r.to_owned()))
                                }) {
                                    Ok((len, reference)) => IssueResult::Proved {
                                        value: ImportWorkOutcome::Succeeded(json!({
                                            "byteLength": len,
                                            "reference": reference,
                                        })),
                                        settlement: None,
                                    },
                                    Err(_) => IssueResult::Proved {
                                        value: ImportWorkOutcome::PostContactPresentResidue(
                                            "reference.import failed or unknown",
                                        ),
                                        settlement: None,
                                    },
                                }
                            }
                            Ok(_) | Err(TransferExecError::BackendFailed) => {
                                started_flag.store(true, Ordering::SeqCst);
                                IssueResult::Proved {
                                    value: ImportWorkOutcome::PostContactPresentResidue(
                                        "reference.import failed or unknown",
                                    ),
                                    settlement: None,
                                }
                            }
                            Err(TransferExecError::Aborted(_)) => {
                                started_flag.store(true, Ordering::SeqCst);
                                IssueResult::Proved {
                                    value: ImportWorkOutcome::PostContactUnproved(
                                        "reference.import failed or unknown",
                                    ),
                                    settlement: None,
                                }
                            }
                        }
                    }
                },
            )
            .await;
            match disposition.into_kind() {
                DispositionKind::ProvedOutcome { value: Some(out), .. } => out,
                DispositionKind::NoIssue { abort: Some(abort), .. } => {
                    ImportWorkOutcome::PreContactAborted(abort)
                }
                DispositionKind::NoIssue { .. } => {
                    ImportWorkOutcome::PreContactFailed("reference.import request rejected")
                }
                _ => ImportWorkOutcome::PostContactUnproved("reference.import failed or unknown"),
            }
        } else {
            ImportWorkOutcome::PreContactFailed("reference.import helper command rejected")
        }
    };

    let _ = handle.cleanup(staged_dir);
    let returns = transfer_returns(loans);
    let did_start = started.load(Ordering::SeqCst);
    match work_outcome {
        ImportWorkOutcome::Succeeded(result) => AttemptWorkResult {
            outcome: ExecutorOutcome::Succeeded { result },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        },
        ImportWorkOutcome::PreContactAborted(abort) => {
            transfer_abort_result(false, true, abort, returns)
        }
        ImportWorkOutcome::PreContactFailed(reason) => AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: reason.to_string(),
                residue: FailureResidue::None,
                detail: Some(json!({ "failureCode": "effect_failed" })),
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        },
        ImportWorkOutcome::PostContactUnproved(reason) => {
            if !did_start
                && let Err(abort) = grant.ctx.check()
            {
                return transfer_abort_result(false, true, abort, returns);
            }
            AttemptWorkResult {
                outcome: ExecutorOutcome::Unknown {
                    what: reason.to_string(),
                    inspection: "inspect_sandbox_state".to_string(),
                    detail: Some(json!({ "failureCode": "effect_failed" })),
                },
                returns,
                residue: AttemptResidue::Unknown,
                proof: None,
            }
        }
        // Ruling 3 option (a): never worker-initiated Stop; return Unknown with Present residue so HostControl drives cleanup/health.
        ImportWorkOutcome::PostContactPresentResidue(reason) => AttemptWorkResult {
            outcome: ExecutorOutcome::Unknown {
                what: reason.to_string(),
                inspection: "inspect_sandbox_state".to_string(),
                detail: Some(json!({ "failureCode": "effect_failed" })),
            },
            returns,
            residue: AttemptResidue::Present,
            proof: None,
        },
        ImportWorkOutcome::EpochFault(reason) => AttemptWorkResult {
            outcome: ExecutorOutcome::Unknown {
                what: reason,
                inspection: "epoch_replacement_required".to_string(),
                detail: Some(json!({ "failureCode": "effect_failed" })),
            },
            returns,
            residue: AttemptResidue::Unknown,
            proof: None,
        },
    }
}

/// Attempt worker for `transfer.export` matching frozen L0 `AttemptRuntime::spawn` shape (D2, D5, D8, Ruling 3).
#[allow(dead_code)]
pub(crate) async fn run_transfer_export_attempt(
    deps: TransferExportWorkerDeps,
    grant: AttemptGrant,
    loans: AttemptLoans,
    handle: AttemptHandle,
) -> AttemptWorkResult {
    let returns = transfer_returns(loans);
    let (
        incarnation_id,
        sandbox_id,
        slot,
        relative_path,
        presence,
        purpose,
        max_byte_length,
        terminal_barrier_proved,
        final_status_accepted,
        submission_request_id,
        turn_id,
        launch_id,
        package_snapshot_id,
        lease_id,
        backend_session_id,
    ) = match parse_transfer_spec(&grant.spec) {
        Ok(HostTransferObjectSpec::Export {
            incarnation_id,
            sandbox_id,
            slot,
            relative_path,
            presence,
            purpose,
            max_byte_length,
            terminal_barrier_proved,
            final_status_accepted,
            submission_request_id,
            turn_id,
            launch_id,
            package_snapshot_id,
            lease_id,
            backend_session_id,
        }) => (
            incarnation_id,
            sandbox_id,
            slot,
            relative_path,
            presence,
            purpose,
            max_byte_length,
            terminal_barrier_proved,
            final_status_accepted,
            submission_request_id,
            turn_id,
            launch_id,
            package_snapshot_id,
            lease_id,
            backend_session_id,
        ),
        Ok(_) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "transfer.export worker received non-export spec".to_string(),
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

    if let Err(abort) = grant.ctx.check() {
        return transfer_abort_result(false, false, abort, returns);
    }
    let live = purpose == HostTransferExportPurpose::ArtifactSubmission;
    let presence = match presence {
        HostTransferExportPresence::Required => FileEffectPresence::Required,
        HostTransferExportPresence::Optional => FileEffectPresence::Optional,
    };
    if max_byte_length == 0 || max_byte_length > FILE_BYTES + 1 {
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: "file.export maximum invalid".to_string(),
                residue: FailureResidue::None,
                detail: Some(json!({ "failureCode": "effect_failed" })),
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        };
    }
    if live
        && (presence != FileEffectPresence::Optional
            || [
                submission_request_id.as_deref(),
                turn_id.as_deref(),
                launch_id.as_deref(),
                package_snapshot_id.as_deref(),
                lease_id.as_deref(),
                backend_session_id.as_deref(),
            ]
            .iter()
            .any(|v| v.is_none_or(str::is_empty))
            || terminal_barrier_proved.is_some()
            || final_status_accepted.is_some())
    {
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: "file.export live admission invalid".to_string(),
                residue: FailureResidue::None,
                detail: Some(json!({ "failureCode": "effect_failed" })),
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        };
    }
    if !live && max_byte_length != FILE_EFFECT_MAX_BYTES {
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: "file.export terminal maximum invalid".to_string(),
                residue: FailureResidue::None,
                detail: Some(json!({ "failureCode": "effect_failed" })),
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        };
    }
    let native_name = match crate::openshell_address::sandbox_name(&incarnation_id) {
        Ok(name) if sandbox_id == incarnation_id => name,
        _ => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Succeeded {
                    result: json!({
                        "state": "refused",
                        "reasonCode": "binding_conflict"
                    }),
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            };
        }
    };
    let Some(facts) = grant.sandbox_facts.clone() else {
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Succeeded {
                result: json!({
                    "state": "refused",
                    "reasonCode": "binding_conflict"
                }),
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        };
    };
    if facts.incarnation_id != incarnation_id {
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Succeeded {
                result: json!({
                    "state": "refused",
                    "reasonCode": "binding_conflict"
                }),
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        };
    }
    let proved = deps
        .sandbox_client
        .prove_sandbox(&facts, &grant.ctx)
        .await
        .is_ok_and(|sandbox| sandbox.name == native_name);
    if let Err(abort) = grant.ctx.check() {
        return transfer_abort_result(false, false, abort, returns);
    }
    if !proved {
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Succeeded {
                result: json!({
                    "state": "refused",
                    "reasonCode": "binding_conflict"
                }),
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        };
    }

    let request = FileEffectRequest {
        artifact_submission: live,
        request_id: grant.key.object_id.clone(),
        sandbox_id: native_name.clone(),
        slot: slot.clone(),
        relative_path: PathBuf::from(&relative_path),
        sha256: String::new(),
        byte_length: max_byte_length,
        kind: FileEffectKind::ExportFile,
        presence,
    };
    let terminal_barrier = terminal_barrier_proved.unwrap_or(false);
    let final_status = final_status_accepted.unwrap_or(false);
    if !request.artifact_submission && (!terminal_barrier || !final_status) {
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: "file.export terminal barrier missing".to_string(),
                residue: FailureResidue::None,
                detail: Some(json!({ "failureCode": "effect_failed" })),
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        };
    }
    if request.validate().is_err() {
        return AttemptWorkResult {
            outcome: ExecutorOutcome::Failed {
                cause: "file.export request rejected".to_string(),
                residue: FailureResidue::None,
                detail: Some(json!({ "failureCode": "effect_failed" })),
            },
            returns,
            residue: AttemptResidue::None,
            proof: None,
        };
    }
    let command = match request.helper_command() {
        Ok(command) => command,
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

    let staged_dir = match StagedTempDir::create(&deps.file_staging_root, "transfer-export") {
        Ok(dir) => dir,
        Err(_) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "file.export capacity unavailable".to_string(),
                    residue: FailureResidue::None,
                    detail: Some(json!({ "failureCode": "effect_failed" })),
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            };
        }
    };
    let mut stage = match FileStage::create(staged_dir.path(), request.byte_length, 0) {
        Ok(stage) => stage,
        Err(_) => {
            let _ = handle.cleanup(staged_dir);
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "file.export capacity unavailable".to_string(),
                    residue: FailureResidue::None,
                    detail: Some(json!({ "failureCode": "effect_failed" })),
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            };
        }
    };
    if let Err(abort) = grant.ctx.check() {
        drop(stage);
        let _ = handle.cleanup(staged_dir);
        return transfer_abort_result(false, false, abort, returns);
    }
    let exec_result = deps
        .sandbox_client
        .exec_export_file(
            &grant.ctx,
            &native_name,
            &command,
            &mut stage,
            request.byte_length as usize,
        )
        .await;
    let outcome = match exec_result {
        Ok((0, _)) => match stage_export(&request, stage, terminal_barrier) {
            Ok(retained) => {
                if let Err(abort) = grant.ctx.check() {
                    drop(retained);
                    let _ = handle.cleanup(staged_dir);
                    return transfer_abort_result(false, false, abort, returns);
                }
                let Some(uploader) = deps.uploader.clone() else {
                    drop(retained);
                    let _ = handle.cleanup(staged_dir);
                    return AttemptWorkResult {
                        outcome: ExecutorOutcome::Failed {
                            cause: "transfer.export session unavailable".to_string(),
                            residue: FailureResidue::None,
                            detail: None,
                        },
                        returns,
                        residue: AttemptResidue::None,
                        proof: None,
                    };
                };
                let uploaded = uploader
                    .upload_export(
                        &grant.ctx,
                        &grant.key.object_id,
                        max_byte_length,
                        &retained,
                    )
                    .await;
                let byte_length = retained.byte_length();
                let sha256 = retained.sha256().to_string();
                drop(retained);
                match uploaded {
                    Ok(()) => AttemptWorkResult {
                        outcome: ExecutorOutcome::Succeeded {
                            result: json!({
                                "state": "exported",
                                "byteLength": byte_length,
                                "sha256": sha256,
                                "relativePath": relative_path,
                                "slot": slot,
                            }),
                        },
                        returns,
                        residue: AttemptResidue::None,
                        proof: None,
                    },
                    Err(reason) => {
                        if let Err(abort) = grant.ctx.check() {
                            let _ = handle.cleanup(staged_dir);
                            return transfer_abort_result(false, false, abort, returns);
                        }
                        AttemptWorkResult {
                            outcome: ExecutorOutcome::Failed {
                                cause: reason.to_string(),
                                residue: FailureResidue::None,
                                detail: None,
                            },
                            returns,
                            residue: AttemptResidue::None,
                            proof: None,
                        }
                    }
                }
            }
            Err(reason) => AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: reason.to_string(),
                    residue: FailureResidue::Present,
                    detail: Some(json!({ "failureCode": "effect_failed" })),
                },
                returns,
                residue: AttemptResidue::Present,
                proof: None,
            },
        },
        Ok((2, 0)) if request.presence == FileEffectPresence::Optional => {
            drop(stage);
            AttemptWorkResult {
                outcome: ExecutorOutcome::Succeeded {
                    result: json!({ "state": "absent" }),
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            }
        }
        Ok((3, 0)) if request.artifact_submission => {
            drop(stage);
            AttemptWorkResult {
                outcome: ExecutorOutcome::Succeeded {
                    result: json!({
                        "state": "refused",
                        "reasonCode": "artifact_file_not_regular"
                    }),
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            }
        }
        Err(TransferExecError::LocalPreSendRefusal) => {
            drop(stage);
            AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "file.export local staging refused".to_string(),
                    residue: FailureResidue::None,
                    detail: Some(json!({ "failureCode": "effect_failed" })),
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            }
        }
        Ok(_) | Err(TransferExecError::BackendFailed) => {
            drop(stage);
            // Ruling 3 option (a): return Failed with Present residue; never worker-initiated Stop.
            AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "file.export failed or unknown".to_string(),
                    residue: FailureResidue::Present,
                    detail: Some(json!({ "failureCode": "effect_failed" })),
                },
                returns,
                residue: AttemptResidue::Present,
                proof: None,
            }
        }
        Err(TransferExecError::Aborted(abort)) => {
            drop(stage);
            transfer_abort_result(false, false, abort, returns)
        }
    };
    let _ = handle.cleanup(staged_dir);
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let root = std::env::temp_dir().join(format!(
                "openkit-file-stream-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            Self(root)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn exact_empty_and_binary_originals_survive_repeated_delivery_and_cleanup() {
        for (bytes, digest) in [
            (
                b"".as_slice(),
                "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            ),
            (
                b"\x00\xff\xc3\x28\x80\x0a".as_slice(),
                "sha256:39948221138e963424a7cdbd1659e745f52303800b3954b845a13ca723c0133e",
            ),
        ] {
            let root = Fixture::new();
            let mut stage = FileStage::create(&root.0, bytes.len() as u64, 0).unwrap();
            stage.write_all(bytes).unwrap();
            let file = stage.complete(Some((bytes.len() as u64, digest))).unwrap();
            for _ in 0..2 {
                let mut result = Vec::new();
                file.reader().unwrap().read_to_end(&mut result).unwrap();
                assert_eq!(result, bytes);
            }
            assert_eq!(fs::read_dir(&root.0).unwrap().count(), 1);
            drop(file);
            assert_eq!(fs::read_dir(&root.0).unwrap().count(), 0);
        }
    }

    #[test]
    fn actual_stream_overflow_is_refused_before_the_next_byte_is_written() {
        let root = Fixture::new();
        let mut stage = FileStage::create(&root.0, 2, 0).unwrap();
        stage.write_all(b"ab").unwrap();
        assert!(stage.write_all(b"c").is_err());
        assert_eq!(stage.length(), 2);
        assert!(stage.complete(Some((3, "unused"))).is_err());
        assert_eq!(fs::read_dir(&root.0).unwrap().count(), 0);
    }

    #[test]
    fn changed_or_multiply_linked_retained_bytes_never_reach_a_successor() {
        let root = Fixture::new();
        let mut stage = FileStage::create(&root.0, 3, 0).unwrap();
        stage.write_all(b"abc").unwrap();
        let file = stage.complete(None).unwrap();
        let path = file.stage.directory.as_ref().unwrap().join("payload");
        fs::hard_link(&path, file.stage.directory.as_ref().unwrap().join("alias")).unwrap();
        assert!(file.reader().is_err());
        fs::remove_file(file.stage.directory.as_ref().unwrap().join("alias")).unwrap();
        fs::write(path, b"xyz").unwrap();
        assert!(file.reader().is_err());
    }

    #[test]
    fn one_billion_actual_bytes_use_bounded_carriage_and_match_the_independent_oracle() {
        let root = Fixture::new();
        let mut stage = FileStage::create(&root.0, FILE_BYTES, 0).unwrap();
        let buffer = [0_u8; CHUNK_BYTES];
        let mut remaining = FILE_BYTES;
        while remaining > 0 {
            let count = remaining.min(CHUNK_BYTES as u64) as usize;
            stage.write_all(&buffer[..count]).unwrap();
            remaining -= count as u64;
        }
        assert!(stage.write_all(&[0]).is_err());
        // Python hashlib independently hashed the fixture's fixed zero-byte recipe.
        let file = stage
            .complete(Some((
                FILE_BYTES,
                "sha256:bc17f06f9d9b5f6f79ca189a1772b1a3a38d6e40c45bec50f9c4f28144efddca",
            )))
            .unwrap();
        let mut reader = file.reader().unwrap();
        let mut counted = 0_u64;
        let mut buffer = [1_u8; CHUNK_BYTES];
        loop {
            let read = reader.read(&mut buffer).unwrap();
            if read == 0 {
                break;
            }
            assert!(buffer[..read].iter().all(|byte| *byte == 0));
            counted += read as u64;
        }
        assert_eq!(counted, FILE_BYTES);
    }

    struct FakeSandboxTransferClient {
        prove_ok: bool,
        activate_calls: Arc<std::sync::atomic::AtomicUsize>,
        activate_result: Result<Value, ProviderRefusal>,
        import_exec_result: Result<(i32, Vec<u8>), TransferExecError>,
        export_bytes: Option<Vec<u8>>,
        export_exit: i32,
    }

    impl FakeSandboxTransferClient {
        fn ok_prove() -> Self {
            Self {
                prove_ok: true,
                activate_calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
                activate_result: Ok(json!({ "provider": "ok" })),
                import_exec_result: Ok((0, Vec::new())),
                export_bytes: None,
                export_exit: 0,
            }
        }
    }

    impl SandboxTransferClient for FakeSandboxTransferClient {
        fn prove_sandbox<'a>(
            &'a self,
            facts: &'a SandboxFacts,
            _ctx: &'a ExecCtx,
        ) -> Pin<Box<dyn Future<Output = Result<ProvedSandbox, AddressError>> + Send + 'a>> {
            let ok = self.prove_ok;
            let name = crate::openshell_address::sandbox_name(&facts.incarnation_id)
                .unwrap_or_else(|_| "nh-test".to_string());
            let id = facts
                .native_id
                .clone()
                .unwrap_or_else(|| "native-id-1".to_string());
            Box::pin(async move {
                if ok {
                    Ok(ProvedSandbox {
                        id,
                        name,
                        raw: None,
                    })
                } else {
                    Err(AddressError::Conflict)
                }
            })
        }

        fn activate_static_provider<'a>(
            &'a self,
            _ctx: &'a ExecCtx,
            _sandbox: &'a ProvedSandbox,
            _prior: &'a [StaticProviderBinding],
            _binding: &'a StaticProviderBinding,
            _material: &'a RevocableView,
        ) -> Pin<
            Box<
                dyn Future<
                        Output = Result<
                            Value,
                            crate::openshell_client::StaticProviderActivationError,
                        >,
                    > + Send
                    + 'a,
            >,
        > {
            self.activate_calls.fetch_add(1, Ordering::SeqCst);
            let res = self.activate_result.clone().map_err(
                crate::openshell_client::StaticProviderActivationError::PostWriteUnproved,
            );
            Box::pin(async move { res })
        }

        fn observe_credential_mounts<'a>(
            &'a self,
            _ctx: &'a ExecCtx,
            _sandbox_id: &'a str,
            _sandbox_name: &'a str,
        ) -> Pin<Box<dyn Future<Output = Result<Option<Value>, ExecAbortReason>> + Send + 'a>> {
            Box::pin(async move { Ok(Some(json!([]))) })
        }

        fn exec_credential_verify<'a>(
            &'a self,
            _ctx: &'a ExecCtx,
            _sandbox_name: &'a str,
            _command: &'a [String],
            _sealed: SealedSecret,
            _expected_len: usize,
        ) -> Pin<Box<dyn Future<Output = Result<(i32, Vec<u8>), TransferExecError>> + Send + 'a>> {
            Box::pin(async move { Ok((0, b"OPENKIT_CREDENTIAL_MOUNT_V1\n".to_vec())) })
        }

        fn exec_import_entry<'a>(
            &'a self,
            _ctx: &'a ExecCtx,
            _sandbox_name: &'a str,
            _command: &'a [String],
            _entry: &'a ImportEntry,
            _request: &'a FileEffectRequest,
            _expected_len: usize,
        ) -> Pin<Box<dyn Future<Output = Result<(i32, Vec<u8>), TransferExecError>> + Send + 'a>> {
            let res = self.import_exec_result.clone();
            Box::pin(async move { res })
        }

        fn exec_export_file<'a>(
            &'a self,
            _ctx: &'a ExecCtx,
            _sandbox_name: &'a str,
            _command: &'a [String],
            stage: &'a mut FileStage,
            _output_limit: usize,
        ) -> Pin<Box<dyn Future<Output = Result<(i32, usize), TransferExecError>> + Send + 'a>> {
            let exit = self.export_exit;
            let bytes = self.export_bytes.clone();
            Box::pin(async move {
                if let Some(data) = bytes {
                    stage
                        .write_all(&data)
                        .map_err(|_| TransferExecError::BackendFailed)?;
                    Ok((exit, data.len()))
                } else {
                    Ok((exit, 0))
                }
            })
        }
    }

    struct FakeProviderPublisher(PublicationDecision);

    impl ProviderPublisher for FakeProviderPublisher {
        fn publish<'a>(
            &'a self,
            _key: AttemptKey,
            _proposal: PublicationProposal,
        ) -> Pin<Box<dyn Future<Output = PublicationDecision> + Send + 'a>> {
            let decision = self.0;
            Box::pin(async move { decision })
        }
    }

    struct FakeSecretRegistrar {
        registry: Mutex<crate::staging::SecretRegistry>,
        observers: Mutex<Vec<crate::staging::SecretWipeObserver>>,
    }

    impl FakeSecretRegistrar {
        fn new() -> Self {
            Self {
                registry: Mutex::new(crate::staging::SecretRegistry::new()),
                observers: Mutex::new(Vec::new()),
            }
        }

        fn all_wiped(&self) -> bool {
            let obs = self.observers.lock().unwrap();
            !obs.is_empty() && obs.iter().all(|o| o.is_wiped())
        }
    }

    impl SecretRegistrar for FakeSecretRegistrar {
        fn register_secret(&self, key: AttemptKey, buf: SecretBuf) -> RevocableView {
            let observer = buf.wipe_observer();
            self.observers.lock().unwrap().push(observer);
            self.registry.lock().unwrap().register_secret(key, buf)
        }
    }

    struct FakeImportFetcher {
        incarnation_id: String,
        slot: String,
        relative_path: String,
        payload: Vec<u8>,
        provider_binding: Option<Value>,
    }

    impl TransferImportFetcher for FakeImportFetcher {
        fn fetch_import<'a>(
            &'a self,
            _ctx: &'a ExecCtx,
            _object_id: &'a str,
            staging_root: &'a Path,
        ) -> Pin<Box<dyn Future<Output = Result<(RawImportEntry, Option<Value>), &'static str>> + Send + 'a>> {
            let inc = self.incarnation_id.clone();
            let slot = self.slot.clone();
            let rel = self.relative_path.clone();
            let payload = self.payload.clone();
            let binding = self.provider_binding.clone();
            Box::pin(async move {
                let mut stage = FileStage::create(staging_root, payload.len() as u64, 0)
                    .map_err(|_| "stage failed")?;
                stage.write_all(&payload).map_err(|_| "write failed")?;
                let file = stage.complete(None).map_err(|_| "complete failed")?;
                Ok((
                    RawImportEntry {
                        incarnation_id: inc,
                        attachment_generation: 1,
                        slot,
                        relative_path: PathBuf::from(rel),
                        entry: ImportEntry::File {
                            executable: false,
                            file,
                        },
                    },
                    binding,
                ))
            })
        }
    }

    struct FakeExportUploader {
        uploaded: Arc<Mutex<Vec<(String, String, u64)>>>,
    }

    impl TransferExportUploader for FakeExportUploader {
        fn upload_export<'a>(
            &'a self,
            _ctx: &'a ExecCtx,
            object_id: &'a str,
            _max_byte_length: u64,
            retained: &'a RetainedExportResult,
        ) -> Pin<Box<dyn Future<Output = Result<(), &'static str>> + Send + 'a>> {
            self.uploaded.lock().unwrap().push((
                object_id.to_string(),
                retained.sha256().to_string(),
                retained.byte_length(),
            ));
            Box::pin(async move { Ok(()) })
        }
    }

    fn test_transfer_grant(
        object_id: &str,
        attempt: u64,
        spec: Value,
        facts: Option<SandboxFacts>,
    ) -> (AttemptGrant, crate::exec_ctx::AttemptCancelHandle) {
        use crate::exec_ctx::{EpochCancelToken, OwnerBudget, SystemClock};
        use crate::host_control::{AttemptId, AttemptOp};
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
            kind: HostObjectKind::Transfer,
            op: AttemptOp::StartObject,
            spec,
            budget,
            admitted_at: now,
            deadline_at,
            ctx,
            sandbox_facts: facts,
        };
        (grant, cancel)
    }

    fn test_sandbox_facts(inc_id: &str) -> SandboxFacts {
        use crate::host_control::SandboxStorageTuple;
        SandboxFacts {
            incarnation_id: inc_id.to_string(),
            sandbox_id: inc_id.to_string(),
            sandbox_binding_ref: "create-intent-1".to_string(),
            sandbox_integration_binding_ref: "int-1".to_string(),
            origin_physical_epoch: "hepoch_01960000-0000-7000-8000-000000000001".to_string(),
            native_id: Some("native-sbx-1".to_string()),
            storage: SandboxStorageTuple {
                storage_ref: "storage-1".to_string(),
                attachment_generation: 1,
                scope_digest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
                layout_digest: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_string(),
            },
            credential_view: None,
            bridge_open: true,
            static_provider_names: Vec::new(),
            standing_services: Vec::new(),
            cleanup_facts: None,
        }
    }

    #[tokio::test]
    async fn l4b_transfer_import_static_provider_honors_d7_revocation_and_wipes_secret() {
        use crate::attempt_runtime::{AttemptRuntime, LaneConfig, SpawnOutcome};
        use crate::host_control::PublicationRefusal;

        let root = Fixture::new();
        let inc_id = "sbxi_019af584-1234-7abc-8123-456789abcdef";
        let req_id = "1111111111111111111111111111111111111111111111111111111111111111";
        let registrar = Arc::new(FakeSecretRegistrar::new());
        let client = Arc::new(FakeSandboxTransferClient::ok_prove());
        let activate_calls = Arc::clone(&client.activate_calls);

        let deps = TransferImportWorkerDeps {
            sandbox_client: client,
            fetcher: Some(Arc::new(FakeImportFetcher {
                incarnation_id: inc_id.to_string(),
                slot: "runtime-credential".to_string(),
                relative_path: "openai-key".to_string(),
                payload: b"fixture-provider-secret-value".to_vec(),
                provider_binding: Some(json!({
                    "declarationId": "provider",
                    "grantId": "grant",
                    "planId": "plan",
                    "receiptId": "receipt",
                    "vaultReferenceId": "reference",
                    "materialVersion": 1,
                    "providerInstanceId": "logical-provider",
                    "providerType": "generic",
                    "credentialKey": "GITHUB_TOKEN",
                    "profileId": "github_mcp",
                    "deploymentId": "deployment",
                    "workspaceId": "workspace",
                    "accessShape": {
                        "id": "github_mcp",
                        "credentialKey": "GITHUB_TOKEN",
                        "endpoints": [{
                            "name": "github_api",
                            "host": "api.github.com",
                            "port": 443,
                            "binaries": ["/usr/bin/curl"]
                        }]
                    },
                    "policyIntent": {
                        "additionalFilesystemGrants": [],
                        "additionalNetworkEndpoints": []
                    }
                })),
            })),
            provider_publisher: Some(Arc::new(FakeProviderPublisher(
                PublicationDecision::Revoked(PublicationRefusal::ObjectCancelling),
            ))),
            secret_registrar: Some(registrar.clone()),
            prior_static_providers: Vec::new(),
            file_staging_root: root.0.clone(),
        };

        let (grant, _cancel) = test_transfer_grant(
            req_id,
            1,
            json!({
                "operation": "import",
                "incarnationId": inc_id,
                "sandboxId": inc_id,
                "attachmentGeneration": 1,
                "slot": "runtime-credential",
                "relativePath": "openai-key",
                "entryKind": "file"
            }),
            Some(test_sandbox_facts(inc_id)),
        );
        let (runtime, mut exit_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
        assert!(matches!(
            runtime.spawn(grant, AttemptLoans::default(), move |g, l, h| {
                run_transfer_import_attempt(deps, g, l, h)
            }),
            SpawnOutcome::Registered { .. }
        ));
        let notice = exit_rx.recv().await.expect("exit notice");
        assert!(matches!(notice.outcome, ExecutorOutcome::Unknown { .. }));
        assert_eq!(notice.residue, AttemptResidue::Unknown);
        assert_eq!(
            activate_calls.load(Ordering::SeqCst),
            1,
            "H-P5: activation runs before standing publication; revoked publish reports post-contact Unknown"
        );
        assert!(
            registrar.all_wiped(),
            "D8 secret buffer must be wiped synchronously after revocation"
        );
    }

    #[tokio::test]
    async fn l4b_transfer_import_regular_file_post_contact_failure_reports_present_residue() {
        use crate::attempt_runtime::{AttemptRuntime, LaneConfig, SpawnOutcome};

        let root = Fixture::new();
        let inc_id = "sbxi_019af584-1234-7abc-8123-456789abcdee";
        let req_id = "2222222222222222222222222222222222222222222222222222222222222222";
        let mut fake = FakeSandboxTransferClient::ok_prove();
        fake.import_exec_result = Err(TransferExecError::BackendFailed);
        let deps = TransferImportWorkerDeps {
            sandbox_client: Arc::new(fake),
            fetcher: Some(Arc::new(FakeImportFetcher {
                incarnation_id: inc_id.to_string(),
                slot: "workspace".to_string(),
                relative_path: "hello.txt".to_string(),
                payload: b"hello world".to_vec(),
                provider_binding: None,
            })),
            provider_publisher: None,
            secret_registrar: None,
            prior_static_providers: Vec::new(),
            file_staging_root: root.0.clone(),
        };
        let (grant, _cancel) = test_transfer_grant(
            req_id,
            2,
            json!({
                "operation": "import",
                "incarnationId": inc_id,
                "sandboxId": inc_id,
                "attachmentGeneration": 1,
                "slot": "workspace",
                "relativePath": "hello.txt",
                "entryKind": "file"
            }),
            Some(test_sandbox_facts(inc_id)),
        );
        let (runtime, mut exit_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
        assert!(matches!(
            runtime.spawn(grant, AttemptLoans::default(), move |g, l, h| {
                run_transfer_import_attempt(deps, g, l, h)
            }),
            SpawnOutcome::Registered { .. }
        ));
        let notice = exit_rx.recv().await.expect("exit notice");
        assert!(matches!(notice.outcome, ExecutorOutcome::Unknown { .. }));
        assert_eq!(
            notice.residue,
            AttemptResidue::Present,
            "Ruling 3(a): post-contact failure returns Present residue without worker-initiated Stop"
        );
    }

    #[tokio::test]
    async fn l4b_transfer_export_streams_verifies_and_uploads_then_handles_absent_and_not_regular() {
        use crate::attempt_runtime::{AttemptRuntime, LaneConfig, SpawnOutcome};

        let root = Fixture::new();
        let inc_id = "sbxi_019af584-1234-7abc-8123-456789abcded";
        let req_id_ok = "3333333333333333333333333333333333333333333333333333333333333333";
        let req_id_nr = "4444444444444444444444444444444444444444444444444444444444444444";
        let uploaded = Arc::new(Mutex::new(Vec::new()));
        let mut fake = FakeSandboxTransferClient::ok_prove();
        fake.export_bytes = Some(b"artifact-bytes".to_vec());
        fake.export_exit = 0;

        let deps = TransferExportWorkerDeps {
            sandbox_client: Arc::new(fake),
            uploader: Some(Arc::new(FakeExportUploader {
                uploaded: Arc::clone(&uploaded),
            })),
            file_staging_root: root.0.clone(),
        };
        let (grant, _cancel) = test_transfer_grant(
            req_id_ok,
            1,
            json!({
                "operation": "export",
                "incarnationId": inc_id,
                "sandboxId": inc_id,
                "slot": "workspace",
                "relativePath": "out.txt",
                "presence": "optional",
                "purpose": "artifact-submission",
                "maxByteLength": 1024,
                "submissionRequestId": "sub-1",
                "turnId": "turn-1",
                "launchId": "launch-1",
                "packageSnapshotId": "pkg-1",
                "leaseId": "lease-1",
                "backendSessionId": "sess-1"
            }),
            Some(test_sandbox_facts(inc_id)),
        );
        let (runtime, mut exit_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
        assert!(matches!(
            runtime.spawn(grant, AttemptLoans::default(), move |g, l, h| {
                run_transfer_export_attempt(deps, g, l, h)
            }),
            SpawnOutcome::Registered { .. }
        ));
        let notice = exit_rx.recv().await.expect("exit notice");
        match notice.outcome {
            ExecutorOutcome::Succeeded { result } => {
                assert_eq!(result["state"], "exported");
                assert_eq!(result["byteLength"], 14);
                assert_eq!(result["relativePath"], "out.txt");
            }
            other => panic!("expected Succeeded, got {other:?}"),
        }
        assert_eq!(uploaded.lock().unwrap().len(), 1);

        // Exit status 3 on artifact_submission -> Succeeded { state: "refused", reasonCode: "artifact_file_not_regular" }.
        let mut fake_not_reg = FakeSandboxTransferClient::ok_prove();
        fake_not_reg.export_exit = 3;
        let deps_nr = TransferExportWorkerDeps {
            sandbox_client: Arc::new(fake_not_reg),
            uploader: None,
            file_staging_root: root.0.clone(),
        };
        let (grant_nr, _cancel2) = test_transfer_grant(
            req_id_nr,
            2,
            json!({
                "operation": "export",
                "incarnationId": inc_id,
                "sandboxId": inc_id,
                "slot": "workspace",
                "relativePath": "out.txt",
                "presence": "optional",
                "purpose": "artifact-submission",
                "maxByteLength": 1024,
                "submissionRequestId": "sub-1",
                "turnId": "turn-1",
                "launchId": "launch-1",
                "packageSnapshotId": "pkg-1",
                "leaseId": "lease-1",
                "backendSessionId": "sess-1"
            }),
            Some(test_sandbox_facts(inc_id)),
        );
        assert!(matches!(
            runtime.spawn(grant_nr, AttemptLoans::default(), move |g, l, h| {
                run_transfer_export_attempt(deps_nr, g, l, h)
            }),
            SpawnOutcome::Registered { .. }
        ));
        let notice_nr = exit_rx.recv().await.expect("exit notice");
        assert!(matches!(
            notice_nr.outcome,
            ExecutorOutcome::Succeeded { ref result }
                if result["state"] == "refused" && result["reasonCode"] == "artifact_file_not_regular"
        ));
    }
}
