//! Epoch-private Docker image load/import backend implementing `durable_store::ImageBackendOps` (Rank 4).

// Owner of Docker image probe/import deadline clocks.
#![allow(clippy::disallowed_methods)]

use super::fault::EpochFault;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::fd::OwnedFd;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use crate::durable_store::{ImageStore, OciArchive, StoreError, StoreLineage};
use crate::exec_core::{ExecDeadline, SystemClock};

/// Absolute hard bound shared by archive-name verification and one cold image load.
pub const MID_EPOCH_IMPORT_TIMEOUT: Duration = Duration::from_secs(300);

/// Separate per-command bound for small image metadata replies and post-load inspection.
pub(super) const IMAGE_METADATA_TIMEOUT: Duration = Duration::from_secs(45);

/// Attempt-local image import outcome.
#[cfg_attr(not(test), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttemptImportOutcome {
    /// The exact digest was already present in the current private backend.
    AlreadyPresent,
    /// Verified store content was imported and re-verified.
    Imported,
}

/// Fail-closed local image-import errors that do not invalidate a healthy epoch.
#[cfg_attr(not(test), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageImportError {
    /// Store content is missing, corrupt, or otherwise unusable.
    Store,
    /// The exact-image presence probe could not execute.
    Probe,
    /// The bounded stock Docker image load failed.
    Load,
    /// The exact post-load Docker inspection failed.
    Inspect,
    /// Post-import inspection did not return the exact requested digest.
    DigestMismatch,
}

impl From<StoreError> for ImageImportError {
    fn from(_: StoreError) -> Self {
        Self::Store
    }
}

/// Minimum private-backend image operations used by readiness and attempts.
#[cfg_attr(not(test), allow(dead_code))]
pub trait ImageBackend {
    /// Returns whether the exact digest is already installed.
    fn contains_digest(&mut self, digest: &str) -> Result<bool, ImageImportError>;

    /// Imports verified inert content within the caller's hard bound.
    fn import_verified(
        &mut self,
        digest: &str,
        content: File,
        timeout: Duration,
    ) -> Result<(), ImageImportError>;

    /// Returns the backend's exact installed image digest.
    fn inspect_digest(&mut self, digest: &str) -> Result<String, ImageImportError>;
}

/// Captures one small Docker metadata reply under the build and per-command bounds.
///
/// Output is nonblocking and capped, so an unavailable daemon or malformed reply
/// cannot hold the lifecycle owner indefinitely or allocate an unbounded buffer.
pub(super) fn run_image_metadata_command(
    command: Command,
    deadline: Instant,
) -> Result<String, ImageImportError> {
    run_image_metadata_command_cancellable(command, deadline, None)
}

/// Captures one small Docker metadata reply, killing and reaping the child immediately on cancel or deadline (G8).
fn run_image_metadata_command_cancellable(
    mut command: Command,
    deadline: Instant,
    cancelled: Option<&AtomicBool>,
) -> Result<String, ImageImportError> {
    let deadline = deadline.min(Instant::now() + IMAGE_METADATA_TIMEOUT);
    if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) || Instant::now() >= deadline {
        return Err(ImageImportError::Inspect);
    }
    let (mut stdout, writer) = UnixStream::pair().map_err(|_| ImageImportError::Inspect)?;
    stdout
        .set_nonblocking(true)
        .map_err(|_| ImageImportError::Inspect)?;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::from(OwnedFd::from(writer)))
        .stderr(Stdio::inherit());
    let bound = crate::exec_core::ExecDeadline::from_std_deadline(deadline);
    let mut registered = bound
        .spawn_pgid(&mut command)
        .map_err(|_| ImageImportError::Inspect)?
        .map_err(|_| ImageImportError::Inspect)?;
    drop(command);
    let read_result = (|| {
        let mut output = Vec::new();
        let mut buffer = [0_u8; 1024];
        loop {
            if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst))
                || Instant::now() >= deadline
            {
                return Err(ImageImportError::Inspect);
            }
            match stdout.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => {
                    if output.len() + count > 8192 {
                        return Err(ImageImportError::Inspect);
                    }
                    output.extend_from_slice(&buffer[..count]);
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    crate::exec_core::ExecCtx::sleep_blocking_step(Duration::from_millis(5));
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => return Err(ImageImportError::Inspect),
            }
        }
        String::from_utf8(output).map_err(|_| ImageImportError::Inspect)
    })();
    drop(stdout);
    match read_result {
        Ok(text) => {
            if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
                let _ = registered.kill_and_reap();
                return Err(ImageImportError::Inspect);
            }
            let status = registered
                .wait_blocking()
                .map_err(|_| ImageImportError::Inspect)?;
            if status.success() {
                Ok(text)
            } else {
                Err(ImageImportError::Inspect)
            }
        }
        Err(err) => {
            let _ = registered.kill_and_reap();
            Err(err)
        }
    }
}

