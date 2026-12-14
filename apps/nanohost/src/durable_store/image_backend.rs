//! Image backend port trait implemented by `epoch_runtime::DockerImageBackend` (Rank 3 `durable_store`).

use std::fs::File;
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::future::Future;
use std::pin::Pin;

use crate::exec_core::ExecCtx;
use super::image_store::ImageStore;
use super::oci_archive::AcquisitionError;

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

