//! Request-private file carriage with bounded buffers and occupied-disk admission.

#[cfg(test)]
use std::fs;
use std::future::Future;
#[cfg(test)]
use std::io::Write;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{Value, json};

use crate::contract::ProviderRefusal;
use crate::contract::StaticProviderBinding;
use crate::contract::{AddressError, BoundAddress, IncarnationRow, ProviderScope};
#[cfg(test)]
use crate::contract::{CHUNK_BYTES, FILE_BYTES};
use crate::contract::{
    FailureResidue, HostTransferExportPresence, HostTransferExportPurpose, HostTransferObjectSpec,
};
use crate::epoch_runtime::NanoHostOpenShellClient;
use crate::epoch_runtime::StandingResourceVault;
use crate::epoch_runtime::{FileEffectRequest, OpenSandboxBridge, RetainedExportResult};
use crate::exec_core::ExecutorOutcome;
use crate::exec_core::{
    AttemptGrant, AttemptKey, AttemptLoans, AttemptResidue, AttemptReturns, PublicationDecision,
    PublicationProposal, SandboxFacts,
};
use crate::exec_core::{AttemptHandle, AttemptWorkResult, BlockingError};
use crate::exec_core::{DispositionKind, GuardedMutation, IssueResult, ValidateDecision};
use crate::exec_core::{ExecAbortReason, ExecCtx};
use crate::exec_core::{FileStage, ImportEntry, VerifiedFile};
use crate::exec_core::{
    MaterialRevocationScope, MaterialUnit, RevocableView, SealedSecret, SecretBuf, StagedTempDir,
};
use crate::session::RawImportEntry;