fn run_bounded_probe(command: Command, deadline: Instant) -> Result<bool, ImageImportError> {
    run_bounded_probe_cancellable(command, deadline, None)
}

/// Waits for one presence probe through `ExecDeadline::spawn_pgid` (R5 / G8).
fn run_bounded_probe_cancellable(
    mut command: Command,
    deadline: Instant,
    cancelled: Option<&AtomicBool>,
) -> Result<bool, ImageImportError> {
    if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) || Instant::now() >= deadline {
        return Err(ImageImportError::Probe);
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit());
    let bound = crate::exec_core::ExecDeadline::from_std_deadline(deadline);
    let registered = bound
        .spawn_pgid(&mut command)
        .map_err(|_| ImageImportError::Probe)?
        .map_err(|_| ImageImportError::Probe)?;
    let status = registered
        .wait_blocking()
        .map_err(|_| ImageImportError::Probe)?;
    if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
        return Err(ImageImportError::Probe);
    }
    Ok(status.success())
}

fn start_store_error(error: StoreError) -> &'static str {
    match error {
        StoreError::Capacity => {
            "image store capacity exceeded. Increase it with 'nanohost image capacity <bytes>' or explicitly remove an unused image"
        }
        StoreError::Busy => "image store busy. Wait for the active image operation to finish",
        StoreError::DigestMismatch | StoreError::Corrupt => {
            "OpenShell archive verification failed. Check the release pin and the Docker export"
        }
        StoreError::Io(error) if error.timed_out() => {
            "startup deadline expired while reading or saving an OpenShell image. Check disk and Docker performance"
        }
        StoreError::Io(error) => {
            crate::durable_store::AcquisitionError::Io(error)
                .report_effect_failure(&mut io::stderr().lock());
            "could not read or save the OpenShell archive. Check the Docker log, free disk space and image store permissions"
        }
        _ => {
            "invalid OpenShell image or store metadata. Inspect 'nanohost image list' and the installed release"
        }
    }
}

/// Direct Docker CLI projection bound to the epoch-private socket.
#[derive(Clone)]
pub struct DockerImageBackend {
    docker_socket: PathBuf,
    #[cfg(test)]
    pub(super) program: PathBuf,
    #[cfg(test)]
    probe_budget: Duration,
}

