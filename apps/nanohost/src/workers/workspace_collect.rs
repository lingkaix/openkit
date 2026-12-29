//! Read-only `workspace.collect` scan into NanoHost's private Git store.
//!
//! Core owns the capture cursor. A produced pair stays protected until a later command names it, or until a later capture replaces it because Core did not name it. The private store is not canonical Workspace storage. Runtime-env values and loopback digests stay in memory for the scan and are never written or logged.

// Owner of workspace collect Git leaf staging writes and clocks.
#![allow(clippy::disallowed_methods)]

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::{CStr, CString, OsStr, OsString};
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::future::Future;
use std::io::{ErrorKind, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::{ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::file_transfer::SandboxTransferClient;
#[cfg(test)]
use super::file_transfer::{ProvedSandbox, TransferExecError};
#[cfg(test)]
use crate::contract::COLLECT_CANDIDATE_MAX_BYTES;
#[cfg(test)]
use crate::contract::collect_result_is_admissible;
use crate::contract::{CollectMode, SnapshotPair};
use crate::contract::{FailureResidue, HostTransferCollectMode, HostTransferObjectSpec};
use crate::durable_store::PersistentVolumeStore;
#[cfg(test)]
use crate::durable_store::delivery_headers;
#[cfg(test)]
use crate::durable_store::{
    CandidateBody, WorkspaceCandidate, validate_collect_command, validate_collect_value,
};
use crate::durable_store::{CollectCommand, WorkspaceCollectDelivery};
use crate::exec_core::ExecutorOutcome;
use crate::exec_core::RevocableView;
use crate::exec_core::{AttemptGrant, AttemptLoans, AttemptResidue, AttemptReturns};
use crate::exec_core::{AttemptHandle, AttemptWorkResult, BlockingError};
#[cfg(test)]
use crate::exec_core::{EpochCancelToken, OwnerBudget, SystemClock};
use crate::exec_core::{ExecAbortReason, ExecCtx, ExecDeadline, RegisteredChild};

const OBJECT_ID_LEN: usize = 40;
const LOOPBACK_WINDOW_BYTES: usize = 43;
const HOST_GIT: &str = "/usr/bin/git";
const COLLECT_DEADLINE: Duration = Duration::from_secs(120);
const MAX_WALK_ENTRIES: usize = 100_000;
const MAX_WALK_DEPTH: usize = 64;
const MAX_PATH_BYTES: usize = 4096;
const MAX_METADATA_BYTES: usize = 32 * 1024 * 1024;
// New regular-file content per collection, then all regular-file reads per scan.
const MAX_SOURCE_BYTES: u64 = 256 * 1024 * 1024;
const MAX_SCAN_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_STORE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_IGNORE_BYTES: usize = 1024 * 1024;
const MAX_HEAD_BYTES: usize = 4096;
const REF_PROTECTION: &str = "refs/openkit/protection";
const EMPTY_TREE_OID: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const EMPTY_MANIFEST_OID: &str = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

fn is_empty_directory(pair: &SnapshotPair) -> bool {
    pair.tree == EMPTY_TREE_OID && pair.manifest == EMPTY_MANIFEST_OID
}

/// Runs `workspace.collect` directly from immutable worker inputs and `RevocableView` provider secrets
/// without `CollectPlan` or `ExecutionContext` (D2, D5, D8).
pub fn execute_collect_direct_with_ctx(
    persistent_volumes: &PersistentVolumeStore,
    collection_scan_root: &Path,
    native_provider_views: &[RevocableView],
    request_id: &str,
    input: &Value,
    ctx: &ExecCtx,
) -> WorkspaceCollectDelivery {
    let started = Instant::now();
    let scan = CollectCancelCtx::for_scan(ctx);
    if scan.check().is_err() {
        return effect_failed(request_id, "collection allowance ended");
    }
    let mut command = match CollectCommand::validate_value(input) {
        Ok(command) if command.request_id == request_id => command,
        _ => return effect_failed(request_id, "command invalid"),
    };
    let Ok(name) = crate::contract::Contract::sandbox_name(&command.sandbox_id) else {
        return effect_failed(request_id, "sandbox name invalid");
    };
    command.sandbox_id = name;
    let resolved = match persistent_volumes.resolve_collection(&command) {
        Ok(resolved) => resolved,
        Err(reason) => return effect_failed(request_id, reason),
    };
    if scan.check().is_err() {
        return effect_failed(request_id, "collection allowance ended");
    }
    for view in native_provider_views {
        if !matches!(view.is_valid_utf8(), Ok(true)) {
            return effect_failed(request_id, "provider secret unreadable");
        }
    }
    command.native_provider_views = native_provider_views.to_vec();
    let delivery = (|| {
        let git_bin = match pinned_git() {
            Ok(path) => path,
            Err(()) => return effect_failed(request_id, "git unavailable"),
        };
        let store = CollectCommand::store_directory(
            collection_scan_root,
            &command.storage_ref,
            &resolved.volume_ref,
            &command.work_slot,
        );
        let mut collector = match WorkspaceCollector::open_with_fd_started_ctx(
            &git_bin,
            &store,
            resolved.worktree,
            started,
            Some(scan),
        ) {
            Ok(collector) => collector,
            Err(()) => return effect_failed(request_id, "collection store unavailable"),
        };
        collector.collect(&command)
    })();
    for value in &mut command.native_provider_values {
        // SAFETY: overwriting every byte with 0 preserves valid UTF-8.
        crate::exec_core::ScrubbedBytes::scrub_slice(unsafe { value.as_bytes_mut() });
        value.clear();
    }
    delivery
}

/// Async transport hook fetching `transfer.collect` ephemeral credential check values bounded by `ExecCtx`.
#[allow(dead_code)]
pub trait CollectChecksFetcher: Send + Sync {
    fn fetch_checks<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        object_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<Value, &'static str>> + Send + 'a>>;
}

/// Production H2 implementation of `CollectChecksFetcher`.
#[allow(dead_code)]
#[derive(Clone)]
pub struct H2CollectChecksFetcher {
    pub authority: String,
    pub sender: crate::session::SessionSender,
}

impl CollectChecksFetcher for H2CollectChecksFetcher {
    fn fetch_checks<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        object_id: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<Value, &'static str>> + Send + 'a>> {
        let authority = self.authority.clone();
        let sender = self.sender.clone();
        Box::pin(async move {
            crate::session::EstablishedOuterSession::fetch_transfer_collect_checks(
                ctx, &authority, &sender, object_id,
            )
            .await
        })
    }
}

/// Async transport hook uploading `transfer.collect` candidate archives bounded by `ExecCtx`.
#[allow(dead_code)]
pub trait CollectCandidateUploader: Send + Sync {
    fn upload_candidate<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        object_id: &'a str,
        delivery: &'a WorkspaceCollectDelivery,
    ) -> Pin<Box<dyn Future<Output = Result<(), &'static str>> + Send + 'a>>;
}

/// Production H2 implementation of `CollectCandidateUploader`.
#[allow(dead_code)]
#[derive(Clone)]
pub struct H2CollectCandidateUploader {
    pub authority: String,
    pub sender: crate::session::SessionSender,
}

impl CollectCandidateUploader for H2CollectCandidateUploader {
    fn upload_candidate<'a>(
        &'a self,
        ctx: &'a ExecCtx,
        object_id: &'a str,
        delivery: &'a WorkspaceCollectDelivery,
    ) -> Pin<Box<dyn Future<Output = Result<(), &'static str>> + Send + 'a>> {
        let authority = self.authority.clone();
        let sender = self.sender.clone();
        Box::pin(async move {
            crate::session::EstablishedOuterSession::upload_transfer_collect_candidate(
                ctx, &authority, &sender, object_id, delivery,
            )
            .await
        })
    }
}

/// Cloneable dependency bundle passed to `transfer.collect` attempt workers (D2, D8).
#[allow(dead_code)]
#[derive(Clone)]
pub struct TransferCollectWorkerDeps {
    pub sandbox_client: Arc<dyn SandboxTransferClient>,
    pub persistent_volumes: PersistentVolumeStore,
    pub collection_scan_root: PathBuf,
    pub checks_fetcher: Option<Arc<dyn CollectChecksFetcher>>,
    pub candidate_uploader: Option<Arc<dyn CollectCandidateUploader>>,
}

impl TransferCollectWorkerDeps {
    pub fn for_session(
        client: crate::epoch_runtime::NanoHostOpenShellClient,
        physical_epoch: String,
        docker_socket: PathBuf,
        persistent_volumes: PersistentVolumeStore,
        collection_scan_root: PathBuf,
        h2_endpoint: Option<(&str, &crate::session::SessionSender)>,
    ) -> Self {
        let sandbox_client = Arc::new(super::file_transfer::OpenShellTransferClient {
            client,
            physical_epoch,
            docker_socket,
        }) as Arc<dyn SandboxTransferClient>;
        let checks_fetcher = h2_endpoint.map(|(auth, tx)| {
            Arc::new(H2CollectChecksFetcher {
                authority: auth.to_owned(),
                sender: tx.clone(),
            }) as Arc<dyn CollectChecksFetcher>
        });
        let candidate_uploader = h2_endpoint.map(|(auth, tx)| {
            Arc::new(H2CollectCandidateUploader {
                authority: auth.to_owned(),
                sender: tx.clone(),
            }) as Arc<dyn CollectCandidateUploader>
        });
        Self {
            sandbox_client,
            persistent_volumes,
            collection_scan_root,
            checks_fetcher,
            candidate_uploader,
        }
    }

    pub async fn run_attempt(
        self,
        grant: AttemptGrant,
        loans: AttemptLoans,
        handle: AttemptHandle,
    ) -> AttemptWorkResult {
        run_transfer_collect_attempt(self, grant, loans, handle).await
    }

    pub fn verify_host_git() -> Result<(), &'static str> {
        verify_host_git()
    }
}

#[allow(dead_code)]
fn collect_returns(loans: AttemptLoans) -> AttemptReturns {
    AttemptReturns {
        sandbox_id: loans.sandbox_id,
        carrier: loans.carrier,
        bridge: loans.bridge,
        late_native_id: None,
        cleanup_facts: None,
    }
}

/// The answer to a collection that this Host refused before it read the directory.
fn collect_refused(
    object_id: &str,
    reason: &'static str,
    returns: AttemptReturns,
) -> AttemptWorkResult {
    eprintln!("nanohost collection refused: {reason}");
    AttemptWorkResult {
        outcome: ExecutorOutcome::Succeeded {
            result: json!({ "requestId": object_id, "outcome": "effect_failed" }),
        },
        returns,
        residue: AttemptResidue::None,
        proof: None,
    }
}

#[allow(dead_code)]
fn collect_abort_result(reason: ExecAbortReason, returns: AttemptReturns) -> AttemptWorkResult {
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

/// Attempt worker for `transfer.collect` matching frozen L0 `AttemptRuntime::spawn` shape (D2, D5, D8).
#[allow(dead_code)]
pub async fn run_transfer_collect_attempt(
    deps: TransferCollectWorkerDeps,
    grant: AttemptGrant,
    mut loans: AttemptLoans,
    handle: AttemptHandle,
) -> AttemptWorkResult {
    let provider_views = std::mem::take(&mut loans.provider_secret_views);
    let returns = collect_returns(loans);
    let (
        sandbox_id,
        mode,
        storage_ref,
        scope_digest,
        attachment_generation,
        work_slot,
        collection_id,
        accepted_base,
        last_captured,
        has_credential_checks,
    ) = match crate::contract::Contract::parse_transfer_spec(&grant.spec) {
        Ok(HostTransferObjectSpec::Collect {
            incarnation_id: _,
            sandbox_id,
            mode,
            storage_ref,
            scope_digest,
            attachment_generation,
            work_slot,
            collection_id,
            accepted_base,
            last_captured,
            has_credential_checks,
            attempt_nonce: _,
        }) => (
            sandbox_id,
            mode,
            storage_ref,
            scope_digest,
            attachment_generation,
            work_slot,
            collection_id,
            accepted_base,
            last_captured,
            has_credential_checks,
        ),
        Ok(_) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "transfer.collect worker received non-collect spec".to_string(),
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

    if let Err(abort) = grant.ctx.check() {
        return collect_abort_result(abort, returns);
    }
    let object_id = grant.key.object_id.clone();
    let check_values = if has_credential_checks {
        let Some(fetcher) = deps.checks_fetcher.clone() else {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "transfer.collect checks session unavailable".to_string(),
                    residue: FailureResidue::None,
                    detail: None,
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            };
        };
        match fetcher.fetch_checks(&grant.ctx, &object_id).await {
            Ok(values) => values,
            Err(reason) => {
                if let Err(abort) = grant.ctx.check() {
                    return collect_abort_result(abort, returns);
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
        }
    } else {
        json!({ "runtimeEnv": [], "loopbackDigests": [] })
    };

    let collect_input = json!({
        "requestId": object_id,
        "storageRef": storage_ref,
        "scopeDigest": scope_digest,
        "attachmentGeneration": attachment_generation,
        "sandboxId": sandbox_id,
        "workSlot": work_slot,
        "collectionId": collection_id,
        "mode": match mode {
            HostTransferCollectMode::Baseline => "baseline",
            HostTransferCollectMode::Capture => "capture",
        },
        "acceptedBase": accepted_base.unwrap_or(Value::Null),
        "previousHead": last_captured.unwrap_or(Value::Null),
        "checkValues": check_values,
    });
    let validated_input = match serde_json::to_vec(&collect_input)
        .map_err(|_| "workspace.collect command serialization failed")
        .and_then(|bytes| CollectCommand::validate(&bytes))
    {
        Ok(command) => command.input(),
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
    drop(collect_input);

    let native_name = match crate::contract::Contract::sandbox_name(&sandbox_id) {
        Ok(name) => name,
        Err(_) => {
            return collect_refused(&object_id, "sandbox name invalid", returns);
        }
    };
    let Some(facts) = grant.sandbox_facts.clone() else {
        return collect_refused(&object_id, "sandbox unknown here", returns);
    };
    if facts.incarnation_id != sandbox_id
        || facts.storage.storage_ref != storage_ref
        || facts.storage.scope_digest != scope_digest
        || facts.storage.attachment_generation != attachment_generation
    {
        return collect_refused(&object_id, "sandbox storage differs", returns);
    }

    let proved = deps
        .sandbox_client
        .prove_sandbox(&facts, &grant.ctx)
        .await
        .is_ok_and(|sandbox| sandbox.name == native_name);
    if let Err(abort) = grant.ctx.check() {
        return collect_abort_result(abort, returns);
    }
    if !proved {
        return collect_refused(&object_id, "sandbox not proved", returns);
    }

    let volumes = deps.persistent_volumes;
    let scan_root = deps.collection_scan_root;
    let obj_id_for_collect = object_id.clone();
    let ctx_for_collect = grant.ctx.clone();
    let delivery = match handle
        .run_blocking("transfer.collect", move || {
            execute_collect_direct_with_ctx(
                &volumes,
                &scan_root,
                &provider_views,
                &obj_id_for_collect,
                &validated_input,
                &ctx_for_collect,
            )
        })
        .await
    {
        Ok(delivery) => delivery,
        Err(BlockingError::Aborted(abort)) => {
            return collect_abort_result(abort, returns);
        }
        Err(BlockingError::Failed(_)) => {
            return AttemptWorkResult {
                outcome: ExecutorOutcome::Unknown {
                    what: "transfer.collect worker task panicked".to_string(),
                    inspection: "retry_collect".to_string(),
                    detail: None,
                },
                returns,
                residue: AttemptResidue::Unknown,
                proof: None,
            };
        }
    };
    if let Err(abort) = grant.ctx.check() {
        return collect_abort_result(abort, returns);
    }

    match delivery {
        WorkspaceCollectDelivery::Json { body, .. } => match serde_json::from_slice::<Value>(&body)
        {
            Ok(result) => AttemptWorkResult {
                outcome: ExecutorOutcome::Succeeded { result },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            },
            Err(_) => AttemptWorkResult {
                outcome: ExecutorOutcome::Failed {
                    cause: "workspace.collect json outcome invalid".to_string(),
                    residue: FailureResidue::None,
                    detail: None,
                },
                returns,
                residue: AttemptResidue::None,
                proof: None,
            },
        },
        delivery @ WorkspaceCollectDelivery::Candidate(_) => {
            if let Err(abort) = grant.ctx.check() {
                return collect_abort_result(abort, returns);
            }
            let Some(uploader) = deps.candidate_uploader.clone() else {
                return AttemptWorkResult {
                    outcome: ExecutorOutcome::Failed {
                        cause: "transfer.collect candidate session unavailable".to_string(),
                        residue: FailureResidue::None,
                        detail: None,
                    },
                    returns,
                    residue: AttemptResidue::None,
                    proof: None,
                };
            };
            match uploader
                .upload_candidate(&grant.ctx, &object_id, &delivery)
                .await
            {
                Ok(()) => {
                    let WorkspaceCollectDelivery::Candidate(candidate) = delivery else {
                        unreachable!();
                    };
                    AttemptWorkResult {
                        outcome: ExecutorOutcome::Succeeded {
                            result: json!({
                                "requestId": candidate.request_id,
                                "outcome": "candidate",
                                "head": {
                                    "tree": candidate.head.tree,
                                    "manifest": candidate.head.manifest,
                                },
                                "previousHead": {
                                    "tree": candidate.previous_head.tree,
                                    "manifest": candidate.previous_head.manifest,
                                },
                                "acceptedBase": {
                                    "tree": candidate.accepted_base.tree,
                                    "manifest": candidate.accepted_base.manifest,
                                },
                                "unstable": candidate.unstable,
                                "byteLength": candidate.body.len(),
                                "sha256": candidate.body.digest(),
                            }),
                        },
                        returns,
                        residue: AttemptResidue::None,
                        proof: None,
                    }
                }
                Err(reason) => {
                    if let Err(abort) = grant.ctx.check() {
                        return collect_abort_result(abort, returns);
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
    }
}

/// Absolute Git binary pinned by the host manifest.
///
/// # Errors
///
/// Returns an error when `/usr/bin/git` is not a regular non-symlink file.
pub fn pinned_git() -> Result<PathBuf, ()> {
    let path = PathBuf::from(HOST_GIT);
    if is_regular_nonlink(&path) {
        Ok(path)
    } else {
        Err(())
    }
}

/// Admits the profile-owned Git capability bounded by `ExecCtx` (D5).
#[allow(dead_code)]
pub fn verify_host_git_with_ctx(ctx: &ExecCtx) -> Result<(), &'static str> {
    verify_git_capability_with_deadline(Path::new(HOST_GIT), Some(ctx.as_deadline()))
}

/// Admits the profile-owned Git capability before the service accepts work.
///
/// # Errors
///
/// Returns a value-free failure for missing profile semantics, unsafe executable, or an unobservable version.
pub fn verify_host_git() -> Result<(), &'static str> {
    verify_git_capability(Path::new(HOST_GIT))
}

/// Observes one regular executable under the bundled profile's Git probe deadline.
///
/// # Errors
///
/// Rejects absent, non-executable, symlink, malformed, failed, oversized, or timed-out observations.
fn verify_git_capability(path: &Path) -> Result<(), &'static str> {
    verify_git_capability_with_deadline(path, None)
}

fn verify_git_capability_with_deadline(
    path: &Path,
    override_deadline: Option<&ExecDeadline>,
) -> Result<(), &'static str> {
    const REJECTED: &str = "nanohost git prerequisite rejected";
    let profile: serde_json::Value =
        serde_json::from_str(include_str!("../../deploy/host-manifest.json"))
            .map_err(|_| REJECTED)?;
    let requirement = profile["requirements"]
        .as_array()
        .ok_or(REJECTED)?
        .iter()
        .find(|entry| entry["id"] == "git-version")
        .ok_or(REJECTED)?;
    if profile["schemaVersion"] != 2
        || requirement["probe"] != "git-version"
        || requirement["predicate"]["path"] != HOST_GIT
        || requirement["predicate"]["format"] != "git-version"
    {
        return Err(REJECTED);
    }
    let timeout = requirement["timeoutSeconds"]
        .as_u64()
        .filter(|value| *value > 0)
        .ok_or(REJECTED)?;
    let meta = fs::symlink_metadata(path).map_err(|_| REJECTED)?;
    if !meta.file_type().is_file() || meta.mode() & 0o111 == 0 {
        return Err(REJECTED);
    }
    let exec_deadline = match override_deadline {
        Some(deadline) => deadline.clone(),
        None => ExecDeadline::from_std_deadline(Instant::now() + Duration::from_secs(timeout)),
    };
    let cancel_ctx = CollectCancelCtx::Exec(exec_deadline.clone());
    let mut command = crate::exec_core::ExecCtx::command_pgid(path);
    command.arg("--version").env_clear();
    let observed = capture_with_ctx(
        &mut command,
        StdinSource::None,
        false,
        4096,
        0,
        exec_deadline.deadline_at(),
        Some(&cancel_ctx),
        None,
    )
    .map_err(|_| REJECTED)?;
    let text = std::str::from_utf8(&observed.stdout)
        .map_err(|_| REJECTED)?
        .trim();
    if !well_formed_git_version(text) {
        return Err(REJECTED);
    }
    Ok(())
}

/// Recognizes the Git version grammar, including ordinary vendor suffixes, without a package pin.
fn well_formed_git_version(text: &str) -> bool {
    let Some(version) = text.strip_prefix("git version ") else {
        return false;
    };
    let (numbers, suffix) = version.split_once(' ').unwrap_or((version, ""));
    let components = numbers.split('.').collect::<Vec<_>>();
    components.len() >= 3
        && components[..3]
            .iter()
            .all(|value| !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()))
        && components[3..].iter().all(|value| {
            !value.is_empty()
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"()_-".contains(&byte))
        })
        && suffix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b" ()._-".contains(&byte))
}

fn is_regular_nonlink(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_file())
}