/// Scrubs all string bytes inside a JSON value in place before drop (D8).
#[allow(dead_code)]
fn scrub_json_value(value: &mut Value) {
    match value {
        Value::String(text) => {
            // SAFETY: replacing every byte with `0` keeps valid UTF-8.
            let bytes = unsafe { text.as_bytes_mut() };
            crate::exec_core::ScrubbedBytes::scrub_slice(bytes);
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
pub async fn prove_sandbox_with_ctx(
    client: &NanoHostOpenShellClient,
    physical_epoch: &str,
    facts: &SandboxFacts,
    ctx: &ExecCtx,
) -> Result<openshell_sdk::SandboxRef, AddressError> {
    if ctx.check().is_err() {
        return Err(AddressError::Unknown);
    }
    let expected_name = crate::contract::Contract::sandbox_name(&facts.incarnation_id)?;
    let scope = ProviderScope {
        gateway: client.endpoint(),
        workspace: crate::contract::Contract::GATEWAY_WORKSPACE,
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
pub enum TransferExecError {
    Aborted(ExecAbortReason),
    /// R6 / B2: local pre-send validation/staging refusal proved before any helper RPC was sent.
    LocalPreSendRefusal,
    BackendFailed,
}

/// Owner-loop D7 publication bridge for `transfer.import` static provider material (U4).
#[allow(dead_code)]
pub trait ProviderPublisher: Send + Sync {
    fn publish<'a>(
        &'a self,
        key: AttemptKey,
        proposal: PublicationProposal,
    ) -> Pin<Box<dyn Future<Output = PublicationDecision> + Send + 'a>>;
}

/// Async transport hook fetching `transfer.import` bytes bounded by `ExecCtx`.
#[allow(dead_code)]
pub trait TransferImportFetcher: Send + Sync {
    #[allow(clippy::type_complexity)]
    fn fetch_import<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        object_id: &'a str,
        staging_root: &'a Path,
    ) -> Pin<
        Box<dyn Future<Output = Result<(RawImportEntry, Option<Value>), &'static str>> + Send + 'a>,
    >;
}

/// Production H2 implementation of `TransferImportFetcher`.
#[allow(dead_code)]
#[derive(Clone)]
pub struct H2TransferImportFetcher {
    pub authority: String,
    pub sender: crate::session::SessionSender,
}

impl TransferImportFetcher for H2TransferImportFetcher {
    #[allow(clippy::type_complexity)]
    fn fetch_import<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        object_id: &'a str,
        staging_root: &'a Path,
    ) -> Pin<
        Box<dyn Future<Output = Result<(RawImportEntry, Option<Value>), &'static str>> + Send + 'a>,
    > {
        let authority = self.authority.clone();
        let sender = self.sender.clone();
        Box::pin(async move {
            crate::session::EstablishedOuterSession::fetch_transfer_import_bytes(
                ctx,
                &authority,
                &sender,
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
pub trait TransferExportUploader: Send + Sync {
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
pub struct H2TransferExportUploader {
    pub authority: String,
    pub sender: crate::session::SessionSender,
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
        let sender = self.sender.clone();
        Box::pin(async move {
            crate::session::EstablishedOuterSession::upload_transfer_export_bytes(
                ctx,
                &authority,
                &sender,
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
pub struct ProvedSandbox {
    pub id: String,
    pub name: String,
    pub raw: Option<openshell_sdk::SandboxRef>,
}

/// Sandbox client operations used by `transfer.import`, `transfer.export`, and `transfer.collect` workers.
#[allow(dead_code)]
pub trait SandboxTransferClient: Send + Sync {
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
            dyn Future<Output = Result<Value, crate::epoch_runtime::StaticProviderActivationError>>
                + Send
                + 'a,
        >,
    >;

    fn observe_credential_mounts<'a>(
        &'a self,
        handle: &'a AttemptHandle,
        ctx: &'a ExecCtx,
        sandbox_id: &'a str,
        sandbox_name: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Value>, ExecAbortReason>> + Send + 'a>>;

    #[allow(clippy::type_complexity)]
    fn exec_credential_verify<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        sandbox_name: &'a str,
        command: &'a [String],
        sealed: SealedSecret,
        expected_len: usize,
    ) -> Pin<Box<dyn Future<Output = Result<(i32, Vec<u8>), TransferExecError>> + Send + 'a>>;

    #[allow(clippy::type_complexity)]
    fn exec_import_entry<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        sandbox_name: &'a str,
        command: &'a [String],
        entry: &'a ImportEntry,
        request: &'a FileEffectRequest,
        expected_len: usize,
    ) -> Pin<Box<dyn Future<Output = Result<(i32, Vec<u8>), TransferExecError>> + Send + 'a>>;

    #[allow(clippy::type_complexity)]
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
pub struct OpenShellTransferClient {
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
            dyn Future<Output = Result<Value, crate::epoch_runtime::StaticProviderActivationError>>
                + Send
                + 'a,
        >,
    > {
        Box::pin(async move {
            let Some(raw) = sandbox.raw.as_ref() else {
                return Err(
                    crate::epoch_runtime::StaticProviderActivationError::PreWriteRefused(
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
        handle: &'a AttemptHandle,
        ctx: &'a ExecCtx,
        sandbox_id: &'a str,
        sandbox_name: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Value>, ExecAbortReason>> + Send + 'a>> {
        Box::pin(async move {
            ctx.run_cancellable(crate::observe::Observation::credential_mounts(
                handle,
                &self.docker_socket,
                sandbox_id,
                sandbox_name,
            ))
            .await
        })
    }

    #[allow(clippy::type_complexity)]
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

    #[allow(clippy::type_complexity)]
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
                ImportEntry::File { file, .. } => {
                    match OpenSandboxBridge::read_import_staging(file, request) {
                        Ok(source) => Some(source),
                        Err(_) => return Err(TransferExecError::LocalPreSendRefusal),
                    }
                }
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

    #[allow(clippy::type_complexity)]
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

/// Cloneable dependency bundle for `transfer.import` attempt workers (U4 / U7).
#[allow(dead_code)]
#[derive(Clone)]
pub struct TransferImportWorkerDeps {
    pub sandbox_client: Arc<dyn SandboxTransferClient>,
    pub fetcher: Option<Arc<dyn TransferImportFetcher>>,
    pub provider_publisher: Option<Arc<dyn ProviderPublisher>>,
    pub file_staging_root: PathBuf,
    pub vault: StandingResourceVault,
}

/// Cloneable dependency bundle for `transfer.export` attempt workers (D2).
#[allow(dead_code)]
#[derive(Clone)]
pub struct TransferExportWorkerDeps {
    pub sandbox_client: Arc<dyn SandboxTransferClient>,
    pub uploader: Option<Arc<dyn TransferExportUploader>>,
    pub file_staging_root: PathBuf,
}

impl TransferImportWorkerDeps {
    pub fn for_session(
        client: NanoHostOpenShellClient,
        physical_epoch: String,
        docker_socket: PathBuf,
        owner_bridge: super::sandbox_worker::OwnerControlBridge,
        file_staging_root: PathBuf,
        vault: StandingResourceVault,
        h2_endpoint: Option<(&str, &crate::session::SessionSender)>,
    ) -> Self {
        let sandbox_client = Arc::new(OpenShellTransferClient {
            client,
            physical_epoch,
            docker_socket,
        }) as Arc<dyn SandboxTransferClient>;
        let fetcher = h2_endpoint.map(|(auth, tx)| {
            Arc::new(H2TransferImportFetcher {
                authority: auth.to_owned(),
                sender: tx.clone(),
            }) as Arc<dyn TransferImportFetcher>
        });
        Self {
            sandbox_client,
            fetcher,
            provider_publisher: Some(Arc::new(owner_bridge) as Arc<dyn ProviderPublisher>),
            file_staging_root,
            vault,
        }
    }

    pub async fn run_attempt(
        self,
        grant: AttemptGrant,
        loans: AttemptLoans,
        handle: AttemptHandle,
    ) -> AttemptWorkResult {
        run_transfer_import_attempt(self, grant, loans, handle).await
    }
}

impl TransferExportWorkerDeps {
    pub fn for_session(
        client: NanoHostOpenShellClient,
        physical_epoch: String,
        docker_socket: PathBuf,
        file_staging_root: PathBuf,
        h2_endpoint: Option<(&str, &crate::session::SessionSender)>,
    ) -> Self {
        let sandbox_client = Arc::new(OpenShellTransferClient {
            client,
            physical_epoch,
            docker_socket,
        }) as Arc<dyn SandboxTransferClient>;
        let uploader = h2_endpoint.map(|(auth, tx)| {
            Arc::new(H2TransferExportUploader {
                authority: auth.to_owned(),
                sender: tx.clone(),
            }) as Arc<dyn TransferExportUploader>
        });
        Self {
            sandbox_client,
            uploader,
            file_staging_root,
        }
    }

    pub async fn run_attempt(
        self,
        grant: AttemptGrant,
        loans: AttemptLoans,
        handle: AttemptHandle,
    ) -> AttemptWorkResult {
        run_transfer_export_attempt(self, grant, loans, handle).await
    }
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
fn read_verified_file_into_secret(
    file: &VerifiedFile,
    max_len: u64,
    scope: MaterialRevocationScope,
) -> Result<SecretBuf, &'static str> {
    if file.length() == 0 || file.length() > max_len {
        return Err("reference.import carriage length invalid");
    }
    let expected_len =
        usize::try_from(file.length()).map_err(|_| "reference.import carriage invalid")?;
    // U7: allocate lock-free revocable MaterialUnit BEFORE reading the first byte.
    let unit = MaterialUnit::new(scope, expected_len, "transfer-import-conversion");
    let mut reader = file
        .reader()
        .map_err(|_| "reference.import sealed body invalid")?;
    let mut chunk = [0_u8; crate::contract::Contract::CHUNK_BYTES];
    let mut read_total = 0usize;
    while read_total < expected_len {
        let want = (expected_len - read_total).min(chunk.len());
        match reader.read(&mut chunk[..want]) {
            Ok(0) => {
                crate::exec_core::ScrubbedBytes::scrub_slice(&mut chunk);
                unit.scrub_now();
                return Err("reference.import body incomplete");
            }
            Ok(n) => {
                let write_res = unit.write_chunk(&chunk[..n]);
                crate::exec_core::ScrubbedBytes::scrub_slice(&mut chunk[..n]);
                if write_res.is_err() {
                    unit.scrub_now();
                    return Err("reference.import secret revoked");
                }
                read_total += n;
            }
            Err(_) => {
                crate::exec_core::ScrubbedBytes::scrub_slice(&mut chunk);
                unit.scrub_now();
                return Err("reference.import body incomplete");
            }
        }
    }
    unit.into_secret_buf()
        .map_err(|_| "reference.import secret revoked")
}

/// Attempt worker for `transfer.import` (static provider, runtime-credential, regular file/dir)
/// matching frozen L0 `AttemptRuntime::spawn` shape (D2, D5, D6, D7, D8, Ruling 3).
#[allow(dead_code)]
pub async fn run_transfer_import_attempt(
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
    ) = match crate::contract::Contract::parse_transfer_spec(&grant.spec) {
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
            expected_entry_kind == crate::contract::HostTransferEntryKind::File
                && expected_executable.is_none_or(|exp| *executable == exp)
                && expected_byte_length.is_none_or(|exp| file.length() == exp)
                && expected_sha256
                    .as_deref()
                    .is_none_or(|exp| file.digest() == exp)
        }
        ImportEntry::Directory => {
            expected_entry_kind == crate::contract::HostTransferEntryKind::Directory
                && expected_sha256.is_none()
                && expected_byte_length.is_none_or(|exp| exp == 0)
        }
    };
    if file_data.incarnation_id != incarnation_id
        || file_data.attachment_generation != attachment_generation
        || file_data.slot != slot
        || file_data.relative_path != Path::new(&relative_path)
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
            let binding = crate::contract::Contract::prepare_static_binding(&metadata)
                .map_err(|_| "reference.import Provider intent invalid")?;
            if metadata.get("expectedReceiptId").is_some() {
                return Err("reference.import Provider replacement unavailable");
            }
            let file = match file_data.entry {
                ImportEntry::File {
                    executable: false,
                    file,
                } if file.length() > 0 && file.length() <= 1024 * 1024 => file,
                _ => return Err("reference.import Provider carriage invalid"),
            };
            let req = FileEffectRequest::new_import(
                grant.key.object_id.clone(),
                sandbox.name.clone(),
                "runtime-credential".into(),
                file_data.relative_path.clone(),
                file.digest().into(),
                file.length(),
                false,
            );
            req.validate()
                .map_err(|_| "reference.import Provider address invalid")?;
            let byte_length = file.length();
            let secret_buf = match file.into_secret_buf() {
                Ok(secret) => secret,
                Err(file) => {
                    let expected_len = usize::try_from(byte_length)
                        .map_err(|_| "reference.import Provider carriage invalid")?;
                    let unit = MaterialUnit::new(
                        grant.material_scope.clone(),
                        expected_len,
                        "provider-import-conversion",
                    );
                    let mut source = OpenSandboxBridge::read_import_staging(&file, &req)
                        .map_err(|_| "reference.import Provider sealed body invalid")?;
                    let mut chunk = [0_u8; crate::contract::Contract::CHUNK_BYTES];
                    let mut read_total = 0usize;
                    while read_total < expected_len {
                        let want = (expected_len - read_total).min(chunk.len());
                        match source.read(&mut chunk[..want]) {
                            Ok(0) => {
                                crate::exec_core::ScrubbedBytes::scrub_slice(&mut chunk);
                                unit.scrub_now();
                                return Err("reference.import Provider body incomplete");
                            }
                            Ok(n) => {
                                let write_res = unit.write_chunk(&chunk[..n]);
                                crate::exec_core::ScrubbedBytes::scrub_slice(&mut chunk[..n]);
                                if write_res.is_err() {
                                    unit.scrub_now();
                                    return Err("reference.import Provider secret revoked");
                                }
                                read_total += n;
                            }
                            Err(_) => {
                                crate::exec_core::ScrubbedBytes::scrub_slice(&mut chunk);
                                unit.scrub_now();
                                return Err("reference.import Provider body incomplete");
                            }
                        }
                    }
                    unit.into_secret_buf()
                        .map_err(|_| "reference.import Provider secret revoked")?
                }
            };
            let valid_utf8 = secret_buf
                .is_valid_utf8()
                .map_err(|_| "reference.import Provider secret revoked")?;
            if !valid_utf8 {
                secret_buf.scrub_now();
                return Err("reference.import Provider material encoding invalid");
            }
            Ok((binding, secret_buf, byte_length))
        })();
        scrub_json_value(&mut metadata);

        match prepared {
            Err(reason) => {
                if let Err(abort) = grant.ctx.check() {
                    ImportWorkOutcome::PreContactAborted(abort)
                } else {
                    ImportWorkOutcome::PreContactFailed(reason)
                }
            }
            Ok((binding, secret_buf, byte_length)) => {
                // U7 (13:11Z): disarm the attempt's `SecretBuf` wrapper so standing material
                // handed off to `HostControl` is NOT scrubbed when this attempt exits;
                // `secret_view.zero_now()` scrubs transient-only custody via `zero_transient_now()`.
                let (_zero_handle, secret_view) = secret_buf.into_handle_and_view();
                if let Some(publisher) = deps.provider_publisher.clone() {
                    let sandbox_client = Arc::clone(&deps.sandbox_client);
                    let prior = loans.static_provider_bindings.clone();
                    let sandbox_id_for_pub = facts.sandbox_id.clone();
                    let key_for_pub = grant.key.clone();
                    let started_flag = Arc::clone(&started);
                    let rel_path = file_data.relative_path.clone();
                    let inc_id = facts.incarnation_id.clone();
                    let sandbox_for_act = sandbox.clone();
                    let view_for_issue = secret_view.clone();

                    let view_for_validate = secret_view.clone();
                    let disposition = GuardedMutation::guarded_without_receipt(
                        &grant.ctx,
                        move |_ctx| async move {
                            // Verify the attempt's registered secret has not been revoked/wiped.
                            match view_for_validate.is_valid_utf8() {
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
                                        #[cfg(test)]
                                        {
                                            crate::exec_core::test_points::register_live_material_unit(
                                                "provider-queued-publication".to_owned(),
                                                crate::exec_core::test_points::MaterialUnitKind::QueuedPublication,
                                                material.wipe_observer(),
                                            );
                                            crate::exec_core::test_points::hit_material_queued_publication_async().await;
                                        }
                                        if ctx.check().is_err() || material.is_revoked() {
                                            material.scrub_now();
                                            return IssueResult::Proved {
                                                value: ImportWorkOutcome::PostContactUnproved(
                                                    "reference.import Provider publication revoked",
                                                ),
                                                settlement: None,
                                            };
                                        }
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
                                            PublicationDecision::Revoked(_) => {
                                                view_for_issue.scrub_now();
                                                IssueResult::Proved {
                                                    value: ImportWorkOutcome::PostContactUnproved(
                                                        "reference.import Provider publication revoked",
                                                    ),
                                                    settlement: None,
                                                }
                                            }
                                        }
                                    }
                                    Err(
                                        crate::epoch_runtime::StaticProviderActivationError::PreWriteRefused(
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
                                        crate::epoch_runtime::StaticProviderActivationError::PostWriteUnproved(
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
                        DispositionKind::ProvedOutcome {
                            value: Some(out), ..
                        } => out,
                        DispositionKind::NoIssue {
                            abort: Some(abort), ..
                        } => ImportWorkOutcome::PreContactAborted(abort),
                        DispositionKind::NoIssue { .. } => {
                            ImportWorkOutcome::PreContactFailed("reference.import Provider refused")
                        }
                        DispositionKind::EpochFault { reason } => {
                            // U6: single EpochOwner::close closes permits, revokes material, and wakes monitor directly.
                            grant.ctx.invalidate_epoch(reason.clone());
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
                    ImportWorkOutcome::PreContactFailed(
                        "reference.import Provider publisher unavailable",
                    )
                }
            }
        }
    } else if matches!(
        file_data.slot.as_str(),
        "runtime-credential" | "runtime-credential-replace"
    ) {
        // Sub-path B: Runtime credential delivery into lent `loans.carrier` via D8 `SecretBuf` / `RevocableView`.
        let extracted: Result<(SecretBuf, SecretBuf, String, u64), &'static str> =
            match file_data.entry {
                ImportEntry::File {
                    executable: false,
                    file,
                } => {
                    let digest = file.digest().to_string();
                    let len = file.length();
                    let deliver_res = match file.into_secret_buf() {
                        Ok(secret) => {
                            #[cfg(test)]
                            crate::exec_core::test_points::register_live_material_unit(
                                "credential-import-conversion".to_owned(),
                                crate::exec_core::test_points::MaterialUnitKind::ConversionOutput,
                                secret.wipe_observer(),
                            );
                            Ok(secret)
                        }
                        Err(file) => read_verified_file_into_secret(
                            &file,
                            crate::contract::Contract::FILE_BYTES,
                            grant.material_scope.clone(),
                        ),
                    };
                    deliver_res.and_then(|deliver_buf| {
                        let verify_buf = deliver_buf
                            .try_duplicate_revocable()
                            .map_err(|_| "reference.import secret revoked")?;
                        Ok((deliver_buf, verify_buf, digest, len))
                    })
                }
                _ => Err("reference.import credential carriage invalid"),
            };

        match extracted {
            Err(reason) => {
                if let Err(abort) = grant.ctx.check() {
                    ImportWorkOutcome::PreContactAborted(abort)
                } else {
                    ImportWorkOutcome::PreContactFailed(reason)
                }
            }
            Ok((deliver_buf, verify_buf, expected_digest, byte_length)) => {
                #[cfg(test)]
                crate::exec_core::test_points::hit_material_conversion_output_async().await;
                let deliver_view = deliver_buf.revocable_view();
                let verify_view = verify_buf.revocable_view();
                if let Some(carrier_handle) = loans.carrier.take()
                    && let Some(carrier) = deps.vault.take_carrier(&carrier_handle)
                {
                    if let Err(abort) = grant.ctx.check() {
                        deps.vault.restore_carrier(&carrier_handle, carrier);
                        loans.carrier = Some(carrier_handle);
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
                                deps.vault.restore_carrier(&carrier_handle, carrier);
                                loans.carrier = Some(carrier_handle);
                                deliver_view.zero_now();
                                verify_view.zero_now();
                                ImportWorkOutcome::PreContactFailed(reason)
                            }
                            Ok(replace_parts) => {
                                let sandbox_name_for_deliver = sandbox.name.clone();
                                let rel_path_for_deliver = file_data.relative_path.clone();
                                let view_for_deliver = deliver_view.clone();
                                let digest_for_deliver = expected_digest.clone();
                                let vault_for_deliver = deps.vault.clone();
                                let handle_for_deliver = handle.clone();
                                let started_for_deliver = Arc::clone(&started);
                                struct CarrierRestoreGuard<'a> {
                                    carrier: Option<crate::epoch_runtime::CredentialCarrier>,
                                    vault: crate::epoch_runtime::StandingResourceVault,
                                    handle: &'a crate::exec_core::StandingCustodyHandle,
                                }
                                impl Drop for CarrierRestoreGuard<'_> {
                                    fn drop(&mut self) {
                                        if let Some(carrier) = self.carrier.take() {
                                            self.vault.restore_carrier(self.handle, carrier);
                                        }
                                    }
                                }
                                let carrier_guard = CarrierRestoreGuard {
                                    carrier: Some(carrier),
                                    vault: vault_for_deliver.clone(),
                                    handle: &carrier_handle,
                                };
                                let disposition = GuardedMutation::guarded_without_receipt(
                                    &grant.ctx,
                                    |_ctx| async { ValidateDecision::Proceed(()) },
                                    move |_ctx, ()| async move {
                                        let mut carrier_guard = carrier_guard;
                                        let Some(carrier) = carrier_guard.carrier.take() else {
                                            return IssueResult::ProvedPreDispatchFailure {
                                                cause: "credential carrier proof unavailable"
                                                    .to_owned(),
                                                storage_evidence:
                                                    crate::exec_core::StorageEvidence::NotTouched,
                                                outcome_digest: String::new(),
                                            };
                                        };
                                        let (returned_carrier, deliver_res) = handle_for_deliver
                                            .run_blocking_with_loan(
                                                "transfer.import.credential",
                                                carrier,
                                                move |carrier| match replace_parts {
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
                                                },
                                            )
                                            .await;
                                        carrier_guard.carrier = Some(returned_carrier);
                                        match deliver_res {
                                            Ok(Ok(mount)) => {
                                                started_for_deliver.store(true, Ordering::SeqCst);
                                                IssueResult::Proved {
                                                    value: Ok(mount),
                                                    settlement: None,
                                                }
                                            }
                                            Ok(Err(err)) if err.is_post_write_uncertain() => {
                                                started_for_deliver.store(true, Ordering::SeqCst);
                                                IssueResult::Uncertain {
                                                    what: err.message().to_owned(),
                                                    inspection: "inspect_sandbox_state".to_owned(),
                                                }
                                            }
                                            Ok(Err(err)) => IssueResult::ProvedPreDispatchFailure {
                                                cause: err.message().to_owned(),
                                                storage_evidence:
                                                    crate::exec_core::StorageEvidence::NotTouched,
                                                outcome_digest: String::new(),
                                            },
                                            Err(BlockingError::Aborted(abort)) => {
                                                IssueResult::Proved {
                                                    value: Err(abort),
                                                    settlement: None,
                                                }
                                            }
                                            Err(BlockingError::Failed(_)) => {
                                                started_for_deliver.store(true, Ordering::SeqCst);
                                                IssueResult::Uncertain {
                                                    what:
                                                        "transfer.import credential worker panicked"
                                                            .to_owned(),
                                                    inspection: "inspect_sandbox_state".to_owned(),
                                                }
                                            }
                                        }
                                    },
                                )
                                .await;
                                deliver_view.zero_now();
                                loans.carrier = Some(carrier_handle);
                                let delivered = match disposition.into_kind() {
                                    DispositionKind::ProvedOutcome {
                                        value: Some(Ok(mount)),
                                        ..
                                    } => Ok(mount),
                                    DispositionKind::ProvedOutcome {
                                        value: Some(Err(abort)),
                                        ..
                                    }
                                    | DispositionKind::NoIssue {
                                        abort: Some(abort), ..
                                    } => {
                                        verify_view.zero_now();
                                        Err(ImportWorkOutcome::PreContactAborted(abort))
                                    }
                                    DispositionKind::NoIssue { .. } => {
                                        verify_view.zero_now();
                                        Err(ImportWorkOutcome::PreContactFailed(
                                            "credential carrier proof unavailable",
                                        ))
                                    }
                                    DispositionKind::EpochFault { reason } => {
                                        verify_view.zero_now();
                                        grant.ctx.invalidate_epoch(reason.clone());
                                        Err(ImportWorkOutcome::EpochFault(reason))
                                    }
                                    DispositionKind::PendingRecovery { .. }
                                    | DispositionKind::PartialWork { .. }
                                    | DispositionKind::ProvedOutcome { value: None, .. } => {
                                        verify_view.zero_now();
                                        Err(ImportWorkOutcome::PostContactUnproved(
                                            "reference.import failed or unknown",
                                        ))
                                    }
                                };
                                match delivered {
                                    Err(outcome) => outcome,
                                    Ok(mount) => {
                                        let rows = match deps
                                            .sandbox_client
                                            .observe_credential_mounts(
                                                &handle,
                                                &grant.ctx,
                                                &sandbox.id,
                                                &sandbox.name,
                                            )
                                            .await
                                        {
                                            Ok(Some(rows)) => Ok(rows),
                                            Ok(None) => {
                                                Err(ImportWorkOutcome::PostContactPresentResidue(
                                                    "reference.import failed or unknown",
                                                ))
                                            }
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
                                                let verified_mounts = if let Some(carrier_handle) =
                                                    loans.carrier.take()
                                                {
                                                    let vault = deps.vault.clone();
                                                    let (returned_handle, verify_res) = handle
                                                        .run_blocking_with_loan(
                                                            "transfer.import.credential.verify",
                                                            carrier_handle,
                                                            move |carrier_handle| {
                                                                vault.verify_carrier_mounts(
                                                                    carrier_handle,
                                                                    &rows,
                                                                )
                                                            },
                                                        )
                                                        .await;
                                                    loans.carrier = Some(returned_handle);
                                                    match (verify_res, grant.ctx.check()) {
                                                            (Ok(Ok(())), Ok(())) => Ok(()),
                                                            (Ok(Err(_)), _) => Err(
                                                                ImportWorkOutcome::PostContactPresentResidue(
                                                                    "reference.import failed or unknown",
                                                                ),
                                                            ),
                                                            (
                                                                Err(BlockingError::Aborted(_))
                                                                | Err(BlockingError::Failed(_)),
                                                                _,
                                                            )
                                                            | (Ok(Ok(())), Err(_)) => Err(
                                                                ImportWorkOutcome::PostContactUnproved(
                                                                    "reference.import failed or unknown",
                                                                ),
                                                            ),
                                                        }
                                                } else {
                                                    Err(
                                                            ImportWorkOutcome::PostContactPresentResidue(
                                                                "reference.import failed or unknown",
                                                            ),
                                                        )
                                                };
                                                if let Err(out) = verified_mounts {
                                                    verify_view.zero_now();
                                                    out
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
                                                                let carriage = FileEffectRequest::reference_carriage(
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
        let request = match &mut file_data.entry {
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
                FileEffectRequest::new_import(
                    grant.key.object_id.clone(),
                    sandbox.name.clone(),
                    file_data.slot.clone(),
                    file_data.relative_path.clone(),
                    file.digest().to_string(),
                    file.length(),
                    *executable,
                )
            }
            ImportEntry::Directory => FileEffectRequest::new_directory(
                grant.key.object_id.clone(),
                sandbox.name.clone(),
                file_data.slot.clone(),
                file_data.relative_path.clone(),
            ),
        };
        if request.validate().is_err() {
            ImportWorkOutcome::PreContactFailed("reference.import request rejected")
        } else if let Ok(command) = request.helper_command() {
            let expected = if request.is_directory() {
                String::new()
            } else {
                format!("{} {}\n", request.sha256, request.byte_length)
            };
            let sandbox_client = Arc::clone(&deps.sandbox_client);
            let started_flag = Arc::clone(&started);
            let entry = file_data.entry;
            let inc_id = facts.incarnation_id.clone();
            let sandbox_name = sandbox.name.clone();
            let disposition = GuardedMutation::guarded_without_receipt(
                &grant.ctx,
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
                                    storage_evidence: crate::exec_core::StorageEvidence::NotTouched,
                                    outcome_digest: String::new(),
                                }
                            }
                            Ok((0, ack)) if ack == expected.as_bytes() => {
                                started_flag.store(true, Ordering::SeqCst);
                                let carriage = FileEffectRequest::reference_carriage(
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
                DispositionKind::ProvedOutcome {
                    value: Some(out), ..
                } => out,
                DispositionKind::NoIssue {
                    abort: Some(abort), ..
                } => ImportWorkOutcome::PreContactAborted(abort),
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
            if !did_start && let Err(abort) = grant.ctx.check() {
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
pub async fn run_transfer_export_attempt(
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
    ) = match crate::contract::Contract::parse_transfer_spec(&grant.spec) {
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
    let optional_presence = presence == HostTransferExportPresence::Optional;
    if max_byte_length == 0 || max_byte_length > crate::contract::Contract::FILE_BYTES + 1 {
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
        && (!optional_presence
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
    if !live && max_byte_length != OpenSandboxBridge::FILE_EFFECT_MAX_BYTES {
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
    let native_name = match crate::contract::Contract::sandbox_name(&incarnation_id) {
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

    let request = FileEffectRequest::new_export(
        live,
        grant.key.object_id.clone(),
        native_name.clone(),
        slot.clone(),
        PathBuf::from(&relative_path),
        max_byte_length,
        optional_presence,
    );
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
        Ok((0, _)) => match OpenSandboxBridge::stage_export(&request, stage, terminal_barrier) {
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
                    .upload_export(&grant.ctx, &grant.key.object_id, max_byte_length, &retained)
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
        Ok((2, 0)) if request.is_optional() => {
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
    #![allow(clippy::disallowed_methods, clippy::disallowed_types)]
    use super::*;
    use std::sync::Mutex;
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

    fn read_staged_import(file: &VerifiedFile) -> Result<fs::File, &'static str> {
        let request = FileEffectRequest::new_import(
            "a".repeat(64),
            crate::contract::Contract::sandbox_name("sbxi_019af584-1234-7abc-8123-456789abcdee")
                .unwrap(),
            "worker-supply".into(),
            PathBuf::from("session/supply/inputs/skill/script"),
            file.digest().to_owned(),
            file.length(),
            false,
        );
        OpenSandboxBridge::read_import_staging(file, &request)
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
            let length = bytes.len() as u64;
            let mut stage = FileStage::create(&root.0, length, length).unwrap();
            stage.write_all(bytes).unwrap();
            let mut file = stage.complete(Some((length, digest)), false).unwrap();
            file.seal_for_delivery().unwrap();
            for _ in 0..2 {
                let mut result = Vec::new();
                read_staged_import(&file)
                    .unwrap()
                    .read_to_end(&mut result)
                    .unwrap();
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
        drop(stage);
        assert_eq!(fs::read_dir(&root.0).unwrap().count(), 0);
    }

    #[test]
    fn changed_or_multiply_linked_retained_bytes_never_reach_a_successor() {
        let root = Fixture::new();
        let mut stage = FileStage::create(&root.0, 3, 3).unwrap();
        stage.write_all(b"abc").unwrap();
        let mut file = stage
            .complete(
                Some((
                    3,
                    "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
                )),
                false,
            )
            .unwrap();
        file.seal_for_delivery().unwrap();
        let path = file.stage_directory_for_test().unwrap().join("payload");
        fs::hard_link(
            &path,
            file.stage_directory_for_test().unwrap().join("alias"),
        )
        .unwrap();
        assert!(read_staged_import(&file).is_err());
        fs::remove_file(file.stage_directory_for_test().unwrap().join("alias")).unwrap();
        fs::write(path, b"xyz").unwrap();
        assert!(read_staged_import(&file).is_err());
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
            .complete(
                Some((
                    FILE_BYTES,
                    "sha256:bc17f06f9d9b5f6f79ca189a1772b1a3a38d6e40c45bec50f9c4f28144efddca",
                )),
                true,
            )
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
        observe_mounts_result: Value,
        on_observe_mounts: Option<Box<dyn Fn() + Send + Sync>>,
        verify_exec_calls: Arc<std::sync::atomic::AtomicUsize>,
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
                observe_mounts_result: json!([]),
                on_observe_mounts: None,
                verify_exec_calls: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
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
        ) -> Pin<Box<dyn Future<Output = Result<ProvedSandbox, AddressError>> + Send + 'a>>
        {
            let ok = self.prove_ok;
            let name = crate::contract::sandbox_name(&facts.incarnation_id)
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
                        Output = Result<Value, crate::epoch_runtime::StaticProviderActivationError>,
                    > + Send
                    + 'a,
            >,
        > {
            self.activate_calls.fetch_add(1, Ordering::SeqCst);
            let res = self
                .activate_result
                .clone()
                .map_err(crate::epoch_runtime::StaticProviderActivationError::PostWriteUnproved);
            Box::pin(async move { res })
        }

        fn observe_credential_mounts<'a>(
            &'a self,
            _handle: &'a AttemptHandle,
            _ctx: &'a ExecCtx,
            _sandbox_id: &'a str,
            _sandbox_name: &'a str,
        ) -> Pin<Box<dyn Future<Output = Result<Option<Value>, ExecAbortReason>> + Send + 'a>>
        {
            if let Some(hook) = &self.on_observe_mounts {
                hook();
            }
            let mounts = self.observe_mounts_result.clone();
            Box::pin(async move { Ok(Some(mounts)) })
        }

        #[allow(clippy::type_complexity)]
        fn exec_credential_verify<'a>(
            &'a self,
            _ctx: &'a ExecCtx,
            _sandbox_name: &'a str,
            _command: &'a [String],
            _sealed: SealedSecret,
            _expected_len: usize,
        ) -> Pin<Box<dyn Future<Output = Result<(i32, Vec<u8>), TransferExecError>> + Send + 'a>>
        {
            self.verify_exec_calls.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move { Ok((0, b"OPENKIT_CREDENTIAL_MOUNT_V1\n".to_vec())) })
        }

        #[allow(clippy::type_complexity)]
        fn exec_import_entry<'a>(
            &'a self,
            _ctx: &'a ExecCtx,
            _sandbox_name: &'a str,
            _command: &'a [String],
            _entry: &'a ImportEntry,
            _request: &'a FileEffectRequest,
            _expected_len: usize,
        ) -> Pin<Box<dyn Future<Output = Result<(i32, Vec<u8>), TransferExecError>> + Send + 'a>>
        {
            let res = self.import_exec_result.clone();
            Box::pin(async move { res })
        }

        #[allow(clippy::type_complexity)]
        fn exec_export_file<'a>(
            &'a self,
            _ctx: &'a ExecCtx,
            _sandbox_name: &'a str,
            _command: &'a [String],
            stage: &'a mut FileStage,
            _output_limit: usize,
        ) -> Pin<Box<dyn Future<Output = Result<(i32, usize), TransferExecError>> + Send + 'a>>
        {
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

    struct FakeImportFetcher {
        incarnation_id: String,
        slot: String,
        relative_path: String,
        payload: Vec<u8>,
        provider_binding: Option<Value>,
    }

    impl TransferImportFetcher for FakeImportFetcher {
        #[allow(clippy::type_complexity)]
        fn fetch_import<'a>(
            &'a self,
            _ctx: &'a ExecCtx,
            _object_id: &'a str,
            staging_root: &'a Path,
        ) -> Pin<
            Box<
                dyn Future<Output = Result<(RawImportEntry, Option<Value>), &'static str>>
                    + Send
                    + 'a,
            >,
        > {
            let inc = self.incarnation_id.clone();
            let slot = self.slot.clone();
            let rel = self.relative_path.clone();
            let payload = self.payload.clone();
            let binding = self.provider_binding.clone();
            Box::pin(async move {
                let mut stage = FileStage::create(staging_root, payload.len() as u64, 0)
                    .map_err(|_| "stage failed")?;
                stage.write_all(&payload).map_err(|_| "write failed")?;
                let file = stage.complete(None, true).map_err(|_| "complete failed")?;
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
    ) -> (AttemptGrant, crate::exec_core::AttemptCancelHandle) {
        use crate::contract::HostObjectKind;
        use crate::exec_core::{AttemptId, AttemptOp};
        use crate::exec_core::{EpochCancelToken, OwnerBudget, SystemClock};

        let clock: Arc<dyn crate::exec_core::Clock> = Arc::new(SystemClock::new());
        let epoch = EpochCancelToken::new();
        let now = clock.now();
        let budget = OwnerBudget::new(5_000, None, None);
        let cancel = crate::exec_core::AttemptCancelHandle::new();
        let attempt_id = AttemptId::for_test(attempt);
        let ctx = ExecCtx::bind(attempt_id, budget, now, clock, cancel.clone(), epoch);
        let grant = AttemptGrant::for_unit_test(
            AttemptKey::new(object_id, attempt_id),
            HostObjectKind::Transfer,
            AttemptOp::StartObject,
            spec,
            ctx,
            facts,
        );
        (grant, cancel)
    }

    fn test_sandbox_facts(inc_id: &str) -> SandboxFacts {
        use crate::exec_core::SandboxStorageTuple;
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
                scope_digest:
                    "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                        .to_string(),
                layout_digest:
                    "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                        .to_string(),
            },
            credential_view_custody: None,
            bridge_open: true,
            static_provider_names: Vec::new(),
            standing_services: Vec::new(),
            cleanup_facts: None,
        }
    }

    #[tokio::test]
    async fn l4b_transfer_import_regular_file_post_contact_failure_reports_present_residue() {
        use crate::exec_core::{AttemptRuntime, LaneConfig, SpawnOutcome};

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
            file_staging_root: root.0.clone(),
            vault: StandingResourceVault::new(),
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
            runtime.spawn(
                grant,
                crate::exec_core::test_points::empty_loans_for_test(),
                move |g, l, h| { run_transfer_import_attempt(deps, g, l, h) }
            ),
            SpawnOutcome::Registered { .. }
        ));
        let notice = exit_rx.recv().await.expect("exit notice");
        assert!(matches!(notice.outcome(), ExecutorOutcome::Unknown { .. }));
        assert_eq!(
            notice.residue(),
            AttemptResidue::Present,
            "Ruling 3(a): post-contact failure returns Present residue without worker-initiated Stop"
        );
    }

    #[tokio::test]
    async fn l4b_transfer_export_streams_verifies_and_uploads_then_handles_absent_and_not_regular()
    {
        use crate::exec_core::{AttemptRuntime, LaneConfig, SpawnOutcome};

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
            runtime.spawn(
                grant,
                crate::exec_core::test_points::empty_loans_for_test(),
                move |g, l, h| { run_transfer_export_attempt(deps, g, l, h) }
            ),
            SpawnOutcome::Registered { .. }
        ));
        let notice = exit_rx.recv().await.expect("exit notice");
        match notice.outcome() {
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
            runtime.spawn(
                grant_nr,
                crate::exec_core::test_points::empty_loans_for_test(),
                move |g, l, h| { run_transfer_export_attempt(deps_nr, g, l, h) }
            ),
            SpawnOutcome::Registered { .. }
        ));
        let notice_nr = exit_rx.recv().await.expect("exit notice");
        assert!(matches!(
            notice_nr.outcome(),
            ExecutorOutcome::Succeeded { result }
                if result["state"] == "refused" && result["reasonCode"] == "artifact_file_not_regular"
        ));
    }

    #[tokio::test]
    async fn runtime_credential_import_cancelled_during_mount_verification_skips_helper_and_restores_custody()
     {
        use crate::exec_core::{AttemptRuntime, LaneConfig, SpawnOutcome};
        use sha2::{Digest, Sha256};

        let root = Fixture::new();
        let carrier_stage = StagedTempDir::create(&root.0, "carrier").expect("stage carrier");
        let inc_id = "sbxi_019af584-1234-7abc-8123-456789abcdec";
        let req_id = "5555555555555555555555555555555555555555555555555555555555555555";
        let native_name =
            crate::contract::Contract::sandbox_name(inc_id).expect("native sandbox name");
        let binding = crate::contract::CredentialBinding {
            declaration_id: "decl-cancel".to_string(),
            plan_id: "plan-cancel".to_string(),
            receipt_id: "rcpt-cancel".to_string(),
            target_path: "/sandbox/.secret-cancel".to_string(),
        };
        let relative_path = format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&[
                    &binding.declaration_id,
                    &binding.plan_id,
                    &binding.receipt_id
                ])
                .expect("serialize binding identity")
            )
        );
        let source = carrier_stage.path().join("0");
        let observed = json!([{
            "Type": "bind",
            "Source": source,
            "Destination": binding.target_path,
            "RW": false,
        }]);

        let vault = StandingResourceVault::new();
        let (carrier_handle, _) =
            vault.store_carrier(crate::epoch_runtime::CredentialCarrier::for_unit_test(
                &carrier_stage,
                &native_name,
                vec![binding],
            ));
        let expected_carrier_id = carrier_handle.id();

        let held_pause_guard = Arc::new(Mutex::new(None));
        let (check_tx, check_rx) = tokio::sync::oneshot::channel();
        let check_tx_slot = Mutex::new(Some(check_tx));
        let held_pause_for_hook = Arc::clone(&held_pause_guard);
        let source_for_hook = source.clone();

        let mut fake = FakeSandboxTransferClient::ok_prove();
        fake.observe_mounts_result = observed;
        let verify_exec_calls = Arc::clone(&fake.verify_exec_calls);
        fake.on_observe_mounts = Some(Box::new(move || {
            let (guard, controller) =
                crate::exec_core::test_points::arm_mount_source_check(&source_for_hook);
            *held_pause_for_hook.lock().expect("lock pause guard") = Some(guard);
            if let Some(tx) = check_tx_slot.lock().expect("lock check_tx").take() {
                let _ = tx.send(controller);
            }
        }));

        let max_material_id_before = crate::exec_core::test_points::observe_material_units()
            .iter()
            .map(|u| u.id)
            .max()
            .unwrap_or(0);

        let deps = TransferImportWorkerDeps {
            sandbox_client: Arc::new(fake),
            fetcher: Some(Arc::new(FakeImportFetcher {
                incarnation_id: inc_id.to_string(),
                slot: "runtime-credential".to_string(),
                relative_path: relative_path.clone(),
                payload: b"credential-secret-v1".to_vec(),
                provider_binding: None,
            })),
            provider_publisher: None,
            file_staging_root: root.0.clone(),
            vault: vault.clone(),
        };
        let (grant, cancel) = test_transfer_grant(
            req_id,
            1,
            json!({
                "operation": "import",
                "incarnationId": inc_id,
                "sandboxId": inc_id,
                "attachmentGeneration": 1,
                "slot": "runtime-credential",
                "relativePath": relative_path,
                "entryKind": "file"
            }),
            Some(test_sandbox_facts(inc_id)),
        );
        let mut loans = crate::exec_core::test_points::empty_loans_for_test();
        loans.carrier = Some(carrier_handle);

        let (returned_carrier_tx, returned_carrier_rx) = tokio::sync::oneshot::channel();
        let (runtime, mut exit_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
        assert!(matches!(
            runtime.spawn(grant, loans, move |g, l, h| async move {
                let mut result = run_transfer_import_attempt(deps, g, l, h).await;
                let _ = returned_carrier_tx.send(result.returns.carrier.take());
                result
            }),
            SpawnOutcome::Registered { .. }
        ));

        let check = check_rx
            .await
            .expect("mount verification pause armed on observe_credential_mounts");
        check.wait_arrived().await;
        cancel.cancel();
        check.release();

        let notice = exit_rx.recv().await.expect("exit notice");
        let returned_carrier = returned_carrier_rx
            .await
            .expect("returned carrier oneshot")
            .expect("AttemptReturns.carrier restored after cancelled mount verification");

        assert_eq!(
            verify_exec_calls.load(Ordering::SeqCst),
            0,
            "cancelled credential import must not seal or launch credential.verify"
        );
        assert_eq!(returned_carrier.id(), expected_carrier_id);
        assert_eq!(
            vault.standing_counts().0,
            1,
            "StandingResourceVault carrier custody must be restored"
        );
        let restored = vault
            .take_carrier(&returned_carrier)
            .expect("restored carrier retrievable by returned custody handle");
        let attempt_units: Vec<_> = crate::exec_core::test_points::observe_material_units()
            .into_iter()
            .filter(|u| u.id > max_material_id_before)
            .collect();
        assert!(
            attempt_units.len() >= 2,
            "deliver_buf and verify_buf tracked: {attempt_units:?}"
        );
        assert!(
            attempt_units
                .iter()
                .all(|u| u.scrubbed && u.live_worker_refs == 0),
            "verify_view and deliver_view must be zeroed before exit: {attempt_units:?}"
        );
        assert!(
            matches!(notice.outcome(), ExecutorOutcome::Unknown { .. }),
            "expected Unknown outcome after post-claim cancellation, got {:?}",
            notice.outcome()
        );
        assert_eq!(notice.residue(), AttemptResidue::Unknown);

        drop(restored);
        drop(held_pause_guard);
        let _ = carrier_stage.remove_now();
    }
}