impl DockerImageBackend {
    /// Prepare one embedded release pin before the Gateway sees the fresh Docker.
    /// A digest-only export has no repository name when Docker loads it again.
    pub(super) fn prepare_start_image(
        &self,
        store: &ImageStore,
        pin: &str,
        deadline: Instant,
    ) -> Result<(), &'static str> {
        let (tag, digest) = pin.split_once('@').ok_or("invalid OpenShell image pin")?;
        let (repository, _) = tag
            .rsplit_once(':')
            .ok_or("missing OpenShell image version")?;
        let lineage = StoreLineage::Registry(pin.to_owned());
        let acquired_at = SystemClock::wall_now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|_| "check the Host system clock")?
            .as_secs();
        match store.read_start_image(digest, lineage.clone(), acquired_at, deadline) {
            Ok(content) => {
                self.load_checked_archive(content, deadline, None, None)
                    .map_err(|_| {
                        if Instant::now() >= deadline {
                            "startup deadline expired during image load. Check the Docker log"
                        } else {
                            "private Docker could not load the verified image. Check the Docker log and free disk space"
                        }
                    })?;
                let mut command = self.command();
                command.args(["image", "tag", digest, tag]);
                run_image_metadata_command(command, deadline).map_err(
                    |_| "private Docker could not tag the loaded image. Check the Docker log",
                )?;
            }
            Err(error @ (StoreError::Missing | StoreError::Corrupt)) => {
                let capacity = store.capacity().map_err(start_store_error)?;
                if capacity.used >= capacity.limit {
                    return Err(start_store_error(StoreError::Capacity));
                }
                let damaged = error == StoreError::Corrupt;
                let state = if damaged { "damaged" } else { "missing" };
                eprintln!("NanoHost startup found a {state} OpenShell image. Downloading {pin}");
                let mut pull = self.command();
                pull.env(
                    "DOCKER_CONFIG",
                    self.docker_socket
                        .parent()
                        .ok_or("invalid private Docker socket")?,
                )
                .args([
                    "image",
                    "pull",
                    "--quiet",
                    &format!("{repository}@{digest}"),
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
                let child = ExecDeadline::from_std_deadline(deadline)
                    .spawn_pgid(&mut pull)
                    .map_err(|_| "startup deadline expired before the registry download")?
                    .map_err(
                        |_| "could not start the Docker client. Check the Host installation",
                    )?;
                let status = child.wait_blocking().map_err(|reason| match reason {
                    crate::exec_core::ExecAbortReason::DeadlineExceeded => {
                        "registry download exceeded the startup deadline. Check DNS and HTTPS access to the registry"
                    }
                    _ => "registry download interrupted. Check the Docker log",
                })?;
                if !status.success() {
                    return Err(if damaged {
                        "stored image damaged and registry download failed. Check DNS and HTTPS access to the registry"
                    } else {
                        "image missing and registry download failed. Check DNS and HTTPS access to the registry"
                    });
                }
                store
                    .admit_archive(
                        digest,
                        lineage,
                        acquired_at,
                        None,
                        Some(deadline),
                        |writer, limit| self.save_start_image(digest, writer, limit, deadline),
                    )
                    .map_err(start_store_error)?;
            }
            Err(error) => return Err(start_store_error(error)),
        }
        let actual = self.inspect_manifest(pin, deadline).map_err(
            |_| "private Docker could not resolve the OpenShell release name. Check the Docker log",
        )?;
        if actual != digest {
            return Err(
                "private Docker returned the wrong manifest for the OpenShell release name",
            );
        }
        Ok(())
    }

    /// Stream the one platform manifest directly into the store's paced writer.
    fn save_start_image(
        &self,
        digest: &str,
        writer: &mut impl Write,
        limit: u64,
        deadline: Instant,
    ) -> Result<u64, StoreError> {
        let bound = ExecDeadline::from_std_deadline(deadline);
        let (mut stream, output) = UnixStream::pair()?;
        let mut command = self.command();
        command
            .args(["image", "save", digest])
            .stdin(Stdio::null())
            .stdout(Stdio::from(OwnedFd::from(output)))
            .stderr(Stdio::inherit());
        let timeout = |_| io::Error::from(io::ErrorKind::TimedOut);
        let child = bound.spawn_pgid(&mut command).map_err(timeout)??;
        drop(command);
        let mut written = 0;
        let mut buffer = [0; OciArchive::CHUNK_BYTES];
        loop {
            bound.check().map_err(timeout)?;
            stream.set_read_timeout(Some(bound.remaining()))?;
            let count = match stream.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => count,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error.into()),
            };
            written += count as u64;
            if written > limit {
                return Err(StoreError::Capacity);
            }
            writer.write_all(&buffer[..count])?;
        }
        if !child.wait_blocking().map_err(timeout)?.success() {
            return Err(io::Error::other("Docker image save failed").into());
        }
        Ok(written)
    }

    /// Creates one direct backend projection for the epoch-private daemon.
    pub fn new(docker_socket: PathBuf) -> Self {
        Self {
            docker_socket,
            #[cfg(test)]
            program: PathBuf::from("/usr/bin/docker"),
            #[cfg(test)]
            probe_budget: IMAGE_METADATA_TIMEOUT,
        }
    }

    /// Returns the exact epoch-private Docker socket used by image effects.
    pub fn docker_socket(&self) -> &Path {
        &self.docker_socket
    }

    /// Builds a direct Docker command bound only to the epoch-private daemon.
    fn command(&self) -> Command {
        #[cfg(test)]
        let mut command = crate::exec_core::ExecCtx::command_pgid(&self.program);
        #[cfg(not(test))]
        let mut command = crate::exec_core::ExecCtx::command_pgid("/usr/bin/docker");
        command.env(
            "DOCKER_HOST",
            format!("unix://{}", self.docker_socket.display()),
        );
        command
    }

    /// Reads independent physical absence on the one-slot private daemon.
    pub fn prove_empty_containers(&self, deadline: Instant) -> Result<(), EpochFault> {
        let mut command = self.command();
        command.args(["container", "ls", "--all", "--quiet"]);
        let output = run_image_metadata_command(command, deadline)
            .map_err(|_| EpochFault::DeleteOutcomeUncertain)?;
        if !output.trim().is_empty() {
            return Err(EpochFault::DeleteOutcomeUncertain);
        }
        Ok(())
    }

    /// Reads the selected manifest descriptor, never a configuration ID or mutable tag identity.
    fn inspect_manifest(
        &self,
        reference: &str,
        deadline: Instant,
    ) -> Result<String, ImageImportError> {
        self.inspect_manifest_cancellable(reference, deadline, None)
    }

    fn inspect_manifest_cancellable(
        &self,
        reference: &str,
        deadline: Instant,
        cancelled: Option<&AtomicBool>,
    ) -> Result<String, ImageImportError> {
        let mut command = self.command();
        command.args([
            "image",
            "inspect",
            "--format",
            "{{.Descriptor.digest}}",
            reference,
        ]);
        let output = run_image_metadata_command_cancellable(command, deadline, cancelled)?;
        let digest = output.trim();
        if !is_canonical_local_digest(digest) {
            return Err(ImageImportError::DigestMismatch);
        }
        Ok(digest.to_string())
    }
}