/// Says that nothing was collected. Core tells people only that; the reason stays in the journal of
/// this Host and never has a value from the directory.
pub(super) fn effect_failed(request_id: &str, reason: &'static str) -> WorkspaceCollectDelivery {
    eprintln!("nanohost collection refused: {reason}");
    json_delivery(
        request_id,
        &format!(r#"{{"requestId":"{request_id}","outcome":"effect_failed"}}"#),
    )
}

/// The first credential that a scan found. It never says which credential, or where in the file.
struct CredentialHit {
    /// The path in the directory, or None when no present file has it or its name is not safe to tell.
    file: Option<String>,
}

fn credential_hit(request_id: &str, hit: &CredentialHit) -> WorkspaceCollectDelivery {
    let file = hit
        .file
        .as_ref()
        .map(|file| format!(r#","file":{}"#, json!(file)))
        .unwrap_or_default();
    json_delivery(
        request_id,
        &format!(r#"{{"requestId":"{request_id}","outcome":"credential_hit"{file}}}"#),
    )
}

fn recovery_required(request_id: &str, cause: &str) -> WorkspaceCollectDelivery {
    json_delivery(
        request_id,
        &format!(
            r#"{{"requestId":"{request_id}","outcome":"recovery_required","cause":"{cause}"}}"#
        ),
    )
}

fn no_new_head(request_id: &str, unstable: bool) -> WorkspaceCollectDelivery {
    json_delivery(
        request_id,
        &format!(
            r#"{{"requestId":"{request_id}","outcome":"no_new_head","unstable":{unstable}}}"#,
            unstable = if unstable { "true" } else { "false" }
        ),
    )
}

fn empty_result(
    request_id: &str,
    head: &SnapshotPair,
    previous: &SnapshotPair,
    accepted: &SnapshotPair,
    unstable: bool,
) -> WorkspaceCollectDelivery {
    let unstable = if unstable { "true" } else { "false" };
    json_delivery(
        request_id,
        &format!(
            r#"{{"requestId":"{request_id}","outcome":"empty","head":{{"tree":"{}","manifest":"{}"}},"previousHead":{{"tree":"{}","manifest":"{}"}},"acceptedBase":{{"tree":"{}","manifest":"{}"}},"unstable":{unstable}}}"#,
            head.tree,
            head.manifest,
            previous.tree,
            previous.manifest,
            accepted.tree,
            accepted.manifest
        ),
    )
}

fn json_delivery(request_id: &str, body: &str) -> WorkspaceCollectDelivery {
    WorkspaceCollectDelivery::Json {
        request_id: request_id.to_string(),
        body: body.as_bytes().to_vec(),
    }
}

#[derive(Debug)]
enum ScanFault {
    UnsafePath,
    Malformed,
    Disagreement,
    MetadataUnavailable,
    AcceptedBaseUnknown,
    SnapshotUnavailable,
    CandidateTooLarge,
    /// Internal: the named object is not in the private store. Callers map it.
    Missing,
    CleanupFailed,
    Failed,
}

impl From<std::io::Error> for ScanFault {
    fn from(_error: std::io::Error) -> Self {
        ScanFault::Failed
    }
}

#[derive(Clone)]
struct ChainState {
    accepted: SnapshotPair,
    head: SnapshotPair,
    /// Produced pair Core has not named. `None` when it equals `head`.
    unacknowledged: Option<SnapshotPair>,
}

#[derive(Clone, Copy)]
struct CollectLimits {
    entries: usize,
    depth: usize,
    path_bytes: usize,
    metadata_bytes: usize,
    store_bytes: u64,
    scan_bytes: u64,
    source_bytes: u64,
    candidate_bytes: u64,
    deadline: Duration,
}

impl CollectLimits {
    fn production() -> Self {
        Self {
            entries: MAX_WALK_ENTRIES,
            depth: MAX_WALK_DEPTH,
            path_bytes: MAX_PATH_BYTES,
            metadata_bytes: MAX_METADATA_BYTES,
            store_bytes: MAX_STORE_BYTES,
            scan_bytes: MAX_SCAN_BYTES,
            source_bytes: MAX_SOURCE_BYTES,
            candidate_bytes: crate::contract::Contract::COLLECT_CANDIDATE_MAX_BYTES,
            deadline: COLLECT_DEADLINE,
        }
    }
}

#[derive(Clone)]
pub(super) enum CollectCancelCtx {
    Exec(ExecDeadline),
}

impl CollectCancelCtx {
    fn for_scan(transfer: &ExecCtx) -> Self {
        Self::Exec(
            transfer
                .as_deadline()
                .with_capped_duration(COLLECT_DEADLINE),
        )
    }

    fn deadline_at(&self) -> Instant {
        match self {
            Self::Exec(d) => d.deadline_at(),
        }
    }

    fn check(&self) -> Result<(), ()> {
        match self {
            Self::Exec(d) => d.check().map_err(|_| ()),
        }
    }

    fn remaining(&self) -> Duration {
        match self {
            Self::Exec(d) => d.remaining(),
        }
    }
}

struct GitStore {
    bin: PathBuf,
    dir: PathBuf,
    index: PathBuf,
    config: PathBuf,
    home: PathBuf,
    template: PathBuf,
    attempt: PathBuf,
    ctx: Option<CollectCancelCtx>,
}

struct TreeObject {
    mode: String,
    kind: String,
    oid: String,
    size: Option<u64>,
}

struct Scan {
    pair: SnapshotPair,
    blobs: BTreeMap<Vec<u8>, String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum EntryKind {
    File,
    Symlink,
    Dir,
    Other,
}

struct KeptEntry {
    rel: Vec<u8>,
    kind: EntryKind,
    full_mode: u32,
    blob: Option<String>,
}

#[cfg(test)]
#[derive(Default)]
struct CollectHooks {
    fail_publish_at: Option<u32>,
    publish_count: u32,
    fail_prune: bool,
    before_file_read: Option<Box<dyn FnMut()>>,
    before_file_open: Option<Box<dyn FnMut()>>,
    before_dir_read: Option<Box<dyn FnMut()>>,
    before_dir_open: Option<Box<dyn FnMut()>>,
    before_cleanup: Option<Box<dyn FnMut()>>,
    attempt_objects: Vec<(String, &'static str)>,
    scanned_blobs: Vec<String>,
}

#[cfg(test)]
thread_local! {
    static FS_FAIL: std::cell::Cell<Option<&'static str>> = const { std::cell::Cell::new(None) };
    static FS_CRASH: std::cell::Cell<Option<&'static str>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
fn test_boundary(label: &'static str) -> Result<(), ScanFault> {
    if FS_CRASH.get() == Some(label) {
        unsafe { libc::_exit(86) };
    }
    if FS_FAIL.get() == Some(label) {
        return Err(ScanFault::Failed);
    }
    Ok(())
}

pub(super) struct WorkspaceCollector {
    git: GitStore,
    store: PathBuf,
    worktree_fd: OwnedFd,
    state: Option<ChainState>,
    cursor_tree: BTreeMap<Vec<u8>, TreeObject>,
    pub(super) started: Instant,
    limits: CollectLimits,
    attempt: bool,
    attempt_bytes: u64,
    changed_files: BTreeMap<Vec<u8>, (u64, String)>,
    scanned_bytes: u64,
    #[cfg(test)]
    hooks: CollectHooks,
}

impl WorkspaceCollector {
    #[cfg(test)]
    fn open(git_bin: &Path, store: &Path, worktree: &Path) -> Result<Self, ()> {
        let worktree_fd = open_nofollow_dir(worktree).map_err(|_| ())?;
        Self::open_with_fd(git_bin, store, worktree_fd)
    }

    #[cfg(test)]
    fn open_with_fd(git_bin: &Path, store: &Path, worktree_fd: OwnedFd) -> Result<Self, ()> {
        Self::open_with_fd_started(git_bin, store, worktree_fd, Instant::now())
    }

    #[cfg(test)]
    fn open_with_fd_started(
        git_bin: &Path,
        store: &Path,
        worktree_fd: OwnedFd,
        started: Instant,
    ) -> Result<Self, ()> {
        Self::open_with_fd_started_ctx(git_bin, store, worktree_fd, started, None)
    }

    pub(super) fn open_with_fd_started_ctx(
        git_bin: &Path,
        store: &Path,
        worktree_fd: OwnedFd,
        started: Instant,
        ctx: Option<CollectCancelCtx>,
    ) -> Result<Self, ()> {
        let mut collector = Self {
            git: GitStore {
                bin: git_bin.to_path_buf(),
                dir: store.join("git"),
                index: store.join("index"),
                config: store.join("empty-config"),
                home: store.join("home"),
                template: store.join("template"),
                attempt: store.join("attempt"),
                ctx,
            },
            store: store.to_path_buf(),
            worktree_fd,
            state: None,
            cursor_tree: BTreeMap::new(),
            started,
            limits: CollectLimits::production(),
            attempt: false,
            attempt_bytes: 0,
            changed_files: BTreeMap::new(),
            scanned_bytes: 0,
            #[cfg(test)]
            hooks: CollectHooks::default(),
        };
        collector.ensure_layout().map_err(|_| ())?;
        collector.state = collector.load_state().map_err(|_| ())?;
        Ok(collector)
    }

    pub(super) fn collect(&mut self, command: &CollectCommand) -> WorkspaceCollectDelivery {
        self.collect_between(command, || {})
    }

    fn collect_between(
        &mut self,
        command: &CollectCommand,
        between: impl FnOnce(),
    ) -> WorkspaceCollectDelivery {
        if command.mode == CollectMode::Baseline {
            return self.baseline(command, between);
        }
        if let Err(fault) = self.prepare(command) {
            return self.fail_delivery(command, fault);
        }
        if let Err(fault) = self.begin_attempt() {
            return self.fail_delivery(command, fault);
        }
        let first = match self.scan() {
            Ok(scan) => scan,
            Err(fault) => return self.fail_delivery(command, fault),
        };
        between();
        let second = match self.scan() {
            Ok(scan) => scan,
            Err(fault) => return self.fail_delivery(command, fault),
        };
        let hit = match self.credential_union(&first, &second, command) {
            Ok(hit) => hit,
            Err(fault) => return self.fail_delivery(command, fault),
        };
        if let Some(hit) = hit {
            return self.cleanup_hit(command, &hit);
        }
        let unstable = first.pair != second.pair;
        if second.pair == command.previous_head {
            return self.finish_unchanged(command, unstable);
        }
        match self.finish_new(command, &second, unstable) {
            Ok(delivery) => delivery,
            Err(fault) => self.fail_delivery(command, fault),
        }
    }

    /// Protects a stable unacknowledged observation; never authorizes a retained slot.
    fn baseline(
        &mut self,
        command: &CollectCommand,
        between: impl FnOnce(),
    ) -> WorkspaceCollectDelivery {
        self.cursor_tree.clear();
        if self.state.is_some() {
            return effect_failed(&command.request_id, "baseline exists already");
        }
        if let Err(fault) = self.begin_attempt() {
            return self.fail_delivery(command, fault);
        }
        let first = match self.scan_without_ignore() {
            Ok(scan) => scan,
            Err(fault) => return self.fail_delivery(command, fault),
        };
        between();
        let second = match self.scan_without_ignore() {
            Ok(scan) => scan,
            Err(fault) => return self.fail_delivery(command, fault),
        };
        let mut checker = SecretChecker::for_command(command);
        let mut ids = BTreeSet::new();
        ids.extend(first.blobs.values().cloned());
        ids.extend(second.blobs.values().cloned());
        ids.insert(first.pair.manifest.clone());
        ids.insert(second.pair.manifest.clone());
        for oid in ids {
            match self.blob_hits(&oid, &mut checker) {
                Ok(true) => {
                    let file = named_file(&oid, &first, &second, command);
                    return self.cleanup_hit(command, &CredentialHit { file });
                }
                Ok(false) => {}
                Err(fault) => return self.fail_delivery(command, fault),
            }
        }
        if first.pair != second.pair {
            if self.remove_attempt().is_err() {
                return effect_failed(&command.request_id, "cleanup of the attempt failed");
            }
            return recovery_required(&command.request_id, "baseline_unstable");
        }
        let result = (|| {
            // A private baseline is retained source, not a Core cursor. Only identical redelivery may replace it.
            if self
                .protection_pairs()?
                .get("baseline")
                .is_some_and(|pair| pair != &second.pair)
            {
                return Err(ScanFault::Failed);
            }
            self.promote_loose()?;
            self.publish_selection(&[("baseline", &second.pair)])?;
            self.remove_attempt()?;
            self.prune()?;
            Ok::<(), ScanFault>(())
        })();
        if let Err(fault) = result {
            return self.fail_delivery(command, fault);
        }
        json_delivery(
            &command.request_id,
            &format!(
                r#"{{"requestId":"{}","outcome":"baseline","head":{{"tree":"{}","manifest":"{}"}}}}"#,
                command.request_id, second.pair.tree, second.pair.manifest
            ),
        )
    }

    fn scan_without_ignore(&mut self) -> Result<Scan, ScanFault> {
        self.scan_with_ignore(false)
    }

    /// Writes and syncs the two objects of the empty directory when a command names it after the store pruned them.
    fn ensure_empty_pair(&mut self, pair: &SnapshotPair) -> Result<(), ScanFault> {
        if !is_empty_directory(pair) {
            return Ok(());
        }
        let objects = self.git.dir.join("objects");
        let tree_dir = objects.join(&EMPTY_TREE_OID[..2]);
        let tree_path = tree_dir.join(&EMPTY_TREE_OID[2..]);
        let manifest_dir = objects.join(&EMPTY_MANIFEST_OID[..2]);
        let manifest_path = manifest_dir.join(&EMPTY_MANIFEST_OID[2..]);
        let mut wrote = false;
        match fs::symlink_metadata(&tree_path) {
            Ok(_) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {
                if self.mktree(b"")? != EMPTY_TREE_OID {
                    return Err(ScanFault::Failed);
                }
                sync_publication_file(&File::open(&tree_path)?, "object-file")?;
                sync_publication_dir(&tree_dir, "object-directory")?;
                wrote = true;
            }
            Err(_) => return Err(ScanFault::Failed),
        }
        match fs::symlink_metadata(&manifest_path) {
            Ok(_) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {
                if self.hash_bytes(b"")? != EMPTY_MANIFEST_OID {
                    return Err(ScanFault::Failed);
                }
                sync_publication_file(&File::open(&manifest_path)?, "object-file")?;
                sync_publication_dir(&manifest_dir, "object-directory")?;
                wrote = true;
            }
            Err(_) => return Err(ScanFault::Failed),
        }
        if wrote {
            fsync_dir(&objects)?;
        }
        Ok(())
    }

    /// Core's verified pair is the retention selection. A missing accepted pair wins over every other snapshot fault.
    fn prepare(&mut self, command: &CollectCommand) -> Result<(), ScanFault> {
        self.cursor_tree.clear();
        self.ensure_empty_pair(&command.accepted_base)?;
        self.verify_named(&command.accepted_base, true)?;
        if command.previous_head != command.accepted_base {
            self.ensure_empty_pair(&command.previous_head)?;
            self.verify_named(&command.previous_head, false)?;
        }
        let pending = self
            .state
            .as_ref()
            .and_then(|state| state.unacknowledged.clone())
            .filter(|pair| pair != &command.previous_head);
        self.publish(
            command.accepted_base.clone(),
            command.previous_head.clone(),
            pending,
        )?;
        self.cursor_tree = self.ls_tree_with_sizes(&command.previous_head.tree)?;
        Ok(())
    }

    fn finish_unchanged(
        &mut self,
        command: &CollectCommand,
        unstable: bool,
    ) -> WorkspaceCollectDelivery {
        if self.remove_attempt().is_err() {
            return effect_failed(&command.request_id, "cleanup of the attempt failed");
        }
        if self.prune().is_err() {
            return effect_failed(&command.request_id, "cleanup of the store failed");
        }
        let _ = self.record_context();
        no_new_head(&command.request_id, unstable)
    }

    fn finish_new(
        &mut self,
        command: &CollectCommand,
        second: &Scan,
        unstable: bool,
    ) -> Result<WorkspaceCollectDelivery, ScanFault> {
        // A pending pair that this command does not name is an answer that Core gave up: Core asks again
        // only when it cannot record that answer any more. The new pair takes its place in one ref update.
        let body = self.candidate_body(&command.accepted_base, &second.pair)?;
        if body.2 > self.limits.candidate_bytes {
            let _ = fs::remove_file(&body.1);
            return Err(ScanFault::CandidateTooLarge);
        }
        let body_path = body.1.clone();
        let publish_step = (|| -> Result<(), ScanFault> {
            self.promote_loose()?;
            #[cfg(test)]
            test_boundary("after-promotion")?;
            self.publish(
                command.accepted_base.clone(),
                command.previous_head.clone(),
                Some(second.pair.clone()),
            )?;
            if self.remove_attempt().is_err() {
                return Err(ScanFault::CleanupFailed);
            }
            self.prune()?;
            let _ = self.record_context();
            Ok(())
        })();
        if let Err(err) = publish_step {
            let _ = fs::remove_file(&body_path);
            return Err(err);
        }
        if body.2 == 0 {
            let _ = fs::remove_file(&body.1);
            return Ok(empty_result(
                &command.request_id,
                &second.pair,
                &command.previous_head,
                &command.accepted_base,
                unstable,
            ));
        }
        let (file, path, len, digest) = body;
        Ok(WorkspaceCollectDelivery::from_staged_file(
            command.request_id.clone(),
            second.pair.clone(),
            command.previous_head.clone(),
            command.accepted_base.clone(),
            unstable,
            file,
            path,
            len,
            digest,
        ))
    }

    fn cleanup_hit(
        &mut self,
        command: &CollectCommand,
        hit: &CredentialHit,
    ) -> WorkspaceCollectDelivery {
        if self.remove_attempt().is_err() {
            return effect_failed(&command.request_id, "cleanup of the attempt failed");
        }
        credential_hit(&command.request_id, hit)
    }

    fn fail_delivery(
        &mut self,
        command: &CollectCommand,
        fault: ScanFault,
    ) -> WorkspaceCollectDelivery {
        let timed_out = matches!(fault, ScanFault::Failed) && Instant::now() >= self.deadline_at();
        let cleanup_failed = self.attempt && self.remove_attempt().is_err();
        if cleanup_failed {
            return effect_failed(&command.request_id, "cleanup of the attempt failed");
        }
        if timed_out {
            return effect_failed(&command.request_id, "the collection deadline elapsed");
        }
        map_fault(&command.request_id, fault)
    }

    fn scan(&mut self) -> Result<Scan, ScanFault> {
        self.scan_with_ignore(true)
    }

    fn scan_with_ignore(&mut self, use_ignore: bool) -> Result<Scan, ScanFault> {
        if self.expired() {
            return Err(ScanFault::Failed);
        }
        self.scanned_bytes = 0;
        let tracked = self.cursor_tree.keys().cloned().collect::<BTreeSet<_>>();
        let tracked_dirs = tracked_directories(&tracked);
        let mirror = self.git.attempt.join("ignore");
        if mirror.exists() {
            fs::remove_dir_all(&mirror)?;
        }
        self.check_capacity(8192, 2)?;
        create_private_dir(&mirror)?;
        let mut ignored = BTreeSet::new();
        let mut entries = Vec::new();
        let mut budget = WalkBudget::default();
        let mut walk = WalkState {
            use_ignore,
            tracked: &tracked,
            tracked_dirs: &tracked_dirs,
            ignored: &mut ignored,
            out: &mut entries,
            budget: &mut budget,
        };
        self.walk_at(&self.worktree_fd.try_clone()?, &[], 0, &mut walk)?;
        let entries = keep_directories(entries);
        let mut blobs = BTreeMap::new();
        for entry in &entries {
            if let Some(blob) = &entry.blob {
                blobs.insert(entry.rel.clone(), blob.clone());
            }
        }
        let tree = self.build_tree(&entries)?;
        let encoded_len = entries.iter().try_fold(0usize, |total, entry| {
            total
                .checked_add(entry.rel.len() + entry.rel.len().to_string().len() + 7)
                .ok_or(ScanFault::Failed)
        })?;
        if encoded_len > self.limits.metadata_bytes {
            return Err(ScanFault::Failed);
        }
        let manifest_bytes = encode_manifest(&entries);
        if manifest_bytes.len() > self.limits.metadata_bytes {
            return Err(ScanFault::Failed);
        }
        let manifest = self.write_manifest(&manifest_bytes)?;
        let pair = SnapshotPair { tree, manifest };
        self.verify_scanned(&pair)?;
        Ok(Scan { pair, blobs })
    }

    fn walk_at(
        &mut self,
        dir: &OwnedFd,
        rel_dir: &[u8],
        depth: usize,
        walk: &mut WalkState<'_>,
    ) -> Result<(), ScanFault> {
        if self.expired() || depth > self.limits.depth {
            return Err(ScanFault::Failed);
        }
        if depth > 0 {
            self.before_dir();
        }
        if walk.use_ignore {
            self.load_ignore(dir, rel_dir, walk.budget)?;
        }
        let names = read_dir_names(
            dir,
            self.limits.entries.saturating_sub(walk.budget.entries),
            self.limits
                .path_bytes
                .saturating_sub(rel_dir.len() + usize::from(!rel_dir.is_empty())),
        )?;
        walk.budget.entries = walk
            .budget
            .entries
            .checked_add(names.len())
            .ok_or(ScanFault::Failed)?;
        if walk.use_ignore {
            walk.ignored
                .extend(self.ignored_names(dir, rel_dir, &names)?);
        }
        for name in names {
            self.visit_entry(dir, rel_dir, depth, &name, walk)?;
        }
        Ok(())
    }

    fn visit_entry(
        &mut self,
        dir: &OwnedFd,
        rel_dir: &[u8],
        depth: usize,
        name: &OsStr,
        walk: &mut WalkState<'_>,
    ) -> Result<(), ScanFault> {
        let bytes = name.as_bytes();
        if bytes == b"." || bytes == b".." {
            return Ok(());
        }
        if bytes.eq_ignore_ascii_case(b".git") {
            return Ok(());
        }
        if std::str::from_utf8(bytes).is_err() || unsafe_component(bytes) {
            return Err(ScanFault::UnsafePath);
        }
        let rel = child_rel(rel_dir, bytes);
        if rel.len() > self.limits.path_bytes {
            return Err(ScanFault::Failed);
        }
        let stat = fstatat_nofollow(dir, name).map_err(|_| ScanFault::MetadataUnavailable)?;
        let kind = entry_kind(stat.st_mode);
        let ignored = !walk.tracked.contains(&rel) && walk.ignored.contains(&rel);
        match kind {
            EntryKind::Dir => self.visit_dir(dir, name, &rel, depth, &stat, walk),
            EntryKind::File => {
                if ignored {
                    return Ok(());
                }
                self.visit_file(dir, name, &rel, &stat, walk.out)
            }
            EntryKind::Symlink => {
                if ignored {
                    return Ok(());
                }
                self.visit_link(dir, name, &rel, perm_bits(stat.st_mode), walk.out)
            }
            EntryKind::Other => {
                if ignored {
                    Ok(())
                } else {
                    Err(ScanFault::Failed)
                }
            }
        }
    }

    fn visit_dir(
        &mut self,
        dir: &OwnedFd,
        name: &OsStr,
        rel: &[u8],
        depth: usize,
        listed: &libc::stat,
        walk: &mut WalkState<'_>,
    ) -> Result<(), ScanFault> {
        let ignored = !walk.tracked.contains(rel) && walk.ignored.contains(rel);
        if ignored && !walk.tracked_dirs.contains(rel) {
            return Ok(());
        }
        #[cfg(test)]
        if let Some(hook) = &mut self.hooks.before_dir_open {
            hook();
        }
        let child = openat_dir(dir, name).map_err(|_| ScanFault::MetadataUnavailable)?;
        let opened = fstat(&child).map_err(|_| ScanFault::MetadataUnavailable)?;
        if !same_file(listed, &opened) {
            return Err(ScanFault::Failed);
        }
        self.walk_at(&child, rel, depth + 1, walk)?;
        walk.out.push(KeptEntry {
            rel: rel.to_vec(),
            kind: EntryKind::Dir,
            full_mode: perm_bits(opened.st_mode),
            blob: None,
        });
        Ok(())
    }

    fn visit_file(
        &mut self,
        dir: &OwnedFd,
        name: &OsStr,
        rel: &[u8],
        listed: &libc::stat,
        out: &mut Vec<KeptEntry>,
    ) -> Result<(), ScanFault> {
        #[cfg(test)]
        if let Some(hook) = &mut self.hooks.before_file_open {
            hook();
        }
        let opened = openat_file(dir, name).map_err(|_| ScanFault::MetadataUnavailable)?;
        let opened_stat = fstat(&opened).map_err(|_| ScanFault::MetadataUnavailable)?;
        if entry_kind(opened_stat.st_mode) != EntryKind::File || !same_file(listed, &opened_stat) {
            return Err(ScanFault::Failed);
        }
        self.before_file();
        let size = u64::try_from(opened_stat.st_size).map_err(|_| ScanFault::Failed)?;
        let oid = self.hash_or_reuse_fd(rel, opened, &opened_stat, size)?;
        out.push(KeptEntry {
            rel: rel.to_vec(),
            kind: EntryKind::File,
            full_mode: perm_bits(opened_stat.st_mode),
            blob: Some(oid),
        });
        Ok(())
    }

    fn visit_link(
        &mut self,
        dir: &OwnedFd,
        name: &OsStr,
        rel: &[u8],
        mode: u32,
        out: &mut Vec<KeptEntry>,
    ) -> Result<(), ScanFault> {
        let target = read_link_at(dir, name)?;
        let oid = self.write_blob(&target)?;
        out.push(KeptEntry {
            rel: rel.to_vec(),
            kind: EntryKind::Symlink,
            full_mode: mode,
            blob: Some(oid),
        });
        Ok(())
    }

    /// Copies only contained ignore inputs into a private worktree for Git's own pattern engine.
    fn load_ignore(
        &mut self,
        dir: &OwnedFd,
        rel_dir: &[u8],
        budget: &mut WalkBudget,
    ) -> Result<(), ScanFault> {
        let directory = self
            .git
            .attempt
            .join("ignore")
            .join(OsStr::from_bytes(rel_dir));
        self.check_capacity(8192, 2)?;
        create_private_dir(&directory)?;
        let remaining = self.limits.scan_bytes - self.scanned_bytes;
        let cap = remaining.min(MAX_IGNORE_BYTES as u64) as usize;
        let Some(bytes) = read_regular_at(dir, ".gitignore", cap)? else {
            return Ok(());
        };
        self.charge_scan(bytes.len() as u64)?;
        budget.ignore_bytes = budget
            .ignore_bytes
            .checked_add(bytes.len())
            .ok_or(ScanFault::Failed)?;
        if budget.ignore_bytes > 8 * 1024 * 1024 {
            return Err(ScanFault::Failed);
        }
        self.check_capacity(bytes.len() as u64 + 4096, 2)?;
        atomic_write(&directory.join(".gitignore"), &bytes, 0o600)
    }

    fn ignored_names(
        &self,
        dir: &OwnedFd,
        rel_dir: &[u8],
        names: &[OsString],
    ) -> Result<BTreeSet<Vec<u8>>, ScanFault> {
        // Ignore queries are bounded batches, not admitted manifest metadata. Git evaluates each path independently.
        let query = |input: Vec<u8>| -> Result<BTreeSet<Vec<u8>>, ScanFault> {
            let mirror = self.git.attempt.join("ignore");
            let mut command = self.git.command(false);
            command
                .env("GIT_WORK_TREE", &mirror)
                .current_dir(&mirror)
                .args(["check-ignore", "--no-index", "-z", "--stdin"]);
            let outcome = capture_with_ctx(
                &mut command,
                StdinSource::Bytes(input),
                true,
                65536,
                65536,
                self.deadline_at(),
                self.git.ctx.as_ref(),
                None,
            )?;
            if outcome.code != 0 && outcome.code != 1 {
                return Err(ScanFault::Failed);
            }
            Ok(outcome
                .stdout
                .split(|byte| *byte == 0)
                .filter(|path| !path.is_empty())
                .map(|path| path.strip_suffix(b"/").unwrap_or(path).to_vec())
                .collect())
        };
        let mut input = Vec::new();
        let mut ignored = BTreeSet::new();
        for name in names {
            if name.as_bytes().eq_ignore_ascii_case(b".git") {
                continue;
            }
            let rel = child_rel(rel_dir, name.as_bytes());
            if rel.len() > self.limits.path_bytes {
                return Err(ScanFault::Failed);
            }
            if input.len() + rel.len() + 2 > 65536 {
                ignored.extend(query(std::mem::take(&mut input))?);
            }
            let stat = fstatat_nofollow(dir, name).map_err(|_| ScanFault::MetadataUnavailable)?;
            input.extend_from_slice(&rel);
            if entry_kind(stat.st_mode) == EntryKind::Dir {
                input.push(b'/');
            }
            input.push(0);
        }
        if !input.is_empty() {
            ignored.extend(query(input)?);
        }
        Ok(ignored)
    }

    fn build_tree(&mut self, entries: &[KeptEntry]) -> Result<String, ScanFault> {
        if entries.is_empty() {
            return self.mktree(b"");
        }
        let mut groups: BTreeMap<Vec<u8>, Vec<&KeptEntry>> = BTreeMap::new();
        for entry in entries {
            groups
                .entry(parent_of(&entry.rel).to_vec())
                .or_default()
                .push(entry);
        }
        let mut ordered: Vec<Vec<u8>> = groups.keys().cloned().collect();
        ordered.sort_by_key(|path| std::cmp::Reverse(path_depth(path)));
        let mut tree_ids: BTreeMap<Vec<u8>, String> = BTreeMap::new();
        for dir in ordered {
            let mut children = groups.remove(&dir).unwrap_or_default();
            children.sort_by(|left, right| file_name(&left.rel).cmp(file_name(&right.rel)));
            let mut payload = Vec::new();
            for entry in children {
                append_tree_row(&mut payload, entry, &tree_ids)?;
            }
            let id = self.mktree(&payload)?;
            tree_ids.insert(dir, id);
        }
        tree_ids
            .get(&Vec::<u8>::new())
            .cloned()
            .ok_or(ScanFault::Failed)
    }

    fn credential_union(
        &mut self,
        first: &Scan,
        second: &Scan,
        command: &CollectCommand,
    ) -> Result<Option<CredentialHit>, ScanFault> {
        let mut ids = BTreeSet::new();
        ids.extend(changed_blob_ids(
            &self.ls_tree(&first.pair.tree)?,
            &self.cursor_tree,
        ));
        ids.extend(changed_blob_ids(
            &self.ls_tree(&second.pair.tree)?,
            &self.cursor_tree,
        ));
        ids.extend(manifest_ids(first, second, command));
        ids.extend(self.cumulative_blob_ids(&command.accepted_base.tree, &second.pair.tree)?);
        if ids.is_empty() {
            return Ok(None);
        }
        let mut checker = SecretChecker::for_command(command);
        for oid in ids {
            if self.blob_hits(&oid, &mut checker)? {
                let file = named_file(&oid, first, second, command);
                return Ok(Some(CredentialHit { file }));
            }
        }
        Ok(None)
    }

    fn cumulative_blob_ids(&self, base: &str, head: &str) -> Result<Vec<String>, ScanFault> {
        let base_tree = self.ls_tree(base)?;
        let head_tree = self.ls_tree(head)?;
        let mut paths = BTreeSet::new();
        paths.extend(base_tree.keys().cloned());
        paths.extend(head_tree.keys().cloned());
        let mut ids = Vec::new();
        for path in paths {
            let left = base_tree.get(&path);
            let right = head_tree.get(&path);
            if !snapshot_differs(left, right) {
                continue;
            }
            for side in [left, right].into_iter().flatten() {
                if side.kind == "blob" {
                    ids.push(side.oid.clone());
                }
            }
        }
        Ok(ids)
    }

    fn blob_hits(&self, oid: &str, checker: &mut SecretChecker) -> Result<bool, ScanFault> {
        checker.begin_blob();
        let mut command = self.git.command(self.attempt);
        command.args(["cat-file", "blob", oid]);
        let cap = usize::try_from(self.limits.store_bytes).unwrap_or(usize::MAX);
        capture_with_ctx(
            &mut command,
            StdinSource::None,
            false,
            cap.saturating_add(1),
            u64::MAX,
            self.deadline_at(),
            self.git.ctx.as_ref(),
            Some(&mut |chunk| {
                checker.push(chunk);
                if checker.hit { Ok(false) } else { Ok(true) }
            }),
        )?;
        Ok(checker.finish())
    }

    fn candidate_body(
        &self,
        base: &SnapshotPair,
        head: &SnapshotPair,
    ) -> Result<(File, PathBuf, u64, String), ScanFault> {
        let candidate_limit = self.limits.candidate_bytes;
        self.check_capacity(candidate_limit, 1)?;
        static NEXT_CANDIDATE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let path = self.store.join(format!(
            "candidate-{}-{}",
            std::process::id(),
            NEXT_CANDIDATE.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let mut staged_file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)?;
        let file = &mut staged_file;
        let mut digest = Sha256::new();
        let mut length = 0u64;
        let mut exceeded = false;
        let mut command = self.git.command(self.attempt);
        command.args([
            "diff",
            "--binary",
            "--full-index",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            &base.tree,
            &head.tree,
        ]);
        let outcome = capture_with_ctx(
            &mut command,
            StdinSource::None,
            true,
            usize::try_from(candidate_limit)
                .unwrap_or(usize::MAX)
                .saturating_add(65_536),
            0,
            self.deadline_at(),
            self.git.ctx.as_ref(),
            Some(&mut |chunk| {
                let next = length.saturating_add(chunk.len() as u64);
                if next > candidate_limit {
                    exceeded = true;
                    return Ok(false);
                }
                file.write_all(chunk)?;
                digest.update(chunk);
                length = next;
                Ok(true)
            }),
        );
        if exceeded {
            let _ = fs::remove_file(&path);
            return Err(ScanFault::CandidateTooLarge);
        }
        if let Err(fault) = outcome {
            let _ = fs::remove_file(&path);
            return Err(fault);
        }
        if !matches!(outcome?.code, 0 | 1) {
            let _ = fs::remove_file(&path);
            return Err(ScanFault::Failed);
        }
        let mut modes = Vec::new();
        append_mode_records(
            &mut modes,
            &decode_manifest(&self.read_blob(&base.manifest)?)?,
            &decode_manifest(&self.read_blob(&head.manifest)?)?,
        )?;
        if length.saturating_add(modes.len() as u64) > candidate_limit {
            let _ = fs::remove_file(&path);
            return Err(ScanFault::CandidateTooLarge);
        }
        for chunk in modes.chunks(65536) {
            file.write_all(chunk)?;
            digest.update(chunk);
        }
        length += modes.len() as u64;
        file.sync_all()?;
        if self.expired() {
            let _ = fs::remove_file(&path);
            return Err(ScanFault::Failed);
        }
        let digest = format!("sha256:{:x}", digest.finalize());
        Ok((staged_file, path, length, digest))
    }

    fn verify_named(&self, pair: &SnapshotPair, accepted: bool) -> Result<(), ScanFault> {
        match self.verify_pair(pair) {
            Ok(()) => Ok(()),
            Err(ScanFault::Missing) if accepted => Err(ScanFault::AcceptedBaseUnknown),
            Err(ScanFault::Missing) => Err(ScanFault::SnapshotUnavailable),
            Err(fault) => Err(fault),
        }
    }

    fn verify_scanned(&self, pair: &SnapshotPair) -> Result<(), ScanFault> {
        match self.verify_pair(pair) {
            Err(ScanFault::Missing) => Err(ScanFault::Failed),
            other => other,
        }
    }

    fn verify_pair(&self, pair: &SnapshotPair) -> Result<(), ScanFault> {
        if !CollectCommand::is_lowercase_hex(&pair.tree, OBJECT_ID_LEN)
            || !CollectCommand::is_lowercase_hex(&pair.manifest, OBJECT_ID_LEN)
        {
            return Err(ScanFault::Malformed);
        }
        if self.object_type(&pair.tree)? != "tree" || self.object_type(&pair.manifest)? != "blob" {
            return Err(ScanFault::Disagreement);
        }
        let manifest = decode_manifest(&self.read_blob(&pair.manifest)?)?;
        let listed = self.ls_tree(&pair.tree)?;
        if manifest.len() != listed.len() {
            return Err(ScanFault::Disagreement);
        }
        for (path, object) in &listed {
            if object.kind == "tree" && !has_child(path, &listed) {
                return Err(ScanFault::Disagreement);
            }
        }
        for (path, mode) in &manifest {
            let Some(object) = listed.get(path) else {
                return Err(ScanFault::Disagreement);
            };
            if !mode_agrees(object, *mode) {
                return Err(ScanFault::Disagreement);
            }
        }
        Ok(())
    }

    fn ensure_layout(&mut self) -> Result<(), ScanFault> {
        create_private_dir(&self.store)?;
        for entry in fs::read_dir(&self.store)? {
            let entry = entry?;
            if entry.file_name().as_bytes().starts_with(b"candidate-") {
                fs::remove_file(entry.path())?;
            }
        }
        self.check_capacity(1024 * 1024, 16)?;
        create_private_dir(&self.git.home)?;
        create_private_dir(&self.git.template)?;
        if !self.git.config.exists() {
            atomic_write(&self.git.config, b"", 0o600)?;
        }
        if !self.git.dir.join("HEAD").is_file() {
            git_bare_init(&self.git, self.deadline_at())?;
        }
        let format = self.git.run(
            &["rev-parse", "--show-object-format"],
            StdinSource::None,
            false,
            64,
            false,
            self.deadline_at(),
        )?;
        if std::str::from_utf8(&format)
            .map_err(|_| ScanFault::Failed)?
            .trim()
            != "sha1"
        {
            return Err(ScanFault::Failed);
        }
        self.git.run(
            &["read-tree", "--empty"],
            StdinSource::None,
            false,
            1024,
            false,
            self.deadline_at(),
        )?;
        Ok(())
    }

    fn protection_pairs(&self) -> Result<BTreeMap<String, SnapshotPair>, ScanFault> {
        let Some(root) = self.read_ref(REF_PROTECTION)? else {
            return Ok(BTreeMap::new());
        };
        let listing = self.git.run(
            &["ls-tree", "-z", &root],
            StdinSource::None,
            false,
            MAX_METADATA_BYTES,
            false,
            self.deadline_at(),
        )?;
        let listed = index_listing(&listing)?;
        let mut pairs = BTreeMap::new();
        for role in ["accepted", "head", "pending", "baseline"] {
            match (
                listed.get(format!("{role}-tree").as_bytes()),
                listed.get(format!("{role}-manifest").as_bytes()),
            ) {
                (None, None) => {}
                (Some(tree), Some(manifest)) if tree.kind == "tree" && manifest.kind == "blob" => {
                    pairs.insert(
                        role.to_string(),
                        SnapshotPair {
                            tree: tree.oid.clone(),
                            manifest: manifest.oid.clone(),
                        },
                    );
                }
                _ => return Err(ScanFault::Failed),
            }
        }
        Ok(pairs)
    }

    fn load_state(&self) -> Result<Option<ChainState>, ScanFault> {
        let pairs = self.protection_pairs()?;
        if pairs.is_empty() || (pairs.len() == 1 && pairs.contains_key("baseline")) {
            return Ok(None);
        }
        let accepted = pairs.get("accepted").ok_or(ScanFault::Failed)?.clone();
        let head = pairs.get("head").ok_or(ScanFault::Failed)?.clone();
        Ok(Some(ChainState {
            accepted,
            head,
            unacknowledged: pairs.get("pending").cloned(),
        }))
    }

    /// One ref atomically selects a complete tree whose children protect all pair objects.
    fn publish_selection(&mut self, pairs: &[(&str, &SnapshotPair)]) -> Result<(), ScanFault> {
        let mut payload = Vec::new();
        for (role, pair) in pairs {
            push_mktree(
                &mut payload,
                "040000",
                "tree",
                &pair.tree,
                format!("{role}-tree").as_bytes(),
            );
            push_mktree(
                &mut payload,
                "100644",
                "blob",
                &pair.manifest,
                format!("{role}-manifest").as_bytes(),
            );
        }
        self.check_capacity(payload.len() as u64 + 65536, 5)?;
        let root = self.git.run(
            &["mktree", "-z"],
            StdinSource::Bytes(payload),
            false,
            128,
            false,
            self.deadline_at(),
        )?;
        let root = parse_oid(&root)?;
        let object_dir = self.git.dir.join("objects").join(&root[..2]);
        sync_publication_file(
            &File::open(object_dir.join(&root[2..]))?,
            "protection-object",
        )?;
        sync_publication_dir(&object_dir, "protection-fanout")?;
        sync_publication_dir(&self.git.dir.join("objects"), "protection-objects")?;
        #[cfg(test)]
        test_boundary("before-ref")?;
        self.git.run(
            &["update-ref", REF_PROTECTION, &root],
            StdinSource::None,
            false,
            4096,
            false,
            self.deadline_at(),
        )?;
        sync_publication_file(&File::open(self.git.dir.join(REF_PROTECTION))?, "ref-file")?;
        sync_publication_dir(&self.git.dir.join("refs/openkit"), "ref-directory")?;
        sync_publication_dir(&self.git.dir.join("refs"), "refs-directory")?;
        sync_publication_dir(&self.git.dir, "git-directory")?;
        Ok(())
    }

    fn publish(
        &mut self,
        accepted: SnapshotPair,
        head: SnapshotPair,
        unacknowledged: Option<SnapshotPair>,
    ) -> Result<(), ScanFault> {
        if self.publish_blocked() {
            return Err(ScanFault::Failed);
        }
        let pending = unacknowledged.filter(|pair| pair != &head);
        if self.selection_current(&accepted, &head, &pending) {
            return Ok(());
        }
        let mut pairs = vec![("accepted", &accepted), ("head", &head)];
        if let Some(pair) = &pending {
            pairs.push(("pending", pair));
        }
        self.publish_selection(&pairs)?;
        self.state = Some(ChainState {
            accepted,
            head,
            unacknowledged: pending,
        });
        Ok(())
    }

    fn begin_attempt(&mut self) -> Result<(), ScanFault> {
        if self.git.attempt.exists() {
            fs::remove_dir_all(&self.git.attempt)?;
        }
        self.check_capacity(16384, 3)?;
        create_private_dir(&self.git.attempt.join("objects"))?;
        self.attempt = true;
        self.attempt_bytes = 0;
        self.changed_files.clear();
        self.clear_attempt_notes();
        Ok(())
    }

    fn promote_loose(&mut self) -> Result<(), ScanFault> {
        let objects = self.git.attempt.join("objects");
        if objects.exists() {
            let (bytes, inodes) = self.physical_usage(&objects)?;
            self.check_capacity(bytes.saturating_add(65536), inodes.saturating_add(2))?;
            copy_loose_objects(
                &objects,
                &self.git.dir.join("objects"),
                self.limits.store_bytes,
            )?;
        }
        Ok(())
    }

    fn remove_attempt(&mut self) -> Result<(), ScanFault> {
        self.before_cleanup();
        let removed = fs::remove_dir_all(&self.git.attempt);
        self.attempt = false;
        match removed {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(_) => Err(ScanFault::CleanupFailed),
        }
    }

    fn prune(&mut self) -> Result<(), ScanFault> {
        if self.prune_blocked() {
            return Err(ScanFault::Failed);
        }
        #[cfg(test)]
        test_boundary("before-prune")?;
        let saved = self.attempt;
        self.attempt = false;
        let result = self.git.run(
            &["prune", "--expire=now"],
            StdinSource::None,
            false,
            1024,
            false,
            self.deadline_at(),
        );
        self.attempt = saved;
        result?;
        #[cfg(test)]
        test_boundary("after-prune")?;
        Ok(())
    }

    fn record_context(&self) -> Result<(), ScanFault> {
        let path = self.store.join("head-context");
        match self.head_commit()? {
            Some(commit) => atomic_write(&path, commit.as_bytes(), 0o600),
            None => {
                if path.exists() {
                    fs::remove_file(path)?;
                }
                Ok(())
            }
        }
    }

    fn head_commit(&self) -> Result<Option<String>, ScanFault> {
        let git_fd = match openat_dir(&self.worktree_fd, ".git") {
            Ok(fd) => fd,
            Err(_) => return Ok(None),
        };
        let Ok(bytes) = read_regular_at(&git_fd, "HEAD", MAX_HEAD_BYTES) else {
            return Ok(None);
        };
        let Some(bytes) = bytes else {
            return Ok(None);
        };
        let Ok(text) = std::str::from_utf8(&bytes) else {
            return Ok(None);
        };
        let text = text.trim();
        if CollectCommand::is_lowercase_hex(text, OBJECT_ID_LEN) {
            return Ok(Some(text.to_string()));
        }
        let Some(name) = text.strip_prefix("ref: ") else {
            return Ok(None);
        };
        resolve_git_ref(&git_fd, name, 0)
    }

    fn write_blob(&mut self, bytes: &[u8]) -> Result<String, ScanFault> {
        let oid = self.hash_bytes(bytes)?;
        self.note_object(&oid, "blob");
        Ok(oid)
    }

    fn write_manifest(&mut self, bytes: &[u8]) -> Result<String, ScanFault> {
        if bytes.len() > MAX_METADATA_BYTES {
            return Err(ScanFault::Failed);
        }
        let oid = self.hash_bytes(bytes)?;
        self.note_object(&oid, "manifest");
        Ok(oid)
    }

    fn hash_bytes(&self, bytes: &[u8]) -> Result<String, ScanFault> {
        self.check_capacity(bytes.len() as u64 + 65536, 2)?;
        let stdout = self.git.run(
            &["hash-object", "-w", "--no-filters", "--stdin"],
            StdinSource::Bytes(bytes.to_vec()),
            false,
            128,
            self.attempt,
            self.deadline_at(),
        )?;
        parse_oid(&stdout)
    }

    fn hash_or_reuse_fd(
        &mut self,
        rel: &[u8],
        fd: OwnedFd,
        opened_stat: &libc::stat,
        size: u64,
    ) -> Result<String, ScanFault> {
        let candidate_oid = self.cursor_tree.get(rel).and_then(|entry| {
            (entry.kind == "blob" && entry.size == Some(size)).then(|| entry.oid.clone())
        });
        // Validation can reuse a change already charged in this collection, not a second allowance.
        let staged = self
            .changed_files
            .get(rel)
            .and_then(|(len, oid)| (*len == size).then(|| oid.clone()));
        if candidate_oid.is_some() || staged.is_some() {
            self.charge_scan(size)?;
            let read_fd = fd.try_clone().map_err(|_| ScanFault::Failed)?;
            let mut command = self.git.command(self.attempt);
            command.args(["hash-object", "--no-filters", "--stdin"]);
            let outcome = capture_with_ctx(
                &mut command,
                StdinSource::File(read_fd),
                false,
                128,
                size,
                self.deadline_at(),
                self.git.ctx.as_ref(),
                None,
            )?;
            let after_stat = fstat(&fd).map_err(|_| ScanFault::MetadataUnavailable)?;
            if !same_file(opened_stat, &after_stat) || after_stat.st_size != opened_stat.st_size {
                return Err(ScanFault::Failed);
            }
            let observed_oid = parse_oid(&outcome.stdout)?;
            if candidate_oid.as_ref() == Some(&observed_oid)
                || staged.as_ref() == Some(&observed_oid)
            {
                self.note_scanned_blob(&observed_oid);
                return Ok(observed_oid);
            }
            // Same-size modification: rewind the same opened descriptor and charge against source_bytes.
            if unsafe { libc::lseek(fd.as_raw_fd(), 0, libc::SEEK_SET) } != 0 {
                return Err(ScanFault::Failed);
            }
        }
        self.charge(size)?;
        self.charge_scan(size)?;
        let oid = self.hash_fd_sized(fd, size)?;
        self.changed_files.insert(rel.to_vec(), (size, oid.clone()));
        Ok(oid)
    }

    fn hash_fd_sized(&mut self, fd: OwnedFd, size: u64) -> Result<String, ScanFault> {
        self.check_capacity(size.saturating_add(65536), 2)?;
        let mut command = self.git.command(self.attempt);
        command.args(["hash-object", "-w", "--no-filters", "--stdin"]);
        let outcome = capture_with_ctx(
            &mut command,
            StdinSource::File(fd),
            false,
            128,
            size,
            self.deadline_at(),
            self.git.ctx.as_ref(),
            None,
        )?;
        let oid = parse_oid(&outcome.stdout)?;
        self.note_scanned_blob(&oid);
        self.note_object(&oid, "blob");
        Ok(oid)
    }

    fn mktree(&mut self, payload: &[u8]) -> Result<String, ScanFault> {
        if payload.len() > MAX_METADATA_BYTES {
            return Err(ScanFault::Failed);
        }
        self.check_capacity(payload.len() as u64 + 65536, 2)?;
        let stdout = self.git.run(
            &["mktree", "-z"],
            StdinSource::Bytes(payload.to_vec()),
            false,
            128,
            self.attempt,
            self.deadline_at(),
        )?;
        let oid = parse_oid(&stdout)?;
        self.note_object(&oid, "tree");
        Ok(oid)
    }

    fn read_blob(&self, oid: &str) -> Result<Vec<u8>, ScanFault> {
        self.git.run(
            &["cat-file", "blob", oid],
            StdinSource::None,
            false,
            MAX_METADATA_BYTES,
            self.attempt,
            self.deadline_at(),
        )
    }

    fn object_type(&self, oid: &str) -> Result<String, ScanFault> {
        let (code, stdout) = self.git.run_code(
            &["cat-file", "-t", oid],
            StdinSource::None,
            64,
            self.attempt,
            self.deadline_at(),
        )?;
        if code != 0 {
            return Err(ScanFault::Missing);
        }
        let text = String::from_utf8(stdout).map_err(|_| ScanFault::Failed)?;
        Ok(text.trim().to_string())
    }

    fn ls_tree(&self, tree: &str) -> Result<BTreeMap<Vec<u8>, TreeObject>, ScanFault> {
        let (code, stdout) = self.git.run_code(
            &["ls-tree", "-r", "-t", "-z", tree],
            StdinSource::None,
            MAX_METADATA_BYTES,
            self.attempt,
            self.deadline_at(),
        )?;
        if code != 0 {
            return Err(ScanFault::Missing);
        }
        index_listing(&stdout)
    }

    fn ls_tree_with_sizes(&self, tree: &str) -> Result<BTreeMap<Vec<u8>, TreeObject>, ScanFault> {
        let (code, stdout) = self.git.run_code(
            &["ls-tree", "-r", "-t", "-l", "-z", tree],
            StdinSource::None,
            MAX_METADATA_BYTES,
            self.attempt,
            self.deadline_at(),
        )?;
        if code != 0 {
            return Err(ScanFault::Missing);
        }
        index_listing_with_sizes(&stdout)
    }

    fn read_ref(&self, name: &str) -> Result<Option<String>, ScanFault> {
        let (code, stdout) = self.git.run_code(
            &["rev-parse", "--verify", "--quiet", name],
            StdinSource::None,
            128,
            false,
            self.deadline_at(),
        )?;
        if code == 1 && stdout.is_empty() {
            return Ok(None);
        }
        if code != 0 {
            return Err(ScanFault::Failed);
        }
        Ok(Some(parse_oid(&stdout)?))
    }

    fn selection_current(
        &self,
        accepted: &SnapshotPair,
        head: &SnapshotPair,
        pending: &Option<SnapshotPair>,
    ) -> bool {
        self.state.as_ref().is_some_and(|state| {
            state.accepted == *accepted && state.head == *head && state.unacknowledged == *pending
        })
    }

    /// Measures retained and temporary physical usage; restart cannot reset this bound.
    /// Counts allocated blocks and all directory entries, including restart residue, before growth.
    fn physical_usage(&self, path: &Path) -> Result<(u64, u64), ScanFault> {
        if self.expired() {
            return Err(ScanFault::Failed);
        }
        let metadata = fs::symlink_metadata(path)?;
        if metadata.file_type().is_symlink() {
            return Err(ScanFault::Failed);
        }
        let mut bytes = metadata.blocks().saturating_mul(512);
        let mut inodes = 1u64;
        if metadata.is_dir() {
            for entry in fs::read_dir(path)? {
                let (child_bytes, child_inodes) = self.physical_usage(&entry?.path())?;
                bytes = bytes.checked_add(child_bytes).ok_or(ScanFault::Failed)?;
                inodes = inodes.checked_add(child_inodes).ok_or(ScanFault::Failed)?;
                if bytes > MAX_STORE_BYTES {
                    return Err(ScanFault::Failed);
                }
            }
        }
        Ok((bytes, inodes))
    }

    fn check_capacity(&self, growth: u64, inodes: u64) -> Result<(), ScanFault> {
        let (used, _) = self.physical_usage(&self.store)?;
        let path =
            CString::new(self.store.as_os_str().as_bytes()).map_err(|_| ScanFault::Failed)?;
        let mut facts = unsafe { std::mem::zeroed::<libc::statvfs>() };
        if unsafe { libc::statvfs(path.as_ptr(), &mut facts) } != 0 {
            return Err(ScanFault::Failed);
        }
        let free = facts.f_bavail.saturating_mul(facts.f_frsize);
        if used.saturating_add(growth) > self.limits.store_bytes
            || free.saturating_sub(growth) < 64 * 1024 * 1024
            || !crate::contract::Contract::inode_reserve_available(&facts, inodes, 1024)
        {
            return Err(ScanFault::Failed);
        }
        Ok(())
    }

    fn charge(&mut self, bytes: u64) -> Result<(), ScanFault> {
        let next = self.attempt_bytes.saturating_add(bytes);
        if next > self.limits.source_bytes {
            return Err(ScanFault::CandidateTooLarge);
        }
        self.attempt_bytes = next;
        Ok(())
    }

    fn charge_scan(&mut self, bytes: u64) -> Result<(), ScanFault> {
        let next = self.scanned_bytes.saturating_add(bytes);
        if next > self.limits.scan_bytes {
            return Err(ScanFault::Failed);
        }
        self.scanned_bytes = next;
        Ok(())
    }

    fn expired(&self) -> bool {
        if let Some(ctx) = self.git.ctx.as_ref() {
            return ctx.check().is_err();
        }
        std::time::Instant::now() >= self.deadline_at()
    }

    fn deadline_at(&self) -> Instant {
        self.git
            .ctx
            .as_ref()
            .map(CollectCancelCtx::deadline_at)
            .unwrap_or_else(|| {
                self.started
                    .checked_add(self.limits.deadline)
                    .unwrap_or(self.started)
            })
    }

    fn before_file(&mut self) {
        #[cfg(test)]
        if let Some(hook) = self.hooks.before_file_read.as_mut() {
            hook();
        }
    }

    fn before_dir(&mut self) {
        #[cfg(test)]
        if let Some(hook) = self.hooks.before_dir_read.as_mut() {
            hook();
        }
    }

    fn before_cleanup(&mut self) {
        #[cfg(test)]
        if let Some(hook) = self.hooks.before_cleanup.as_mut() {
            hook();
        }
    }

    fn publish_blocked(&mut self) -> bool {
        #[cfg(test)]
        {
            self.hooks.publish_count = self.hooks.publish_count.saturating_add(1);
            if self.hooks.fail_publish_at == Some(self.hooks.publish_count) {
                return true;
            }
        }
        false
    }

    fn prune_blocked(&self) -> bool {
        #[cfg(test)]
        {
            self.hooks.fail_prune
        }
        #[cfg(not(test))]
        {
            false
        }
    }

    fn note_object(&mut self, oid: &str, kind: &'static str) {
        #[cfg(test)]
        if self.attempt {
            self.hooks.attempt_objects.push((oid.to_string(), kind));
        }
        #[cfg(not(test))]
        {
            let _ = (oid, kind);
        }
    }

    fn note_scanned_blob(&mut self, oid: &str) {
        #[cfg(test)]
        if self.attempt {
            self.hooks.scanned_blobs.push(oid.to_string());
        }
        #[cfg(not(test))]
        {
            let _ = oid;
        }
    }

    fn clear_attempt_notes(&mut self) {
        #[cfg(test)]
        {
            self.hooks.attempt_objects.clear();
            self.hooks.scanned_blobs.clear();
        }
    }

    #[cfg(test)]
    fn retain_worktree_as_base(&mut self) -> SnapshotPair {
        // Test-only seeder. Production does not adopt the worktree as an accepted base.
        self.begin_attempt().expect("seed attempt");
        let scan = self.scan().expect("seed scan");
        self.promote_loose().expect("seed promote");
        self.publish(scan.pair.clone(), scan.pair.clone(), None)
            .expect("seed publish");
        self.remove_attempt().expect("seed cleanup");
        self.prune().expect("seed prune");
        scan.pair
    }

    #[cfg(test)]
    fn install_unverified(&mut self, tree: &str, manifest: &[u8]) -> SnapshotPair {
        self.attempt = false;
        let manifest = self.write_blob(manifest).expect("manifest blob");
        let pair = SnapshotPair {
            tree: tree.to_string(),
            manifest,
        };
        self.publish(pair.clone(), pair.clone(), None)
            .expect("install refs");
        pair
    }

    #[cfg(test)]
    fn object_id(&self, bytes: &[u8]) -> String {
        let stdout = self
            .git
            .run(
                &["hash-object", "--no-filters", "--stdin"],
                StdinSource::Bytes(bytes.to_vec()),
                false,
                128,
                false,
                self.deadline_at(),
            )
            .expect("object id");
        parse_oid(&stdout).expect("object id text")
    }

    #[cfg(test)]
    fn object_exists(&self, oid: &str) -> bool {
        self.git
            .run(
                &["cat-file", "-e", oid],
                StdinSource::None,
                false,
                64,
                false,
                std::time::Instant::now() + Duration::from_secs(30),
            )
            .is_ok()
    }
}

impl GitStore {
    fn command(&self, attempt: bool) -> Command {
        let mut command = scrubbed_git(&self.bin, &self.home, &self.config);
        command.env("GIT_DIR", &self.dir);
        command.env("GIT_INDEX_FILE", &self.index);
        command.env("GIT_ATTR_NOSYSTEM", "1");
        if attempt {
            command.env("GIT_OBJECT_DIRECTORY", self.attempt.join("objects"));
            command.env("GIT_ALTERNATE_OBJECT_DIRECTORIES", self.dir.join("objects"));
        }
        apply_config_flags(&mut command, &self.dir);
        command
    }

    fn run(
        &self,
        args: &[&str],
        stdin: StdinSource,
        allow_exit_one: bool,
        max: usize,
        attempt: bool,
        deadline: Instant,
    ) -> Result<Vec<u8>, ScanFault> {
        let (code, stdout) = self.run_code(args, stdin, max, attempt, deadline)?;
        if code == 0 || (allow_exit_one && code == 1) {
            Ok(stdout)
        } else {
            Err(ScanFault::Failed)
        }
    }

    fn run_code(
        &self,
        args: &[&str],
        stdin: StdinSource,
        max: usize,
        attempt: bool,
        deadline: Instant,
    ) -> Result<(i32, Vec<u8>), ScanFault> {
        if check_capture_live(deadline, self.ctx.as_ref()).is_err() {
            return Err(ScanFault::Failed);
        }
        let mut command = self.command(attempt);
        command.args(args);
        let outcome = capture_with_ctx(
            &mut command,
            stdin,
            true,
            max,
            u64::MAX,
            deadline,
            self.ctx.as_ref(),
            None,
        )?;
        Ok((outcome.code, outcome.stdout))
    }
}

fn git_bare_init(git: &GitStore, deadline: Instant) -> Result<(), ScanFault> {
    let mut command = scrubbed_git(&git.bin, &git.home, &git.config);
    command
        .arg("init")
        .arg("--bare")
        .arg("--quiet")
        .arg("--object-format=sha1")
        .arg("--template")
        .arg(&git.template)
        .arg(&git.dir);
    let outcome = capture_with_ctx(
        &mut command,
        StdinSource::None,
        false,
        1024,
        u64::MAX,
        deadline,
        git.ctx.as_ref(),
        None,
    )?;
    if outcome.code == 0 {
        Ok(())
    } else {
        Err(ScanFault::Failed)
    }
}

fn scrubbed_git(bin: &Path, home: &Path, config: &Path) -> Command {
    let mut command = crate::exec_core::ExecCtx::command_pgid(bin);
    command.env_clear();
    command.env("HOME", home);
    command.env("GIT_CONFIG_GLOBAL", config);
    command.env("GIT_CONFIG_NOSYSTEM", "1");
    command.env("GIT_CONFIG_COUNT", "0");
    command.env("GIT_OPTIONAL_LOCKS", "0");
    command.env("GIT_PAGER", "");
    command.env("LC_ALL", "C");
    command.process_group(0);
    command
}

fn apply_config_flags(command: &mut Command, git_dir: &Path) {
    let directory = git_dir.display().to_string();
    for (key, value) in [
        ("core.hooksPath", "/dev/null".to_string()),
        ("core.attributesFile", "/dev/null".to_string()),
        ("core.excludesFile", "/dev/null".to_string()),
        ("core.autocrlf", "false".to_string()),
        ("core.safecrlf", "false".to_string()),
        ("core.symlinks", "true".to_string()),
        ("core.ignorecase", "false".to_string()),
        ("core.precomposeunicode", "false".to_string()),
        ("core.quotePath", "false".to_string()),
        ("core.bare", "false".to_string()),
        ("safe.directory", directory),
    ] {
        command.arg("-c").arg(format!("{key}={value}"));
    }
    command.arg("--no-pager");
}

enum StdinSource {
    None,
    Bytes(Vec<u8>),
    File(OwnedFd),
}

struct CaptureOutcome {
    code: i32,
    stdout: Vec<u8>,
}

type ChunkObserver<'a> = dyn FnMut(&[u8]) -> Result<bool, ScanFault> + 'a;

#[cfg(test)]
fn capture(
    command: &mut Command,
    stdin: StdinSource,
    allow_nonzero: bool,
    max_stdout: usize,
    max_stdin: u64,
    deadline: Instant,
    on_chunk: Option<&mut ChunkObserver<'_>>,
) -> Result<CaptureOutcome, ScanFault> {
    capture_with_ctx(
        command,
        stdin,
        allow_nonzero,
        max_stdout,
        max_stdin,
        deadline,
        None,
        on_chunk,
    )
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn capture_with_exec_ctx(
    command: &mut Command,
    stdin: StdinSource,
    allow_nonzero: bool,
    max_stdout: usize,
    max_stdin: u64,
    ctx: &ExecCtx,
    on_chunk: Option<&mut ChunkObserver<'_>>,
) -> Result<CaptureOutcome, ScanFault> {
    let cancel_ctx = CollectCancelCtx::Exec(ctx.as_deadline().clone());
    capture_with_ctx(
        command,
        stdin,
        allow_nonzero,
        max_stdout,
        max_stdin,
        ctx.deadline_at(),
        Some(&cancel_ctx),
        on_chunk,
    )
}

fn check_capture_live(deadline: Instant, ctx: Option<&CollectCancelCtx>) -> Result<(), ScanFault> {
    if let Some(ctx) = ctx {
        ctx.check().map_err(|()| ScanFault::Failed)
    } else if std::time::Instant::now() >= deadline {
        Err(ScanFault::Failed)
    } else {
        Ok(())
    }
}

enum ManagedChild {
    Registered(RegisteredChild),
}

impl ManagedChild {
    fn kill_and_reap(&mut self) -> Option<ExitStatus> {
        match self {
            Self::Registered(registered) => registered.kill_and_reap(),
        }
    }

    fn wait_until_exit(
        self,
        _deadline: Instant,
        _ctx: Option<&CollectCancelCtx>,
    ) -> Result<ExitStatus, ScanFault> {
        match self {
            Self::Registered(registered) => {
                registered.wait_blocking().map_err(|_| ScanFault::Failed)
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn capture_with_ctx(
    command: &mut Command,
    stdin: StdinSource,
    allow_nonzero: bool,
    max_stdout: usize,
    max_stdin: u64,
    deadline: Instant,
    ctx: Option<&CollectCancelCtx>,
    mut on_chunk: Option<&mut ChunkObserver<'_>>,
) -> Result<CaptureOutcome, ScanFault> {
    check_capture_live(deadline, ctx)?;
    let has_stdin = !matches!(stdin, StdinSource::None);
    command.process_group(0);
    command.stdin(if has_stdin {
        Stdio::piped()
    } else {
        Stdio::null()
    });
    command.stdout(Stdio::piped());
    command.stderr(Stdio::null());
    let mut registered = match ctx {
        Some(CollectCancelCtx::Exec(exec_deadline)) => exec_deadline
            .spawn_pgid(command)
            .map_err(|_| ScanFault::Failed)?
            .map_err(|_| ScanFault::Failed)?,
        None => {
            let exec_deadline = ExecDeadline::from_std_deadline(deadline);
            exec_deadline
                .spawn_pgid(command)
                .map_err(|_| ScanFault::Failed)?
                .map_err(|_| ScanFault::Failed)?
        }
    };
    let child_stdin = if has_stdin {
        Some(registered.take_stdin().ok_or_else(|| {
            let _ = registered.kill_and_reap();
            ScanFault::Failed
        })?)
    } else {
        None
    };
    let child_stdout = registered.take_stdout().ok_or_else(|| {
        let _ = registered.kill_and_reap();
        ScanFault::Failed
    })?;
    let mut managed = ManagedChild::Registered(registered);

    let io_result = pump_child_io(
        child_stdin,
        stdin,
        max_stdin,
        child_stdout,
        max_stdout,
        deadline,
        ctx,
        &mut on_chunk,
    );
    match io_result {
        Err(fault) => {
            let _ = managed.kill_and_reap();
            Err(fault)
        }
        Ok(outcome) if outcome.halted => {
            let status = managed.kill_and_reap();
            Ok(CaptureOutcome {
                code: status.and_then(|s| s.code()).unwrap_or(0),
                stdout: outcome.stdout,
            })
        }
        Ok(outcome) => {
            let status = managed.wait_until_exit(deadline, ctx)?;
            if !outcome.stdin_ok {
                return Err(ScanFault::Failed);
            }
            let code = status.code().ok_or(ScanFault::Failed)?;
            if code == 0 || allow_nonzero {
                Ok(CaptureOutcome {
                    code,
                    stdout: outcome.stdout,
                })
            } else {
                Err(ScanFault::Failed)
            }
        }
    }
}

struct StdinFeeder {
    pipe: ChildStdin,
    source: StdinFeederSource,
    buf: Vec<u8>,
    offset: usize,
    written: u64,
    limit: u64,
}

enum StdinFeederSource {
    Bytes,
    File(File),
}

impl StdinFeeder {
    fn new(pipe: ChildStdin, source: StdinSource, limit: u64) -> Result<Option<Self>, ()> {
        match source {
            StdinSource::None => Ok(None),
            StdinSource::Bytes(bytes) => {
                if bytes.len() as u64 > limit {
                    return Err(());
                }
                if bytes.is_empty() {
                    return Ok(None);
                }
                set_nonblocking(pipe.as_raw_fd()).map_err(|_| ())?;
                Ok(Some(Self {
                    pipe,
                    source: StdinFeederSource::Bytes,
                    buf: bytes,
                    offset: 0,
                    written: 0,
                    limit,
                }))
            }
            StdinSource::File(fd) => {
                set_nonblocking(pipe.as_raw_fd()).map_err(|_| ())?;
                Ok(Some(Self {
                    pipe,
                    source: StdinFeederSource::File(File::from(fd)),
                    buf: Vec::new(),
                    offset: 0,
                    written: 0,
                    limit,
                }))
            }
        }
    }

    fn as_raw_fd(&self) -> i32 {
        self.pipe.as_raw_fd()
    }

    /// Writes as much buffered data as possible without blocking.
    /// Returns `Ok(true)` when finished (caller should drop the feeder to send EOF),
    /// `Ok(false)` when more bytes remain, or `Err(())` on limit overflow or write failure.
    fn step_write(&mut self) -> Result<bool, ()> {
        loop {
            if self.offset < self.buf.len() {
                match self.pipe.write(&self.buf[self.offset..]) {
                    Ok(0) => return Err(()),
                    Ok(n) => {
                        self.offset += n;
                        continue;
                    }
                    Err(err) if err.kind() == ErrorKind::WouldBlock => return Ok(false),
                    Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                    Err(_) => return Err(()),
                }
            }
            match &mut self.source {
                StdinFeederSource::Bytes => return Ok(true),
                StdinFeederSource::File(file) => {
                    // Do not read past the charged length even if the file grew after open.
                    let remaining = self.limit - self.written;
                    if remaining == 0 {
                        return match file.metadata() {
                            Ok(stat) if stat.len() == self.limit => Ok(true),
                            _ => Err(()),
                        };
                    }
                    self.buf.resize(remaining.min(65_536) as usize, 0);
                    match file.read(&mut self.buf) {
                        Ok(0) => return Err(()),
                        Ok(n) => {
                            self.buf.truncate(n);
                            self.offset = 0;
                            self.written = self.written.saturating_add(n as u64);
                        }
                        Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                        Err(_) => return Err(()),
                    }
                }
            }
        }
    }
}

struct ReadOutcome {
    stdout: Vec<u8>,
    halted: bool,
    stdin_ok: bool,
}

/// Multiplexes non-blocking stdin writes and stdout reads on the calling thread under `ExecCtx`/deadline
/// without spawning an extra writer thread (D5 / SC2).
#[allow(clippy::too_many_arguments)]
fn pump_child_io(
    child_stdin: Option<ChildStdin>,
    stdin_source: StdinSource,
    max_stdin: u64,
    mut stdout: ChildStdout,
    max_stdout: usize,
    deadline: Instant,
    ctx: Option<&CollectCancelCtx>,
    on_chunk: &mut Option<&mut ChunkObserver<'_>>,
) -> Result<ReadOutcome, ScanFault> {
    set_nonblocking(stdout.as_raw_fd()).map_err(|_| ScanFault::Failed)?;
    let mut stdin_ok = true;
    let mut feeder = match child_stdin {
        Some(pipe) => match StdinFeeder::new(pipe, stdin_source, max_stdin) {
            Ok(feeder) => feeder,
            Err(()) => {
                stdin_ok = false;
                None
            }
        },
        None => None,
    };
    let mut buf = Vec::new();
    let mut total = 0usize;
    let mut chunk = [0u8; 65_536];
    loop {
        check_capture_live(deadline, ctx)?;
        let Some(timeout) = poll_timeout_for(deadline, ctx) else {
            return Err(ScanFault::Failed);
        };
        let mut pollfds = [
            libc::pollfd {
                fd: stdout.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: feeder.as_ref().map_or(-1, StdinFeeder::as_raw_fd),
                events: libc::POLLOUT,
                revents: 0,
            },
        ];
        let nfds = if feeder.is_some() { 2 } else { 1 };
        let ready = unsafe { libc::poll(pollfds.as_mut_ptr(), nfds, timeout) };
        if ready < 0 {
            if errno_value() == libc::EINTR {
                continue;
            }
            return Err(ScanFault::Failed);
        }
        if ready == 0 {
            continue;
        }
        if nfds == 2 && pollfds[1].revents != 0 {
            if (pollfds[1].revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL)) != 0 {
                stdin_ok = false;
                feeder = None;
            } else if let Some(active) = feeder.as_mut() {
                match active.step_write() {
                    Ok(true) => {
                        feeder = None;
                    }
                    Ok(false) => {}
                    Err(()) => {
                        stdin_ok = false;
                        feeder = None;
                    }
                }
            }
        }
        if pollfds[0].revents != 0 {
            match stdout.read(&mut chunk) {
                Ok(0) => {
                    if feeder.is_some() {
                        stdin_ok = false;
                    }
                    return Ok(ReadOutcome {
                        stdout: buf,
                        halted: false,
                        stdin_ok,
                    });
                }
                Ok(read) => {
                    total = total.saturating_add(read);
                    if total > max_stdout {
                        return Err(ScanFault::Failed);
                    }
                    let bytes = &chunk[..read];
                    if let Some(callback) = on_chunk.as_mut() {
                        match callback(bytes) {
                            Ok(true) => {}
                            Ok(false) => {
                                return Ok(ReadOutcome {
                                    stdout: buf,
                                    halted: true,
                                    stdin_ok,
                                });
                            }
                            Err(fault) => {
                                return Err(fault);
                            }
                        }
                    }
                    if on_chunk.is_none() {
                        buf.extend_from_slice(bytes);
                    }
                }
                Err(error)
                    if error.kind() == ErrorKind::WouldBlock
                        || error.kind() == ErrorKind::Interrupted => {}
                Err(_) => {
                    return Err(ScanFault::Failed);
                }
            }
        }
    }
}

fn poll_timeout_for(deadline: Instant, ctx: Option<&CollectCancelCtx>) -> Option<i32> {
    if let Some(ctx) = ctx {
        if ctx.check().is_err() {
            return None;
        }
        let millis = ctx.remaining().as_millis();
        return Some(i32::try_from(millis).unwrap_or(i32::MAX).clamp(1, 25));
    }
    let now = std::time::Instant::now();
    if now >= deadline {
        return None;
    }
    let millis = deadline.saturating_duration_since(now).as_millis();
    Some(i32::try_from(millis).unwrap_or(i32::MAX).max(1))
}

fn set_nonblocking(fd: i32) -> std::io::Result<()> {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let updated = unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) };
    if updated < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

const OPEN_DIR: i32 = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
const OPEN_FILE: i32 = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK;

#[cfg(test)]
fn open_nofollow_dir(path: &Path) -> std::io::Result<OwnedFd> {
    let c_path = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| std::io::Error::from(ErrorKind::InvalidInput))?;
    let fd = unsafe { libc::open(c_path.as_ptr(), OPEN_DIR) };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

fn openat_dir(dir: &OwnedFd, name: impl AsRef<OsStr>) -> std::io::Result<OwnedFd> {
    openat_flags(dir, name.as_ref(), OPEN_DIR)
}

fn openat_file(dir: &OwnedFd, name: impl AsRef<OsStr>) -> std::io::Result<OwnedFd> {
    openat_flags(dir, name.as_ref(), OPEN_FILE)
}

fn openat_flags(dir: &OwnedFd, name: &OsStr, flags: i32) -> std::io::Result<OwnedFd> {
    let c_name =
        CString::new(name.as_bytes()).map_err(|_| std::io::Error::from(ErrorKind::InvalidInput))?;
    let fd = unsafe { libc::openat(dir.as_raw_fd(), c_name.as_ptr(), flags) };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

/// Bounds raw listing by real-entry count and each root-relative name allowance, independently of admitted metadata.
fn read_dir_names(
    dir: &OwnedFd,
    max_entries: usize,
    max_name_bytes: usize,
) -> Result<Vec<OsString>, ScanFault> {
    // A fresh open file description starts at offset zero. dup shares the offset, so a second scan would see an empty directory.
    let duplicated = openat_dir(dir, ".").map_err(|_| ScanFault::MetadataUnavailable)?;
    let raw = duplicated.into_raw_fd();
    let handle = unsafe { libc::fdopendir(raw) };
    if handle.is_null() {
        unsafe { libc::close(raw) };
        return Err(ScanFault::MetadataUnavailable);
    }
    let mut names = Vec::new();
    loop {
        clear_errno();
        let entry = unsafe { libc::readdir(handle) };
        if entry.is_null() {
            let error = errno_value();
            unsafe { libc::closedir(handle) };
            if error != 0 {
                return Err(ScanFault::MetadataUnavailable);
            }
            break;
        }
        let name = unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) };
        if name.to_bytes() == b"." || name.to_bytes() == b".." {
            continue;
        }
        if names.len() >= max_entries || name.to_bytes().len() > max_name_bytes {
            unsafe { libc::closedir(handle) };
            return Err(ScanFault::Failed);
        }
        names.push(OsString::from_vec(name.to_bytes().to_vec()));
    }
    Ok(names)
}

fn fstatat_nofollow(dir: &OwnedFd, name: &OsStr) -> std::io::Result<libc::stat> {
    let c_name =
        CString::new(name.as_bytes()).map_err(|_| std::io::Error::from(ErrorKind::InvalidInput))?;
    let mut stat = unsafe { std::mem::zeroed::<libc::stat>() };
    let result = unsafe {
        libc::fstatat(
            dir.as_raw_fd(),
            c_name.as_ptr(),
            &mut stat,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if result < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(stat)
}

fn fstat(fd: &OwnedFd) -> std::io::Result<libc::stat> {
    let mut stat = unsafe { std::mem::zeroed::<libc::stat>() };
    let result = unsafe { libc::fstat(fd.as_raw_fd(), &mut stat) };
    if result < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(stat)
}

fn read_link_at(dir: &OwnedFd, name: &OsStr) -> Result<Vec<u8>, ScanFault> {
    let c_name = CString::new(name.as_bytes()).map_err(|_| ScanFault::UnsafePath)?;
    let mut buffer = vec![0u8; MAX_PATH_BYTES + 1];
    let read = unsafe {
        libc::readlinkat(
            dir.as_raw_fd(),
            c_name.as_ptr(),
            buffer.as_mut_ptr().cast::<libc::c_char>(),
            buffer.len(),
        )
    };
    if read < 0 {
        return Err(ScanFault::MetadataUnavailable);
    }
    let read = usize::try_from(read).map_err(|_| ScanFault::Failed)?;
    if read >= buffer.len() {
        return Err(ScanFault::Failed);
    }
    buffer.truncate(read);
    Ok(buffer)
}

/// Reads one bounded regular file without following symbolic links.
fn read_regular_at(dir: &OwnedFd, name: &str, cap: usize) -> Result<Option<Vec<u8>>, ScanFault> {
    let stat = match fstatat_nofollow(dir, OsStr::new(name)) {
        Ok(stat) => stat,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(ScanFault::MetadataUnavailable),
    };
    if file_kind(stat.st_mode) != libc::S_IFREG {
        return Ok(None);
    }
    if stat.st_size < 0 || u64::try_from(stat.st_size).unwrap_or(u64::MAX) > cap as u64 {
        return Err(ScanFault::Failed);
    }
    let fd = openat_file(dir, name).map_err(|_| ScanFault::MetadataUnavailable)?;
    let opened = fstat(&fd).map_err(|_| ScanFault::MetadataUnavailable)?;
    if entry_kind(opened.st_mode) != EntryKind::File
        || !same_file(&stat, &opened)
        || stat.st_size != opened.st_size
    {
        return Err(ScanFault::Failed);
    }
    read_regular_contents(&File::from(fd), &opened).map(Some)
}

fn read_regular_contents(file: &File, opened: &libc::stat) -> Result<Vec<u8>, ScanFault> {
    // An EOF probe on a growing ignore file would spend one byte beyond the scan allowance.
    let size = opened.st_size as u64;
    let mut buf = Vec::new();
    file.take(size)
        .read_to_end(&mut buf)
        .map_err(|_| ScanFault::MetadataUnavailable)?;
    let after = file
        .metadata()
        .map_err(|_| ScanFault::MetadataUnavailable)?;
    if buf.len() as u64 != size
        || after.len() != size
        || after.mtime() != opened.st_mtime
        || after.mtime_nsec() != opened.st_mtime_nsec
        || after.ctime() != opened.st_ctime
        || after.ctime_nsec() != opened.st_ctime_nsec
    {
        return Err(ScanFault::Failed);
    }
    Ok(buf)
}

fn same_file(left: &libc::stat, right: &libc::stat) -> bool {
    left.st_dev == right.st_dev && left.st_ino == right.st_ino
}

/// Extracts the file-kind mask in the platform's native mode type.
fn file_kind(mode: libc::mode_t) -> libc::mode_t {
    mode & libc::S_IFMT
}

/// Classifies the native file-kind mask without changing its integer width.
fn entry_kind(mode: libc::mode_t) -> EntryKind {
    match file_kind(mode) {
        value if value == libc::S_IFREG => EntryKind::File,
        value if value == libc::S_IFDIR => EntryKind::Dir,
        value if value == libc::S_IFLNK => EntryKind::Symlink,
        _ => EntryKind::Other,
    }
}

/// Extracts supported permission bits into the manifest's fixed integer width.
fn perm_bits(mode: libc::mode_t) -> u32 {
    // mode_t is u16 on macOS and u32 on Linux; the return type fixes the manifest width.
    (mode & 0o7777) as _
}

#[cfg(target_os = "macos")]
fn clear_errno() {
    unsafe { *libc::__error() = 0 }
}

#[cfg(target_os = "linux")]
fn clear_errno() {
    unsafe { *libc::__errno_location() = 0 }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn clear_errno() {}

#[cfg(target_os = "macos")]
fn errno_value() -> i32 {
    unsafe { *libc::__error() }
}

#[cfg(target_os = "linux")]
fn errno_value() -> i32 {
    unsafe { *libc::__errno_location() }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn errno_value() -> i32 {
    std::io::Error::last_os_error().raw_os_error().unwrap_or(0)
}

fn create_private_dir(path: &Path) -> Result<(), ScanFault> {
    DirBuilder::new().recursive(true).mode(0o700).create(path)?;
    Ok(())
}

fn fsync_dir(path: &Path) -> Result<(), ScanFault> {
    let file = File::open(path)?;
    file.sync_all()?;
    Ok(())
}

/// Keeps syscall failure injection at the same operation callers must execute.
fn sync_publication_file(file: &File, label: &'static str) -> Result<(), ScanFault> {
    #[cfg(test)]
    test_boundary(label)?;
    #[cfg(not(test))]
    let _ = label;
    file.sync_all()?;
    Ok(())
}

/// Tests publication directory failures through the actual mandatory call site.
fn sync_publication_dir(path: &Path, label: &'static str) -> Result<(), ScanFault> {
    #[cfg(test)]
    test_boundary(label)?;
    #[cfg(not(test))]
    let _ = label;
    fsync_dir(path)
}

fn copy_loose_objects(from: &Path, to: &Path, cap: u64) -> Result<(), ScanFault> {
    create_private_dir(to)?;
    let mut copied = 0u64;
    let entries = fs::read_dir(from)?;
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let name_bytes = name.as_bytes();
        if name_bytes == b"info" || name_bytes == b"pack" {
            continue;
        }
        if symlink_path(&entry.path()) {
            return Err(ScanFault::Failed);
        }
        let fanout = to.join(&name);
        create_private_dir(&fanout)?;
        let files = fs::read_dir(entry.path())?;
        for file in files {
            let file = file?;
            if symlink_path(&file.path()) {
                return Err(ScanFault::Failed);
            }
            let dest = fanout.join(file.file_name());
            if dest.exists() {
                let mut source = File::open(file.path())?;
                let mut retained = File::open(&dest)?;
                let mut left = [0u8; 65536];
                let mut right = [0u8; 65536];
                loop {
                    let n = source.read(&mut left)?;
                    retained.read_exact(&mut right[..n])?;
                    if left[..n] != right[..n] {
                        return Err(ScanFault::Failed);
                    }
                    if n == 0 {
                        if retained.read(&mut right[..1])? != 0 {
                            return Err(ScanFault::Failed);
                        }
                        break;
                    }
                }
                continue;
            }
            let len = file.metadata()?.len();
            copied = copied.saturating_add(len);
            if copied > cap {
                return Err(ScanFault::Failed);
            }
            let temporary = dest.with_extension("partial");
            if temporary.exists() {
                fs::remove_file(&temporary)?;
            }
            let copied = copy_fsync(&file.path(), &temporary).and_then(|()| {
                fs::rename(&temporary, &dest)?;
                fsync_dir(&fanout)
            });
            if copied.is_err() {
                let _ = fs::remove_file(&temporary);
            }
            copied?;
        }
        sync_publication_dir(&fanout, "object-directory")?;
    }
    fsync_dir(to)?;
    Ok(())
}

fn symlink_path(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink())
}

fn copy_fsync(from: &Path, to: &Path) -> Result<(), ScanFault> {
    let mut input = File::open(from)?;
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o444)
        .open(to)?;
    let mut buf = [0u8; 65_536];
    loop {
        let read = input.read(&mut buf)?;
        if read == 0 {
            break;
        }
        output.write_all(&buf[..read])?;
        #[cfg(test)]
        test_boundary("copy-mid")?;
    }
    sync_publication_file(&output, "object-file")?;
    Ok(())
}

fn tracked_directories(tracked: &BTreeSet<Vec<u8>>) -> BTreeSet<Vec<u8>> {
    let mut dirs = BTreeSet::new();
    for path in tracked {
        dirs.insert(path.clone());
        for prefix in parent_prefixes(path) {
            dirs.insert(prefix);
        }
    }
    dirs
}

fn child_rel(parent: &[u8], name: &[u8]) -> Vec<u8> {
    let mut rel = parent.to_vec();
    if !rel.is_empty() {
        rel.push(b'/');
    }
    rel.extend_from_slice(name);
    rel
}

#[derive(Default)]
struct WalkBudget {
    entries: usize,
    ignore_bytes: usize,
}

/// Shared bounded scan state for one descriptor-relative directory walk.
struct WalkState<'a> {
    use_ignore: bool,
    tracked: &'a BTreeSet<Vec<u8>>,
    tracked_dirs: &'a BTreeSet<Vec<u8>>,
    ignored: &'a mut BTreeSet<Vec<u8>>,
    out: &'a mut Vec<KeptEntry>,
    budget: &'a mut WalkBudget,
}

fn keep_directories(entries: Vec<KeptEntry>) -> Vec<KeptEntry> {
    let mut parents = BTreeSet::new();
    for entry in &entries {
        if entry.kind != EntryKind::Dir {
            parents.extend(parent_prefixes(&entry.rel));
        }
    }
    let mut kept = entries
        .into_iter()
        .filter(|entry| entry.kind != EntryKind::Dir || parents.contains(&entry.rel))
        .collect::<Vec<_>>();
    kept.sort_by(|left, right| left.rel.cmp(&right.rel));
    kept
}

fn append_tree_row(
    payload: &mut Vec<u8>,
    entry: &KeptEntry,
    tree_ids: &BTreeMap<Vec<u8>, String>,
) -> Result<(), ScanFault> {
    let name = file_name(&entry.rel);
    match entry.kind {
        EntryKind::Dir => {
            let id = tree_ids.get(&entry.rel).ok_or(ScanFault::Failed)?;
            push_mktree(payload, "040000", "tree", id, name);
        }
        EntryKind::File => {
            let mode = if entry.full_mode & 0o111 == 0 {
                "100644"
            } else {
                "100755"
            };
            let id = entry.blob.as_deref().ok_or(ScanFault::Failed)?;
            push_mktree(payload, mode, "blob", id, name);
        }
        EntryKind::Symlink => {
            let id = entry.blob.as_deref().ok_or(ScanFault::Failed)?;
            push_mktree(payload, "120000", "blob", id, name);
        }
        EntryKind::Other => return Err(ScanFault::Failed),
    }
    Ok(())
}

/// The longest path that a hit names, so that the answer stays a short message.
const NAMED_FILE_MAX_BYTES: usize = 512;

/// The file that has this content, from the later scan when both have one. A path that itself has a
/// credential, or that a message cannot show as it is, stays unnamed.
fn named_file(oid: &str, first: &Scan, second: &Scan, command: &CollectCommand) -> Option<String> {
    let path = [second, first]
        .into_iter()
        .flat_map(|scan| &scan.blobs)
        .find_map(|(path, blob)| (blob == oid).then_some(path))?;
    let name = std::str::from_utf8(path).ok()?;
    let is_plain = name.len() <= NAMED_FILE_MAX_BYTES && !name.chars().any(char::is_control);
    let mut checker = SecretChecker::for_command(command);
    checker.begin_blob();
    checker.push(path);
    (is_plain && !checker.finish()).then(|| name.to_owned())
}

/// Selects blobs whose content can be emitted by Git, including same-oid type replacements.
fn changed_blob_ids(
    scan: &BTreeMap<Vec<u8>, TreeObject>,
    cursor: &BTreeMap<Vec<u8>, TreeObject>,
) -> Vec<String> {
    scan.iter()
        .filter(|&(path, entry)| {
            entry.kind == "blob" && snapshot_differs(cursor.get(path), Some(entry))
        })
        .map(|(_, entry)| entry.oid.clone())
        .collect()
}

fn manifest_ids(first: &Scan, second: &Scan, command: &CollectCommand) -> Vec<String> {
    vec![
        first.pair.manifest.clone(),
        second.pair.manifest.clone(),
        command.previous_head.manifest.clone(),
        command.accepted_base.manifest.clone(),
    ]
}

/// Content-bearing differences exclude executable-bit-only changes, but Git emits both sides of symlink type changes.
fn snapshot_differs(left: Option<&TreeObject>, right: Option<&TreeObject>) -> bool {
    match (left, right) {
        (Some(left), Some(right)) => {
            left.oid != right.oid
                || left.kind != right.kind
                || (left.mode != right.mode && (left.mode == "120000" || right.mode == "120000"))
        }
        (Some(_), None) | (None, Some(_)) => true,
        (None, None) => false,
    }
}

struct SecretChecker {
    needles: Vec<Vec<u8>>,
    revocable_needles: Vec<crate::exec_core::RevocableView>,
    digests: [[u8; 32]; 2],
    overlap: usize,
    tail: Vec<u8>,
    run: Vec<u8>,
    hit: bool,
}

impl SecretChecker {
    fn new(values: &[String], digests: &[String; 2]) -> Self {
        let needles = values
            .iter()
            .map(|value| value.as_bytes().to_vec())
            .filter(|value| !value.is_empty())
            .collect::<Vec<_>>();
        let longest = needles.iter().map(Vec::len).max().unwrap_or(0);
        let overlap = longest.max(LOOPBACK_WINDOW_BYTES).saturating_sub(1);
        Self {
            needles,
            revocable_needles: Vec::new(),
            digests: [decode_hex32(&digests[0]), decode_hex32(&digests[1])],
            overlap,
            tail: Vec::new(),
            run: Vec::new(),
            hit: false,
        }
    }

    /// Looks for every credential that the command names.
    fn for_command(command: &CollectCommand) -> Self {
        let mut checker = Self::new(&command.runtime_env, &command.loopback_digests);
        checker.include_private(&command.native_provider_values);
        checker.include_private_views(&command.native_provider_views);
        checker
    }

    /// Extends the same native substring checker without serializing private Provider evidence.
    fn include_private(&mut self, values: &[String]) {
        for value in values.iter().filter(|value| !value.is_empty()) {
            self.overlap = self.overlap.max(value.len().saturating_sub(1));
            self.needles.push(value.as_bytes().to_vec());
        }
    }

    /// Extends the native substring checker with revocable views without copying secret bytes (SC6).
    fn include_private_views(&mut self, views: &[crate::exec_core::RevocableView]) {
        for view in views {
            if let Ok(len) = view.byte_len()
                && len > 0
            {
                self.overlap = self.overlap.max(len.saturating_sub(1));
                self.revocable_needles.push(view.clone());
            }
        }
    }

    fn begin_blob(&mut self) {
        self.tail.clear();
        self.run.clear();
    }

    fn push(&mut self, chunk: &[u8]) {
        if self.hit || chunk.is_empty() {
            return;
        }
        self.push_literals(chunk);
        if self.hit {
            return;
        }
        for &byte in chunk {
            if CollectCommand::is_base64url(byte) {
                self.push_base64(byte);
                if self.hit {
                    return;
                }
            } else {
                self.run.clear();
            }
        }
    }

    fn push_literals(&mut self, chunk: &[u8]) {
        if self.needles.is_empty() && self.revocable_needles.is_empty() {
            return;
        }
        let mut window = std::mem::take(&mut self.tail);
        window.extend_from_slice(chunk);
        for needle in &self.needles {
            if needle.len() <= window.len()
                && window
                    .windows(needle.len())
                    .any(|item| item == needle.as_slice())
            {
                self.hit = true;
                return;
            }
        }
        for view in &self.revocable_needles {
            let matched = view.contains_in_haystack(&window).unwrap_or(true);
            if matched {
                self.hit = true;
                return;
            }
        }
        let keep = self.overlap.min(window.len());
        self.tail = window[window.len() - keep..].to_vec();
    }

    fn push_base64(&mut self, byte: u8) {
        self.run.push(byte);
        if self.run.len() < LOOPBACK_WINDOW_BYTES {
            return;
        }
        let start = self.run.len() - LOOPBACK_WINDOW_BYTES;
        let digest = Sha256::digest(&self.run[start..]);
        if self
            .digests
            .iter()
            .any(|expected| expected.as_slice() == digest.as_slice())
        {
            self.hit = true;
            return;
        }
        let keep = LOOPBACK_WINDOW_BYTES - 1;
        if self.run.len() > keep {
            self.run.drain(0..self.run.len() - keep);
        }
    }

    fn finish(&mut self) -> bool {
        self.hit
    }
}

fn decode_hex32(value: &str) -> [u8; 32] {
    let mut out = [0u8; 32];
    let bytes = value.as_bytes();
    if bytes.len() != 64 {
        return out;
    }
    for index in 0..32 {
        let high = hex_value(bytes[index * 2]);
        let low = hex_value(bytes[index * 2 + 1]);
        out[index] = (high << 4) | low;
    }
    out
}

fn hex_value(byte: u8) -> u8 {
    match byte {
        b'0'..=b'9' => byte - b'0',
        b'a'..=b'f' => byte - b'a' + 10,
        _ => 0,
    }
}

fn append_mode_records(
    body: &mut Vec<u8>,
    base: &[(Vec<u8>, u32)],
    head: &[(Vec<u8>, u32)],
) -> Result<(), ScanFault> {
    let base_modes = base
        .iter()
        .map(|(path, mode)| (path.clone(), *mode))
        .collect::<BTreeMap<_, _>>();
    let mut records = Vec::new();
    for (path, mode) in head {
        match base_modes.get(path) {
            None => records.push((None, *mode, path.clone())),
            Some(previous) if *previous != *mode => {
                records.push((Some(*previous), *mode, path.clone()))
            }
            Some(_) => {}
        }
    }
    if records.is_empty() {
        return Ok(());
    }
    body.extend_from_slice(b"openkit-full-mode-delta\n");
    for (previous, mode, path) in records {
        match previous {
            Some(mode) => body.extend_from_slice(format!("{mode:04o}").as_bytes()),
            None => body.extend_from_slice(b"----"),
        }
        body.push(b' ');
        body.extend_from_slice(format!("{mode:04o}").as_bytes());
        body.push(b' ');
        body.extend_from_slice(path.len().to_string().as_bytes());
        body.push(b' ');
        body.extend_from_slice(&path);
        body.push(b'\n');
    }
    Ok(())
}

fn index_listing(stdout: &[u8]) -> Result<BTreeMap<Vec<u8>, TreeObject>, ScanFault> {
    let mut listed = BTreeMap::new();
    for record in stdout.split(|byte| *byte == 0) {
        if record.is_empty() {
            continue;
        }
        let tab = record
            .iter()
            .position(|byte| *byte == b'\t')
            .ok_or(ScanFault::Malformed)?;
        let header = std::str::from_utf8(&record[..tab]).map_err(|_| ScanFault::Malformed)?;
        let mut parts = header.split(' ');
        let mode = parts.next().ok_or(ScanFault::Malformed)?.to_string();
        let kind = parts.next().ok_or(ScanFault::Malformed)?.to_string();
        let oid = parts.next().ok_or(ScanFault::Malformed)?;
        if parts.next().is_some() || !CollectCommand::is_lowercase_hex(oid, OBJECT_ID_LEN) {
            return Err(ScanFault::Malformed);
        }
        let path = record[tab + 1..].to_vec();
        if listed.contains_key(&path) {
            return Err(ScanFault::Disagreement);
        }
        listed.insert(
            path,
            TreeObject {
                mode,
                kind,
                oid: oid.to_string(),
                size: None,
            },
        );
    }
    Ok(listed)
}

fn index_listing_with_sizes(stdout: &[u8]) -> Result<BTreeMap<Vec<u8>, TreeObject>, ScanFault> {
    let mut listed = BTreeMap::new();
    for record in stdout.split(|byte| *byte == 0) {
        if record.is_empty() {
            continue;
        }
        let tab = record
            .iter()
            .position(|byte| *byte == b'\t')
            .ok_or(ScanFault::Malformed)?;
        let header = std::str::from_utf8(&record[..tab]).map_err(|_| ScanFault::Malformed)?;
        let mut parts = header.split_whitespace();
        let mode = parts.next().ok_or(ScanFault::Malformed)?.to_string();
        let kind = parts.next().ok_or(ScanFault::Malformed)?.to_string();
        let oid = parts.next().ok_or(ScanFault::Malformed)?;
        let size_str = parts.next().ok_or(ScanFault::Malformed)?;
        if parts.next().is_some() || !CollectCommand::is_lowercase_hex(oid, OBJECT_ID_LEN) {
            return Err(ScanFault::Malformed);
        }
        let size = match (kind.as_str(), size_str) {
            ("blob", value) => Some(value.parse::<u64>().map_err(|_| ScanFault::Malformed)?),
            ("tree", "-") => None,
            _ => return Err(ScanFault::Malformed),
        };
        let path = record[tab + 1..].to_vec();
        if listed.contains_key(&path) {
            return Err(ScanFault::Disagreement);
        }
        listed.insert(
            path,
            TreeObject {
                mode,
                kind,
                oid: oid.to_string(),
                size,
            },
        );
    }
    Ok(listed)
}

fn has_child(path: &[u8], listed: &BTreeMap<Vec<u8>, TreeObject>) -> bool {
    let mut prefix = path.to_vec();
    prefix.push(b'/');
    listed.keys().any(|other| other.starts_with(&prefix))
}

fn mode_agrees(object: &TreeObject, mode: u32) -> bool {
    match (object.mode.as_str(), object.kind.as_str()) {
        ("040000", "tree") => true,
        ("120000", "blob") => true,
        ("100644", "blob") => mode & 0o111 == 0,
        ("100755", "blob") => mode & 0o111 != 0,
        _ => false,
    }
}

fn resolve_git_ref(
    git_fd: &OwnedFd,
    name: &str,
    depth: usize,
) -> Result<Option<String>, ScanFault> {
    if depth >= 8 || !safe_ref_name(name) {
        return Ok(None);
    }
    match read_rel_file(git_fd, name, MAX_HEAD_BYTES) {
        Ok(bytes) => interpret_ref(git_fd, &bytes, depth),
        Err(ScanFault::Missing) => packed_ref(git_fd, name),
        Err(_) => Ok(None),
    }
}

fn interpret_ref(
    git_fd: &OwnedFd,
    bytes: &[u8],
    depth: usize,
) -> Result<Option<String>, ScanFault> {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return Ok(None);
    };
    let text = text.trim();
    if CollectCommand::is_lowercase_hex(text, OBJECT_ID_LEN) {
        return Ok(Some(text.to_string()));
    }
    if let Some(name) = text.strip_prefix("ref: ") {
        return resolve_git_ref(git_fd, name, depth + 1);
    }
    Ok(None)
}

fn packed_ref(git_fd: &OwnedFd, name: &str) -> Result<Option<String>, ScanFault> {
    let Ok(Some(bytes)) = read_regular_at(git_fd, "packed-refs", 1024 * 1024) else {
        return Ok(None);
    };
    let Ok(text) = std::str::from_utf8(&bytes) else {
        return Ok(None);
    };
    for line in text.lines() {
        if line.starts_with('#') || line.starts_with('^') {
            continue;
        }
        let Some((oid, ref_name)) = line.split_once(' ') else {
            continue;
        };
        if ref_name == name && CollectCommand::is_lowercase_hex(oid, OBJECT_ID_LEN) {
            return Ok(Some(oid.to_string()));
        }
    }
    Ok(None)
}

fn safe_ref_name(name: &str) -> bool {
    if !name.starts_with("refs/") || name.ends_with('/') || name.contains('\0') {
        return false;
    }
    name.split('/')
        .all(|part| !unsafe_component(part.as_bytes()))
}

fn read_rel_file(dir: &OwnedFd, rel: &str, cap: usize) -> Result<Vec<u8>, ScanFault> {
    let parts = rel.split('/').collect::<Vec<_>>();
    if parts.is_empty() {
        return Err(ScanFault::Missing);
    }
    let mut current = dir.try_clone().map_err(|_| ScanFault::Failed)?;
    for (index, part) in parts.iter().enumerate() {
        if unsafe_component(part.as_bytes()) {
            return Err(ScanFault::Failed);
        }
        if index + 1 == parts.len() {
            return read_regular_at(&current, part, cap)?.ok_or(ScanFault::Missing);
        }
        current = openat_dir(&current, part).map_err(|_| ScanFault::Missing)?;
    }
    Err(ScanFault::Missing)
}

fn map_fault(request_id: &str, fault: ScanFault) -> WorkspaceCollectDelivery {
    let cause = match fault {
        ScanFault::UnsafePath => "unsafe_path",
        ScanFault::Malformed => "malformed_manifest",
        ScanFault::Disagreement => "tree_manifest_disagreement",
        ScanFault::MetadataUnavailable => "metadata_unavailable",
        ScanFault::AcceptedBaseUnknown => "accepted_base_unknown",
        ScanFault::SnapshotUnavailable => "snapshot_unavailable",
        ScanFault::CandidateTooLarge => "candidate_too_large",
        ScanFault::Missing => {
            return effect_failed(request_id, "an object of the store is missing");
        }
        ScanFault::CleanupFailed => {
            return effect_failed(request_id, "cleanup of the attempt failed");
        }
        ScanFault::Failed => return effect_failed(request_id, "the scan failed"),
    };
    recovery_required(request_id, cause)
}

fn encode_manifest(entries: &[KeptEntry]) -> Vec<u8> {
    let mut records = entries
        .iter()
        .filter(|entry| entry.kind != EntryKind::Other)
        .map(|entry| (entry.rel.clone(), entry.full_mode))
        .collect::<Vec<_>>();
    records.sort_by(|left, right| left.0.cmp(&right.0));
    let mut body = Vec::new();
    for (path, mode) in records {
        body.extend_from_slice(format!("{mode:04o}").as_bytes());
        body.push(b' ');
        body.extend_from_slice(path.len().to_string().as_bytes());
        body.push(b' ');
        body.extend_from_slice(&path);
        body.push(b'\n');
    }
    body
}

fn decode_manifest(bytes: &[u8]) -> Result<Vec<(Vec<u8>, u32)>, ScanFault> {
    let mut cursor = 0;
    let mut records: Vec<(Vec<u8>, u32)> = Vec::new();
    while cursor < bytes.len() {
        if cursor + 5 > bytes.len() {
            return Err(ScanFault::Malformed);
        }
        let mode_text = &bytes[cursor..cursor + 4];
        if !mode_text.iter().all(|byte| (b'0'..=b'7').contains(byte)) {
            return Err(ScanFault::Malformed);
        }
        let mode = u32::from_str_radix(
            std::str::from_utf8(mode_text).map_err(|_| ScanFault::Malformed)?,
            8,
        )
        .map_err(|_| ScanFault::Malformed)?;
        cursor += 4;
        if bytes.get(cursor) != Some(&b' ') {
            return Err(ScanFault::Malformed);
        }
        cursor += 1;
        let length_start = cursor;
        if bytes
            .get(cursor)
            .is_none_or(|byte| !byte.is_ascii_digit() || *byte == b'0')
        {
            return Err(ScanFault::Malformed);
        }
        while bytes.get(cursor).is_some_and(u8::is_ascii_digit) {
            cursor += 1;
        }
        let length = std::str::from_utf8(&bytes[length_start..cursor])
            .map_err(|_| ScanFault::Malformed)?
            .parse::<usize>()
            .map_err(|_| ScanFault::Malformed)?;
        if bytes.get(cursor) != Some(&b' ') {
            return Err(ScanFault::Malformed);
        }
        cursor += 1;
        let end = cursor.checked_add(length).ok_or(ScanFault::Malformed)?;
        if end >= bytes.len() || bytes.get(end) != Some(&b'\n') {
            return Err(ScanFault::Malformed);
        }
        let path = bytes[cursor..end].to_vec();
        cursor = end + 1;
        if std::str::from_utf8(&path).is_err() || unsafe_path(&path) {
            if unsafe_path(&path) {
                return Err(ScanFault::UnsafePath);
            }
            return Err(ScanFault::Malformed);
        }
        if let Some((previous, _)) = records.last()
            && previous.as_slice() >= path.as_slice()
        {
            return Err(ScanFault::Malformed);
        }
        records.push((path, mode));
    }
    Ok(records)
}

fn unsafe_component(name: &[u8]) -> bool {
    name.is_empty() || name == b"." || name == b".." || name.contains(&b'/') || name.contains(&0)
}

fn unsafe_path(path: &[u8]) -> bool {
    path.is_empty()
        || path.starts_with(b"/")
        || path.contains(&0)
        || path
            .split(|byte| *byte == b'/')
            .any(|component| component.is_empty() || component == b"." || component == b"..")
}

fn parent_prefixes(path: &[u8]) -> Vec<Vec<u8>> {
    let mut prefixes = Vec::new();
    let mut start = 0;
    while let Some(offset) = path[start..].iter().position(|byte| *byte == b'/') {
        let end = start + offset;
        prefixes.push(path[..end].to_vec());
        start = end + 1;
    }
    prefixes
}

fn parent_of(path: &[u8]) -> &[u8] {
    match path.iter().rposition(|byte| *byte == b'/') {
        Some(index) => &path[..index],
        None => b"",
    }
}

fn file_name(path: &[u8]) -> &[u8] {
    match path.iter().rposition(|byte| *byte == b'/') {
        Some(index) => &path[index + 1..],
        None => path,
    }
}

fn path_depth(path: &[u8]) -> usize {
    if path.is_empty() {
        0
    } else {
        path.iter().filter(|byte| **byte == b'/').count() + 1
    }
}

fn push_mktree(out: &mut Vec<u8>, mode: &str, kind: &str, oid: &str, name: &[u8]) {
    out.extend_from_slice(mode.as_bytes());
    out.push(b' ');
    out.extend_from_slice(kind.as_bytes());
    out.push(b' ');
    out.extend_from_slice(oid.as_bytes());
    out.push(b'\t');
    out.extend_from_slice(name);
    out.push(0);
}

fn parse_oid(bytes: &[u8]) -> Result<String, ScanFault> {
    let text = std::str::from_utf8(bytes).map_err(|_| ScanFault::Failed)?;
    let oid = text.trim();
    if CollectCommand::is_lowercase_hex(oid, OBJECT_ID_LEN) {
        Ok(oid.to_string())
    } else {
        Err(ScanFault::Failed)
    }
}

fn atomic_write(path: &Path, bytes: &[u8], mode: u32) -> Result<(), ScanFault> {
    let temporary = path.with_extension("tmp");
    {
        let mut file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(mode)
            .open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    fs::rename(temporary, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::disallowed_methods, clippy::disallowed_types)]
    use std::ffi::CString;
    use std::fs::{self, File};
    use std::io::Write;
    use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
    use std::os::unix::net::UnixListener;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread;
    use std::time::Duration;

    use serde_json::json;
    use sha2::{Digest, Sha256};

    use super::*;

    struct FakeCollectSandboxClient(bool);

    impl SandboxTransferClient for FakeCollectSandboxClient {
        fn prove_sandbox<'a>(
            &'a self,
            facts: &'a crate::exec_core::SandboxFacts,
            _ctx: &'a ExecCtx,
        ) -> Pin<
            Box<
                dyn Future<Output = Result<super::ProvedSandbox, crate::contract::AddressError>>
                    + Send
                    + 'a,
            >,
        > {
            let ok = self.0;
            let name = crate::contract::sandbox_name(&facts.incarnation_id)
                .unwrap_or_else(|_| "nh-test".to_string());
            Box::pin(async move {
                if ok {
                    Ok(super::ProvedSandbox {
                        id: "native-1".to_string(),
                        name,
                        raw: None,
                    })
                } else {
                    Err(crate::contract::AddressError::Conflict)
                }
            })
        }

        fn activate_static_provider<'a>(
            &'a self,
            _ctx: &'a ExecCtx,
            _sandbox: &'a super::ProvedSandbox,
            _prior: &'a [crate::contract::StaticProviderBinding],
            _binding: &'a crate::contract::StaticProviderBinding,
            _material: &'a crate::exec_core::RevocableView,
        ) -> Pin<
            Box<
                dyn Future<
                        Output = Result<Value, crate::epoch_runtime::StaticProviderActivationError>,
                    > + Send
                    + 'a,
            >,
        > {
            Box::pin(async move {
                Err(
                    crate::epoch_runtime::StaticProviderActivationError::PreWriteRefused(
                        crate::contract::ProviderRefusal::NativeUnproved,
                    ),
                )
            })
        }

        fn observe_credential_mounts<'a>(
            &'a self,
            _handle: &'a AttemptHandle,
            _ctx: &'a ExecCtx,
            _sandbox_id: &'a str,
            _sandbox_name: &'a str,
        ) -> Pin<Box<dyn Future<Output = Result<Option<Value>, ExecAbortReason>> + Send + 'a>>
        {
            Box::pin(async move { Ok(None) })
        }

        fn exec_credential_verify<'a>(
            &'a self,
            _ctx: &'a ExecCtx,
            _sandbox_name: &'a str,
            _command: &'a [String],
            _sealed: crate::exec_core::SealedSecret,
            _expected_len: usize,
        ) -> Pin<
            Box<dyn Future<Output = Result<(i32, Vec<u8>), super::TransferExecError>> + Send + 'a>,
        > {
            Box::pin(async move { Err(super::TransferExecError::BackendFailed) })
        }

        fn exec_import_entry<'a>(
            &'a self,
            _ctx: &'a ExecCtx,
            _sandbox_name: &'a str,
            _command: &'a [String],
            _entry: &'a crate::exec_core::ImportEntry,
            _request: &'a crate::epoch_runtime::FileEffectRequest,
            _expected_len: usize,
        ) -> Pin<
            Box<dyn Future<Output = Result<(i32, Vec<u8>), super::TransferExecError>> + Send + 'a>,
        > {
            Box::pin(async move { Err(super::TransferExecError::BackendFailed) })
        }

        fn exec_export_file<'a>(
            &'a self,
            _ctx: &'a ExecCtx,
            _sandbox_name: &'a str,
            _command: &'a [String],
            _stage: &'a mut crate::exec_core::FileStage,
            _output_limit: usize,
        ) -> Pin<Box<dyn Future<Output = Result<(i32, usize), super::TransferExecError>> + Send + 'a>>
        {
            Box::pin(async move { Err(super::TransferExecError::BackendFailed) })
        }
    }

    #[tokio::test]
    async fn l4b_transfer_collect_worker_handles_pre_cancel_and_storage_tuple_mismatch() {
        use crate::contract::HostObjectKind;
        use crate::exec_core::{
            AttemptId, AttemptKey, AttemptOp, SandboxFacts, SandboxStorageTuple,
        };
        use crate::exec_core::{AttemptRuntime, LaneConfig, SpawnOutcome};

        let inc_id = "sbxi_019af584-1234-7abc-8123-456789abcdec";
        let req_id_1 = "5555555555555555555555555555555555555555555555555555555555555555";
        let req_id_2 = "6666666666666666666666666666666666666666666666666666666666666666";
        let scope = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let layout = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let facts = SandboxFacts {
            incarnation_id: inc_id.to_string(),
            sandbox_id: inc_id.to_string(),
            sandbox_binding_ref: "create-intent-collect".to_string(),
            sandbox_integration_binding_ref: "int-collect".to_string(),
            origin_physical_epoch: "hepoch_01960000-0000-7000-8000-000000000001".to_string(),
            native_id: Some("native-collect-1".to_string()),
            storage: SandboxStorageTuple {
                storage_ref: "storage-collect".to_string(),
                attachment_generation: 1,
                scope_digest: scope.to_string(),
                layout_digest: layout.to_string(),
            },
            credential_view_custody: None,
            bridge_open: true,
            static_provider_names: Vec::new(),
            standing_services: Vec::new(),
            cleanup_facts: None,
        };
        let spec = json!({
            "operation": "collect",
            "incarnationId": inc_id,
            "sandboxId": inc_id,
            "mode": "baseline",
            "storageRef": "storage-wrong",
            "scopeDigest": scope,
            "attachmentGeneration": 1,
            "workSlot": "slot-1",
            "collectionId": "col-1",
            "acceptedBase": null,
            "lastCaptured": null,
            "attemptNonce": "nonce-1",
            "hasCredentialChecks": true
        });
        let mut bad_scope = spec.clone();
        bad_scope["scopeDigest"] = json!("sha256:ABCD");
        assert!(crate::contract::Contract::parse_transfer_spec(&bad_scope).is_err());
        let mut bad_generation = spec.clone();
        bad_generation["attachmentGeneration"] = json!(0);
        assert!(crate::contract::Contract::parse_transfer_spec(&bad_generation).is_err());
        struct FakeChecksFetcher;
        impl CollectChecksFetcher for FakeChecksFetcher {
            fn fetch_checks<'a>(
                &'a self,
                _ctx: &'a ExecCtx,
                _object_id: &'a str,
            ) -> Pin<Box<dyn Future<Output = Result<Value, &'static str>> + Send + 'a>>
            {
                Box::pin(async move {
                    Ok(json!({
                        "runtimeEnv": [],
                        "loopbackDigests": [
                            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                        ]
                    }))
                })
            }
        }
        let clock: Arc<dyn crate::exec_core::Clock> = Arc::new(SystemClock::new());
        let epoch = EpochCancelToken::new();
        let now = clock.now();
        let budget = OwnerBudget::new(5_000, None, None);
        let cancel = crate::exec_core::AttemptCancelHandle::new();
        let attempt_id = AttemptId::for_test(1);
        let ctx = ExecCtx::bind(attempt_id, budget, now, clock, cancel, epoch);
        let grant = AttemptGrant::for_unit_test(
            AttemptKey::new(req_id_1, attempt_id),
            HostObjectKind::Transfer,
            AttemptOp::StartObject,
            spec.clone(),
            ctx,
            Some(facts.clone()),
        );
        let root =
            std::env::temp_dir().join(format!("openkit-l4b-collect-test-{}", std::process::id()));
        let deps = TransferCollectWorkerDeps {
            sandbox_client: Arc::new(FakeCollectSandboxClient(true)),
            persistent_volumes: PersistentVolumeStore::open_for_test(
                root.join("vols"),
                root.join("docker.sock"),
            ),
            collection_scan_root: root.join("scan"),
            checks_fetcher: Some(Arc::new(FakeChecksFetcher)),
            candidate_uploader: None,
        };
        let (runtime, mut exit_rx, _reaper_rx) = AttemptRuntime::new(LaneConfig::new(2, 1));
        assert!(matches!(
            runtime.spawn(
                grant,
                crate::exec_core::test_points::empty_loans_for_test(),
                move |g, l, h| { run_transfer_collect_attempt(deps, g, l, h) }
            ),
            SpawnOutcome::Registered { .. }
        ));
        let notice = exit_rx.recv().await.expect("exit notice");
        assert!(matches!(
            notice.outcome(),
            ExecutorOutcome::Succeeded { result } if result["outcome"] == "effect_failed"
        ));
        assert_eq!(notice.residue(), AttemptResidue::None);

        // Pre-cancelled collect fails immediately with FailureResidue::None.
        let clock2: Arc<dyn crate::exec_core::Clock> = Arc::new(SystemClock::new());
        let epoch2 = EpochCancelToken::new();
        let now2 = clock2.now();
        let budget2 = OwnerBudget::new(5_000, None, None);
        let cancel2 = crate::exec_core::AttemptCancelHandle::new();
        let attempt_id2 = AttemptId::for_test(2);
        let ctx2 = ExecCtx::bind(attempt_id2, budget2, now2, clock2, cancel2.clone(), epoch2);
        cancel2.cancel();
        let grant2 = AttemptGrant::for_unit_test(
            AttemptKey::new(req_id_2, attempt_id2),
            HostObjectKind::Transfer,
            AttemptOp::StartObject,
            spec,
            ctx2,
            Some(facts),
        );
        let deps2 = TransferCollectWorkerDeps {
            sandbox_client: Arc::new(FakeCollectSandboxClient(true)),
            persistent_volumes: PersistentVolumeStore::open_for_test(
                root.join("vols"),
                root.join("docker.sock"),
            ),
            collection_scan_root: root.join("scan"),
            checks_fetcher: Some(Arc::new(FakeChecksFetcher)),
            candidate_uploader: None,
        };
        assert!(matches!(
            runtime.spawn(
                grant2,
                crate::exec_core::test_points::empty_loans_for_test(),
                move |g, l, h| { run_transfer_collect_attempt(deps2, g, l, h) }
            ),
            SpawnOutcome::Registered { .. }
        ));
        let notice2 = exit_rx.recv().await.expect("exit notice");
        assert!(matches!(
            notice2.outcome(),
            ExecutorOutcome::Failed {
                cause,
                residue: FailureResidue::None,
                ..
            } if cause == "cancelled"
        ));
    }

    #[test]
    fn l4b_execute_collect_direct_fails_closed_when_provider_secret_view_revoked() {
        let clock: Arc<dyn crate::exec_core::Clock> = Arc::new(SystemClock::new());
        let epoch = EpochCancelToken::new();
        let now = clock.now();
        let cancel = crate::exec_core::AttemptCancelHandle::new();
        let ctx = ExecCtx::bind(
            crate::exec_core::AttemptId::for_test(3),
            OwnerBudget::new(5_000, None, None),
            now,
            clock,
            cancel,
            epoch,
        );
        let secret = crate::exec_core::SecretBuf::from_string("provider-token".to_string());
        let view = secret.revocable_view();
        secret.zero_now();
        let root = std::env::temp_dir().join(format!(
            "openkit-l4b-collect-revoked-{}",
            std::process::id()
        ));
        let store =
            PersistentVolumeStore::open_for_test(root.join("vols"), root.join("docker.sock"));
        let input = json!({
            "requestId": "req-revoked",
            "storageRef": "storage-1",
            "scopeDigest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "attachmentGeneration": 1,
            "sandboxId": "sinc_01960000-0000-7000-8000-000000000022",
            "workSlot": "slot-1",
            "collectionId": "col-1",
            "mode": "baseline",
            "acceptedBase": null,
            "previousHead": null,
            "checkValues": { "runtimeEnv": [], "loopbackDigests": [] }
        });
        let delivery = execute_collect_direct_with_ctx(
            &store,
            &root.join("scan"),
            &[view],
            "req-revoked",
            &input,
            &ctx,
        );
        match delivery {
            WorkspaceCollectDelivery::Json { body, .. } => {
                let parsed: Value = serde_json::from_slice(&body).unwrap();
                assert_eq!(parsed["outcome"], "effect_failed");
            }
            _ => panic!("expected effect_failed JSON delivery"),
        }
    }

    #[test]
    fn l2_capture_with_exec_ctx_kills_process_group_and_streams_stdin_without_spawn() {
        use crate::exec_core::AttemptId;
        use crate::exec_core::{AttemptCancelHandle, Clock, ManualClock};

        // Case 1: Large stdin (> 64 KiB pipe buffer) streams cleanly via multiplexed poll.
        let clock = Arc::new(SystemClock::new());
        let cancel = AttemptCancelHandle::new();
        let epoch = EpochCancelToken::new();
        let ctx = ExecCtx::bind(
            AttemptId::for_test(501),
            OwnerBudget::new(10_000, None, None),
            clock.now(),
            clock.clone(),
            cancel.clone(),
            epoch.clone(),
        );
        let payload = vec![b'z'; 256 * 1024];
        let mut cat = Command::new("/bin/cat");
        let out = capture_with_exec_ctx(
            &mut cat,
            StdinSource::Bytes(payload.clone()),
            false,
            512 * 1024,
            512 * 1024,
            &ctx,
            None,
        )
        .expect("multiplexed stdin/stdout capture");
        assert_eq!(out.code, 0);
        assert_eq!(out.stdout, payload);

        // Case 2: Process-group kill and reap on cancel kills grandchild too.
        let pid_file =
            std::env::temp_dir().join(format!("openkit-collect-pgid-{}.pid", std::process::id()));
        let _ = fs::remove_file(&pid_file);
        let mut sh = Command::new("/bin/sh");
        sh.arg("-c")
            .arg("sleep 30 & echo $! > \"$1\"; wait")
            .arg("sh")
            .arg(&pid_file);
        let pid_file_bg = pid_file.clone();
        let cancel_bg = cancel.clone();
        let trigger = thread::spawn(move || {
            for _ in 0..200 {
                if let Ok(text) = fs::read_to_string(&pid_file_bg)
                    && let Ok(pid) = text.trim().parse::<libc::pid_t>()
                    && pid > 1
                {
                    cancel_bg.cancel();
                    return pid;
                }
                thread::sleep(Duration::from_millis(10));
            }
            panic!("grandchild pid file missing");
        });
        let res = capture_with_exec_ctx(&mut sh, StdinSource::None, false, 1024, 0, &ctx, None);
        let grandchild_pid = trigger.join().unwrap();
        let _ = fs::remove_file(&pid_file);
        assert!(res.is_err());
        let mut dead = false;
        for _ in 0..50 {
            if unsafe { libc::kill(grandchild_pid, 0) } == -1 {
                dead = true;
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert!(
            dead,
            "grandchild pid {grandchild_pid} survived process-group kill"
        );

        // Case 3: ManualClock deadline expiry aborts capture immediately.
        let mclock = Arc::new(ManualClock::new(1_000));
        let mcancel = AttemptCancelHandle::new();
        let mepoch = EpochCancelToken::new();
        let mctx = ExecCtx::bind(
            AttemptId::for_test(502),
            OwnerBudget::new(200, None, None),
            mclock.now(),
            mclock.clone(),
            mcancel,
            mepoch,
        );
        let mclock_bg = mclock.clone();
        let adv = thread::spawn(move || {
            thread::sleep(Duration::from_millis(30));
            mclock_bg.advance_ms(200);
        });
        let mut sleeper = Command::new("sleep");
        sleeper.arg("30");
        let started = Instant::now();
        let res =
            capture_with_exec_ctx(&mut sleeper, StdinSource::None, false, 1024, 0, &mctx, None);
        adv.join().unwrap();
        assert!(res.is_err());
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    struct Fixture {
        root: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let root = std::env::temp_dir().join(format!(
                "openkit-h1-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&root).unwrap();
            Self { root }
        }

        fn worktree(&self) -> PathBuf {
            self.root.join("wt")
        }

        fn store(&self) -> PathBuf {
            self.root.join("store")
        }

        fn open(&self) -> WorkspaceCollector {
            fs::create_dir_all(self.worktree()).unwrap();
            WorkspaceCollector::open(Path::new("/usr/bin/git"), &self.store(), &self.worktree())
                .expect("open collector")
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn write_file(path: &Path, bytes: &[u8], mode: u32) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        let mut file = File::create(path).unwrap();
        file.write_all(bytes).unwrap();
        file.set_permissions(fs::Permissions::from_mode(mode))
            .unwrap();
    }

    fn command_for(base: &SnapshotPair, previous: &SnapshotPair) -> CollectCommand {
        CollectCommand {
            storage_ref: "storage-one".into(),
            scope_digest: format!("sha256:{}", "b".repeat(64)),
            attachment_generation: 1,
            sandbox_id: "sandbox-one".into(),
            mode: CollectMode::Capture,
            request_id: "ab".repeat(32),
            work_slot: "slotA".to_string(),
            collection_id: "collect.1".to_string(),
            accepted_base: base.clone(),
            previous_head: previous.clone(),
            runtime_env: Vec::new(),
            loopback_digests: dummy_digests(),
            native_provider_values: Vec::new(),
            native_provider_views: Vec::new(),
        }
    }

    fn dummy_digests() -> [String; 2] {
        ["0123456789abcdef".repeat(4), "fedcba9876543210".repeat(4)]
    }

    fn assert_outcome(delivery: &WorkspaceCollectDelivery, expected: &str) {
        match delivery {
            WorkspaceCollectDelivery::Json { body, .. } => {
                assert_eq!(std::str::from_utf8(body).unwrap(), expected);
            }
            WorkspaceCollectDelivery::Candidate(_) => panic!("expected json result"),
        }
    }

    fn candidate(delivery: &WorkspaceCollectDelivery) -> &WorkspaceCandidate {
        match delivery {
            WorkspaceCollectDelivery::Candidate(candidate) => candidate,
            WorkspaceCollectDelivery::Json { body, .. } => {
                panic!("expected candidate, got {}", String::from_utf8_lossy(body))
            }
        }
    }

    fn manifest_paths(collector: &WorkspaceCollector, oid: &str) -> Vec<Vec<u8>> {
        decode_manifest(&collector.read_blob(oid).unwrap())
            .unwrap()
            .into_iter()
            .map(|(path, _)| path)
            .collect()
    }

    /// Reads retained source objects because a delivery alone cannot prove prune recovery.
    fn assert_retained_source(
        collector: &WorkspaceCollector,
        pair: &SnapshotPair,
        bytes: &[u8],
        manifest: &[u8],
    ) {
        collector
            .verify_pair(pair)
            .expect("SOURCE-RETENTION must preserve the whole unacknowledged pair");
        let entries = collector.ls_tree(&pair.tree).unwrap();
        let source = entries.get(b"a".as_slice()).unwrap();
        // SOURCE-RETENTION preserves exact source bytes and the whole snapshot pair.
        assert_eq!(collector.read_blob(&source.oid).unwrap(), bytes);
        assert_eq!(collector.read_blob(&pair.manifest).unwrap(), manifest);
    }

    fn worker_git(worktree: &Path, args: &[&str]) {
        let status = Command::new("/usr/bin/git")
            .current_dir(worktree)
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_CONFIG_GLOBAL")
            .env_remove("GIT_CONFIG_SYSTEM")
            .env("GIT_AUTHOR_NAME", "OpenKit Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "OpenKit Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .args(args)
            .status()
            .unwrap();
        assert!(status.success(), "{args:?}");
    }

    fn count_files(root: &Path) -> u64 {
        let mut count = 0;
        if !root.exists() {
            return 0;
        }
        for entry in walkdir_files(root) {
            if entry.is_file() {
                count += 1;
            }
        }
        count
    }

    fn walkdir_files(root: &Path) -> Vec<PathBuf> {
        let mut pending = vec![root.to_path_buf()];
        let mut files = Vec::new();
        while let Some(dir) = pending.pop() {
            let entries = match fs::read_dir(&dir) {
                Ok(entries) => entries,
                Err(_) => continue,
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    pending.push(path);
                } else {
                    files.push(path);
                }
            }
        }
        files
    }

    #[test]
    fn git_version_capability_grammar_rejects_untrustworthy_output() {
        for text in [
            "git version 2.55.0",
            "git version 3.1.12.vendor1",
            "git version 2.50.1 (Apple Git-155)",
        ] {
            assert!(well_formed_git_version(text), "{text}");
        }
        for text in [
            "git version",
            "git version 2.55",
            "git version two.55.0",
            "git version 2.55.0\nextra",
            "git version 2.55.0; command",
        ] {
            assert!(!well_formed_git_version(text), "{text}");
        }
    }

    #[test]
    fn startup_admits_a_well_formed_git_version_other_than_the_promoted_pin() {
        use std::os::unix::fs::PermissionsExt;
        let root =
            std::env::temp_dir().join(format!("nanohost-git-capability-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let git = root.join("git");
        fs::write(&git, "#!/bin/sh\nprintf 'git version 2.55.0\\n'\n").unwrap();
        fs::set_permissions(&git, fs::Permissions::from_mode(0o755)).unwrap();
        let result = verify_git_capability(&git);
        fs::remove_dir_all(root).unwrap();
        assert!(
            result.is_ok(),
            "capable Git must not require the promoted package identity"
        );
    }

    #[test]
    fn h1_clean_tree_returns_stable_no_new_head() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"same", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        let delivery = collector.collect(&command_for(&base, &base));
        assert_outcome(
            &delivery,
            &format!(
                r#"{{"requestId":"{}","outcome":"no_new_head","unstable":false}}"#,
                "ab".repeat(32)
            ),
        );
        assert_eq!(collector.state.as_ref().unwrap().head, base);
    }

    #[test]
    fn h1_dirty_tree_returns_candidate() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"before", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        write_file(&fixture.worktree().join("a"), b"after", 0o644);
        let delivery = collector.collect(&command_for(&base, &base));
        let body = candidate(&delivery).body.bytes();
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("diff --git a/a b/a"), "{text}");
        assert!(!text.contains("openkit-full-mode-delta"), "{text}");
        assert!(!candidate(&delivery).unstable);
    }

    #[test]
    fn h1_non_git_tree_scans_without_a_worker_repository() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"plain", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        collector.collect(&command_for(&base, &base));
        assert!(!fixture.worktree().join(".git").exists());
        assert!(!fixture.store().join("head-context").exists());
        assert!(!fixture.store().starts_with(fixture.worktree()));
        assert!(fixture.store().join("git").join("HEAD").is_file());
    }

    #[test]
    fn h1_git_worktree_head_is_context_only() {
        let fixture = Fixture::new();
        fs::create_dir_all(fixture.worktree()).unwrap();
        write_file(&fixture.worktree().join("a"), b"committed", 0o644);
        worker_git(&fixture.worktree(), &["init", "--quiet"]);
        worker_git(&fixture.worktree(), &["add", "a"]);
        worker_git(&fixture.worktree(), &["commit", "--quiet", "-m", "seed"]);
        let before = count_files(&fixture.worktree().join(".git/objects"));
        let head = String::from_utf8(
            Command::new("/usr/bin/git")
                .current_dir(fixture.worktree())
                .args(["rev-parse", "--verify", "HEAD"])
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap();
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        collector.collect(&command_for(&base, &base));
        let stored = fs::read_to_string(fixture.store().join("head-context")).unwrap();
        assert_eq!(stored, head.trim());
        assert_eq!(
            count_files(&fixture.worktree().join(".git/objects")),
            before
        );
    }

    /// The differences that Core reads in its own tests. Core adds up the accepted ones, so it needs
    /// what this collector really sends, and not what a stand-in makes up.
    #[test]
    fn candidates_match_the_ones_that_core_is_tested_with() {
        type State = BTreeMap<&'static str, (&'static str, u32)>;
        let first: State = BTreeMap::from([
            ("docs/changed.md", ("one\n", 0o644)),
            ("docs/early.md", ("early\n", 0o644)),
            ("docs/gone.md", ("gone\n", 0o644)),
            ("docs/kept.md", ("kept\n", 0o644)),
            ("docs/old name.md", ("renamed\n", 0o644)),
            ("docs/private.md", ("private\n", 0o600)),
            ("notes.log", ("notes\n", 0o644)),
            ("run.sh", ("#!/bin/sh\n", 0o644)),
        ]);
        let mut second = first.clone();
        second.remove("docs/early.md");
        second.insert("docs/changed.md", ("two\n", 0o644));
        second.insert("docs/second.md", ("second\n", 0o644));
        let mut now = second.clone();
        now.remove("docs/gone.md");
        now.remove("docs/old name.md");
        now.insert(".gitignore", ("*.log\n", 0o644));
        now.insert("docs/changed.md", ("three\n", 0o644));
        now.insert("docs/new näme.md", ("renamed\n", 0o644));
        now.insert("new/added.md", ("added\n", 0o644));
        now.insert("new/empty.md", ("", 0o644));
        now.insert("run.sh", ("#!/bin/sh\n", 0o755));
        let mut later = now.clone();
        later.insert("docs/last.md", ("last\n", 0o644));
        let mut mode_only = second.clone();
        mode_only.insert("docs/second.md", ("second\n", 0o600));
        mode_only.insert("run.sh", ("#!/bin/sh\n", 0o755));

        // The permissions of the directory `new` change in the last step.
        let write = |root: &Path, state: &State, new_mode: u32| {
            for (path, (text, mode)) in state {
                write_file(&root.join(path), text.as_bytes(), *mode);
                if let Some((directory, _)) = path.rsplit_once('/') {
                    let mode = if directory == "new" { new_mode } else { 0o755 };
                    let mode = fs::Permissions::from_mode(mode);
                    fs::set_permissions(root.join(directory), mode).unwrap();
                }
            }
        };
        let empty = State::new();
        let steps = [
            ("first", &empty, &first, 0o755),
            ("second", &first, &second, 0o755),
            ("before_now", &second, &now, 0o755),
            ("now", &empty, &now, 0o755),
            ("later", &empty, &later, 0o700),
            ("mode_before", &second, &mode_only, 0o755),
            ("mode_after", &empty, &mode_only, 0o755),
        ];
        let sent = steps.map(|(name, before, after, new_mode)| {
            let fixture = Fixture::new();
            let mut collector = fixture.open();
            write(&fixture.worktree(), before, 0o755);
            let base = collector.retain_worktree_as_base();
            for path in before.keys() {
                fs::remove_file(fixture.worktree().join(path)).unwrap();
            }
            write(&fixture.worktree(), after, new_mode);
            let delivery = collector.collect(&command_for(&base, &base));
            let found = candidate(&delivery);
            serde_json::json!({
                "name": name,
                "base": {"tree": base.tree, "manifest": base.manifest},
                "head": {"tree": found.head.tree, "manifest": found.head.manifest},
                "patch": String::from_utf8(found.body.bytes().to_vec()).unwrap(),
            })
        });
        let expected: serde_json::Value = serde_json::from_str(include_str!(
            "../../../nanocore/src/test-support/host-workspace-candidates.json"
        ))
        .unwrap();
        let sent = serde_json::Value::from(sent.to_vec());
        assert!(
            sent == expected,
            "{}",
            serde_json::to_string_pretty(&sent).unwrap()
        );
    }

    #[test]
    fn h1_deletion_is_a_candidate() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"gone", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        fs::remove_file(fixture.worktree().join("a")).unwrap();
        let delivery = collector.collect(&command_for(&base, &base));
        assert!(
            String::from_utf8_lossy(&candidate(&delivery).body.bytes()).contains("deleted file")
        );
    }

    #[test]
    fn h1_mode_only_change_0644_to_0600_is_a_candidate() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"mode", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        fs::set_permissions(
            fixture.worktree().join("a"),
            fs::Permissions::from_mode(0o600),
        )
        .unwrap();
        let delivery = collector.collect(&command_for(&base, &base));
        let found = candidate(&delivery);
        assert_eq!(found.head.tree, base.tree);
        assert_ne!(found.head.manifest, base.manifest);
        assert_eq!(
            found.body.bytes(),
            b"openkit-full-mode-delta\n0644 0600 1 a\n"
        );
    }

    #[test]
    fn h1_symlink_is_recorded_with_its_own_mode() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("realdir/file"), b"inside", 0o644);
        symlink("realdir", fixture.worktree().join("link")).unwrap();
        let mode = fs::symlink_metadata(fixture.worktree().join("link"))
            .unwrap()
            .mode()
            & 0o7777;
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        let paths = manifest_paths(&collector, &base.manifest);
        assert!(paths.contains(&b"link".to_vec()));
        assert!(paths.contains(&b"realdir".to_vec()));
        assert!(paths.contains(&b"realdir/file".to_vec()));
        assert!(!paths.contains(&b"link/file".to_vec()));
        let records = decode_manifest(&collector.read_blob(&base.manifest).unwrap()).unwrap();
        let link_mode = records.iter().find(|(path, _)| path == b"link").unwrap().1;
        assert_eq!(link_mode, mode);
        let listed = collector.ls_tree(&base.tree).unwrap();
        assert_eq!(listed.get(b"link".as_slice()).unwrap().mode, "120000");
        let target = collector
            .read_blob(&listed.get(b"link".as_slice()).unwrap().oid)
            .unwrap();
        assert_eq!(target, b"realdir");
    }

    #[test]
    fn h1_path_with_space_and_embedded_lf_round_trips_manifest() {
        let fixture = Fixture::new();
        let name = "a b\nc";
        write_file(&fixture.worktree().join(name), b"z", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        let bytes = collector.read_blob(&base.manifest).unwrap();
        let records = decode_manifest(&bytes).unwrap();
        assert!(records.iter().any(|(path, _)| path == name.as_bytes()));
        let entries = records
            .iter()
            .map(|(path, mode)| KeptEntry {
                rel: path.clone(),
                kind: EntryKind::File,
                full_mode: *mode,
                blob: None,
            })
            .collect::<Vec<_>>();
        assert_eq!(encode_manifest(&entries), bytes);
    }

    #[test]
    fn h1_manifest_has_no_root_record() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"root", 0o644);
        write_file(&fixture.worktree().join("dir/file"), b"nested", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        let paths = manifest_paths(&collector, &base.manifest);
        assert!(paths.contains(&b"a".to_vec()));
        assert!(paths.contains(&b"dir".to_vec()));
        assert!(paths.contains(&b"dir/file".to_vec()));
        assert!(
            paths
                .iter()
                .all(|path| !path.is_empty() && path != b"." && path != b"..")
        );
        assert!(
            !collector
                .ls_tree(&base.tree)
                .unwrap()
                .contains_key(b"".as_slice())
        );
    }

    #[test]
    fn h1_empty_directory_is_absent() {
        let fixture = Fixture::new();
        fs::create_dir_all(fixture.worktree().join("empty")).unwrap();
        write_file(&fixture.worktree().join("a"), b"file", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        let paths = manifest_paths(&collector, &base.manifest);
        assert_eq!(paths, vec![b"a".to_vec()]);
        assert!(
            !collector
                .ls_tree(&base.tree)
                .unwrap()
                .contains_key(b"empty".as_slice())
        );
    }

    #[test]
    fn h1_ignored_untracked_paths_are_excluded_and_tracked_ignored_paths_stay() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("keep"), b"keep", 0o644);
        write_file(&fixture.worktree().join("secret"), b"secret", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        write_file(
            &fixture.worktree().join(".gitignore"),
            b"secret\nignored-new\n",
            0o644,
        );
        write_file(&fixture.worktree().join("ignored-new"), b"new", 0o644);
        let delivery = collector.collect(&command_for(&base, &base));
        let head = candidate(&delivery).head.clone();
        let paths = manifest_paths(&collector, &head.manifest);
        assert!(paths.contains(&b"secret".to_vec()));
        assert!(paths.contains(&b"keep".to_vec()));
        assert!(paths.contains(&b".gitignore".to_vec()));
        assert!(!paths.contains(&b"ignored-new".to_vec()));
        let again = collector.collect(&command_for(&base, &head));
        assert_outcome(
            &again,
            &format!(
                r#"{{"requestId":"{}","outcome":"no_new_head","unstable":false}}"#,
                "ab".repeat(32)
            ),
        );
        assert!(
            !manifest_paths(&collector, &collector.state.as_ref().unwrap().head.manifest)
                .contains(&b"ignored-new".to_vec())
        );
    }

    #[test]
    fn h1_scans_that_differ_mark_unstable() {
        let fixture = Fixture::new();
        let file = fixture.worktree().join("a");
        write_file(&file, b"0", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        let delivery = collector.collect_between(&command_for(&base, &base), || {
            write_file(&file, b"1", 0o644);
        });
        let found = candidate(&delivery);
        assert!(found.unstable);
        assert_ne!(found.head, base);
        let paths = decode_manifest(&collector.read_blob(&found.head.manifest).unwrap()).unwrap();
        assert_eq!(paths[0].1, 0o644);
        let blob = collector
            .read_blob(
                &collector
                    .ls_tree(&found.head.tree)
                    .unwrap()
                    .get(b"a".as_slice())
                    .unwrap()
                    .oid,
            )
            .unwrap();
        assert_eq!(blob, b"1");
    }

    #[test]
    fn h1_two_mode_only_scans_record_the_second_mode() {
        let fixture = Fixture::new();
        let file = fixture.worktree().join("a");
        write_file(&file, b"mode", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        let delivery = collector.collect_between(&command_for(&base, &base), || {
            fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
        });
        let found = candidate(&delivery);
        assert!(found.unstable);
        assert_eq!(found.head.tree, base.tree);
        let records = decode_manifest(&collector.read_blob(&found.head.manifest).unwrap()).unwrap();
        assert_eq!(records, vec![(b"a".to_vec(), 0o600)]);
    }

    #[test]
    fn h1_unstable_return_to_previous_mode_is_no_new_head() {
        let fixture = Fixture::new();
        let file = fixture.worktree().join("a");
        write_file(&file, b"mode", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
        let delivery = collector.collect_between(&command_for(&base, &base), || {
            fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
        });
        assert_outcome(
            &delivery,
            &format!(
                r#"{{"requestId":"{}","outcome":"no_new_head","unstable":true}}"#,
                "ab".repeat(32)
            ),
        );
        assert_eq!(
            collector.state.as_ref().unwrap().head.manifest,
            base.manifest
        );
        let transient = collector.object_id(b"0600 1 a\n");
        assert!(!collector.object_exists(&transient), "{transient}");
        assert!(collector.object_exists(&base.manifest));
    }

    #[test]
    fn h1_runtime_env_sentinel_in_a_binary_file_is_a_hit() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"safe", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        let sentinel = "OPENKIT_H1_RUNTIME_ENV_SENTINEL";
        let mut bytes = vec![0xff, 0xfe];
        bytes.extend_from_slice(sentinel.as_bytes());
        bytes.push(0);
        write_file(&fixture.worktree().join("a"), &bytes, 0o644);
        let mut command = command_for(&base, &base);
        command.runtime_env = vec![sentinel.to_string()];
        let blob = collector.object_id(&bytes);
        let delivery = collector.collect(&command);
        assert_outcome(
            &delivery,
            &format!(
                r#"{{"requestId":"{}","outcome":"credential_hit","file":"a"}}"#,
                "ab".repeat(32)
            ),
        );
        assert!(!collector.object_exists(&blob), "{blob}");
        assert_eq!(collector.state.as_ref().unwrap().head, base);
    }

    #[test]
    fn h1_loopback_window_inside_a_longer_run_is_a_hit() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"safe", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        let secret = "A".repeat(LOOPBACK_WINDOW_BYTES);
        let digest = format!("{:x}", Sha256::digest(secret.as_bytes()));
        let body = format!("B{secret}C");
        write_file(&fixture.worktree().join("a"), body.as_bytes(), 0o644);
        let mut command = command_for(&base, &base);
        command.loopback_digests = [digest, "fedcba9876543210".repeat(4)];
        let delivery = collector.collect(&command);
        assert_outcome(
            &delivery,
            &format!(
                r#"{{"requestId":"{}","outcome":"credential_hit","file":"a"}}"#,
                "ab".repeat(32)
            ),
        );
        assert!(!collector.object_exists(&collector.object_id(body.as_bytes())));
        assert_eq!(collector.state.as_ref().unwrap().head, base);
    }

    #[test]
    fn h1_credential_hit_deletes_scan_objects_and_does_not_advance() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"before", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        write_file(&fixture.worktree().join("a"), b"TOKEN-VALUE", 0o644);
        let mut command = command_for(&base, &base);
        command.runtime_env = vec!["TOKEN-VALUE".to_string()];
        let new_blob = collector.object_id(b"TOKEN-VALUE");
        let delivery = collector.collect(&command);
        assert_outcome(
            &delivery,
            &format!(
                r#"{{"requestId":"{}","outcome":"credential_hit","file":"a"}}"#,
                "ab".repeat(32)
            ),
        );
        assert!(!collector.object_exists(&new_blob));
        assert!(collector.object_exists(&base.tree));
        assert!(collector.object_exists(&base.manifest));
        assert_eq!(collector.state.as_ref().unwrap().head, base);
    }

    #[test]
    fn h1_private_store_survives_reopen() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"0", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        write_file(&fixture.worktree().join("a"), b"1", 0o644);
        let delivery = collector.collect(&command_for(&base, &base));
        let head = candidate(&delivery).head.clone();
        drop(collector);
        let mut reopened = fixture.open();
        assert_eq!(reopened.state.as_ref().unwrap().head, base);
        assert_eq!(reopened.state.as_ref().unwrap().accepted, base);
        assert_eq!(
            reopened.state.as_ref().unwrap().unacknowledged.as_ref(),
            Some(&head)
        );
        assert_eq!(reopened.object_type(&head.tree).unwrap(), "tree");
        assert_eq!(reopened.object_type(&head.manifest).unwrap(), "blob");
        let again = reopened.collect(&command_for(&base, &head));
        assert_outcome(
            &again,
            &format!(
                r#"{{"requestId":"{}","outcome":"no_new_head","unstable":false}}"#,
                "ab".repeat(32)
            ),
        );
        assert_eq!(reopened.state.as_ref().unwrap().head, head);
        assert!(reopened.state.as_ref().unwrap().unacknowledged.is_none());
        assert!(reopened.object_exists(&head.tree));
        assert!(reopened.object_exists(&base.manifest));
    }

    #[test]
    fn h1_first_link_from_accepted_base() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"base", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        write_file(&fixture.worktree().join("b"), b"added", 0o644);
        let delivery = collector.collect(&command_for(&base, &base));
        let text = String::from_utf8_lossy(&candidate(&delivery).body.bytes()).into_owned();
        assert!(text.contains("diff --git a/b b/b"), "{text}");
        assert!(text.contains("---- 0644 1 b\n"), "{text}");
    }

    #[test]
    fn h1_base_mismatch_does_not_advance() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"0", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        write_file(&fixture.worktree().join("a"), b"1", 0o644);
        let delivery = collector.collect(&command_for(&base, &base));
        let head = candidate(&delivery).head.clone();
        let again = collector.collect(&command_for(&base, &base));
        let repeated = candidate(&again);
        assert_eq!(repeated.previous_head, base);
        assert_eq!(collector.state.as_ref().unwrap().head, base);
        assert_eq!(
            collector.state.as_ref().unwrap().unacknowledged.as_ref(),
            Some(&head)
        );
        assert!(collector.object_exists(&base.tree));
        assert!(collector.object_exists(&head.tree));
    }

    /// Core gave up an answer and recorded the files as not collected. The next Worker went on from them.
    #[test]
    fn h1_files_are_collected_after_core_gave_up_an_answer() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"0", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        write_file(&fixture.worktree().join("a"), b"1", 0o644);
        write_file(&fixture.worktree().join("first"), b"FIRST_WORKER", 0o644);
        let given_up = candidate(&collector.collect(&command_for(&base, &base)))
            .head
            .clone();
        drop(collector);

        write_file(&fixture.worktree().join("a"), b"2", 0o644);
        let mut collector = fixture.open();
        let mut next = command_for(&base, &base);
        next.request_id = "cd".repeat(32);
        next.collection_id = "collect.2".into();
        let delivery = collector.collect(&next);
        let answer = candidate(&delivery);
        assert_eq!(answer.previous_head, base);
        assert_eq!(answer.accepted_base, base);
        assert_ne!(answer.head, given_up);
        // The answer has the changes of both Workers.
        let body = rendered(&delivery);
        assert!(body.contains("FIRST_WORKER"), "{body}");
        let head = answer.head.clone();
        assert!(!collector.object_exists(&given_up.tree));

        // Core records this one, and the chain goes on from it.
        drop(collector);
        let mut collector = fixture.open();
        assert_retained_source(&collector, &head, b"2", b"0644 1 a\n0644 5 first\n");
        assert_outcome(
            &collector.collect(&command_for(&base, &head)),
            &format!(
                r#"{{"requestId":"{}","outcome":"no_new_head","unstable":false}}"#,
                "ab".repeat(32)
            ),
        );
        assert_eq!(collector.state.as_ref().unwrap().head, head);
        assert!(collector.state.as_ref().unwrap().unacknowledged.is_none());
    }

    /// A restored Workspace names the base of its backup after the Host pruned it; Core falls back to the empty directory.
    #[test]
    fn h1_files_are_collected_after_a_restore_named_an_earlier_base() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"0\n", 0o644);
        write_file(&fixture.worktree().join("kept"), b"KEEP\n", 0o644);
        let mut collector = fixture.open();
        let backup = collector.retain_worktree_as_base();

        write_file(&fixture.worktree().join("a"), b"1\n", 0o644);
        let accepted = candidate(&collector.collect(&command_for(&backup, &backup)))
            .head
            .clone();
        write_file(&fixture.worktree().join("a"), b"2\n", 0o644);
        let _ = candidate(&collector.collect(&command_for(&accepted, &accepted)));
        assert!(!collector.object_exists(&backup.tree));

        drop(collector);
        let mut collector = fixture.open();
        assert_outcome(
            &collector.collect(&command_for(&backup, &backup)),
            &format!(
                r#"{{"requestId":"{}","outcome":"recovery_required","cause":"accepted_base_unknown"}}"#,
                "ab".repeat(32)
            ),
        );

        let empty = SnapshotPair {
            tree: EMPTY_TREE_OID.to_string(),
            manifest: EMPTY_MANIFEST_OID.to_string(),
        };
        drop(collector);
        let mut collector = fixture.open();
        let mut reset_cmd = command_for(&empty, &empty);
        reset_cmd.request_id = "cd".repeat(32);
        reset_cmd.collection_id = "collect.reset".into();
        let delivery = collector.collect(&reset_cmd);
        let answer = candidate(&delivery);
        assert_eq!(answer.accepted_base, empty);
        assert_eq!(answer.previous_head, empty);
        let body = rendered(&delivery);
        assert!(body.contains("+2\n"), "{body}");
        assert!(body.contains("+KEEP\n"), "{body}");
        let head = answer.head.clone();

        drop(collector);
        let mut collector = fixture.open();
        assert!(collector.object_exists(&empty.manifest));
        assert!(collector.object_exists(&head.tree));
        assert_outcome(
            &collector.collect(&command_for(&empty, &head)),
            &format!(
                r#"{{"requestId":"{}","outcome":"no_new_head","unstable":false}}"#,
                "ab".repeat(32)
            ),
        );

        drop(collector);
        let mut collector = fixture.open();
        write_file(&fixture.worktree().join("a"), b"3\n", 0o644);
        let mut later_cmd = command_for(&head, &head);
        later_cmd.request_id = "ef".repeat(32);
        later_cmd.collection_id = "collect.later".into();
        let later = collector.collect(&later_cmd);
        let later_answer = candidate(&later);
        assert_eq!(later_answer.accepted_base, head);
        let later_body = rendered(&later);
        assert!(later_body.contains("-2\n"), "{later_body}");
        assert!(later_body.contains("+3\n"), "{later_body}");
        assert!(!later_body.contains("KEEP"), "{later_body}");
    }

    #[test]
    fn h1_empty_directory_base_handles_emptied_worktree_and_keeps_corrupt_objects_closed() {
        let empty = SnapshotPair {
            tree: EMPTY_TREE_OID.to_string(),
            manifest: EMPTY_MANIFEST_OID.to_string(),
        };
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"1\n", 0o644);
        let mut collector = fixture.open();
        let _ = collector.retain_worktree_as_base();
        fs::remove_file(fixture.worktree().join("a")).unwrap();

        drop(collector);
        let mut collector = fixture.open();
        assert!(!collector.object_exists(&empty.manifest));
        assert_outcome(
            &collector.collect(&command_for(&empty, &empty)),
            &format!(
                r#"{{"requestId":"{}","outcome":"no_new_head","unstable":false}}"#,
                "ab".repeat(32)
            ),
        );
        assert_eq!(collector.state.as_ref().unwrap().accepted, empty);
        assert_eq!(collector.state.as_ref().unwrap().head, empty);

        drop(collector);
        let mut collector = fixture.open();
        write_file(&fixture.worktree().join("b"), b"NEW\n", 0o644);
        let mut next = command_for(&empty, &empty);
        next.request_id = "cd".repeat(32);
        next.collection_id = "collect.after-empty".into();
        let delivery = collector.collect(&next);
        assert!(rendered(&delivery).contains("+NEW\n"));

        // Corrupt on-disk empty manifest must still fail closed rather than be silently replaced.
        let corrupt = Fixture::new();
        fs::create_dir_all(corrupt.worktree()).unwrap();
        let mut collector = corrupt.open();
        let fanout = collector
            .git
            .dir
            .join("objects")
            .join(&EMPTY_MANIFEST_OID[..2]);
        fs::create_dir_all(&fanout).unwrap();
        fs::write(fanout.join(&EMPTY_MANIFEST_OID[2..]), b"corrupt-object").unwrap();
        assert_outcome(
            &collector.collect(&command_for(&empty, &empty)),
            &format!(
                r#"{{"requestId":"{}","outcome":"recovery_required","cause":"accepted_base_unknown"}}"#,
                "ab".repeat(32)
            ),
        );
    }

    #[test]
    fn h1_unknown_base_objects_fail_closed() {
        let fixture = Fixture::new();
        fs::create_dir_all(fixture.worktree()).unwrap();
        let mut collector = fixture.open();
        let missing = SnapshotPair {
            tree: "0123456789abcdef0123456789abcdef01234567".to_string(),
            manifest: "89abcdef0123456789abcdef0123456789abcdef".to_string(),
        };
        let delivery = collector.collect(&command_for(&missing, &missing));
        assert_outcome(
            &delivery,
            &format!(
                r#"{{"requestId":"{}","outcome":"recovery_required","cause":"accepted_base_unknown"}}"#,
                "ab".repeat(32)
            ),
        );
        assert!(collector.state.is_none());
        assert!(!fixture.store().join("state").exists());
    }

    #[test]
    fn h1_empty_candidate_advances_without_a_body() {
        let fixture = Fixture::new();
        let file = fixture.worktree().join("a");
        write_file(&file, b"0", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        write_file(&file, b"1", 0o644);
        let advanced = collector.collect(&command_for(&base, &base));
        let previous = candidate(&advanced).head.clone();
        write_file(&file, b"0", 0o644);
        let delivery = collector.collect(&command_for(&base, &previous));
        let unstable = "false";
        let expected = format!(
            r#"{{"requestId":"{}","outcome":"empty","head":{{"tree":"{}","manifest":"{}"}},"previousHead":{{"tree":"{}","manifest":"{}"}},"acceptedBase":{{"tree":"{}","manifest":"{}"}},"unstable":{unstable}}}"#,
            "ab".repeat(32),
            base.tree,
            base.manifest,
            previous.tree,
            previous.manifest,
            base.tree,
            base.manifest
        );
        assert_outcome(&delivery, &expected);
        assert_eq!(collector.state.as_ref().unwrap().head, previous);
        assert_eq!(
            collector.state.as_ref().unwrap().unacknowledged.as_ref(),
            Some(&base)
        );
    }

    fn valid_command() -> serde_json::Value {
        let pair = json!({"tree": "0123456789abcdef0123456789abcdef01234567", "manifest": "89abcdef0123456789abcdef0123456789abcdef"});
        json!({
            "requestId": "ab".repeat(32),
            "storageRef": "storage-one",
            "scopeDigest": format!("sha256:{}", "b".repeat(64)),
            "attachmentGeneration": 1,
            "sandboxId": "sandbox-one",
            "mode": "capture",
            "workSlot": "slotA",
            "collectionId": "collect.1",
            "acceptedBase": pair.clone(),
            "previousHead": pair,
            "checkValues": {
                "runtimeEnv": ["VALUE"],
                "loopbackDigests": ["0123456789abcdef".repeat(4), "fedcba9876543210".repeat(4)]
            }
        })
    }

    #[test]
    fn h1_command_validation_failures() {
        let reject = |value: serde_json::Value| {
            let bytes = serde_json::to_vec(&value).unwrap();
            assert!(validate_collect_command(&bytes).is_err(), "{value}");
        };
        for key in [
            "requestId",
            "workSlot",
            "collectionId",
            "acceptedBase",
            "previousHead",
            "checkValues",
        ] {
            let mut value = valid_command();
            value.as_object_mut().unwrap().remove(key);
            reject(value);
        }
        let mut baseline = valid_command();
        baseline["mode"] = json!("baseline");
        baseline["previousHead"] = json!(null);
        reject(baseline);
        let mut bad_storage = valid_command();
        bad_storage["storageRef"] = json!(" storage-one");
        reject(bad_storage);
        let mut bad_sandbox = valid_command();
        bad_sandbox["sandboxId"] = json!("a".repeat(513));
        reject(bad_sandbox);
        let mut bad_request = valid_command();
        bad_request["requestId"] = json!("A".repeat(64));
        reject(bad_request);
        let mut bad_hex = valid_command();
        bad_hex["acceptedBase"]["tree"] = json!("0123456789ABCDEF0123456789abcdef01234567");
        reject(bad_hex);
        let mut short_hex = valid_command();
        short_hex["previousHead"]["manifest"] = json!("89abcdef0123456789abcdef0123456789abcde");
        reject(short_hex);
        let mut long_hex = valid_command();
        long_hex["acceptedBase"]["tree"] = json!("ab".repeat(32));
        reject(long_hex);
        let mut inner = valid_command();
        inner["acceptedBase"]["extra"] = json!(1);
        let accepted = validate_collect_command(&serde_json::to_vec(&inner).unwrap()).unwrap();
        assert_eq!(
            accepted.accepted_base.tree,
            "0123456789abcdef0123456789abcdef01234567"
        );
        let mut checks = valid_command();
        checks["checkValues"]["extra"] = json!(true);
        assert!(validate_collect_command(&serde_json::to_vec(&checks).unwrap()).is_ok());
        let mut empty_env = valid_command();
        empty_env["checkValues"]["runtimeEnv"] = json!([""]);
        reject(empty_env);
        let mut nul_env = valid_command();
        nul_env["checkValues"]["runtimeEnv"] = json!(["a\u{0}b"]);
        reject(nul_env);
        let mut too_many = valid_command();
        too_many["checkValues"]["runtimeEnv"] = json!(
            (0..129)
                .map(|index| format!("v{index}"))
                .collect::<Vec<_>>()
        );
        reject(too_many);
        let mut too_long = valid_command();
        too_long["checkValues"]["runtimeEnv"] = json!(["a".repeat(65537)]);
        reject(too_long);
        let mut admitted = valid_command();
        admitted["checkValues"]["runtimeEnv"] = json!(["a".repeat(4097)]);
        assert!(validate_collect_command(&serde_json::to_vec(&admitted).unwrap()).is_ok());
        let mut one_digest = valid_command();
        one_digest["checkValues"]["loopbackDigests"] = json!(["0123456789abcdef".repeat(4)]);
        reject(one_digest);
        let mut upper_digest = valid_command();
        upper_digest["checkValues"]["loopbackDigests"][0] =
            json!("0123456789ABCDEF0123456789abcdef0123456789abcdef0123456789abcdef");
        reject(upper_digest);
        let mut prefixed = valid_command();
        prefixed["checkValues"]["loopbackDigests"][0] =
            json!(format!("sha256:{}", "ab".repeat(32)));
        reject(prefixed);
        reject(json!([1, 2]));
        reject(json!(null));
        let mut bad_slot = valid_command();
        bad_slot["workSlot"] = json!("../slot");
        reject(bad_slot);
        let mut empty_collection = valid_command();
        empty_collection["collectionId"] = json!("");
        reject(empty_collection);
        let mut oversized = vec![b' '; crate::contract::NANOHOST_CONTROL_IN_FLIGHT_BYTES + 1];
        oversized[0] = b'{';
        assert!(validate_collect_command(&oversized).is_err());
        let mut boundary = valid_command();
        boundary["checkValues"]["runtimeEnv"] = json!(["a".repeat(65536)]);
        assert!(validate_collect_command(&serde_json::to_vec(&boundary).unwrap()).is_ok());
        let mut wide = valid_command();
        wide["checkValues"]["runtimeEnv"] = json!(
            (0..128)
                .map(|index| format!("v{index}"))
                .collect::<Vec<_>>()
        );
        assert!(validate_collect_command(&serde_json::to_vec(&wide).unwrap()).is_ok());
        let mut same_digests = valid_command();
        let digest = "0123456789abcdef".repeat(4);
        same_digests["checkValues"]["loopbackDigests"] = json!([digest.clone(), digest]);
        assert!(validate_collect_command(&serde_json::to_vec(&same_digests).unwrap()).is_ok());
        let raw = serde_json::to_string(&valid_command()).unwrap();
        let duplicated = raw.replacen("\"workSlot\"", "\"workSlot\":\"slotA\",\"workSlot\"", 1);
        assert!(validate_collect_command(duplicated.as_bytes()).is_err());
        let escaped = raw.replacen(
            "\"workSlot\"",
            "\"work\\u0053lot\":\"slotB\",\"workSlot\"",
            1,
        );
        assert!(validate_collect_command(escaped.as_bytes()).is_err());
        let unknown = raw.replacen('{', "{\"extra\":1,\"extra\":2,", 1);
        let parsed = validate_collect_command(unknown.as_bytes()).unwrap();
        let plain =
            validate_collect_command(&serde_json::to_vec(&valid_command()).unwrap()).unwrap();
        assert!(parsed == plain);
    }

    #[test]
    fn h1_unknown_command_member_is_ignored() {
        let mut extra = valid_command();
        extra["bytes"] = json!("ignored");
        extra["operation"] = json!("sandbox.delete");
        extra["authorization"] = json!("raw");
        let with_extra = validate_collect_command(&serde_json::to_vec(&extra).unwrap()).unwrap();
        let plain =
            validate_collect_command(&serde_json::to_vec(&valid_command()).unwrap()).unwrap();
        assert!(with_extra == plain);
    }

    #[test]
    fn h1_execute_invalid_command_is_effect_failed() {
        let fixture = Fixture::new();
        let request_id = "ab".repeat(32);
        assert!(validate_collect_value(&json!({})).is_err());
        let delivery = effect_failed(&request_id, "command invalid");
        assert_outcome(
            &delivery,
            &format!(r#"{{"requestId":"{request_id}","outcome":"effect_failed"}}"#),
        );
        assert!(!fixture.store().exists());
    }

    #[test]
    fn h1_malformed_manifest_does_not_advance() {
        let fixture = Fixture::new();
        fs::create_dir_all(fixture.worktree()).unwrap();
        let mut collector = fixture.open();
        let empty = collector.mktree(b"").unwrap();
        let garbage = collector.install_unverified(&empty, b"this is not a manifest\n");
        let delivery = collector.collect(&command_for(&garbage, &garbage));
        assert_outcome(
            &delivery,
            &format!(
                r#"{{"requestId":"{}","outcome":"recovery_required","cause":"malformed_manifest"}}"#,
                "ab".repeat(32)
            ),
        );
        assert_eq!(collector.state.as_ref().unwrap().head, garbage);
        let blob = collector.write_blob(b"a").unwrap();
        let mut payload = Vec::new();
        push_mktree(&mut payload, "100644", "blob", &blob, b"a");
        push_mktree(&mut payload, "100644", "blob", &blob, b"b");
        let tree = collector.mktree(&payload).unwrap();
        let unsorted = collector.install_unverified(&tree, b"0644 1 b\n0644 1 a\n");
        let delivery = collector.collect(&command_for(&unsorted, &unsorted));
        assert_outcome(
            &delivery,
            &format!(
                r#"{{"requestId":"{}","outcome":"recovery_required","cause":"malformed_manifest"}}"#,
                "ab".repeat(32)
            ),
        );
        assert_eq!(collector.state.as_ref().unwrap().head, unsorted);
    }

    #[test]
    fn h1_unsafe_path_manifest_does_not_advance() {
        let fixture = Fixture::new();
        fs::create_dir_all(fixture.worktree()).unwrap();
        let mut collector = fixture.open();
        let empty = collector.mktree(b"").unwrap();
        let installed = collector.install_unverified(&empty, b"0644 4 ../x\n");
        let delivery = collector.collect(&command_for(&installed, &installed));
        assert_outcome(
            &delivery,
            &format!(
                r#"{{"requestId":"{}","outcome":"recovery_required","cause":"unsafe_path"}}"#,
                "ab".repeat(32)
            ),
        );
        assert_eq!(collector.state.as_ref().unwrap().head, installed);
    }

    #[test]
    fn h1_tree_manifest_disagreement_does_not_advance() {
        let fixture = Fixture::new();
        fs::create_dir_all(fixture.worktree()).unwrap();
        let mut collector = fixture.open();
        let blob = collector.write_blob(b"a").unwrap();
        let mut payload = Vec::new();
        push_mktree(&mut payload, "100644", "blob", &blob, b"a");
        let tree = collector.mktree(&payload).unwrap();
        let installed = collector.install_unverified(&tree, b"0644 5 other\n");
        let delivery = collector.collect(&command_for(&installed, &installed));
        assert_outcome(
            &delivery,
            &format!(
                r#"{{"requestId":"{}","outcome":"recovery_required","cause":"tree_manifest_disagreement"}}"#,
                "ab".repeat(32)
            ),
        );
        assert_eq!(collector.state.as_ref().unwrap().head, installed);
    }

    #[test]
    fn h1_candidate_headers_bind_the_pair_digest_and_length() {
        let pair = |tree: &str, manifest: &str| SnapshotPair {
            tree: tree.to_string(),
            manifest: manifest.to_string(),
        };
        let body = b"patch-bytes".to_vec();
        let delivery = WorkspaceCollectDelivery::Candidate(WorkspaceCandidate {
            request_id: "ab".repeat(32),
            head: pair(
                "0123456789abcdef0123456789abcdef01234567",
                "89abcdef0123456789abcdef0123456789abcdef",
            ),
            previous_head: pair(
                "1111111111111111111111111111111111111111",
                "2222222222222222222222222222222222222222",
            ),
            accepted_base: pair(
                "3333333333333333333333333333333333333333",
                "4444444444444444444444444444444444444444",
            ),
            unstable: true,
            body: CandidateBody::fixture(body.clone()),
        });
        let headers = delivery_headers(&delivery);
        let value = |name| {
            headers
                .iter()
                .find(|header| header.name == name)
                .unwrap()
                .value
                .clone()
        };
        assert_eq!(value("content-type"), "application/octet-stream");
        assert_eq!(value("content-length"), body.len().to_string());
        assert_eq!(value("x-openkit-request-id"), "ab".repeat(32));
        assert_eq!(
            value("x-openkit-head"),
            "0123456789abcdef0123456789abcdef01234567 89abcdef0123456789abcdef0123456789abcdef"
        );
        assert_eq!(
            value("x-openkit-previous-head"),
            "1111111111111111111111111111111111111111 2222222222222222222222222222222222222222"
        );
        assert_eq!(
            value("x-openkit-accepted-base"),
            "3333333333333333333333333333333333333333 4444444444444444444444444444444444444444"
        );
        assert_eq!(value("x-openkit-unstable"), "true");
        assert_eq!(
            value("x-openkit-sha256"),
            format!("sha256:{:x}", Sha256::digest(&body))
        );
        assert_eq!(value("x-openkit-byte-length"), body.len().to_string());
        assert_eq!(headers.len(), 9);
    }

    #[test]
    fn h1_r1_parent_symlink_escape_is_not_a_slot() {
        let fixture = Fixture::new();
        let outside = fixture.root.join("outside");
        fs::create_dir_all(outside.join("slotA")).unwrap();
        write_file(&outside.join("slotA").join("a"), b"OUTSIDE_SENTINEL", 0o644);
        let vol = fixture.root.join("volumes/stor/volumes/vol");
        fs::create_dir_all(&vol).unwrap();
        symlink(&outside, vol.join("worktrees")).unwrap();
        assert!(
            openat_dir(&open_nofollow_dir(&vol).unwrap(), "worktrees").is_err(),
            "a symlinked worktrees parent must not authorize an outside slot"
        );
    }

    #[test]
    fn h1_r1_root_swap_does_not_read_outside() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"INSIDE", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        let displaced = fixture.root.join("displaced");
        fs::rename(fixture.worktree(), &displaced).unwrap();
        let outside = fixture.root.join("outside");
        write_file(&outside.join("a"), b"OUTSIDE_SENTINEL", 0o644);
        symlink(&outside, fixture.worktree()).unwrap();
        let delivery = collector.collect(&command_for(&base, &base));
        let rendered = match &delivery {
            WorkspaceCollectDelivery::Candidate(candidate) => {
                String::from_utf8_lossy(&candidate.body.bytes()).into_owned()
            }
            WorkspaceCollectDelivery::Json { body, .. } => {
                String::from_utf8_lossy(body).into_owned()
            }
        };
        assert!(
            !rendered.contains("OUTSIDE_SENTINEL"),
            "root replacement was followed: {rendered}"
        );
    }

    #[test]
    fn h1_r2_lost_result_retains_exact_pair_until_core_names_it() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"B", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        write_file(&fixture.worktree().join("a"), b"H", 0o600);
        let command = command_for(&base, &base);
        let first = collector.collect(&command);
        let produced = candidate(&first).head.clone();
        let original_body = candidate(&first).body.bytes();
        drop(first);
        drop(collector);

        // A lost Core ACK leaves its supplied cursor at B. Reopen is not an ACK.
        let mut reopened = fixture.open();
        reopened.prune().unwrap();
        assert_retained_source(&reopened, &produced, b"H", b"0600 1 a\n");
        let retry = reopened.collect(&command);
        let repeated = candidate(&retry);
        assert_eq!(repeated.head, produced);
        assert_eq!(repeated.previous_head, base);
        assert_eq!(repeated.accepted_base, base);
        assert_eq!(repeated.body.bytes(), original_body);
        drop(retry);

        // A capture that ends before its publication changes nothing.
        write_file(&fixture.worktree().join("a"), b"C", 0o640);
        let mut unnamed = command.clone();
        unnamed.request_id = "cd".repeat(32);
        unnamed.collection_id = "collect.2".into();
        reopened.hooks.fail_publish_at = Some(reopened.hooks.publish_count + 2);
        assert_outcome(
            &reopened.collect(&unnamed),
            &failed_json().replace(&"ab".repeat(32), &unnamed.request_id),
        );
        reopened.prune().unwrap();
        assert_retained_source(&reopened, &produced, b"H", b"0600 1 a\n");
        drop(reopened);

        let mut reopened = fixture.open();
        reopened.prune().unwrap();
        assert_retained_source(&reopened, &produced, b"H", b"0600 1 a\n");
        assert_eq!(reopened.state.as_ref().unwrap().head, base);
        assert_eq!(
            reopened.state.as_ref().unwrap().unacknowledged.as_ref(),
            Some(&produced)
        );

        // Core names H, so H is its cursor and C comes next.
        let next = reopened.collect(&command_for(&base, &produced));
        let successor = candidate(&next).head.clone();
        assert_eq!(candidate(&next).previous_head, produced);
        assert_ne!(successor, produced);
        drop(next);
        reopened.prune().unwrap();
        assert_retained_source(&reopened, &produced, b"H", b"0600 1 a\n");
        assert_retained_source(&reopened, &successor, b"C", b"0640 1 a\n");
        let acknowledged = reopened.collect(&command_for(&base, &successor));
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&acknowledged.body()).unwrap()["outcome"],
            "no_new_head"
        );
        drop(reopened);
        let reopened = fixture.open();
        assert_eq!(reopened.state.as_ref().unwrap().head, successor);
        assert!(reopened.state.as_ref().unwrap().unacknowledged.is_none());
        assert_retained_source(&reopened, &successor, b"C", b"0640 1 a\n");
    }

    #[test]
    fn h1_r4_cumulative_candidate_checks_old_side_bytes() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"0", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        write_file(&fixture.worktree().join("a"), b"NEW_BINDING_SECRET", 0o644);
        let first = collector.collect(&command_for(&base, &base));
        let head = candidate(&first).head.clone();
        write_file(&fixture.worktree().join("b"), b"only-b", 0o644);
        let mut command = command_for(&base, &head);
        command.runtime_env = vec!["NEW_BINDING_SECRET".to_string()];
        let delivery = collector.collect(&command);
        match &delivery {
            WorkspaceCollectDelivery::Json { body, .. } => {
                assert!(
                    String::from_utf8_lossy(body).contains("credential_hit"),
                    "cumulative old-side bytes must hit, got {}",
                    String::from_utf8_lossy(body)
                );
            }
            WorkspaceCollectDelivery::Candidate(found) => {
                let text = String::from_utf8_lossy(&found.body.bytes()).into_owned();
                assert!(
                    !text.contains("NEW_BINDING_SECRET"),
                    "candidate published a current check value: {text}"
                );
            }
        }
        assert!(collector.object_exists(&base.tree));
        assert!(collector.object_exists(&head.tree));
    }

    fn recovery(cause: &str) -> String {
        format!(
            r#"{{"requestId":"{}","outcome":"recovery_required","cause":"{cause}"}}"#,
            "ab".repeat(32)
        )
    }

    fn failed_json() -> String {
        format!(
            r#"{{"requestId":"{}","outcome":"effect_failed"}}"#,
            "ab".repeat(32)
        )
    }

    fn rendered(delivery: &WorkspaceCollectDelivery) -> String {
        String::from_utf8_lossy(&delivery.body()).into_owned()
    }

    struct ClearEnv(&'static str);

    impl Drop for ClearEnv {
        fn drop(&mut self) {
            unsafe { std::env::remove_var(self.0) };
        }
    }

    fn make_fifo(path: &Path) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        let name = CString::new(path.to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o644) }, 0, "{path:?}");
    }

    fn unstick_fifo(path: PathBuf) {
        thread::spawn(move || {
            let name = CString::new(path.to_str().unwrap()).unwrap();
            for _ in 0..40 {
                thread::sleep(Duration::from_millis(25));
                let fd = unsafe { libc::open(name.as_ptr(), libc::O_WRONLY | libc::O_NONBLOCK) };
                if fd >= 0 {
                    unsafe { libc::close(fd) };
                    break;
                }
            }
        });
    }

    fn swap_once(flag: &AtomicBool, swap: impl FnOnce()) {
        if !flag.swap(true, Ordering::Relaxed) {
            swap();
        }
    }

    #[test]
    fn h1_r1_leaf_substitution_after_open_keeps_the_original_bytes() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"leaf", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        let original = collector.object_id(b"leaf");
        let swapped = collector.object_id(b"SWAPPED_LEAF");
        let file = fixture.worktree().join("a");
        let parked = fixture.root.join("parked-leaf");
        let sentinel = fixture.root.join("sentinel-leaf");
        write_file(&sentinel, b"SWAPPED_LEAF", 0o644);
        let once = AtomicBool::new(false);
        let swapped_during_first_scan = Arc::new(AtomicBool::new(false));
        let swapped_flag = Arc::clone(&swapped_during_first_scan);
        collector.hooks.before_file_read = Some(Box::new(move || {
            swap_once(&once, || {
                fs::rename(&file, &parked).unwrap();
                fs::copy(&sentinel, &file).unwrap();
                swapped_flag.store(true, Ordering::Relaxed);
            });
        }));
        let file = fixture.worktree().join("a");
        let parked = fixture.root.join("parked-leaf");
        let restored_between_scans = AtomicBool::new(false);
        let delivery = collector.collect_between(&command_for(&base, &base), || {
            if sentinel_replaced(&file) {
                fs::remove_file(&file).unwrap();
                fs::rename(&parked, &file).unwrap();
                restored_between_scans.store(true, Ordering::Relaxed);
            }
        });
        assert_outcome(
            &delivery,
            &format!(
                r#"{{"requestId":"{}","outcome":"no_new_head","unstable":false}}"#,
                "ab".repeat(32)
            ),
        );
        assert!(swapped_during_first_scan.load(Ordering::Relaxed));
        assert!(restored_between_scans.load(Ordering::Relaxed));
        assert!(!rendered(&delivery).contains("SWAPPED_LEAF"));
        assert_eq!(
            collector.hooks.scanned_blobs,
            vec![original.clone(), original.clone()]
        );
        assert!(!collector.hooks.scanned_blobs.contains(&swapped));
        let blobs = collector
            .hooks
            .attempt_objects
            .iter()
            .filter(|(_, kind)| *kind == "blob")
            .map(|(oid, _)| oid.clone())
            .collect::<Vec<_>>();
        assert!(!blobs.contains(&swapped), "{blobs:?}");
    }

    fn sentinel_replaced(path: &Path) -> bool {
        fs::read(path).ok().as_deref() == Some(b"SWAPPED_LEAF".as_slice())
            || fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink())
    }

    #[test]
    fn h1_r1_directory_substitution_after_open_keeps_the_original_listing() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("sub/a"), b"inside", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        let outside = fixture.root.join("outside-dir");
        write_file(&outside.join("secret-name"), b"DIR_SENTINEL", 0o644);
        let sub = fixture.worktree().join("sub");
        let parked = fixture.root.join("parked-sub");
        let once = AtomicBool::new(false);
        collector.hooks.before_dir_read = Some(Box::new(move || {
            swap_once(&once, || {
                fs::rename(&sub, &parked).unwrap();
                symlink(&outside, &sub).unwrap();
            });
        }));
        let sub = fixture.worktree().join("sub");
        let parked = fixture.root.join("parked-sub");
        let delivery = collector.collect_between(&command_for(&base, &base), || {
            if fs::symlink_metadata(&sub).is_ok_and(|meta| meta.file_type().is_symlink()) {
                fs::remove_file(&sub).unwrap();
                fs::rename(&parked, &sub).unwrap();
            }
        });
        assert_outcome(
            &delivery,
            &format!(
                r#"{{"requestId":"{}","outcome":"no_new_head","unstable":false}}"#,
                "ab".repeat(32)
            ),
        );
        assert!(!rendered(&delivery).contains("DIR_SENTINEL"));
        assert!(!rendered(&delivery).contains("secret-name"));
    }

    #[test]
    fn h1_r1_directory_substitution_before_open_is_rejected() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("sub/a"), b"inside", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        let sub = fixture.worktree().join("sub");
        let parked = fixture.root.join("parked-sub");
        let once = AtomicBool::new(false);
        collector.hooks.before_dir_open = Some(Box::new(move || {
            swap_once(&once, || {
                fs::rename(&sub, &parked).unwrap();
                write_file(&sub.join("outside"), b"DIR_SENTINEL", 0o644);
            });
        }));
        let delivery = collector.collect(&command_for(&base, &base));
        assert_outcome(&delivery, &failed_json());
        assert!(!rendered(&delivery).contains("DIR_SENTINEL"));
        assert_eq!(collector.state.as_ref().unwrap().head, base);
    }

    #[test]
    fn h1_r3_failed_publish_preserves_the_old_pair_and_reopens() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"0", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        assert_eq!(collector.hooks.publish_count, 1);
        write_file(&fixture.worktree().join("a"), b"1", 0o644);
        collector.hooks.fail_publish_at = Some(collector.hooks.publish_count + 2);
        let delivery = collector.collect(&command_for(&base, &base));
        assert_outcome(&delivery, &failed_json());
        assert_eq!(collector.state.as_ref().unwrap().head, base);
        assert!(collector.object_exists(&base.tree));
        assert!(collector.object_exists(&base.manifest));
        assert!(!fixture.store().join("state").exists());
        drop(collector);
        let reopened = fixture.open();
        assert_eq!(reopened.state.as_ref().unwrap().head, base);
        assert_eq!(reopened.state.as_ref().unwrap().accepted, base);
    }

    #[test]
    fn h1_r3_mode_only_and_distinct_previous_head_stay_reopenable() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"0", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        fs::set_permissions(
            fixture.worktree().join("a"),
            fs::Permissions::from_mode(0o600),
        )
        .unwrap();
        let mode_delivery = collector.collect(&command_for(&base, &base));
        let mode_head = candidate(&mode_delivery).head.clone();
        assert_eq!(mode_head.tree, base.tree);
        assert_ne!(mode_head.manifest, base.manifest);
        assert_eq!(collector.state.as_ref().unwrap().head, base);
        write_file(&fixture.worktree().join("a"), b"2", 0o644);
        let moved = collector.collect(&command_for(&base, &mode_head));
        let produced = candidate(&moved).head.clone();
        assert_eq!(collector.state.as_ref().unwrap().head, mode_head);
        assert_eq!(
            collector.state.as_ref().unwrap().unacknowledged.as_ref(),
            Some(&produced)
        );
        assert!(collector.object_exists(&base.tree));
        assert!(collector.object_exists(&mode_head.manifest));
        assert!(collector.object_exists(&produced.tree));
        collector.hooks.fail_prune = true;
        write_file(&fixture.worktree().join("a"), b"3", 0o644);
        let pruned = collector.collect(&command_for(&base, &mode_head));
        assert_outcome(&pruned, &failed_json());
        assert_eq!(collector.state.as_ref().unwrap().head, mode_head);
        drop(collector);
        let reopened = fixture.open();
        assert_eq!(reopened.state.as_ref().unwrap().head, mode_head);
        reopened
            .git
            .run(
                &["update-ref", REF_PROTECTION, &base.manifest],
                StdinSource::None,
                false,
                1024,
                false,
                std::time::Instant::now() + Duration::from_secs(30),
            )
            .unwrap();
        drop(reopened);
        assert!(
            WorkspaceCollector::open(
                Path::new("/usr/bin/git"),
                &fixture.store(),
                &fixture.worktree()
            )
            .is_err()
        );
    }

    #[test]
    fn h1_r4_first_scan_manifest_name_and_symlink_target_are_checked() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"safe", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        let file = fixture.worktree().join("a");
        write_file(&file, b"FIRST_SCAN_SECRET", 0o644);
        let mut command = command_for(&base, &base);
        command.runtime_env = vec!["FIRST_SCAN_SECRET".to_string()];
        let delivery = collector.collect_between(&command, || write_file(&file, b"safe", 0o644));
        assert_outcome(
            &delivery,
            &format!(
                r#"{{"requestId":"{}","outcome":"credential_hit","file":"a"}}"#,
                "ab".repeat(32)
            ),
        );
        assert_eq!(collector.state.as_ref().unwrap().head, base);

        write_file(
            &fixture.worktree().join("MANIFEST_NAME_SECRET"),
            b"plain",
            0o644,
        );
        let mut named = command_for(&base, &base);
        named.runtime_env = vec!["MANIFEST_NAME_SECRET".to_string()];
        let named_delivery = collector.collect(&named);
        assert!(
            rendered(&named_delivery).contains("credential_hit"),
            "{}",
            rendered(&named_delivery)
        );
        assert!(!rendered(&named_delivery).contains("MANIFEST_NAME_SECRET"));

        // Also when the file has the credential both in its name and in its content.
        let twice = fixture.worktree().join("MANIFEST_NAME_SECRET");
        write_file(&twice, b"MANIFEST_NAME_SECRET", 0o644);
        let twice_delivery = collector.collect(&named);
        assert!(rendered(&twice_delivery).contains("credential_hit"));
        assert!(!rendered(&twice_delivery).contains("MANIFEST_NAME_SECRET"));
        write_file(&twice, b"plain", 0o644);

        symlink("SYMLINK_TARGET_SECRET", fixture.worktree().join("link")).unwrap();
        let mut linked = command_for(&base, &base);
        linked.runtime_env = vec!["SYMLINK_TARGET_SECRET".to_string()];
        let linked_delivery = collector.collect(&linked);
        assert!(
            rendered(&linked_delivery).contains("credential_hit"),
            "{}",
            rendered(&linked_delivery)
        );
        assert_eq!(collector.state.as_ref().unwrap().head, base);
        assert!(collector.object_exists(&base.tree));
    }

    #[test]
    fn h1_r5_hit_removes_attempt_blob_tree_and_manifest() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"before", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        write_file(&fixture.worktree().join("a"), b"ATTEMPT_SECRET", 0o600);
        let seen = Arc::new(Mutex::new(0usize));
        let record = Arc::clone(&seen);
        let attempt = collector.git.attempt.clone();
        collector.hooks.before_cleanup = Some(Box::new(move || {
            *record.lock().unwrap() = usize::try_from(count_files(&attempt)).unwrap();
        }));
        let mut command = command_for(&base, &base);
        command.runtime_env = vec!["ATTEMPT_SECRET".to_string()];
        let delivery = collector.collect(&command);
        assert_outcome(
            &delivery,
            &format!(
                r#"{{"requestId":"{}","outcome":"credential_hit","file":"a"}}"#,
                "ab".repeat(32)
            ),
        );
        assert!(
            *seen.lock().unwrap() >= 3,
            "attempt objects {}",
            seen.lock().unwrap()
        );
        let kinds = collector
            .hooks
            .attempt_objects
            .iter()
            .map(|(_, kind)| *kind)
            .collect::<Vec<_>>();
        assert!(
            kinds.contains(&"blob") && kinds.contains(&"tree") && kinds.contains(&"manifest"),
            "{kinds:?}"
        );
        for (oid, _) in &collector.hooks.attempt_objects {
            assert!(!collector.object_exists(oid), "{oid}");
        }
        assert!(!collector.git.attempt.exists());
        assert!(collector.object_exists(&base.tree));
        assert_eq!(collector.state.as_ref().unwrap().head, base);
    }

    #[test]
    fn h1_r5_cleanup_failure_does_not_claim_credential_hit() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"before", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        write_file(&fixture.worktree().join("a"), b"CLEANUP_SECRET", 0o644);
        let attempt = collector.git.attempt.clone();
        let retained_attempt = fixture.root.join("retained-attempt");
        let blocked_path = attempt.clone();
        let retained_path = retained_attempt.clone();
        collector.hooks.before_cleanup = Some(Box::new(move || {
            // A regular file makes remove_dir_all fail even for the root service identity.
            // Keep the real attempt objects intact so the existing retention assertions still apply.
            fs::rename(&blocked_path, &retained_path).unwrap();
            fs::write(&blocked_path, b"cleanup obstruction").unwrap();
        }));
        let mut command = command_for(&base, &base);
        command.runtime_env = vec!["CLEANUP_SECRET".to_string()];
        let delivery = collector.collect(&command);
        assert_outcome(&delivery, &failed_json());
        assert!(!rendered(&delivery).contains("credential_hit"));
        assert!(!rendered(&delivery).contains("CLEANUP_SECRET"));
        assert!(attempt.is_file());
        assert!(count_files(&retained_attempt) > 0);
        fs::remove_file(&attempt).unwrap();
        fs::rename(&retained_attempt, &attempt).unwrap();
        assert!(collector.git.attempt.exists());
        assert_eq!(collector.state.as_ref().unwrap().head, base);
        assert!(collector.object_exists(&base.tree));
    }

    #[test]
    fn h1_r6_private_store_is_sha1_with_an_empty_template_and_pinned_git() {
        let fixture = Fixture::new();
        fs::create_dir_all(fixture.worktree()).unwrap();
        let collector = fixture.open();
        let format = collector
            .git
            .run(
                &["rev-parse", "--show-object-format"],
                StdinSource::None,
                false,
                64,
                false,
                std::time::Instant::now() + Duration::from_secs(30),
            )
            .unwrap();
        assert_eq!(std::str::from_utf8(&format).unwrap().trim(), "sha1");
        let bare = collector
            .git
            .run(
                &["config", "--local", "--get", "core.bare"],
                StdinSource::None,
                false,
                64,
                false,
                std::time::Instant::now() + Duration::from_secs(30),
            )
            .unwrap();
        assert_eq!(std::str::from_utf8(&bare).unwrap().trim(), "true");
        let hooks = fixture.store().join("git/hooks");
        let hook_files = if hooks.exists() {
            fs::read_dir(&hooks).unwrap().count()
        } else {
            0
        };
        assert_eq!(hook_files, 0);
        assert_eq!(
            fs::read_dir(fixture.store().join("template"))
                .unwrap()
                .count(),
            0
        );
        let observed = Command::new("/usr/bin/git")
            .arg("--version")
            .output()
            .unwrap();
        let line = String::from_utf8(observed.stdout).unwrap();
        let line = line.lines().next().unwrap();
        assert!(well_formed_git_version(line));
        assert!(verify_git_capability(Path::new("/usr/bin/git")).is_ok());
        assert_eq!(HOST_GIT, "/usr/bin/git");
        let link = fixture.root.join("git-link");
        symlink("/usr/bin/git", &link).unwrap();
        assert!(verify_git_capability(&link).is_err());
        let main = include_str!("../main.rs");
        let version = main.find("--version").unwrap();
        let image = main.find("image_store_cli::dispatch").unwrap();
        let pinned = main.find("verify_host_git()").unwrap();
        assert!(version < image && image < pinned);
        let install = include_str!("../../deploy/install.sh");
        assert!(install.contains("def compare_requirement("));
        assert!(install.contains("git-version"));
        let manifest = include_str!("../../deploy/host-manifest.json");
        assert!(manifest.contains("\"path\": \"/usr/bin/git\""));
        assert!(manifest.contains("\"format\": \"git-version\""));
        assert!(
            !include_str!("../durable_store/persistent_volume.rs")
                .contains("establish_accepted_base")
        );
    }

    #[test]
    fn h1_r6_worker_repository_discovery_does_not_affect_the_scan() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"same", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        worker_git(&fixture.worktree(), &["init", "-q"]);
        worker_git(&fixture.worktree(), &["add", "a"]);
        worker_git(&fixture.worktree(), &["commit", "-q", "-m", "base"]);
        let bad = fixture.root.join("bad.gitconfig");
        fs::write(&bad, b"[include]\n\tpath = /no/such/openkit-h1-include\n").unwrap();
        let config_path = fixture.worktree().join(".git/config");
        let mut config = fs::read_to_string(&config_path).unwrap();
        config.push_str(&format!("[include]\n\tpath = {}\n", bad.display()));
        fs::write(&config_path, config).unwrap();
        let marker = fixture.root.join("hook-ran");
        let hook = fixture.worktree().join(".git/hooks/reference-transaction");
        fs::write(
            &hook,
            format!("#!/bin/sh\necho ran > {}\n", marker.display()),
        )
        .unwrap();
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        let _dir = ClearEnv("GIT_DIR");
        let _global = ClearEnv("GIT_CONFIG_GLOBAL");
        let _system = ClearEnv("GIT_CONFIG_SYSTEM");
        unsafe {
            std::env::set_var("GIT_DIR", fixture.worktree().join(".git"));
            std::env::set_var("GIT_CONFIG_GLOBAL", &bad);
            std::env::set_var("GIT_CONFIG_SYSTEM", &bad);
        }
        let delivery = collector.collect(&command_for(&base, &base));
        assert_outcome(
            &delivery,
            &format!(
                r#"{{"requestId":"{}","outcome":"no_new_head","unstable":false}}"#,
                "ab".repeat(32)
            ),
        );
        assert!(!marker.exists());
        fs::remove_dir_all(fixture.worktree().join(".git")).unwrap();
        symlink(
            fixture.root.join("missing-gitdir"),
            fixture.worktree().join(".git"),
        )
        .unwrap();
        let linked = collector.collect(&command_for(&base, &base));
        assert_outcome(
            &linked,
            &format!(
                r#"{{"requestId":"{}","outcome":"no_new_head","unstable":false}}"#,
                "ab".repeat(32)
            ),
        );
        fs::remove_file(fixture.worktree().join(".git")).unwrap();
        fs::write(
            fixture.worktree().join(".git"),
            b"gitdir: /no/such/openkit-h1-gitdir\n",
        )
        .unwrap();
        let file_gitdir = collector.collect(&command_for(&base, &base));
        assert_outcome(
            &file_gitdir,
            &format!(
                r#"{{"requestId":"{}","outcome":"no_new_head","unstable":false}}"#,
                "ab".repeat(32)
            ),
        );
    }

    #[test]
    fn h1_r7_capture_pumps_large_stdin_and_stdout_together() {
        let fixture = Fixture::new();
        let repo = fixture.root.join("ignore-repo");
        fs::create_dir_all(&repo).unwrap();
        // A concurrent hostile-environment test mutates process-wide Git variables.
        // Use the existing isolated fixture setup so capture always gets its own repository.
        worker_git(&repo, &["init", "-q"]);
        fs::write(repo.join(".gitignore"), b"*\n").unwrap();
        let mut stdin = Vec::new();
        for index in 0..1500 {
            stdin.extend(format!("ignored/{index:064}\n").into_bytes());
        }
        let mut command = Command::new("/usr/bin/git");
        command.env_clear();
        command.env("GIT_CONFIG_NOSYSTEM", "1");
        command.env("LC_ALL", "C");
        command.current_dir(&repo);
        command.args(["check-ignore", "--stdin"]);
        let outcome = capture(
            &mut command,
            StdinSource::Bytes(stdin),
            true,
            2_000_000,
            2_000_000,
            std::time::Instant::now() + Duration::from_secs(20),
            None,
        )
        .unwrap();
        assert_eq!(outcome.code, 0);
        assert!(outcome.stdout.len() > 65_536, "{}", outcome.stdout.len());
    }

    #[test]
    fn h1_r7_directory_listing_stops_at_its_memory_bound() {
        let fixture = Fixture::new();
        let directory = fixture.root.join("listing");
        write_file(&directory.join("one"), b"1", 0o644);
        write_file(&directory.join("two"), b"2", 0o644);
        let fd = open_nofollow_dir(&directory).unwrap();
        assert!(matches!(
            read_dir_names(&fd, 1, 1024),
            Err(ScanFault::Failed)
        ));
        assert!(matches!(read_dir_names(&fd, 16, 2), Err(ScanFault::Failed)));
        assert_eq!(read_dir_names(&fd, 16, 3).unwrap().len(), 2);
        assert_eq!(read_dir_names(&fd, 2, 1024).unwrap().len(), 2);
    }

    #[test]
    fn h1_r7_scan_limits_and_special_files_fail_closed() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"0", 0o644);
        write_file(&fixture.worktree().join("b"), b"1", 0o644);
        write_file(&fixture.worktree().join("c"), b"2", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        collector.limits.entries = 2;
        let limited = collector.collect(&command_for(&base, &base));
        assert_outcome(&limited, &failed_json());
        assert!(!rendered(&limited).contains("recovery_required"));
        assert_eq!(collector.state.as_ref().unwrap().head, base);

        collector.limits.entries = MAX_WALK_ENTRIES;
        write_file(
            &fixture.worktree().join("a"),
            b"0123456789abcdefEXTRA",
            0o644,
        );
        collector.limits.store_bytes = 10;
        let grown = collector.collect(&command_for(&base, &base));
        assert_outcome(&grown, &failed_json());
        assert_eq!(collector.state.as_ref().unwrap().head, base);

        collector.limits.store_bytes = MAX_STORE_BYTES;
        collector.limits.deadline = Duration::ZERO;
        let expired = collector.collect(&command_for(&base, &base));
        assert_outcome(&expired, &failed_json());
        assert_eq!(collector.state.as_ref().unwrap().head, base);
        collector.limits.deadline = COLLECT_DEADLINE;

        collector.limits.depth = 0;
        write_file(&fixture.worktree().join("nested/a"), b"deep", 0o644);
        let deep = collector.collect(&command_for(&base, &base));
        assert_outcome(&deep, &failed_json());
        fs::remove_dir_all(fixture.worktree().join("nested")).unwrap();
        collector.limits.depth = MAX_WALK_DEPTH;

        let pipe = fixture.worktree().join("pipe");
        make_fifo(&pipe);
        unstick_fifo(pipe.clone());
        let special = collector.collect(&command_for(&base, &base));
        assert_outcome(&special, &failed_json());
        fs::remove_file(&pipe).unwrap();

        let socket = fixture.worktree().join("sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let device = collector.collect(&command_for(&base, &base));
        assert_outcome(&device, &failed_json());
        drop(listener);
        fs::remove_file(&socket).unwrap();
        assert!(collector.object_exists(&base.tree));
    }

    #[test]
    fn h1_r7_ignored_fifo_and_socket_do_not_fail_the_scan() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"0", 0o644);
        write_file(&fixture.worktree().join("ignored/keep"), b"stay", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        write_file(
            &fixture.worktree().join(".gitignore"),
            b"ignored/\nloose-pipe\nloose.sock\n",
            0o644,
        );
        write_file(&fixture.worktree().join("a"), b"1", 0o644);
        let nested = fixture.worktree().join("ignored/pipe");
        make_fifo(&nested);
        unstick_fifo(nested);
        let loose = fixture.worktree().join("loose-pipe");
        make_fifo(&loose);
        unstick_fifo(loose);
        let socket = fixture.worktree().join("loose.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let delivery = collector.collect(&command_for(&base, &base));
        let found = candidate(&delivery);
        let paths = manifest_paths(&collector, &found.head.manifest);
        assert!(paths.contains(&b"ignored/keep".to_vec()));
        assert!(paths.contains(&b"a".to_vec()));
        assert!(
            !paths
                .iter()
                .any(|path| path.windows(4).any(|item| item == b"pipe"))
        );
        assert!(!paths.iter().any(|path| path.ends_with(b"sock")));
        assert!(!rendered(&delivery).contains("effect_failed"));
        drop(listener);
    }

    #[test]
    fn h1_r8_dirty_worktree_without_a_base_is_not_adopted() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"DIRTY_SENTINEL", 0o644);
        let mut collector = fixture.open();
        assert!(collector.state.is_none());
        let missing = SnapshotPair {
            tree: "0123456789abcdef0123456789abcdef01234567".to_string(),
            manifest: "89abcdef0123456789abcdef0123456789abcdef".to_string(),
        };
        let delivery = collector.collect(&command_for(&missing, &missing));
        assert_outcome(&delivery, &recovery("accepted_base_unknown"));
        assert!(!rendered(&delivery).contains("DIRTY_SENTINEL"));
        assert!(collector.state.is_none());
        assert!(!fixture.store().join("state").exists());
        assert!(!collector.git.dir.join("refs/openkit").exists());
    }

    #[test]
    fn h1_r8_deleted_refs_with_surviving_objects_accept_cores_pair() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"base", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        let git_dir = collector.git.dir.clone();
        drop(collector);
        let _ = fs::remove_dir_all(git_dir.join("refs/openkit"));
        let _ = fs::remove_file(git_dir.join("packed-refs"));
        let mut reopened = fixture.open();
        assert!(reopened.state.is_none());
        let delivery = reopened.collect(&command_for(&base, &base));
        assert_outcome(
            &delivery,
            &format!(
                r#"{{"requestId":"{}","outcome":"no_new_head","unstable":false}}"#,
                "ab".repeat(32)
            ),
        );
        assert_eq!(reopened.state.as_ref().unwrap().head, base);
        assert_eq!(reopened.state.as_ref().unwrap().accepted, base);
    }

    #[test]
    fn h1_r9_recovery_causes_stay_specific_and_do_not_advance() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"0", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        let missing = SnapshotPair {
            tree: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
            manifest: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_string(),
        };
        let unavailable = collector.collect(&command_for(&base, &missing));
        assert_outcome(&unavailable, &recovery("snapshot_unavailable"));
        assert_eq!(collector.state.as_ref().unwrap().head, base);

        let file = fixture.worktree().join("a");
        let unavailable_file = fixture.root.join("unavailable-a");
        let listed_path = file.clone();
        let unavailable_path = unavailable_file.clone();
        collector.hooks.before_file_open = Some(Box::new(move || {
            // Removing the listed leaf before openat produces ENOENT for root and non-root alike.
            fs::rename(&listed_path, &unavailable_path).unwrap();
        }));
        let metadata = collector.collect(&command_for(&base, &base));
        assert_outcome(&metadata, &recovery("metadata_unavailable"));
        collector.hooks.before_file_open = None;
        fs::rename(&unavailable_file, &file).unwrap();
        assert_eq!(collector.state.as_ref().unwrap().head, base);

        let empty = collector.mktree(b"").unwrap();
        let mut payload = Vec::new();
        push_mktree(&mut payload, "040000", "tree", &empty, b"empty");
        let tree = collector.mktree(&payload).unwrap();
        let installed = collector.install_unverified(&tree, b"0755 5 empty\n");
        let disagreement = collector.collect(&command_for(&installed, &installed));
        assert_outcome(&disagreement, &recovery("tree_manifest_disagreement"));
        assert_eq!(collector.state.as_ref().unwrap().head, installed);

        let oid = "0123456789abcdef0123456789abcdef01234567";
        let duplicate = format!("100644 blob {oid}\ta\0100644 blob {oid}\ta\0");
        assert!(matches!(
            index_listing(duplicate.as_bytes()),
            Err(ScanFault::Disagreement)
        ));
    }

    #[test]
    fn h1_r12_candidate_round_trip_applies_binary_kind_and_full_modes() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("gone"), b"gone", 0o644);
        write_file(&fixture.worktree().join("dir/bin"), b"hi\0there", 0o644);
        write_file(&fixture.worktree().join("plain"), b"plain", 0o644);
        write_file(&fixture.worktree().join("a b\nc"), b"lf", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        fs::remove_file(fixture.worktree().join("gone")).unwrap();
        write_file(&fixture.worktree().join("dir/bin"), b"hi\0there!", 0o755);
        fs::set_permissions(
            fixture.worktree().join("plain"),
            fs::Permissions::from_mode(0o600),
        )
        .unwrap();
        symlink("dir/bin", fixture.worktree().join("link")).unwrap();
        let delivery = collector.collect(&command_for(&base, &base));
        let found = candidate(&delivery);
        let body = found.body.bytes();
        assert!(
            body.windows(b"GIT binary patch".len())
                .any(|item| item == b"GIT binary patch")
                || body
                    .windows(b"literal ".len())
                    .any(|item| item == b"literal ")
        );
        let marker = b"openkit-full-mode-delta\n";
        let split = body
            .windows(marker.len())
            .position(|item| item == marker)
            .unwrap();
        let diff = &body[..split];
        let modes = &body[split + marker.len()..];
        assert!(modes.windows(9).any(|item| item == b"0644 0755"));
        assert!(modes.windows(9).any(|item| item == b"0644 0600"));
        let records = decode_manifest(&collector.read_blob(&found.head.manifest).unwrap()).unwrap();
        assert!(
            records
                .iter()
                .any(|(path, mode)| path == b"a b\nc" && *mode == 0o644)
        );
        assert!(
            records
                .iter()
                .any(|(path, mode)| path == b"dir/bin" && *mode == 0o755)
        );
        assert!(
            records
                .iter()
                .any(|(path, mode)| path == b"plain" && *mode == 0o600)
        );
        assert!(records.iter().any(|(path, _)| path == b"dir"));
        assert!(!records.iter().any(|(path, _)| path == b"gone"));
        let apply_root = fixture.root.join("apply");
        fs::create_dir_all(apply_root.join("dir")).unwrap();
        write_file(&apply_root.join("gone"), b"gone", 0o644);
        write_file(&apply_root.join("dir/bin"), b"hi\0there", 0o644);
        write_file(&apply_root.join("plain"), b"plain", 0o644);
        write_file(&apply_root.join("a b\nc"), b"lf", 0o644);
        let patch = apply_root.join("candidate.diff");
        fs::write(&patch, diff).unwrap();
        // `git apply` masks 0755 file creation by process umask; pin child umask to 0022
        // without mutating the test process's global umask across threads.
        let mut apply_cmd = Command::new("/usr/bin/git");
        apply_cmd
            .current_dir(&apply_root)
            .env_clear()
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("LC_ALL", "C")
            .args([
                "apply",
                "--binary",
                "--whitespace=nowarn",
                patch.to_str().unwrap(),
            ]);
        unsafe {
            apply_cmd.pre_exec(|| {
                libc::umask(0o022);
                Ok(())
            });
        }
        let applied = apply_cmd.status().unwrap();
        assert!(applied.success(), "candidate diff did not apply");
        assert!(!apply_root.join("gone").exists());
        assert_eq!(fs::read(apply_root.join("dir/bin")).unwrap(), b"hi\0there!");
        assert_eq!(
            fs::read_link(apply_root.join("link")).unwrap(),
            PathBuf::from("dir/bin")
        );
        assert_eq!(fs::read(apply_root.join("plain")).unwrap(), b"plain");
        assert_eq!(
            fs::metadata(apply_root.join("dir/bin")).unwrap().mode() & 0o7777,
            0o755
        );
        assert_eq!(fs::read(apply_root.join("a b\nc")).unwrap(), b"lf");
        assert!(!fixture.store().join("state").exists());
    }

    #[test]
    fn h1_collect_result_admissible_boundary_is_the_file_data_ceiling() {
        assert!(collect_result_is_admissible(0));
        assert!(collect_result_is_admissible(COLLECT_CANDIDATE_MAX_BYTES));
        assert!(!collect_result_is_admissible(
            COLLECT_CANDIDATE_MAX_BYTES + 1
        ));
        assert_eq!(COLLECT_CANDIDATE_MAX_BYTES, 256 * 1024 * 1024);
    }
    #[test]
    fn provider_private_carriage_is_not_wire_input_and_refuses_baseline_and_capture() {
        // Collector component proof only: actual Raw-import owner integration is separate.
        let material = "native-provider-private-collector-canary!";
        for baseline in [true, false] {
            let fixture = Fixture::new();
            write_file(&fixture.worktree().join("output"), b"clean base", 0o600);
            let mut collector = fixture.open();
            let mut command = if baseline {
                let mut raw = valid_command();
                raw["mode"] = json!("baseline");
                raw["acceptedBase"] = serde_json::Value::Null;
                raw["previousHead"] = serde_json::Value::Null;
                raw["checkValues"]["runtimeEnv"] = json!([]);
                validate_collect_command(&serde_json::to_vec(&raw).unwrap()).unwrap()
            } else {
                let base = collector.retain_worktree_as_base();
                command_for(&base, &base)
            };
            command.native_provider_values = vec![material.into()];
            assert!(command.runtime_env.is_empty());
            let projected = command.input();
            let wire = serde_json::to_vec(&projected).unwrap();
            assert!(
                !wire
                    .windows(material.len())
                    .any(|part| part == material.as_bytes())
            );
            assert_eq!(projected["checkValues"]["runtimeEnv"], json!([]));
            assert!(projected.get("native_provider_values").is_none());
            assert!(projected.get("nativeProviderValues").is_none());
            let decoded = validate_collect_command(&wire).unwrap();
            assert!(decoded.native_provider_values.is_empty());
            assert!(decoded.runtime_env.is_empty());

            write_file(
                &fixture.worktree().join("output"),
                format!("prefix:{material}:suffix").as_bytes(),
                0o600,
            );
            let delivery = collector.collect(&command);
            assert_outcome(
                &delivery,
                &format!(
                    r#"{{"requestId":"{}","outcome":"credential_hit","file":"output"}}"#,
                    command.request_id
                ),
            );
            assert!(
                !delivery
                    .body()
                    .windows(material.len())
                    .any(|part| part == material.as_bytes())
            );
            if !baseline {
                collector.verify_pair(&command.accepted_base).unwrap();
            }
        }
    }

    #[test]
    fn provider_private_literal_checker_matches_across_chunks_without_runtime_env_or_digest() {
        let material = format!("private-native-{}-END!", "z".repeat(8192));
        let mut checker = SecretChecker::new(&[], &dummy_digests());
        checker.include_private(std::slice::from_ref(&material));
        checker.begin_blob();
        checker.push(b"ordinary prefix:");
        assert!(!checker.hit);
        let split = material.len() - 3;
        checker.push(&material.as_bytes()[..split]);
        assert!(!checker.hit);
        checker.push(&material.as_bytes()[split..]);
        assert!(checker.hit);
    }

    #[test]
    fn h1_r3_unchanged_manifest_current_path_secret() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("PATH_SECRET"), b"before", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        write_file(&fixture.worktree().join("PATH_SECRET"), b"after", 0o644);
        let mut command = command_for(&base, &base);
        command.runtime_env = vec!["PATH_SECRET".to_string()];
        assert!(rendered(&collector.collect(&command)).contains("\"outcome\":\"credential_hit\""));
        collector.verify_pair(&base).unwrap();
    }

    #[test]
    fn h1_r3_observer_does_not_buffer_content() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "printf 1234567890"]);
        let mut seen = 0;
        let outcome = capture(
            &mut command,
            StdinSource::None,
            false,
            128,
            0,
            Instant::now() + Duration::from_secs(1),
            Some(&mut |chunk| {
                seen += chunk.len();
                Ok(true)
            }),
        )
        .unwrap();
        assert_eq!(seen, 10);
        assert!(outcome.stdout.is_empty());
    }

    #[test]
    fn h1_r3_child_exit_uses_absolute_deadline() {
        let start = Instant::now();
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "exec 1>&-; sleep 0.4"]);
        assert!(
            capture(
                &mut command,
                StdinSource::None,
                false,
                128,
                0,
                start + Duration::from_millis(30),
                None
            )
            .is_err()
        );
        assert!(start.elapsed() < Duration::from_millis(250));
    }

    #[test]
    fn h1_r3_publish_failure_cleans_attempt() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"old", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        write_file(&fixture.worktree().join("a"), b"new", 0o644);
        collector.hooks.fail_publish_at = Some(collector.hooks.publish_count + 2);
        assert_outcome(
            &collector.collect(&command_for(&base, &base)),
            &failed_json(),
        );
        assert!(!collector.git.attempt.exists());
        fixture.open().verify_pair(&base).unwrap();
    }

    #[test]
    fn h1_r3_additive_duplicate_names_are_schema_scoped() {
        let mut body = serde_json::to_string(&valid_command()).unwrap();
        body.pop();
        body.push_str(r#","extra":{"tree":1,"tree":2}}"#);
        assert!(validate_collect_command(body.as_bytes()).is_ok());
    }

    #[test]
    fn h1_r3_gitignore_differential_patterns() {
        for (rules, path) in [
            (
                "**/cache
",
                "a/b/cache",
            ),
            (
                "[ab].log
",
                "a.log",
            ),
            (
                "foo 
", "foo",
            ),
            (
                r"\#secret
",
                "#secret",
            ),
            (
                "/root-only
",
                "root-only",
            ),
            (
                "*.log
!keep.log
",
                "drop.log",
            ),
            (
                "cache/
",
                "cache/child",
            ),
        ] {
            let fixture = Fixture::new();
            write_file(&fixture.worktree().join("base"), b"base", 0o644);
            let mut collector = fixture.open();
            let base = collector.retain_worktree_as_base();
            write_file(
                &fixture.worktree().join(".gitignore"),
                rules.as_bytes(),
                0o644,
            );
            write_file(&fixture.worktree().join(path), b"IGNORED", 0o644);
            worker_git(&fixture.worktree(), &["init", "-q"]);
            assert!(
                Command::new("/usr/bin/git")
                    .env_clear()
                    .current_dir(fixture.worktree())
                    .args(["check-ignore", "--quiet", "--", path])
                    .status()
                    .unwrap()
                    .success()
            );
            let delivery = collector.collect(&command_for(&base, &base));
            assert!(
                !manifest_paths(&collector, &candidate(&delivery).head.manifest)
                    .contains(&path.as_bytes().to_vec()),
                "{rules:?} {path}"
            );
        }
    }

    #[test]
    fn h1_r3_baseline_is_unacknowledged_and_checks_all_sources() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join(".gitignore"), b"ignored\n", 0o644);
        write_file(&fixture.worktree().join("ignored"), b"base", 0o600);
        write_file(&fixture.worktree().join("PATH_ONLY"), b"clean", 0o644);
        let mut raw = valid_command();
        raw["mode"] = json!("baseline");
        raw["acceptedBase"] = serde_json::Value::Null;
        raw["previousHead"] = serde_json::Value::Null;
        raw["checkValues"]["runtimeEnv"] = json!([]);
        let command = validate_collect_command(&serde_json::to_vec(&raw).unwrap()).unwrap();
        let mut collector = fixture.open();
        let delivery = collector.collect(&command);
        let result: serde_json::Value = serde_json::from_slice(&delivery.body()).unwrap();
        assert_eq!(result["outcome"], "baseline");
        assert_eq!(result.as_object().unwrap().len(), 3);
        let head =
            crate::durable_store::required_pair(result.as_object().unwrap(), "head").unwrap();
        assert!(manifest_paths(&collector, &head.manifest).contains(&b"ignored".to_vec()));
        assert!(collector.state.is_none());
        drop(collector);
        let mut reopened = fixture.open();
        assert!(reopened.state.is_none());
        reopened.verify_pair(&head).unwrap();
        let mut checked = command.clone();
        checked.runtime_env = vec!["PATH_ONLY".into()];
        assert!(rendered(&reopened.collect(&checked)).contains("\"outcome\":\"credential_hit\""));
        reopened.verify_pair(&head).unwrap();
        let unchanged = reopened.collect(&command_for(&head, &head));
        assert!(rendered(&unchanged).contains("\"outcome\":\"no_new_head\""));
        assert!(rendered(&reopened.collect(&command)).contains("\"outcome\":\"effect_failed\""));
    }

    #[test]
    fn h1_r3_baseline_instability_protects_no_pair() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"first", 0o644);
        let mut command = command_for(
            &SnapshotPair {
                tree: String::new(),
                manifest: String::new(),
            },
            &SnapshotPair {
                tree: String::new(),
                manifest: String::new(),
            },
        );
        command.mode = CollectMode::Baseline;
        let mut collector = fixture.open();
        let delivery = collector.collect_between(&command, || {
            write_file(&fixture.worktree().join("a"), b"second", 0o644);
        });
        assert_eq!(
            rendered(&delivery),
            format!(
                r#"{{"requestId":"{}","outcome":"recovery_required","cause":"baseline_unstable"}}"#,
                command.request_id
            )
        );
        assert!(collector.protection_pairs().unwrap().is_empty());
        assert!(!collector.git.attempt.exists());
    }

    #[test]
    fn h1_r3_metadata_components_are_excluded_before_open_in_both_modes() {
        for baseline in [false, true] {
            let fixture = Fixture::new();
            write_file(&fixture.worktree().join("base"), b"base", 0o644);
            let mut collector = fixture.open();
            let base = if baseline {
                SnapshotPair {
                    tree: String::new(),
                    manifest: String::new(),
                }
            } else {
                collector.retain_worktree_as_base()
            };
            write_file(
                &fixture.worktree().join("empty/.GiT/secret"),
                b"SECRET",
                0o644,
            );
            write_file(&fixture.worktree().join("a/.GIT"), b"SECRET", 0o644);
            make_fifo(&fixture.worktree().join(".git"));
            for name in [".gitignore", ".gitattributes", ".gitmodules"] {
                write_file(&fixture.worktree().join(name), b"", 0o644);
            }
            let mut command = command_for(&base, &base);
            if baseline {
                command.mode = CollectMode::Baseline;
            }
            command.runtime_env = vec!["SECRET".into()];
            let delivery = collector.collect(&command);
            let pair = match &delivery {
                WorkspaceCollectDelivery::Candidate(candidate) => candidate.head.clone(),
                WorkspaceCollectDelivery::Json { body, .. } => {
                    let value: serde_json::Value = serde_json::from_slice(body).unwrap();
                    assert_eq!(value["outcome"], "baseline");
                    crate::durable_store::required_pair(value.as_object().unwrap(), "head").unwrap()
                }
            };
            let paths = manifest_paths(&collector, &pair.manifest);
            assert!(!paths.iter().any(|path| {
                path.split(|byte| *byte == b'/')
                    .any(|component| component.eq_ignore_ascii_case(b".git"))
            }));
            assert!(!paths.contains(&b"empty".to_vec()));
            assert!(!paths.contains(&b"a".to_vec()));
            for name in [".gitignore", ".gitattributes", ".gitmodules"] {
                assert!(paths.contains(&name.as_bytes().to_vec()));
            }
        }
    }

    #[test]
    fn h1_r3_closed_mode_and_inclusive_json_depth() {
        let mut value = valid_command();
        for mode in ["unknown", ""] {
            value["mode"] = json!(mode);
            assert!(validate_collect_command(&serde_json::to_vec(&value).unwrap()).is_err());
        }
        value["mode"] = json!("capture");
        let mut body = serde_json::to_string(&value).unwrap();
        body.pop();
        let at = format!("{body},\"extra\":{}0{}}}", "[".repeat(127), "]".repeat(127));
        assert!(validate_collect_command(at.as_bytes()).is_ok());
        let over = format!("{body},\"extra\":{}0{}}}", "[".repeat(128), "]".repeat(128));
        assert!(validate_collect_command(over.as_bytes()).is_err());
        let hostile = format!(
            "{body},\"extra\":{}0{}}}",
            "[".repeat(20000),
            "]".repeat(20000)
        );
        assert!(validate_collect_command(hostile.as_bytes()).is_err());
        let duplicate = body.replacen("\"mode\"", "\"mode\":\"baseline\",\"mo\\u0064e\"", 1) + "}";
        assert!(validate_collect_command(duplicate.as_bytes()).is_err());
    }

    #[test]
    fn h1_r3_fifo_substitution_is_nonblocking_and_rejected() {
        let fixture = Fixture::new();
        let path = fixture.worktree().join("a");
        write_file(&path, b"base", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        let root = open_nofollow_dir(&fixture.worktree()).unwrap();
        let listed = fstatat_nofollow(&root, OsStr::new("a")).unwrap();
        collector.hooks.before_file_open = Some(Box::new(move || {
            fs::remove_file(&path).unwrap();
            make_fifo(&path);
        }));
        assert_outcome(
            &collector.collect(&command_for(&base, &base)),
            &failed_json(),
        );
        // Bound the substituted open itself, excluding unrelated Git process scheduling.
        let start = Instant::now();
        assert!(
            collector
                .visit_file(&root, OsStr::new("a"), b"a", &listed, &mut Vec::new())
                .is_err()
        );
        assert!(start.elapsed() < Duration::from_secs(2));
    }
    #[test]
    fn h1_r3_publication_boundary_failures_preserve_complete_pairs() {
        for boundary in [
            "copy-mid",
            "protection-object",
            "protection-fanout",
            "protection-objects",
            "object-file",
            "object-directory",
            "before-ref",
            "ref-file",
            "ref-directory",
            "refs-directory",
            "git-directory",
            "before-prune",
            "after-prune",
        ] {
            let fixture = Fixture::new();
            write_file(&fixture.worktree().join("a"), b"base", 0o644);
            let mut collector = fixture.open();
            let base = collector.retain_worktree_as_base();
            fs::set_permissions(
                fixture.worktree().join("a"),
                fs::Permissions::from_mode(0o600),
            )
            .unwrap();
            let first_delivery = collector.collect(&command_for(&base, &base));
            let head = candidate(&first_delivery).head.clone();
            collector.collect(&command_for(&base, &head));
            write_file(&fixture.worktree().join("a"), b"next", 0o644);
            FS_FAIL.set(Some(boundary));
            let failed = collector.collect(&command_for(&base, &head));
            FS_FAIL.set(None);
            assert_outcome(&failed, &failed_json());
            assert!(!collector.git.attempt.exists(), "{boundary}");
            drop(collector);
            let mut reopened = fixture.open();
            reopened.verify_pair(&base).unwrap();
            reopened.verify_pair(&head).unwrap();
            assert!(
                matches!(
                    reopened.collect(&command_for(&base, &head)),
                    WorkspaceCollectDelivery::Candidate(_)
                ),
                "{boundary}"
            );
        }
    }

    #[test]
    fn h1_r3_crash_child() {
        let Ok(path) = std::env::var("OPENKIT_H1_CRASH_ROOT") else {
            return;
        };
        let label = std::env::var("OPENKIT_H1_CRASH_BOUNDARY").unwrap();
        let fixture = Fixture {
            root: PathBuf::from(path),
        };
        let mut collector = fixture.open();
        let base = collector.state.as_ref().unwrap().accepted.clone();
        let head = collector.state.as_ref().unwrap().head.clone();
        let label = match label.as_str() {
            "after-promotion" => "after-promotion",
            "before-ref" => "before-ref",
            "ref-file" => "ref-file",
            "before-prune" => "before-prune",
            "after-prune" => "after-prune",
            _ => panic!("invalid child boundary"),
        };
        FS_CRASH.set(Some(label));
        collector.collect(&command_for(&base, &head));
        panic!("crash boundary not reached");
    }

    #[test]
    fn h1_r3_process_interruption_reopens_complete_selection() {
        for boundary in [
            "after-promotion",
            "before-ref",
            "ref-file",
            "before-prune",
            "after-prune",
        ] {
            let fixture = Fixture::new();
            write_file(&fixture.worktree().join("a"), b"base", 0o644);
            let mut collector = fixture.open();
            let base = collector.retain_worktree_as_base();
            write_file(&fixture.worktree().join("a"), b"head", 0o600);
            let head_delivery = collector.collect(&command_for(&base, &base));
            let head = candidate(&head_delivery).head.clone();
            collector.collect(&command_for(&base, &head));
            drop(collector);
            write_file(&fixture.worktree().join("a"), b"unrecorded", 0o644);
            let mut child = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "workers::workspace_collect::tests::h1_r3_crash_child",
                    "--nocapture",
                ])
                .env("OPENKIT_H1_CRASH_ROOT", &fixture.root)
                .env("OPENKIT_H1_CRASH_BOUNDARY", boundary)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let deadline = Instant::now() + Duration::from_secs(10);
            let status = loop {
                if let Some(status) = child.try_wait().unwrap() {
                    break status;
                }
                if Instant::now() >= deadline {
                    child.kill().unwrap();
                    child.wait().unwrap();
                    panic!("child stalled: {boundary}");
                }
                thread::sleep(Duration::from_millis(10));
            };
            assert_eq!(status.code(), Some(86), "{boundary}");
            let mut reopened = fixture.open();
            reopened.verify_pair(&base).unwrap();
            reopened.verify_pair(&head).unwrap();
            assert!(matches!(
                reopened.collect(&command_for(&base, &head)),
                WorkspaceCollectDelivery::Candidate(_)
            ));
        }
    }

    #[test]
    fn h1_r3_hostile_git_child() {
        let Ok(path) = std::env::var("OPENKIT_H1_HOSTILE_ROOT") else {
            return;
        };
        let fixture = Fixture {
            root: PathBuf::from(path),
        };
        let marker = fixture.root.join("EXECUTED");
        write_file(&fixture.worktree().join("a"), b"raw\r\nbytes\0", 0o644);
        write_file(
            &fixture.worktree().join(".gitattributes"),
            b"* filter=hostile diff=hostile text eol=crlf\n",
            0o644,
        );
        let bad = fixture.root.join("bad-config");
        let included = fixture.root.join("included");
        write_file(&included, b"not valid git configuration", 0o600);
        let script = fixture.root.join("hostile-hook");
        write_file(
            &script,
            format!("#!/bin/sh\ntouch '{}'\nexit 1\n", marker.display()).as_bytes(),
            0o755,
        );
        write_file(
            &bad,
            format!("[include]\npath = {}\n", included.display()).as_bytes(),
            0o600,
        );
        write_file(&fixture.worktree().join(".git/config"), format!(
            "[include]\npath = {}\n[filter \"hostile\"]\nclean = {}\nrequired = true\n[diff \"hostile\"]\ncommand = {}\n[core]\nhooksPath = {}\nattributesFile = {}\nexcludesFile = {}\n",
            included.display(), script.display(), script.display(), fixture.root.display(),
            included.display(), included.display()).as_bytes(), 0o600);
        write_file(
            &fixture.worktree().join(".git/objects/info/alternates"),
            b"/outside-unavailable\n",
            0o600,
        );
        write_file(
            &fixture.root.join("template/TEMPLATE_WAS_USED"),
            b"unsafe",
            0o600,
        );
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        let oid = collector
            .ls_tree(&base.tree)
            .unwrap()
            .get(b"a".as_slice())
            .unwrap()
            .oid
            .clone();
        let raw = collector
            .git
            .run(
                &["cat-file", "blob", &oid],
                StdinSource::None,
                false,
                64,
                false,
                collector.deadline_at(),
            )
            .unwrap();
        assert_eq!(raw, b"raw\r\nbytes\0");
        write_file(&fixture.worktree().join("a"), b"after\r\nbytes\0", 0o644);
        assert!(matches!(
            collector.collect(&command_for(&base, &base)),
            WorkspaceCollectDelivery::Candidate(_)
        ));
        assert!(!marker.exists());
        assert!(!collector.git.dir.join("TEMPLATE_WAS_USED").exists());
        assert!(
            collector
                .git
                .dir
                .join("hooks")
                .read_dir()
                .map_or(true, |mut files| files.next().is_none())
        );
    }

    #[test]
    fn h1_r3_hostile_git_input_matrix() {
        for category in [
            "attributes-filters-hooks",
            "templates",
            "config-includes",
            "gitdir-alternates",
            "environment",
        ] {
            let fixture = Fixture::new();
            let mut command = Command::new(std::env::current_exe().unwrap());
            command
                .args([
                    "--exact",
                    "workers::workspace_collect::tests::h1_r3_hostile_git_child",
                    "--nocapture",
                ])
                .env("OPENKIT_H1_HOSTILE_ROOT", &fixture.root);
            match category {
                "templates" => {
                    command.env("GIT_TEMPLATE_DIR", fixture.root.join("template"));
                }
                "config-includes" => {
                    command
                        .env("GIT_CONFIG_GLOBAL", fixture.root.join("bad-config"))
                        .env("GIT_CONFIG_SYSTEM", fixture.root.join("bad-config"));
                }
                "gitdir-alternates" => {
                    command
                        .env("GIT_DIR", fixture.worktree().join(".git"))
                        .env("GIT_WORK_TREE", fixture.worktree())
                        .env("GIT_COMMON_DIR", fixture.worktree().join(".git"))
                        .env(
                            "GIT_OBJECT_DIRECTORY",
                            fixture.worktree().join(".git/objects"),
                        )
                        .env("GIT_ALTERNATE_OBJECT_DIRECTORIES", "/unavailable");
                }
                "environment" => {
                    command
                        .env("GIT_CONFIG_COUNT", "1")
                        .env("GIT_CONFIG_KEY_0", "include.path")
                        .env("GIT_CONFIG_VALUE_0", fixture.root.join("included"))
                        .env("GIT_INDEX_FILE", "/unavailable")
                        .env("GIT_EXTERNAL_DIFF", fixture.root.join("hostile-hook"))
                        .env("XDG_CONFIG_HOME", &fixture.root);
                }
                _ => {}
            }
            let mut child = command
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                if child.try_wait().unwrap().is_some() {
                    break;
                }
                if Instant::now() >= deadline {
                    child.kill().unwrap();
                    child.wait().unwrap();
                    panic!("matrix timeout: {category}");
                }
                thread::sleep(Duration::from_millis(10));
            }
            let output = child.wait_with_output().unwrap();
            assert!(
                output.status.success(),
                "{category}: {} {}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        }
    }
    #[test]
    fn h1_r3_opened_file_kind_is_checked_before_reading() {
        let fixture = Fixture::new();
        let path = fixture.worktree().join("a");
        write_file(&path, b"base", 0o644);
        let mut collector = fixture.open();
        collector.begin_attempt().unwrap();
        let root = open_nofollow_dir(&fixture.worktree()).unwrap();
        let listed = fstatat_nofollow(&root, OsStr::new("a")).unwrap();
        fs::remove_file(&path).unwrap();
        make_fifo(&path);
        let mut entries = Vec::new();
        assert!(
            collector
                .visit_file(&root, OsStr::new("a"), b"a", &listed, &mut entries)
                .is_err()
        );
        assert!(entries.is_empty());
        assert!(collector.hooks.attempt_objects.is_empty());
    }

    /// Reads the real store filesystem without substituting a capacity-measurement failure.
    fn collection_capacity_facts(store: &Path) -> libc::statvfs {
        let path = CString::new(store.as_os_str().as_bytes()).unwrap();
        // SAFETY: statvfs has only integer fields, and zero is valid for each field.
        let mut facts = unsafe { std::mem::zeroed::<libc::statvfs>() };
        // SAFETY: path is NUL-terminated and facts is writable for one complete result.
        assert_eq!(unsafe { libc::statvfs(path.as_ptr(), &mut facts) }, 0);
        facts
    }

    #[test]
    fn filesystem_capacity_collection_writes_under_the_observed_inode_accounting() {
        let fixture = Fixture::new();
        fs::create_dir_all(fixture.worktree()).unwrap();
        let facts = collection_capacity_facts(&fixture.root);
        let available = facts.f_bavail.saturating_mul(facts.f_frsize);
        let inodes_unreported = facts.f_files == 0 && facts.f_ffree == 0 && facts.f_favail == 0;
        let bytes = b"collection capacity sample";
        let can_initialize = available >= 64 * 1024 * 1024 + 1024 * 1024
            && (inodes_unreported || facts.f_favail >= 1040);
        let result = WorkspaceCollector::open(
            Path::new("/usr/bin/git"),
            &fixture.store(),
            &fixture.worktree(),
        );
        if can_initialize {
            let mut collector = result.expect(
                "sufficient bytes and absent or sufficient inode counts must allow store initialization",
            );
            let oid = collector.write_blob(bytes).expect(
                "sufficient bytes and absent or sufficient inode counts must allow collection writes",
            );
            assert_eq!(collector.read_blob(&oid).unwrap(), bytes);
        } else {
            assert!(
                result.is_err(),
                "measured capacity shortage must refuse store initialization"
            );
            assert!(!fixture.store().join("git/HEAD").exists());
        }
    }

    #[test]
    fn filesystem_capacity_collection_keeps_byte_reserve_and_overflow_refusals() {
        let fixture = Fixture::new();
        let mut collector = fixture.open();
        let facts = collection_capacity_facts(&fixture.store());
        let available = facts.f_bavail.saturating_mul(facts.f_frsize);
        // Isolate the filesystem byte reserve from the independent private-store byte ceiling.
        collector.limits.store_bytes = u64::MAX;
        assert!(
            collector.check_capacity(available, 0).is_err(),
            "growth equal to all available bytes must preserve the filesystem byte reserve"
        );
        assert!(collector.check_capacity(u64::MAX, 0).is_err());
    }

    #[test]
    fn h1_r3_physical_usage_includes_preexisting_store_after_reopen() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"base", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        write_file(
            &fixture.store().join("unreachable-residue"),
            &[0u8; 65536],
            0o600,
        );
        drop(collector);
        let mut reopened = fixture.open();
        reopened.limits.store_bytes = 65536;
        assert!(reopened.check_capacity(0, 0).is_err());
        reopened.verify_pair(&base).unwrap();
        assert!(fixture.worktree().join("a").exists());
    }
    #[test]
    fn h1_r3_lost_baseline_retains_source_until_core_names_the_pair() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"base", 0o644);
        let absent = SnapshotPair {
            tree: String::new(),
            manifest: String::new(),
        };
        let mut command = command_for(&absent, &absent);
        command.mode = CollectMode::Baseline;
        let mut collector = fixture.open();
        let first: serde_json::Value =
            serde_json::from_slice(&collector.collect(&command).body()).unwrap();
        assert_eq!(first["outcome"], "baseline");
        let original =
            crate::durable_store::required_pair(first.as_object().unwrap(), "head").unwrap();
        drop(collector);

        let mut reopened = fixture.open();
        reopened.prune().unwrap();
        assert_retained_source(&reopened, &original, b"base", b"0644 1 a\n");
        let retry: serde_json::Value =
            serde_json::from_slice(&reopened.collect(&command).body()).unwrap();
        assert_eq!(retry, first);
        write_file(&fixture.worktree().join("a"), b"changed", 0o600);
        command.request_id = "cd".repeat(32);
        command.collection_id = "new-authorized-baseline".into();
        let next: serde_json::Value =
            serde_json::from_slice(&reopened.collect(&command).body()).unwrap();
        // SOURCE-RETENTION: a new baseline command does not acknowledge the old pair.
        reopened.prune().unwrap();
        assert_retained_source(&reopened, &original, b"base", b"0644 1 a\n");
        assert!(matches!(
            next["outcome"].as_str(),
            Some("effect_failed" | "recovery_required")
        ));
        assert!(reopened.state.is_none());
        drop(reopened);

        let mut reopened = fixture.open();
        reopened.prune().unwrap();
        assert_retained_source(&reopened, &original, b"base", b"0644 1 a\n");
        // Core's first accepted pair establishes the cursor without losing changed work.
        let captured = reopened.collect(&command_for(&original, &original));
        let head = candidate(&captured).head.clone();
        assert_eq!(candidate(&captured).previous_head, original);
        assert_retained_source(&reopened, &original, b"base", b"0644 1 a\n");
        assert_retained_source(&reopened, &head, b"changed", b"0600 1 a\n");
    }
    #[test]
    fn h1_r3_corrupt_existing_promotion_object_is_never_accepted() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"base", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        collector.begin_attempt().unwrap();
        let oid = collector.write_blob(b"new unique promotion bytes").unwrap();
        let fanout = collector.git.dir.join("objects").join(&oid[..2]);
        create_private_dir(&fanout).unwrap();
        let destination = fanout.join(&oid[2..]);
        fs::write(&destination, b"truncated").unwrap();
        assert!(collector.promote_loose().is_err());
        assert_eq!(fs::read(&destination).unwrap(), b"truncated");
        collector.remove_attempt().unwrap();
        collector.verify_pair(&base).unwrap();
    }
    #[test]
    fn h1_r3_baseline_prune_failure_is_not_success() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"base", 0o644);
        let absent = SnapshotPair {
            tree: String::new(),
            manifest: String::new(),
        };
        let mut command = command_for(&absent, &absent);
        command.mode = CollectMode::Baseline;
        let mut collector = fixture.open();
        collector.hooks.fail_prune = true;
        assert_outcome(&collector.collect(&command), &failed_json());
        let protected = collector.protection_pairs().unwrap();
        collector
            .verify_pair(protected.get("baseline").unwrap())
            .unwrap();
        assert!(!collector.git.attempt.exists());
        collector.hooks.fail_prune = false;
        command.request_id = "cd".repeat(32);
        let result: serde_json::Value =
            serde_json::from_slice(&collector.collect(&command).body()).unwrap();
        assert_eq!(result["outcome"], "baseline");
        assert!(collector.state.is_none());
    }
    #[test]
    fn h1_r4_same_oid_file_to_symlink_checks_candidate_source() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"TYPE_SECRET", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        fs::remove_file(fixture.worktree().join("a")).unwrap();
        symlink("TYPE_SECRET", fixture.worktree().join("a")).unwrap();
        let mut command = command_for(&base, &base);
        command.runtime_env = vec!["TYPE_SECRET".into()];
        let delivery = collector.collect(&command);
        if let WorkspaceCollectDelivery::Candidate(candidate) = &delivery {
            assert!(
                candidate
                    .body
                    .bytes()
                    .windows(11)
                    .any(|part| part == b"TYPE_SECRET")
            );
            eprintln!("file_to_symlink: candidate contains TYPE_SECRET");
        }
        assert_outcome(
            &delivery,
            &format!(
                r#"{{"requestId":"{}","outcome":"credential_hit","file":"a"}}"#,
                command.request_id
            ),
        );
        assert_eq!(collector.state.as_ref().unwrap().accepted, base);
        assert!(collector.state.as_ref().unwrap().unacknowledged.is_none());
        collector.verify_pair(&base).unwrap();
    }

    #[test]
    fn h1_r4_same_oid_symlink_to_file_checks_candidate_source() {
        let fixture = Fixture::new();
        fs::create_dir_all(fixture.worktree()).unwrap();
        symlink("TYPE_SECRET", fixture.worktree().join("a")).unwrap();
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        fs::remove_file(fixture.worktree().join("a")).unwrap();
        write_file(&fixture.worktree().join("a"), b"TYPE_SECRET", 0o644);
        let mut command = command_for(&base, &base);
        command.runtime_env = vec!["TYPE_SECRET".into()];
        let delivery = collector.collect(&command);
        if let WorkspaceCollectDelivery::Candidate(candidate) = &delivery {
            assert!(
                candidate
                    .body
                    .bytes()
                    .windows(11)
                    .any(|part| part == b"TYPE_SECRET")
            );
            eprintln!("symlink_to_file: candidate contains TYPE_SECRET");
        }
        assert_outcome(
            &delivery,
            &format!(
                r#"{{"requestId":"{}","outcome":"credential_hit","file":"a"}}"#,
                command.request_id
            ),
        );
        assert_eq!(collector.state.as_ref().unwrap().accepted, base);
        assert!(collector.state.as_ref().unwrap().unacknowledged.is_none());
        collector.verify_pair(&base).unwrap();
    }

    #[test]
    fn h1_r4_executable_bit_only_does_not_check_unchanged_content() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"TYPE_SECRET", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        fs::set_permissions(
            fixture.worktree().join("a"),
            fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        let mut command = command_for(&base, &base);
        command.runtime_env = vec!["TYPE_SECRET".into()];
        let delivery = collector.collect(&command);
        let candidate = candidate(&delivery);
        assert!(
            !candidate
                .body
                .bytes()
                .windows(11)
                .any(|part| part == b"TYPE_SECRET")
        );
        assert_ne!(candidate.head, base);
        collector.verify_pair(&base).unwrap();
    }

    #[test]
    fn h1_r4_ignored_names_do_not_spend_encoded_manifest_budget() {
        let fixture = Fixture::new();
        let ignored = "x".repeat(80);
        write_file(&fixture.worktree().join("a"), b"base", 0o644);
        write_file(
            &fixture.worktree().join(".gitignore"),
            format!("{ignored}\n").as_bytes(),
            0o644,
        );
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        assert_eq!(collector.read_blob(&base.manifest).unwrap().len(), 28);
        let command = command_for(&base, &base);
        collector.limits.metadata_bytes = 28;
        assert!(rendered(&collector.collect(&command)).contains("no_new_head"));
        write_file(&fixture.worktree().join(&ignored), b"ignored", 0o644);
        let delivery = collector.collect(&command);
        eprintln!(
            "ignored 80-byte name with 28-byte manifest: {}",
            rendered(&delivery)
        );
        assert!(rendered(&delivery).contains("no_new_head"));
        collector.limits.metadata_bytes = 27;
        assert_outcome(&collector.collect(&command), &failed_json());
        collector.limits.metadata_bytes = 28;
        assert!(rendered(&collector.collect(&command)).contains("no_new_head"));
        collector.verify_pair(&base).unwrap();
    }
    #[test]
    fn h1_r4_first_only_same_oid_type_change_is_checked() {
        for base_is_symlink in [false, true] {
            let fixture = Fixture::new();
            fs::create_dir_all(fixture.worktree()).unwrap();
            let path = fixture.worktree().join("a");
            if base_is_symlink {
                symlink("TYPE_SECRET", &path).unwrap();
            } else {
                write_file(&path, b"TYPE_SECRET", 0o644);
            }
            let mut collector = fixture.open();
            let base = collector.retain_worktree_as_base();
            fs::remove_file(&path).unwrap();
            if base_is_symlink {
                write_file(&path, b"TYPE_SECRET", 0o644);
            } else {
                symlink("TYPE_SECRET", &path).unwrap();
            }
            let mut command = command_for(&base, &base);
            command.runtime_env = vec!["TYPE_SECRET".into()];
            let delivery = collector.collect_between(&command, || {
                fs::remove_file(&path).unwrap();
                if base_is_symlink {
                    symlink("TYPE_SECRET", &path).unwrap();
                } else {
                    write_file(&path, b"TYPE_SECRET", 0o644);
                }
            });
            assert_outcome(
                &delivery,
                &format!(
                    r#"{{"requestId":"{}","outcome":"credential_hit","file":"a"}}"#,
                    command.request_id
                ),
            );
            assert!(collector.state.as_ref().unwrap().unacknowledged.is_none());
            collector.verify_pair(&base).unwrap();
        }
    }

    #[test]
    fn h1_r4_cumulative_same_oid_type_change_uses_current_checks() {
        let fixture = Fixture::new();
        let path = fixture.worktree().join("a");
        write_file(&path, b"TYPE_SECRET", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        fs::remove_file(&path).unwrap();
        symlink("TYPE_SECRET", &path).unwrap();
        let head = candidate(&collector.collect(&command_for(&base, &base)))
            .head
            .clone();
        let mut command = command_for(&base, &head);
        command.runtime_env = vec!["TYPE_SECRET".into()];
        assert_outcome(
            &collector.collect(&command),
            &format!(
                r#"{{"requestId":"{}","outcome":"credential_hit","file":"a"}}"#,
                command.request_id
            ),
        );
        assert_eq!(collector.state.as_ref().unwrap().accepted, base);
        collector.verify_pair(&base).unwrap();
        collector.verify_pair(&head).unwrap();
    }

    #[test]
    fn h1_r4_ignore_batches_preserve_exclusion_and_entry_count() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("a"), b"base", 0o644);
        write_file(
            &fixture.worktree().join(".gitignore"),
            b"ignored-*\n",
            0o644,
        );
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        for index in 0..900 {
            make_fifo(
                &fixture
                    .worktree()
                    .join(format!("ignored-{index:04}-{}", "x".repeat(70))),
            );
        }
        collector.limits.metadata_bytes = 28;
        collector.limits.entries = 902;
        assert!(rendered(&collector.collect(&command_for(&base, &base))).contains("no_new_head"));
        collector.limits.entries = 901;
        assert_outcome(
            &collector.collect(&command_for(&base, &base)),
            &failed_json(),
        );
        collector.limits.entries = 902;
        assert!(rendered(&collector.collect(&command_for(&base, &base))).contains("no_new_head"));
        collector.verify_pair(&base).unwrap();
    }

    #[test]
    fn h1_r8_source_bytes_limit_reports_candidate_too_large() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("base.txt"), b"ok\n", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();

        write_file(&fixture.worktree().join("huge.bin"), &[b'a'; 128], 0o644);
        collector.limits.source_bytes = 64;
        let too_large = collector.collect(&command_for(&base, &base));
        assert_outcome(&too_large, &recovery("candidate_too_large"));
        assert_eq!(collector.state.as_ref().unwrap().head, base);
        collector.verify_pair(&base).unwrap();

        // Adding the large file to .gitignore lets collection succeed under the same limit.
        write_file(&fixture.worktree().join(".gitignore"), b"huge.bin\n", 0o644);
        let recovered = collector.collect(&command_for(&base, &base));
        assert!(!candidate(&recovered).body.is_empty());

        // A full store stays effect_failed, never candidate_too_large.
        collector.limits.source_bytes = MAX_SOURCE_BYTES;
        collector.limits.store_bytes = 10;
        write_file(&fixture.worktree().join("more.txt"), b"extra data", 0o644);
        let full = collector.collect(&command_for(&base, &base));
        assert_outcome(&full, &failed_json());
        assert!(!rendered(&full).contains("candidate_too_large"));
    }

    #[test]
    fn h1_r8_accepted_files_count_toward_source_limit_even_when_ignored() {
        // Unchanged accepted file (50 B) + new small file (15 B) charges only changed content (15 B <= 60 B).
        let unchanged_fixture = Fixture::new();
        write_file(
            &unchanged_fixture.worktree().join("accepted.bin"),
            &[b'a'; 50],
            0o644,
        );
        let mut unchanged_collector = unchanged_fixture.open();
        let unchanged_base = unchanged_collector.retain_worktree_as_base();
        unchanged_collector.limits.source_bytes = 60;
        assert!(
            rendered(&unchanged_collector.collect(&command_for(&unchanged_base, &unchanged_base)))
                .contains("no_new_head")
        );
        write_file(
            &unchanged_fixture.worktree().join("small.txt"),
            &[b'b'; 15],
            0o644,
        );
        let small_delta =
            unchanged_collector.collect(&command_for(&unchanged_base, &unchanged_base));
        assert!(!candidate(&small_delta).body.is_empty());

        // Separate refusal fixture so the successful candidate above cannot move the cursor under test.
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("accepted.bin"), &[b'a'; 50], 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();

        // Unchanged accepted file (50 B) fits inside 60 B on its own.
        collector.limits.source_bytes = 60;
        assert!(rendered(&collector.collect(&command_for(&base, &base))).contains("no_new_head"));

        // Same-size content change to accepted.bin (50 B) + small new file (15 B) = 65 B > 60 B -> candidate_too_large.
        write_file(&fixture.worktree().join("accepted.bin"), &[b'c'; 50], 0o644);
        write_file(&fixture.worktree().join("small.txt"), &[b'b'; 15], 0o644);
        let combined = collector.collect(&command_for(&base, &base));
        assert_outcome(&combined, &recovery("candidate_too_large"));
        assert_eq!(collector.state.as_ref().unwrap().head, base);

        // Naming the already-accepted file in .gitignore does not exclude its same-size change from the source limit:
        // even after removing small.txt, changed accepted.bin (50 B) + .gitignore (13 B) = 63 B > 60 B.
        fs::remove_file(fixture.worktree().join("small.txt")).unwrap();
        write_file(
            &fixture.worktree().join(".gitignore"),
            b"accepted.bin\n",
            0o644,
        );
        let still_counted = collector.collect(&command_for(&base, &base));
        assert_outcome(&still_counted, &recovery("candidate_too_large"));
        assert_eq!(collector.state.as_ref().unwrap().head, base);

        // Shrinking the already-accepted file lets collection succeed under the same limit.
        write_file(&fixture.worktree().join("accepted.bin"), b"tiny", 0o644);
        write_file(&fixture.worktree().join("small.txt"), &[b'b'; 15], 0o644);
        let recovered = collector.collect(&command_for(&base, &base));
        assert!(!candidate(&recovered).body.is_empty());
    }

    #[test]
    fn h1_r8_candidate_bytes_limit_reports_candidate_too_large() {
        let fixture = Fixture::new();
        write_file(&fixture.worktree().join("base.txt"), b"ok\n", 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();

        write_file(
            &fixture.worktree().join("diff-heavy.txt"),
            &[b'b'; 256],
            0o600,
        );
        // Source scan passes (source_bytes is production 256 MiB), while candidate archive exceeds 128 bytes.
        collector.limits.candidate_bytes = 128;
        let too_large = collector.collect(&command_for(&base, &base));
        assert_outcome(&too_large, &recovery("candidate_too_large"));
        assert_eq!(collector.state.as_ref().unwrap().head, base);
        collector.verify_pair(&base).unwrap();
        let leftover_candidates: Vec<_> = fs::read_dir(&collector.store)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| name.starts_with("candidate-"))
            })
            .collect();
        assert!(leftover_candidates.is_empty());

        // Mode-record append boundary: allow the git diff bytes to fit, then fail when modes push total over the limit.
        let measure_fixture = Fixture::new();
        write_file(&measure_fixture.worktree().join("base.txt"), b"ok\n", 0o644);
        let mut measure = measure_fixture.open();
        let measure_base = measure.retain_worktree_as_base();
        write_file(
            &measure_fixture.worktree().join("secret.txt"),
            b"x\n",
            0o600,
        );
        let full_len = candidate(&measure.collect(&command_for(&measure_base, &measure_base)))
            .body
            .len();
        assert!(full_len > 1);

        let mode_fixture = Fixture::new();
        write_file(&mode_fixture.worktree().join("base.txt"), b"ok\n", 0o644);
        let mut mode_collector = mode_fixture.open();
        let mode_base = mode_collector.retain_worktree_as_base();
        write_file(&mode_fixture.worktree().join("secret.txt"), b"x\n", 0o600);
        mode_collector.limits.candidate_bytes = full_len - 1;
        let mode_too_large = mode_collector.collect(&command_for(&mode_base, &mode_base));
        assert_outcome(&mode_too_large, &recovery("candidate_too_large"));
        assert_eq!(mode_collector.state.as_ref().unwrap().head, mode_base);
        mode_collector.verify_pair(&mode_base).unwrap();
    }

    fn transfer_context(clock: Arc<dyn crate::exec_core::Clock>, ms: u64) -> ExecCtx {
        ExecCtx::bind(
            crate::exec_core::AttemptId::for_test(503),
            OwnerBudget::new(ms, None, None),
            clock.now(),
            clock,
            crate::exec_core::AttemptCancelHandle::new(),
            EpochCancelToken::new(),
        )
    }

    #[test]
    fn m7_scan_expires_while_the_transfer_is_still_live() {
        let fixture = Fixture::new();
        let base = fixture.open().retain_worktree_as_base();
        write_file(&fixture.worktree().join("changed"), b"new", 0o644);
        let clock = Arc::new(crate::exec_core::ManualClock::new(0));
        let transfer = transfer_context(clock.clone(), 300_000);
        let scan = CollectCancelCtx::for_scan(&transfer);
        let mut collector = WorkspaceCollector::open_with_fd_started_ctx(
            Path::new(HOST_GIT),
            &fixture.store(),
            open_nofollow_dir(&fixture.worktree()).unwrap(),
            Instant::now(),
            Some(scan),
        )
        .unwrap();
        let delivery = collector.collect_between(&command_for(&base, &base), || {
            clock.advance_ms(121_000);
        });
        assert_eq!(
            serde_json::from_slice::<Value>(&delivery.body()).unwrap()["outcome"],
            "effect_failed"
        );
        assert!(transfer.check().is_ok());
        assert_eq!(transfer.remaining(), Duration::from_secs(179));
        let shorter = transfer_context(clock, 10_000);
        assert_eq!(
            CollectCancelCtx::for_scan(&shorter).deadline_at(),
            shorter.deadline_at()
        );
    }

    #[test]
    fn m7_growing_ignore_file_never_reads_past_the_remaining_bytes() {
        use std::io::Seek;
        let fixture = Fixture::new();
        let path = fixture.worktree().join("nested/.gitignore");
        write_file(&path, &[b'x'; 32], 0o644);
        let dir = open_nofollow_dir(path.parent().unwrap()).unwrap();
        let mut collector = fixture.open();
        collector.begin_attempt().unwrap();
        collector.scanned_bytes = collector.limits.scan_bytes - 32;
        collector
            .load_ignore(&dir, b"nested", &mut WalkBudget::default())
            .unwrap();
        assert_eq!(collector.scanned_bytes, collector.limits.scan_bytes);
        let fd = openat_file(&dir, ".gitignore").unwrap();
        let opened = fstat(&fd).unwrap();
        let mut file = File::from(fd);
        OpenOptions::new()
            .append(true)
            .open(path)
            .unwrap()
            .write_all(b"y")
            .unwrap();
        assert!(matches!(
            read_regular_contents(&file, &opened),
            Err(ScanFault::Failed)
        ));
        assert_eq!(file.stream_position().unwrap(), 32);
    }

    #[test]
    fn m7_second_collection_with_large_unchanged_tree_and_small_change_succeeds() {
        let fixture = Fixture::new();
        write_file(
            &fixture.worktree().join("unchanged.bin"),
            &[b'u'; 128],
            0o644,
        );
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();

        // First collection after base with a small new file (12 B) while unchanged.bin (128 B) > 64 B.
        write_file(
            &fixture.worktree().join("delta-1.txt"),
            b"first-delta\n",
            0o644,
        );
        collector.limits.source_bytes = 64;
        let first = collector.collect(&command_for(&base, &base));
        let first_cand = candidate(&first);
        assert!(!first_cand.body.is_empty());

        // Second collection with one more small change (13 B) while unchanged.bin (128 B) stays unchanged.
        write_file(
            &fixture.worktree().join("delta-2.txt"),
            b"second-delta\n",
            0o644,
        );
        let second = collector.collect(&command_for(&base, &first_cand.head));
        let second_cand = candidate(&second);
        assert!(!second_cand.body.is_empty());
        assert_ne!(second_cand.head, first_cand.head);
    }

    #[test]
    fn m7_same_size_modification_is_charged_against_changed_content_limit() {
        let fixture = Fixture::new();
        write_file(
            &fixture.worktree().join("same-size.bin"),
            &[b'a'; 80],
            0o644,
        );
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();

        // Unchanged 80 B file succeeds under a 64 B changed-content limit.
        collector.limits.source_bytes = 64;
        assert!(rendered(&collector.collect(&command_for(&base, &base))).contains("no_new_head"));

        // Overwriting the 80 B file with 80 B of different bytes must charge 80 B > 64 B.
        write_file(
            &fixture.worktree().join("same-size.bin"),
            &[b'z'; 80],
            0o644,
        );
        let modified = collector.collect(&command_for(&base, &base));
        assert_outcome(&modified, &recovery("candidate_too_large"));
        assert_eq!(collector.state.as_ref().unwrap().head, base);
        collector.verify_pair(&base).unwrap();
    }

    #[test]
    fn m7_unchanged_file_modified_during_read_stays_consistent() {
        let fixture = Fixture::new();
        let target = fixture.worktree().join("racy.bin");
        write_file(&target, &[b'a'; 80], 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();

        // Mutate the file to a different 80-byte payload right before the second scan reads it.
        let mut reads = 0u32;
        let path_for_hook = target.clone();
        collector.hooks.before_file_read = Some(Box::new(move || {
            reads += 1;
            if reads == 2 {
                write_file(&path_for_hook, &[b'b'; 80], 0o644);
            }
        }));
        collector.limits.source_bytes = 128;
        let delivery = collector.collect(&command_for(&base, &base));
        let cand = candidate(&delivery);
        assert!(cand.unstable);
        assert_ne!(cand.head, base);
    }

    #[test]
    fn m7_same_size_edit_charges_both_reads_but_only_one_change() {
        let fixture = Fixture::new();
        let file = fixture.worktree().join("same-size.bin");
        write_file(&file, &[b'a'; 48], 0o644);
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        write_file(&file, &[b'b'; 48], 0o644);
        collector.limits.source_bytes = 64;
        collector.limits.scan_bytes = 64;
        assert_outcome(
            &collector.collect(&command_for(&base, &base)),
            &failed_json(),
        );
        assert_eq!(collector.state.as_ref().unwrap().head, base);

        collector.limits.scan_bytes = 96;
        collector.limits.source_bytes = 48;
        candidate(&collector.collect(&command_for(&base, &base)));
    }

    #[test]
    fn m7_validation_cannot_spend_the_changed_content_allowance_again() {
        let fixture = Fixture::new();
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();
        let file = fixture.worktree().join("new.bin");
        write_file(&file, &[b'a'; 48], 0o644);
        collector.limits.source_bytes = 64;
        let result = collector.collect_between(&command_for(&base, &base), || {
            write_file(&file, &[b'b'; 48], 0o644);
        });
        assert_outcome(&result, &recovery("candidate_too_large"));
        assert_eq!(collector.state.as_ref().unwrap().head, base);
    }

    #[test]
    fn m7_scan_bytes_bound_enforced_independently_of_changed_content_limit() {
        let fixture = Fixture::new();
        write_file(
            &fixture.worktree().join("unchanged.bin"),
            &[b'u'; 128],
            0o644,
        );
        let mut collector = fixture.open();
        let base = collector.retain_worktree_as_base();

        // Even with a generous changed-content limit, exceeding scan_bytes refuses with effect_failed.
        collector.limits.source_bytes = MAX_SOURCE_BYTES;
        collector.limits.scan_bytes = 64;
        let refused = collector.collect(&command_for(&base, &base));
        assert_outcome(&refused, &failed_json());
        assert!(!rendered(&refused).contains("candidate_too_large"));
        assert_eq!(collector.state.as_ref().unwrap().head, base);
    }
}