#[cfg(test)]
mod fixtures;

/// Aborts local archive validation promptly when cancellation is signalled before backend contact (G8).
struct CancellableReadSeek<'a, R> {
    inner: &'a mut R,
    cancelled: Option<&'a AtomicBool>,
}

impl<R: Read> Read for CancellableReadSeek<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self
            .cancelled
            .is_some_and(|flag| flag.load(Ordering::SeqCst))
        {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "cancelled"));
        }
        self.inner.read(buf)
    }
}

impl<R: Seek> Seek for CancellableReadSeek<'_, R> {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        if self
            .cancelled
            .is_some_and(|flag| flag.load(Ordering::SeqCst))
        {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "cancelled"));
        }
        self.inner.seek(pos)
    }
}

/// Aborts local archive validation promptly when `ExecutionContext` aborts before backend contact (C7, A10).
struct CancellableReadSeekExecCtx<'a, R> {
    inner: &'a mut R,
    ctx: &'a crate::exec_core::ExecCtx,
}

impl<R: Read> Read for CancellableReadSeekExecCtx<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.ctx.check().is_err() {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "aborted"));
        }
        self.inner.read(buf)
    }
}

impl<R: Seek> Seek for CancellableReadSeekExecCtx<'_, R> {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        if self.ctx.check().is_err() {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "aborted"));
        }
        self.inner.seek(pos)
    }
}

#[allow(dead_code)]
fn run_image_command_with_ctx(
    mut command: Command,
    ctx: &crate::exec_core::ExecCtx,
    mutated: Option<&AtomicBool>,
) -> Result<String, ImageImportError> {
    if ctx.check().is_err() {
        return Err(ImageImportError::Inspect);
    }
    let (mut stdout, writer) = UnixStream::pair().map_err(|_| ImageImportError::Inspect)?;
    stdout
        .set_nonblocking(true)
        .map_err(|_| ImageImportError::Inspect)?;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::from(OwnedFd::from(writer)))
        .stderr(Stdio::inherit());
    let mut registered = ctx
        .spawn_pgid_notifying(&mut command, mutated)
        .map_err(|_| ImageImportError::Inspect)?
        .map_err(|_| ImageImportError::Inspect)?;
    drop(command);
    let mut output = Vec::new();
    let mut buffer = [0_u8; 1024];
    let mut eof = false;
    loop {
        if ctx.check().is_err() {
            let _ = registered.kill_and_reap();
            return Err(ImageImportError::Inspect);
        }
        loop {
            match stdout.read(&mut buffer) {
                Ok(0) => {
                    eof = true;
                    break;
                }
                Ok(count) => {
                    if output.len() + count > 8192 {
                        let _ = registered.kill_and_reap();
                        return Err(ImageImportError::Inspect);
                    }
                    output.extend_from_slice(&buffer[..count]);
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => {
                    let _ = registered.kill_and_reap();
                    return Err(ImageImportError::Inspect);
                }
            }
        }
        if eof {
            break;
        }
        ctx.sleep_blocking_bounded(Duration::from_millis(5));
    }
    let status = registered
        .wait_blocking()
        .map_err(|_| ImageImportError::Inspect)?;
    if !status.success() {
        return Err(ImageImportError::Inspect);
    }
    String::from_utf8(output).map_err(|_| ImageImportError::Inspect)
}

#[allow(dead_code)]
fn run_bounded_probe_with_ctx(
    mut command: Command,
    ctx: &crate::exec_core::ExecCtx,
) -> Result<bool, ImageImportError> {
    if ctx.check().is_err() {
        return Err(ImageImportError::Probe);
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit());
    let registered = ctx
        .spawn_pgid(&mut command)
        .map_err(|_| ImageImportError::Probe)?
        .map_err(|_| ImageImportError::Probe)?;
    let status = registered
        .wait_blocking()
        .map_err(|_| ImageImportError::Probe)?;
    Ok(status.success())
}

#[allow(dead_code)]
impl DockerImageBackend {
    pub fn contains_digest_with_ctx(
        &self,
        digest: &str,
        ctx: &crate::exec_core::ExecCtx,
    ) -> Result<bool, ImageImportError> {
        let mut command = self.command();
        command.args(["image", "inspect", digest]);
        run_bounded_probe_with_ctx(command, ctx)
    }

    pub(super) fn inspect_manifest_with_ctx(
        &self,
        reference: &str,
        ctx: &crate::exec_core::ExecCtx,
    ) -> Result<String, ImageImportError> {
        let mut command = self.command();
        command.args([
            "image",
            "inspect",
            "--format",
            "{{.Descriptor.digest}}",
            reference,
        ]);
        let output = run_image_command_with_ctx(command, ctx, None)?;
        let digest = output.trim();
        if !is_canonical_local_digest(digest) {
            return Err(ImageImportError::DigestMismatch);
        }
        Ok(digest.to_owned())
    }

    pub(super) fn inspect_digest_with_ctx(
        &self,
        digest: &str,
        ctx: &crate::exec_core::ExecCtx,
    ) -> Result<String, ImageImportError> {
        let actual = self.inspect_manifest_with_ctx(digest, ctx)?;
        if actual == digest {
            Ok(actual)
        } else {
            Err(ImageImportError::DigestMismatch)
        }
    }

    fn retained_alias_digest_with_ctx(
        &self,
        alias: &str,
        ctx: &crate::exec_core::ExecCtx,
    ) -> Result<Option<String>, ImageImportError> {
        let filter = format!("reference={alias}");
        let mut command = self.command();
        command.args([
            "image",
            "ls",
            "--filter",
            &filter,
            "--format",
            "{{.Repository}}:{{.Tag}}",
        ]);
        let output = run_image_command_with_ctx(command, ctx, None)?;
        if output.is_empty() {
            return Ok(None);
        }
        if output.trim() != alias {
            return Err(ImageImportError::Inspect);
        }
        self.inspect_manifest_with_ctx(alias, ctx).map(Some)
    }
}

#[allow(clippy::enum_variant_names)]
enum GatedLoadError {
    CancelledBeforeContact,
    DeadlineBeforeContact,
    FailedBeforeContact,
    FailedAfterContact,
}

impl DockerImageBackend {
    pub(super) fn import_verified_gated_with_ctx(
        &self,
        mut content: File,
        ctx: &crate::exec_core::ExecCtx,
        backend_contacted: Option<&AtomicBool>,
    ) -> Result<(), crate::exec_core::ExecAbortReason> {
        ctx.check()?;
        {
            let mut reader = CancellableReadSeekExecCtx {
                inner: &mut content,
                ctx,
            };
            if OciArchive::verify_raw_import_names_before(&mut reader, ctx.deadline_at()).is_err() {
                return Err(ctx
                    .check()
                    .err()
                    .unwrap_or(crate::exec_core::ExecAbortReason::DeadlineExceeded));
            }
        }
        ctx.check()?;
        let mut command = self.command();
        command
            .args(["image", "load"])
            .stdin(Stdio::from(content))
            .stdout(Stdio::null())
            .stderr(Stdio::inherit());
        let registered = ctx
            .spawn_pgid_notifying(&mut command, backend_contacted)?
            .map_err(|_| crate::exec_core::ExecAbortReason::DeadlineExceeded)?;
        let status = registered.wait_blocking()?;
        if status.success() {
            Ok(())
        } else {
            Err(ctx
                .check()
                .err()
                .unwrap_or(crate::exec_core::ExecAbortReason::DeadlineExceeded))
        }
    }

    /// Binds verified retained parent content under `&ExecCtx` with whole-process-group kill/reap (D5).
    pub fn bind_retained_parent_with_ctx(
        &self,
        digest: &str,
        alias: &str,
        content: File,
        ctx: &crate::exec_core::ExecCtx,
        mutated: &AtomicBool,
    ) -> Result<(), ImageImportError> {
        if !is_canonical_local_digest(digest)
            || alias
                != OciArchive::retained_parent_alias(digest)
                    .map_err(|_| ImageImportError::DigestMismatch)?
        {
            return Err(ImageImportError::DigestMismatch);
        }
        if let Some(actual) = self.retained_alias_digest_with_ctx(alias, ctx)? {
            return if actual == digest {
                Ok(())
            } else {
                Err(ImageImportError::DigestMismatch)
            };
        }
        self.import_verified_gated_with_ctx(content, ctx, Some(mutated))
            .map_err(|_| ImageImportError::Load)?;
        if self.inspect_manifest_with_ctx(digest, ctx)? != digest {
            return Err(ImageImportError::DigestMismatch);
        }
        match self.retained_alias_digest_with_ctx(alias, ctx)? {
            Some(actual) if actual == digest => return Ok(()),
            Some(_) => return Err(ImageImportError::DigestMismatch),
            None => {}
        }
        let mut command = self.command();
        command.args(["image", "tag", digest, alias]);
        run_image_command_with_ctx(command, ctx, Some(mutated))?;
        if self.retained_alias_digest_with_ctx(alias, ctx)?.as_deref() != Some(digest) {
            return Err(ImageImportError::DigestMismatch);
        }
        Ok(())
    }

    /// Imports an already-verified archive from `store` under `&ExecCtx` with contact tracking (D5).
    pub fn import_attempt_image_with_ctx(
        &self,
        store: &ImageStore,
        digest: &str,
        ctx: &crate::exec_core::ExecCtx,
        backend_contacted: &AtomicBool,
    ) -> Result<
        crate::durable_store::ImageBackendImportOutcome,
        crate::durable_store::ImageBackendImportError,
    > {
        use crate::durable_store::{ImageBackendImportError, ImageBackendImportOutcome};
        use crate::exec_core::ExecAbortReason;

        let map_abort = |abort: ExecAbortReason| match abort {
            ExecAbortReason::Cancelled => ImageBackendImportError::CancelledBeforeContact,
            ExecAbortReason::DeadlineExceeded => ImageBackendImportError::DeadlineBeforeContact,
            ExecAbortReason::EpochFailed => ImageBackendImportError::EpochFailedBeforeContact,
        };
        ctx.check().map_err(map_abort)?;
        let content = store
            .read_verified_with_ctx(digest, ctx)
            .map_err(|_| match ctx.check() {
                Err(abort) => map_abort(abort),
                Ok(()) => ImageBackendImportError::FailedBeforeContact,
            })?;
        ctx.check().map_err(map_abort)?;
        match self.contains_digest_with_ctx(digest, ctx) {
            Ok(true) => {
                ctx.check().map_err(map_abort)?;
                if self
                    .inspect_digest_with_ctx(digest, ctx)
                    .map_err(|_| match ctx.check() {
                        Err(abort) => map_abort(abort),
                        Ok(()) => ImageBackendImportError::FailedBeforeContact,
                    })?
                    != digest
                {
                    return Err(ImageBackendImportError::FailedBeforeContact);
                }
                return Ok(ImageBackendImportOutcome::AlreadyPresent);
            }
            Ok(false) => {}
            Err(_) => {
                return Err(match ctx.check() {
                    Err(abort) => map_abort(abort),
                    Ok(()) => ImageBackendImportError::FailedBeforeContact,
                });
            }
        }
        if let Err(abort) =
            self.import_verified_gated_with_ctx(content, ctx, Some(backend_contacted))
        {
            return Err(if backend_contacted.load(Ordering::SeqCst) {
                ImageBackendImportError::ImportAfterContact
            } else {
                map_abort(abort)
            });
        }
        if ctx.check().is_err() {
            return Err(ImageBackendImportError::ImportAfterContact);
        }
        if self
            .inspect_digest_with_ctx(digest, ctx)
            .map_err(|_| ImageBackendImportError::ImportAfterContact)?
            != digest
        {
            return Err(ImageBackendImportError::ImportAfterContact);
        }
        Ok(ImageBackendImportOutcome::Imported)
    }
}

impl crate::durable_store::ImageBackendOps for DockerImageBackend {
    fn docker_socket(&self) -> &Path {
        DockerImageBackend::docker_socket(self)
    }

    fn import_attempt_image_with_ctx(
        &self,
        store: &ImageStore,
        digest: &str,
        ctx: &crate::exec_core::ExecCtx,
        backend_contacted: &AtomicBool,
    ) -> Result<
        crate::durable_store::ImageBackendImportOutcome,
        crate::durable_store::ImageBackendImportError,
    > {
        DockerImageBackend::import_attempt_image_with_ctx(
            self,
            store,
            digest,
            ctx,
            backend_contacted,
        )
    }

    fn bind_retained_parent_with_ctx(
        &self,
        digest: &str,
        alias: &str,
        content: File,
        ctx: &crate::exec_core::ExecCtx,
        mutated: &AtomicBool,
    ) -> Result<(), crate::durable_store::AcquisitionError> {
        DockerImageBackend::bind_retained_parent_with_ctx(
            self, digest, alias, content, ctx, mutated,
        )
        .map_err(|_| crate::durable_store::AcquisitionError::InvalidOciResult)
    }
}

impl DockerImageBackend {
    /// Loads verified content without extending the caller's absolute deadline.
    pub(super) fn import_verified_before(
        &self,
        content: File,
        deadline: Instant,
    ) -> Result<(), ImageImportError> {
        self.import_verified_gated(content, deadline, None, None)
            .map_err(|_| ImageImportError::Load)
    }

    /// Enforces `ImageLoadGate` after local archive validation, flips `backend_contacted`
    /// exclusively upon `Command::spawn` returning `Ok(child)`, and actively kills and reaps
    /// the spawned child on `CancelAttempt` or `deadline` (G2, G3, G4, G8, SUP-STAGE3-G8-B6-1213).
    fn import_verified_gated(
        &self,
        mut content: File,
        deadline: Instant,
        cancelled: Option<&AtomicBool>,
        backend_contacted: Option<&AtomicBool>,
    ) -> Result<(), GatedLoadError> {
        let deadline = deadline.min(Instant::now() + MID_EPOCH_IMPORT_TIMEOUT);
        if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            return Err(GatedLoadError::CancelledBeforeContact);
        }
        if Instant::now() >= deadline {
            return Err(GatedLoadError::DeadlineBeforeContact);
        }
        {
            let mut reader = CancellableReadSeek {
                inner: &mut content,
                cancelled,
            };
            if OciArchive::verify_raw_import_names_before(&mut reader, deadline).is_err() {
                return Err(
                    if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
                        GatedLoadError::CancelledBeforeContact
                    } else if Instant::now() >= deadline {
                        GatedLoadError::DeadlineBeforeContact
                    } else {
                        GatedLoadError::FailedBeforeContact
                    },
                );
            }
        }
        self.load_checked_archive(content, deadline, cancelled, backend_contacted)
    }

    /// Start images arrive with names checked under the store lock. Other
    /// imports check them in the caller before entering the same load gate.
    fn load_checked_archive(
        &self,
        content: File,
        deadline: Instant,
        cancelled: Option<&AtomicBool>,
        backend_contacted: Option<&AtomicBool>,
    ) -> Result<(), GatedLoadError> {
        // Single ImageLoadGate immediately before physical backend spawn (G2).
        if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            return Err(GatedLoadError::CancelledBeforeContact);
        }
        if Instant::now() >= deadline {
            return Err(GatedLoadError::DeadlineBeforeContact);
        }
        let mut cmd = self.command();
        cmd.args(["image", "load"])
            .stdin(Stdio::from(content))
            .stdout(Stdio::null())
            .stderr(Stdio::inherit());
        let bound = crate::exec_core::ExecDeadline::from_std_deadline(deadline);
        let registered = bound
            .spawn_pgid_notifying(&mut cmd, backend_contacted)
            .map_err(|_| GatedLoadError::FailedBeforeContact)?
            .map_err(|_| GatedLoadError::FailedBeforeContact)?;
        let ok = registered
            .wait_blocking()
            .is_ok_and(|status| status.success())
            && !cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst));
        if ok {
            Ok(())
        } else {
            Err(GatedLoadError::FailedAfterContact)
        }
    }
}

impl ImageBackend for DockerImageBackend {
    /// Probes exact image presence without retrieval.
    fn contains_digest(&mut self, digest: &str) -> Result<bool, ImageImportError> {
        #[cfg(test)]
        let budget = self.probe_budget;
        #[cfg(not(test))]
        let budget = IMAGE_METADATA_TIMEOUT;
        let mut command = self.command();
        command.args(["image", "inspect", digest]);
        run_bounded_probe(command, Instant::now() + budget).map_err(|_| ImageImportError::Probe)
    }

    /// Loads an OCI archive into the private daemon within the hard bound.
    fn import_verified(
        &mut self,
        _digest: &str,
        content: File,
        import_timeout: Duration,
    ) -> Result<(), ImageImportError> {
        self.import_verified_before(
            content,
            Instant::now() + import_timeout.min(MID_EPOCH_IMPORT_TIMEOUT),
        )
    }

    /// Re-verifies the installed manifest digest through the private daemon.
    fn inspect_digest(&mut self, digest: &str) -> Result<String, ImageImportError> {
        let actual = self.inspect_manifest(digest, Instant::now() + IMAGE_METADATA_TIMEOUT)?;
        if actual == digest {
            Ok(actual)
        } else {
            Err(ImageImportError::DigestMismatch)
        }
    }
}

/// Imports one already-authorized attempt digest without changing epoch identity.
///
/// # Errors
///
/// Returns an attempt-local failure for store failure, backend failure, timeout,
/// or post-import mismatch.
#[cfg_attr(not(test), allow(dead_code))]
pub fn import_attempt_image<B: ImageBackend>(
    store: &ImageStore,
    digest: &str,
    backend: &mut B,
) -> Result<AttemptImportOutcome, ImageImportError> {
    let content = store.read_verified(digest)?;
    if backend.contains_digest(digest)? {
        if backend.inspect_digest(digest)? != digest {
            return Err(ImageImportError::DigestMismatch);
        }
        return Ok(AttemptImportOutcome::AlreadyPresent);
    }
    backend.import_verified(digest, content, MID_EPOCH_IMPORT_TIMEOUT)?;
    if backend.inspect_digest(digest)? != digest {
        return Err(ImageImportError::DigestMismatch);
    }
    Ok(AttemptImportOutcome::Imported)
}

/// Returns whether an acquire reference is an exact local-only content digest.
pub(super) fn is_canonical_local_digest(reference: &str) -> bool {
    reference.strip_prefix("sha256:").is_some_and(|hash| {
        hash.len() == 64
            && hash
                .bytes()
                .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    })
}
