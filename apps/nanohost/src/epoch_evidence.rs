//! Bounded private evidence for Runtime Epoch invalidation and rebuild timing.

use std::ffi::{CString, OsString};
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, FileExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, TryLockError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};

/// Fixed epoch-external directory for private NanoHost evidence.
pub const EVIDENCE_ROOT: &str = "/var/lib/openkit/nanohost-evidence";

/// Temporary first-fence timestamp carried across NanoHost process restarts until readiness.
pub const REBUILD_FENCE_STARTED_PATH: &str = "/var/lib/openkit/nanohost/.rebuild-fence-started";

/// Maximum encoded size of one report or disposition note.
pub const MAX_ARTIFACT_BYTES: usize = 8 * 1024 * 1024;

/// Budget from the first failure through completion of the staged write and sync.
///
/// Publication may finish after this budget and does not extend the fence.
/// The publish rename has no time bound and can first become visible after the fence ends.
pub const EXPORT_TIMEOUT: Duration = Duration::from_secs(2);

/// Name suffix of an artifact that is written but not published. A file with this suffix is not a report or a note.
const STAGED_SUFFIX: &str = ".staged";

/// Maximum combined number of reports and notes retained by NanoHost.
pub const RETAINED_ARTIFACTS: usize = 20;

/// Accepted fence-to-ready target for one fresh Runtime Epoch.
pub const REBUILD_TARGET: Duration = Duration::from_secs(90);

/// Inclusive fence-to-ready hard bound; a violation is reported before the next process rebuilds.
pub const REBUILD_HARD_LIMIT: Duration = Duration::from_secs(300);

static NEXT_ARTIFACT: AtomicU64 = AtomicU64::new(0);

/// Closed trigger vocabulary for invalidation initiated by a live NanoHost.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EpochInvalidationTrigger {
    /// An accepted sandbox create has an uncertain outcome.
    UncertainCreate,
    /// An accepted sandbox delete has an uncertain outcome.
    UncertainDelete,
    /// An effect-capable epoch member exited.
    MemberExit,
    /// An effect-capable member no longer has the expected identity.
    MemberIdentityChange,
    /// An effect-capable member restarted independently.
    MemberLocalRestart,
    /// Sandbox containment is lost or cannot be proved.
    ContainmentLoss,
    /// Fresh epoch creation did not complete.
    EpochCreationFailure,
    /// An explicit operator action invalidated the epoch.
    OperatorAction,
    /// A live ready epoch hit a terminal outer-session failure.
    TerminalSessionFailure,
}

impl EpochInvalidationTrigger {
    /// Returns the exact stable trigger spelling used in private evidence.
    const fn as_str(self) -> &'static str {
        match self {
            Self::UncertainCreate => "uncertain-create",
            Self::UncertainDelete => "uncertain-delete",
            Self::MemberExit => "member-exit",
            Self::MemberIdentityChange => "member-identity-change",
            Self::MemberLocalRestart => "member-local-restart",
            Self::ContainmentLoss => "containment-loss",
            Self::EpochCreationFailure => "epoch-creation-failure",
            Self::OperatorAction => "operator-action",
            Self::TerminalSessionFailure => "terminal-session-failure",
        }
    }
}

impl FromStr for EpochInvalidationTrigger {
    type Err = &'static str;

    /// Parses only the accepted live-NanoHost invalidation trigger vocabulary.
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "uncertain-create" => Ok(Self::UncertainCreate),
            "uncertain-delete" => Ok(Self::UncertainDelete),
            "member-exit" => Ok(Self::MemberExit),
            "member-identity-change" => Ok(Self::MemberIdentityChange),
            "member-local-restart" => Ok(Self::MemberLocalRestart),
            "containment-loss" => Ok(Self::ContainmentLoss),
            "epoch-creation-failure" => Ok(Self::EpochCreationFailure),
            "operator-action" => Ok(Self::OperatorAction),
            "terminal-session-failure" => Ok(Self::TerminalSessionFailure),
            _ => Err("unknown NanoHost-initiated invalidation trigger"),
        }
    }
}

/// Closed trigger vocabulary for invalidation observed after NanoHost absence.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AbsentEpochTrigger {
    /// NanoHost exited without exporting an invalidation report.
    NanoHostCrash,
    /// NanoHost was killed before it could export a report.
    NanoHostKilled,
    /// NanoHost lost its own configured identity.
    NanoHostIdentityLoss,
    /// The execution server restarted.
    ExecutionServerRestart,
    /// The execution host was lost.
    HostLoss,
}

impl AbsentEpochTrigger {
    /// Returns the exact stable trigger spelling used in a disposition note.
    const fn as_str(self) -> &'static str {
        match self {
            Self::NanoHostCrash => "nanohost-crash",
            Self::NanoHostKilled => "nanohost-killed",
            Self::NanoHostIdentityLoss => "nanohost-identity-loss",
            Self::ExecutionServerRestart => "execution-server-restart",
            Self::HostLoss => "host-loss",
        }
    }
}

impl FromStr for AbsentEpochTrigger {
    type Err = &'static str;

    /// Parses only the accepted NanoHost-absent invalidation trigger vocabulary.
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "nanohost-crash" => Ok(Self::NanoHostCrash),
            "nanohost-killed" => Ok(Self::NanoHostKilled),
            "nanohost-identity-loss" => Ok(Self::NanoHostIdentityLoss),
            "execution-server-restart" => Ok(Self::ExecutionServerRestart),
            "host-loss" => Ok(Self::HostLoss),
            _ => Err("unknown NanoHost-absent invalidation trigger"),
        }
    }
}

/// Result of one append-only private evidence export.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EvidenceArtifact {
    /// Exact newly created artifact path inside the configured evidence root.
    pub path: PathBuf,
    /// Whether the complete staged content was written and synced within the export bounds.
    ///
    /// Publication time has no effect on completeness.
    pub complete: bool,
}

/// Owns bounded append-only writes below one private evidence root.
#[derive(Clone)]
pub struct EpochEvidenceWriter {
    root: PathBuf,
    /// Gives fixture writers the same final name to exercise publication collisions.
    #[cfg(test)]
    artifact_name_override: Option<String>,
    /// Holds a fixture's staged export before the final time check.
    #[cfg(test)]
    before_publish: Option<std::sync::Arc<dyn Fn() + Send + Sync>>,
    /// Pauses only a fixture's measurement between its initial and final image observations.
    #[cfg(test)]
    pub(crate) inventory_recheck: Option<std::sync::Arc<dyn Fn() + Send + Sync>>,
    /// Delays only a fixture's fence at a named scheduling point of the monitor or of its evidence worker.
    #[cfg(test)]
    pub(crate) schedule_point: Option<std::sync::Arc<dyn Fn(&'static str) + Send + Sync>>,
}

impl EpochEvidenceWriter {
    /// Opens or creates one private evidence root and enforces mode `0700`.
    ///
    /// # Errors
    ///
    /// Returns an I/O error when the root cannot be created or secured.
    pub fn new(root: PathBuf) -> io::Result<Self> {
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&root)?;
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700))?;
        Ok(Self {
            root,
            #[cfg(test)]
            artifact_name_override: None,
            #[cfg(test)]
            before_publish: None,
            #[cfg(test)]
            inventory_recheck: None,
            #[cfg(test)]
            schedule_point: None,
        })
    }

    /// Runs a fixture's delay when the fence reaches the scheduling point `point`.
    #[cfg(test)]
    pub(crate) fn reach_schedule_point(&self, point: &'static str) {
        if let Some(hook) = &self.schedule_point {
            hook(point);
        }
    }

    /// Holds only a fixture's evidence worker, so tests can observe the real fence deadline.
    ///
    /// The hook runs when the artifact is staged, immediately before the last read of the time bound. A hook that returns after the bound thus models an export whose I/O ended late.
    #[cfg(test)]
    pub(crate) fn before_publish(&mut self, hook: std::sync::Arc<dyn Fn() + Send + Sync>) {
        self.before_publish = Some(hook);
    }

    /// Appends one bounded redacted report for a live-NanoHost invalidation.
    ///
    /// `started` is the first failure instant recorded by the caller.
    ///
    /// # Errors
    ///
    /// Returns an I/O or encoding error when no artifact can be appended.
    pub fn export_invalidation(
        &mut self,
        trigger: EpochInvalidationTrigger,
        fields: &[(&str, &str)],
        started: Instant,
    ) -> io::Result<EvidenceArtifact> {
        self.export(
            "epoch-invalidation",
            trigger.as_str(),
            fields,
            started,
            false,
        )
    }

    /// Appends one bounded prior-epoch note from observable host state.
    ///
    /// `started` is the export start for the caller's observation of a prior Epoch's absence.
    ///
    /// # Errors
    ///
    /// Returns an I/O or encoding error when no artifact can be appended.
    pub fn export_absent_disposition(
        &mut self,
        trigger: AbsentEpochTrigger,
        fields: &[(&str, &str)],
        started: Instant,
    ) -> io::Result<EvidenceArtifact> {
        self.export(
            "prior-epoch-disposition",
            trigger.as_str(),
            fields,
            started,
            true,
        )
    }

    /// Encodes, stages, publishes, and prunes one owned evidence artifact.
    ///
    /// The writer checks the time bound after it writes and syncs the staged artifact. If the write or sync runs past the bound, the writer truncates the artifact and marks it incomplete.
    ///
    /// One atomic rename publishes the staged bytes. A collision returns an error and preserves the existing artifact. The publish rename has no time bound and can first become visible after the fence ends.
    fn export(
        &mut self,
        kind: &str,
        trigger: &str,
        fields: &[(&str, &str)],
        started: Instant,
        absent: bool,
    ) -> io::Result<EvidenceArtifact> {
        let mut complete = started.elapsed() < EXPORT_TIMEOUT;
        let mut safe_fields = Map::new();
        if complete {
            for &(name, value) in fields {
                if started.elapsed() >= EXPORT_TIMEOUT {
                    complete = false;
                    safe_fields.clear();
                    break;
                }
                if accepted_field(name, absent) {
                    safe_fields.insert(name.to_owned(), Value::String(redact(value)));
                } else {
                    complete = false;
                }
            }
        }

        let mut payload = serde_json::to_vec(&json!({
            "kind": kind,
            "trigger": trigger,
            "complete": complete,
            "fields": safe_fields,
        }))?;
        if payload.len() > MAX_ARTIFACT_BYTES || started.elapsed() >= EXPORT_TIMEOUT {
            complete = false;
            payload = truncated_payload(kind, trigger)?;
        }

        let name = artifact_name(kind);
        #[cfg(test)]
        let name = self.artifact_name_override.clone().unwrap_or(name);
        let path = self.root.join(&name);
        let staged = self.root.join(format!("{name}{STAGED_SUFFIX}"));
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&staged)?;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        file.write_all(&payload)?;
        file.sync_all()?;
        #[cfg(test)]
        if let Some(hook) = &self.before_publish {
            hook();
        }
        if complete && started.elapsed() >= EXPORT_TIMEOUT {
            complete = false;
            let truncated = truncated_payload(kind, trigger)?;
            file.write_all_at(&truncated, 0)?;
            file.set_len(truncated.len() as u64)?;
            file.sync_all()?;
        }
        #[cfg(test)]
        self.reach_schedule_point("before-evidence-publish");
        if let Err(error) = publish_staged(&staged, &path) {
            if error.kind() == io::ErrorKind::AlreadyExists {
                match fs::remove_file(&staged) {
                    Ok(()) => {}
                    Err(remove_error) if remove_error.kind() == io::ErrorKind::NotFound => {}
                    Err(remove_error) => return Err(remove_error),
                }
            }
            return Err(error);
        }
        self.prune()?;
        Ok(EvidenceArtifact { path, complete })
    }

    /// Removes only older owned report and note files beyond the shared bound.
    ///
    /// A staged file counts as its artifact. Thus the bound also removes a staged file that an ended process left. The staged file of an export in progress is among the newest and stays.
    fn prune(&self) -> io::Result<()> {
        let mut artifacts = Vec::new();
        for entry in fs::read_dir(&self.root)? {
            let entry = entry?;
            let path = entry.path();
            if let Some(sequence) = artifact_sequence(&path) {
                artifacts.push((sequence.to_owned(), entry));
            }
        }
        artifacts.sort_by(|left, right| left.0.cmp(&right.0));
        let remove_count = artifacts.len().saturating_sub(RETAINED_ARTIFACTS);
        for (_, entry) in artifacts.into_iter().take(remove_count) {
            fs::remove_file(entry.path())?;
        }
        Ok(())
    }
}

/// Gives the staged file its final name atomically and returns an error if that name exists.
///
/// The evidence directory needs a filesystem with exclusive rename (Linux `RENAME_NOREPLACE`, macOS `RENAME_EXCL`); on other filesystems the export fails with the OS error and never replaces a file.
fn publish_staged(staged: &Path, path: &Path) -> io::Result<()> {
    let staged = CString::new(staged.as_os_str().as_encoded_bytes())?;
    let path = CString::new(path.as_os_str().as_encoded_bytes())?;
    #[cfg(target_os = "linux")]
    // SAFETY: Both paths are NUL-terminated and remain live for the call.
    let result = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            staged.as_ptr(),
            libc::AT_FDCWD,
            path.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    #[cfg(target_os = "macos")]
    // SAFETY: Both paths are NUL-terminated and remain live for the call.
    let result = unsafe { libc::renamex_np(staged.as_ptr(), path.as_ptr(), libc::RENAME_EXCL) };
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// Observable startup state needed to distinguish fresh start from recovery.
pub struct RecoveryObservation {
    /// Persisted prior initiated-fence timestamp, when one exists.
    pub fence_started: Option<SystemTime>,
    /// Redacted residual prior-epoch identities proving NanoHost-absent recovery.
    pub absent_prior_epochs: Option<String>,
    /// Number of residual prior epoch roots observed at startup.
    pub residual_roots: usize,
    /// Exact root names observed before cleanup or custody.
    pub prior_epoch_names: Vec<String>,
}

impl RecoveryObservation {
    /// Moves expired-interval roots into private custody on each root's own filesystem.
    ///
    /// The old operational marker names the custody set. A process interrupted between
    /// renames resumes that same set without reading forensic contents as authority.
    /// Only the newest completed set is kept; an interrupted replacement can also keep
    /// its predecessor until every root has moved. Retained Worker roots are never used.
    ///
    /// # Errors
    ///
    /// Returns an error for an unproved timestamp, changed root, mount cleanup failure,
    /// conflicting destination, or failed durable rename. The caller must keep the marker.
    pub fn custody_prior_epoch_roots(
        &self,
        marker: &RebuildMarker,
        state_root: &Path,
        run_root: &Path,
    ) -> io::Result<()> {
        let started = self
            .fence_started
            .ok_or_else(|| io::Error::other("custody fence missing"))?;
        let nanos = started
            .duration_since(UNIX_EPOCH)
            .map_err(io::Error::other)?
            .as_nanos();
        let name = format!("rebuild-{nanos}");
        let state_custody = recovery_custody_root(state_root)?;
        let run_custody = recovery_custody_root(run_root)?;
        for root in [&state_custody, &run_custody] {
            private_custody_directory(root)?;
            private_custody_directory(&root.join(&name))?;
        }
        let custody_marker = state_custody.join(&name).join(".rebuild-fence-started");
        marker.copy_to_custody(&custody_marker, started)?;
        for epoch in &self.prior_epoch_names {
            let runtime_path = run_root.join(epoch);
            match fs::symlink_metadata(&runtime_path) {
                Ok(metadata) if metadata.file_type().is_dir() => {
                    crate::credential_carrier::remove_fenced_epoch_carriers(&runtime_path)?;
                    custody_rename(&runtime_path, &run_custody.join(&name).join(epoch))?;
                }
                Ok(_) => return Err(io::Error::other("prior runtime root changed shape")),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
            let state_path = state_root.join(epoch);
            if !fs::symlink_metadata(&state_path)?.file_type().is_dir() {
                return Err(io::Error::other("prior epoch root changed shape"));
            }
            custody_rename(&state_path, &state_custody.join(&name).join(epoch))?;
        }
        for (source, custody) in [(state_root, &state_custody), (run_root, &run_custody)] {
            sync_directory(&custody.join(&name))?;
            sync_directory(custody)?;
            // /run can already be absent after a host restart.
            match sync_directory(source) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
            prune_custody(custody, &name)?;
        }
        Ok(())
    }

    /// Removes the exact prior state and runtime roots observed before fresh planning.
    ///
    /// # Errors
    ///
    /// Returns an I/O or invalid-data error when an observed root changed shape or
    /// cannot be removed. A missing runtime root is accepted because `/run` is
    /// independently ephemeral; an observed state root must remain a directory.
    pub fn remove_prior_epoch_roots(&self, state_root: &Path, run_root: &Path) -> io::Result<()> {
        for name in &self.prior_epoch_names {
            let runtime_path = run_root.join(name);
            match fs::symlink_metadata(&runtime_path) {
                Ok(metadata) if metadata.file_type().is_dir() => {
                    crate::credential_carrier::remove_fenced_epoch_carriers(&runtime_path)?;
                    fs::remove_dir_all(&runtime_path)?;
                }
                Ok(_) => return Err(io::Error::other("prior runtime root changed shape")),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }

            let state_path = state_root.join(name);
            match fs::symlink_metadata(&state_path) {
                Ok(metadata) if metadata.file_type().is_dir() => {
                    fs::remove_dir_all(&state_path)?;
                }
                Ok(_) => return Err(io::Error::other("prior epoch root changed shape")),
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }
}

/// Refuses to overwrite any earlier custody copy before moving one complete root.
fn custody_rename(source: &Path, destination: &Path) -> io::Result<()> {
    match fs::symlink_metadata(destination) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => fs::rename(source, destination),
        Err(error) => Err(error),
        Ok(_) => Err(io::Error::other("custody destination occupied")),
    }
}

/// Returns the custody sibling of one fixed operational root.
fn recovery_custody_root(root: &Path) -> io::Result<PathBuf> {
    let name = root
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| io::Error::other("custody root invalid"))?;
    Ok(root.with_file_name(format!("{name}-recovery")))
}

/// Creates only a private directory, rejecting a pre-existing symlink or other shape.
fn private_custody_directory(path: &Path) -> io::Result<()> {
    match DirBuilder::new().mode(0o700).create(path) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            if !fs::symlink_metadata(path)?.file_type().is_dir() {
                return Err(io::Error::other("custody directory changed shape"));
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            // A host restart can remove the complete /run/openkit parent.
            let parent = path
                .parent()
                .ok_or_else(|| io::Error::other("custody parent missing"))?;
            private_custody_directory(parent)?;
            return private_custody_directory(path);
        }
        Err(error) => return Err(error),
    }
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    sync_directory(path)?;
    // Persist this directory's name before any source rename can become durable.
    // Also sync on resume: a prior process may have created it without finishing.
    sync_directory(
        path.parent()
            .ok_or_else(|| io::Error::other("custody parent missing"))?,
    )
}

/// Syncs a proved directory without following its final symlink.
fn sync_directory(path: &Path) -> io::Result<()> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(path)?
        .sync_all()
}

/// Keeps only this completed custody set and leaves unrelated entries untouched.
fn prune_custody(root: &Path, current: &str) -> io::Result<()> {
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if name != current
            && name.strip_prefix("rebuild-").is_some_and(|suffix| {
                !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_digit())
            })
        {
            if !entry.file_type()?.is_dir() {
                return Err(io::Error::other("custody set changed shape"));
            }
            fs::remove_dir_all(entry.path())?;
        }
    }
    sync_directory(root)
}

/// Observes prior roots against one explicit first-fence marker without reading forensic artifacts.
///
/// # Errors
///
/// Returns an I/O or invalid-data error when observable recovery state cannot be read safely.
pub(crate) fn observe_recovery_at(
    state_root: &Path,
    marker: &RebuildMarker,
) -> io::Result<RecoveryObservation> {
    let fence_started = marker.observe()?;
    let mut prior_epochs = Vec::new();
    match fs::read_dir(state_root) {
        Ok(entries) => {
            for entry in entries {
                let entry = entry?;
                if entry.file_type()?.is_dir() {
                    let name = entry.file_name();
                    if name.to_str().is_some_and(|name| name.starts_with("epoch-")) {
                        prior_epochs.push(name.to_string_lossy().into_owned());
                    }
                }
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    prior_epochs.sort();
    let residual_roots = prior_epochs.len();
    Ok(RecoveryObservation {
        fence_started,
        absent_prior_epochs: (fence_started.is_none() && residual_roots > 0)
            .then(|| prior_epochs.join(",")),
        residual_roots,
        prior_epoch_names: prior_epochs,
    })
}

/// Reads one optional first-fence timestamp without consulting forensic artifacts.
fn read_fence_started(path: &Path) -> io::Result<Option<SystemTime>> {
    match fs::read_to_string(path) {
        Ok(value) => {
            let nanos = value.parse::<u64>().map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidData, "invalid fence timestamp")
            })?;
            Ok(Some(UNIX_EPOCH + Duration::from_nanos(nanos)))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// Owns the rebuild marker shared by startup, readiness and the failure worker.
///
/// The lock orders disk access and tracks the exact value consumed in this process.
/// A surviving marker is a budget candidate after the in-memory consumption proof is lost.
pub(crate) struct RebuildMarker {
    path: PathBuf,
    consumed: Mutex<Option<SystemTime>>,
}

impl RebuildMarker {
    /// Opens an owner for the given name without touching the filesystem.
    pub(crate) fn new(path: PathBuf) -> Self {
        Self {
            path,
            consumed: Mutex::new(None),
        }
    }

    /// Recovers the marker and cleans up abandoned stages after predecessor absence.
    fn observe(&self) -> io::Result<Option<SystemTime>> {
        let _guard = self.consumed.lock().unwrap();
        let recovered = recover_fence_started(&self.path)?;
        remove_stale_marker_stages(&self.path)?;
        Ok(recovered)
    }

    /// Records an observed startup boundary when no prior marker survived.
    pub(crate) fn record_observed_start_at(&self, started: SystemTime) -> io::Result<()> {
        self.record_observed_start_with(started, || Ok(()))
    }

    /// Stages a first failure before the drain and publishes it afterwards.
    ///
    /// Startup can recover this worker's complete staged bytes if termination cuts
    /// the worker off before publication.
    pub(crate) fn record_fence_started_at(
        &self,
        started: SystemTime,
        drain: impl FnOnce(),
    ) -> io::Result<()> {
        let mut consumed = self.consumed.lock().unwrap();
        let staged = (|| {
            let current = read_fence_started(&self.path)?;
            let replace = current.is_some() && current == *consumed;
            *consumed = None;
            if current.is_some() && !replace {
                return Ok(None);
            }
            let nanos = fence_nanos(started)?;
            let staged = stage_private_file_with_id(
                &self.path,
                nanos.to_string().as_bytes(),
                uuid::Uuid::from_u128(u128::from(nanos)),
            )?;
            sync_directory(marker_parent(&self.path))?;
            #[cfg(test)]
            if replace
                && std::env::var_os("NANOHOST_FIXTURE_STOP_AFTER_REPLACEMENT_STAGE").is_some()
            {
                std::process::exit(81);
            }
            Ok::<_, io::Error>(Some((staged, replace)))
        })();
        // A marker I/O error does not change which writes the report must wait for.
        drain();
        if let Some((staged, replace)) = staged? {
            publish_fence_stage(&self.path, &staged, replace)?;
        }
        Ok(())
    }

    /// Exposes the staged write boundary to the interruption witness.
    fn record_observed_start_with(
        &self,
        started: SystemTime,
        before_publish: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        let _guard = self.consumed.lock().unwrap();
        write_fence_started_at(&self.path, started, false, before_publish)
    }

    /// Commits consumption in memory while excluding a concurrent marker record.
    ///
    /// The decision callback runs under the separate failure gate and performs no I/O.
    /// In the live Epoch, a competing marker record belongs to a monitor that has already failed.
    pub(crate) fn commit_consumption(
        &self,
        started: Option<SystemTime>,
        commit: impl FnOnce() -> Result<(), ()>,
    ) -> Result<(), ()> {
        let mut consumed = self.consumed.try_lock().map_err(|_| ())?;
        commit()?;
        *consumed = started;
        Ok(())
    }

    /// Removes the exact consumed value, preserving a failure recorded after the commit.
    ///
    /// When the worker holds the lock, it owns publication of the next timestamp. Leaving
    /// the old value is conservative if that publication is interrupted.
    ///
    /// The unlink can remain unsynced. A restart that sees the consumed value uses
    /// it as a conservative budget candidate, and the worker can stage without waiting for a sync.
    pub(crate) fn remove_consumed(&self, started: SystemTime) -> io::Result<()> {
        let mut consumed = match self.consumed.try_lock() {
            Ok(consumed) => consumed,
            Err(TryLockError::WouldBlock) => return Ok(()),
            Err(TryLockError::Poisoned(_)) => {
                return Err(io::Error::other("rebuild marker lock poisoned"));
            }
        };
        if *consumed == Some(started) && read_fence_started(&self.path)? == Some(started) {
            fs::remove_file(&self.path)?;
            *consumed = None;
        }
        Ok(())
    }

    /// Copies the old measurement into the proved recovery custody set.
    fn copy_to_custody(&self, path: &Path, started: SystemTime) -> io::Result<()> {
        let _guard = self.consumed.lock().unwrap();
        remove_stale_marker_stages(path)?;
        write_fence_started_at(path, started, false, || Ok(()))
    }

    /// Renews the expired interval after its timestamp and roots are in durable custody.
    pub(crate) fn renew_expired_interval(
        &self,
        expired: SystemTime,
        now: SystemTime,
        before_publish: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<()> {
        let _guard = self.consumed.lock().unwrap();
        if read_fence_started(&self.path)? != Some(expired) {
            return Err(io::Error::other("expired rebuild marker changed"));
        }
        write_fence_started_at(&self.path, now, true, before_publish)
    }
}

/// Publishes a complete marker under the owner's lock.
fn write_fence_started_at(
    path: &Path,
    fence_started: SystemTime,
    replace: bool,
    before_publish: impl FnOnce() -> io::Result<()>,
) -> io::Result<()> {
    let nanos = fence_nanos(fence_started)?;
    let staged = stage_private_file(path, nanos.to_string().as_bytes())?;
    before_publish()?;
    publish_fence_stage(path, &staged, replace)?;
    sync_directory(marker_parent(path))
}

/// Encodes one marker timestamp in the existing unsigned nanosecond range.
fn fence_nanos(started: SystemTime) -> io::Result<u64> {
    u64::try_from(
        started
            .duration_since(UNIX_EPOCH)
            .map_err(io::Error::other)?
            .as_nanos(),
    )
    .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "fence timestamp overflow"))
}

/// Gives the synced stage its final name.
fn publish_fence_stage(path: &Path, staged: &Path, replace: bool) -> io::Result<()> {
    if replace {
        fs::rename(staged, path)?;
    } else {
        match publish_staged(staged, path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                return fs::remove_file(staged);
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

/// Creates one complete private startup configuration file before any member can open it.
pub(crate) fn write_private_epoch_file(
    path: &Path,
    contents: &str,
    before_publish: impl FnOnce() -> io::Result<()>,
) -> io::Result<()> {
    let staged = stage_private_file(path, contents.as_bytes())?;
    before_publish()?;
    publish_staged(&staged, path)
}

/// Writes private bytes to a unique sibling and syncs them before publication.
fn stage_private_file(path: &Path, contents: &[u8]) -> io::Result<PathBuf> {
    stage_private_file_with_id(path, contents, uuid::Uuid::now_v7())
}

/// Stages bytes under the existing filename format with an explicit identifier.
fn stage_private_file_with_id(path: &Path, contents: &[u8], id: uuid::Uuid) -> io::Result<PathBuf> {
    let mut name = private_stage_prefix(path)?;
    name.push(id.simple().to_string());
    let staged = path.with_file_name(name);
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&staged)?;
    file.set_permissions(fs::Permissions::from_mode(0o600))?;
    file.write_all(contents)?;
    file.sync_all()?;
    Ok(staged)
}

/// Returns the temporary name prefix reserved for this final path.
fn private_stage_prefix(path: &Path) -> io::Result<OsString> {
    let mut name = path
        .file_name()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing final filename"))?
        .to_os_string();
    name.push(".staged-");
    Ok(name)
}

/// Returns the marker's containing directory, including for a bare filename.
fn marker_parent(path: &Path) -> &Path {
    path.parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

/// Lists owned marker stages after the predecessor failure group is absent.
fn marker_stages(path: &Path) -> io::Result<Vec<(PathBuf, u128)>> {
    let prefix = private_stage_prefix(path)?;
    let entries = match fs::read_dir(marker_parent(path)) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut stages = Vec::new();
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let id = name
            .as_encoded_bytes()
            .strip_prefix(prefix.as_encoded_bytes())
            .filter(|suffix| suffix.len() == 32)
            .and_then(|suffix| std::str::from_utf8(suffix).ok())
            .filter(|suffix| suffix.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .and_then(|suffix| u128::from_str_radix(suffix, 16).ok());
        if let Some(id) = id
            && entry.file_type()?.is_file()
        {
            stages.push((entry.path(), id));
        }
    }
    Ok(stages)
}

/// Recovers the minimum of the final marker and all complete first-failure stages.
///
/// The high half of a failure identifier is zero. Its low half gives the exact
/// expected decimal bytes, so a torn decimal prefix and ordinary UUIDv7 stages
/// cannot become markers.
fn recover_fence_started(path: &Path) -> io::Result<Option<SystemTime>> {
    let current = read_fence_started(path)?;
    let mut stages = marker_stages(path)?;
    stages.sort_unstable_by_key(|(_, id)| *id);
    for (stage, id) in stages {
        let Ok(nanos) = u64::try_from(id) else { break };
        let started = UNIX_EPOCH + Duration::from_nanos(nanos);
        if current.is_some_and(|current| current <= started) {
            // The remaining stages are at least as recent.
            break;
        }
        let expected = nanos.to_string();
        if fs::metadata(&stage)?.len() == expected.len() as u64
            && fs::read(&stage)? == expected.as_bytes()
        {
            fs::File::open(&stage)?.sync_all()?;
            publish_fence_stage(path, &stage, current.is_some())?;
            sync_directory(marker_parent(path))?;
            return read_fence_started(path);
        }
    }
    Ok(current)
}

/// Removes abandoned stages after recovery has selected the surviving marker.
fn remove_stale_marker_stages(path: &Path) -> io::Result<()> {
    for (stage, _) in marker_stages(path)? {
        fs::remove_file(stage)?;
    }
    Ok(())
}

/// Result of one temporary fence-to-ready measurement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(test), allow(dead_code))]
pub struct RebuildMeasurement {
    /// Whether the complete readiness proof may advertise capacity.
    pub ready: bool,
    /// Whether the accepted 90-second rebuild target was met.
    pub target_met: bool,
}

/// Consumes one elapsed rebuild observation without reading forensic artifacts.
pub fn measure_fence_to_ready(elapsed: Duration, readiness_proved: bool) -> RebuildMeasurement {
    RebuildMeasurement {
        ready: readiness_proved && elapsed <= REBUILD_HARD_LIMIT,
        target_met: readiness_proved && elapsed <= REBUILD_TARGET,
    }
}

/// Returns whether a field belongs to the relevant closed private artifact shape.
fn accepted_field(name: &str, absent: bool) -> bool {
    const REPORT_FIELDS: &[&str] = &[
        "epoch",
        "generation",
        "nanohost",
        "created_at",
        "invalidated_at",
        "timing",
        "operation",
        "sandbox",
        "attempt",
        "certainty_loss",
        "members",
        "failed_member",
        "backend",
        "images",
        "readiness",
        "connection",
        "fence",
        "bridges",
        "lineage",
        "diagnostics",
    ];
    const NOTE_FIELDS: &[&str] = &[
        "classification",
        "prior_epoch",
        "generation",
        "residual_inventory",
        "fence",
    ];
    if absent {
        NOTE_FIELDS.contains(&name)
    } else {
        REPORT_FIELDS.contains(&name)
    }
}

/// Redacts whole values that could contain credentials, worker content, or host paths.
fn redact(value: &str) -> String {
    let lower = value.to_ascii_lowercase();
    if value.split_whitespace().any(|part| part.starts_with('/'))
        || value.starts_with("AKIA")
        || lower.contains("okt_")
        || lower.contains("sk-")
        || lower.contains("ghp_")
        || lower.contains("github_pat_")
        || lower.contains("xoxb-")
        || lower.contains("xoxp-")
        || lower.contains("=/")
        || lower.contains("token")
        || lower.contains("secret")
        || lower.contains("password")
        || lower.contains("api_key")
        || lower.contains("apikey")
        || lower.contains("private key")
        || lower.contains("authorization")
        || lower.contains("cookie")
        || lower.contains("credential")
        || lower.contains("provider")
        || lower.contains("vault")
        || lower.contains("prompt")
        || lower.contains("transcript")
        || lower.contains("workspace")
        || lower.contains("artifact")
    {
        "[redacted]".to_owned()
    } else {
        value.to_owned()
    }
}

/// Encodes the artifact that replaces one that reached its size or time bound.
fn truncated_payload(kind: &str, trigger: &str) -> io::Result<Vec<u8>> {
    Ok(serde_json::to_vec(&json!({
        "kind": kind,
        "trigger": trigger,
        "complete": false,
        "fields": {},
    }))?)
}

/// Generates one sortable collision-resistant filename without external state.
fn artifact_name(kind: &str) -> String {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    let sequence = NEXT_ARTIFACT.fetch_add(1, Ordering::Relaxed);
    format!("{kind}-{timestamp:039}-{sequence:020}.json")
}

/// Returns the sortable sequence from an artifact format owned by this module.
///
/// A staged name has the sequence of its artifact.
fn artifact_sequence(path: &Path) -> Option<&str> {
    let name = path.file_name().and_then(|name| name.to_str())?;
    let name = name.strip_suffix(STAGED_SUFFIX).unwrap_or(name);
    let sequence = name
        .strip_prefix("epoch-invalidation-")
        .or_else(|| name.strip_prefix("prior-epoch-disposition-"))
        .and_then(|name| name.strip_suffix(".json"));
    sequence.filter(|sequence| {
        let bytes = sequence.as_bytes();
        bytes.len() == 60
            && bytes[39] == b'-'
            && bytes[..39].iter().all(u8::is_ascii_digit)
            && bytes[40..].iter().all(u8::is_ascii_digit)
    })
}

#[cfg(all(test, unix))]
mod tests {
    use std::fs;
    use std::os::unix::fs::symlink;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::path::Path;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant, UNIX_EPOCH};

    use super::{
        AbsentEpochTrigger, EVIDENCE_ROOT, EXPORT_TIMEOUT, EpochEvidenceWriter,
        EpochInvalidationTrigger, MAX_ARTIFACT_BYTES, REBUILD_HARD_LIMIT, REBUILD_TARGET,
        RETAINED_ARTIFACTS, RebuildMarker, RebuildMeasurement, artifact_name, artifact_sequence,
        measure_fence_to_ready, observe_recovery_at,
    };

    static NEXT_ROOT: AtomicU64 = AtomicU64::new(0);

    /// Keeps the removal path responsive while the worker owns publication.
    #[test]
    fn marker_removal_does_not_wait_for_an_in_progress_record() {
        let root = std::env::temp_dir().join(format!(
            "nanohost-marker-publish-hold-{}",
            uuid::Uuid::now_v7()
        ));
        fs::create_dir(&root).unwrap();
        let marker = Arc::new(RebuildMarker::new(root.join("fence-started")));
        let first = UNIX_EPOCH + Duration::from_secs(11);
        let later = first + Duration::from_secs(1);
        marker.record_observed_start_at(first).unwrap();
        marker.commit_consumption(Some(first), || Ok(())).unwrap();
        let (staged_tx, staged_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let worker_marker = Arc::clone(&marker);
        let worker = std::thread::spawn(move || {
            worker_marker.record_fence_started_at(later, || {
                staged_tx.send(()).unwrap();
                release_rx
                    .recv_timeout(Duration::from_secs(5))
                    .expect("removal must return before publication is released");
            })
        });
        staged_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        marker.remove_consumed(first).unwrap();
        release_tx
            .send(())
            .expect("removal must return before publication is released");
        worker.join().unwrap().unwrap();
        assert_eq!(
            observe_recovery_at(&root, &marker).unwrap().fence_started,
            Some(later)
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn recovery_ignores_a_torn_decimal_prefix_and_selects_the_earliest_complete_failure_stage() {
        let root = std::env::temp_dir().join(format!(
            "nanohost-torn-marker-stage-{}",
            uuid::Uuid::now_v7()
        ));
        fs::create_dir(&root).unwrap();
        let path = root.join("fence-started");
        for (nanos, bytes) in [(120_u64, b"12".as_slice()), (240, b"240"), (180, b"180")] {
            super::stage_private_file_with_id(
                &path,
                bytes,
                uuid::Uuid::from_u128(u128::from(nanos)),
            )
            .unwrap();
        }
        let observed = observe_recovery_at(&root, &RebuildMarker::new(path.clone()))
            .unwrap()
            .fence_started;
        assert_eq!(observed, Some(UNIX_EPOCH + Duration::from_nanos(180)));
        assert_eq!(fs::read(path).unwrap(), b"180");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn interrupted_marker_publication_leaves_only_absence_or_the_prior_complete_marker() {
        for existing in [false, true] {
            let root = std::env::temp_dir().join(format!(
                "nanohost-interrupted-marker-{}",
                uuid::Uuid::now_v7()
            ));
            fs::create_dir(&root).unwrap();
            let marker = RebuildMarker::new(root.join("fence-started"));
            let first = UNIX_EPOCH + Duration::from_secs(11);
            if existing {
                marker.record_observed_start_at(first).unwrap();
            }
            let result = marker.record_observed_start_with(first + Duration::from_secs(1), || {
                Err(std::io::Error::from(std::io::ErrorKind::Interrupted))
            });
            let observed = observe_recovery_at(&root, &marker);
            let remaining = fs::read_dir(&root).unwrap().count();
            fs::remove_dir_all(root).unwrap();
            assert_eq!(result.unwrap_err().kind(), std::io::ErrorKind::Interrupted);
            assert_eq!(
                observed
                    .expect("startup must be able to read the marker state")
                    .fence_started,
                existing.then_some(first),
                "an interrupted writer exposed a new marker"
            );
            assert_eq!(
                remaining,
                usize::from(existing),
                "startup left a stale marker staging file"
            );
        }
    }

    #[test]
    fn interrupted_epoch_configuration_stays_outside_the_final_paths() {
        let root = std::env::temp_dir().join(format!(
            "nanohost-interrupted-config-{}",
            uuid::Uuid::now_v7()
        ));
        fs::create_dir(&root).unwrap();
        for name in ["gateway.toml", "resolv.conf"] {
            let path = root.join(name);
            let interrupted = super::write_private_epoch_file(&path, "complete bytes", || {
                Err(std::io::Error::from(std::io::ErrorKind::Interrupted))
            });
            assert_eq!(
                interrupted.unwrap_err().kind(),
                std::io::ErrorKind::Interrupted
            );
            assert!(!path.exists(), "{name} was visible before publication");
            super::write_private_epoch_file(&path, "complete bytes", || Ok(())).unwrap();
            assert_eq!(fs::read(&path).unwrap(), b"complete bytes");
            assert_eq!(
                fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn publication_collision_refuses_the_second_writer_and_preserves_first_bytes() {
        for kind in ["epoch-invalidation", "prior-epoch-disposition"] {
            let root = std::env::temp_dir().join(format!(
                "openkit-evidence-collision-{}",
                uuid::Uuid::now_v7()
            ));
            let name = artifact_name(kind);
            let export = |generation| {
                let mut writer = EpochEvidenceWriter::new(root.clone()).unwrap();
                writer.artifact_name_override = Some(name.clone());
                let fields = &[("generation", generation)];
                if kind == "epoch-invalidation" {
                    writer.export_invalidation(
                        EpochInvalidationTrigger::MemberExit,
                        fields,
                        Instant::now(),
                    )
                } else {
                    writer.export_absent_disposition(
                        AbsentEpochTrigger::NanoHostCrash,
                        fields,
                        Instant::now(),
                    )
                }
            };
            let original = export("1").expect("first publication");
            assert_eq!(original.path, root.join(&name));
            let first_bytes = fs::read(&original.path).unwrap();
            let second = export("2");
            let published_bytes = fs::read(&original.path).unwrap();
            let staged_left = fs::read_dir(&root).unwrap().any(|entry| {
                entry
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .ends_with(".staged")
            });
            fs::remove_dir_all(root).unwrap();

            assert!(!staged_left, "{kind}: collision left a staged file");
            assert_eq!(
                published_bytes, first_bytes,
                "{kind}: replaced earlier evidence"
            );
            assert_eq!(
                second.expect_err("the second publication must fail").kind(),
                std::io::ErrorKind::AlreadyExists,
            );
        }
    }

    #[test]
    fn preserves_first_fence_timestamp_across_repeated_failure() {
        let root = std::env::temp_dir().join(format!(
            "openkit-fence-marker-{}-{}",
            std::process::id(),
            NEXT_ROOT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&root).expect("marker root");
        let marker = root.join("fence-started");
        let owner = RebuildMarker::new(marker.clone());
        let first = UNIX_EPOCH + Duration::from_secs(1);
        let later = UNIX_EPOCH + Duration::from_secs(2);

        owner
            .record_observed_start_at(first)
            .expect("first fence marker");
        let first_bytes = fs::read(&marker).expect("first marker bytes");
        let first_metadata = fs::metadata(&marker).expect("first marker metadata");
        owner
            .record_observed_start_at(later)
            .expect("repeated fence marker");
        let final_metadata = fs::metadata(&marker).expect("final marker metadata");

        assert_eq!(fs::read(&marker).expect("final marker bytes"), first_bytes);
        assert_eq!(final_metadata.ino(), first_metadata.ino());
        assert_eq!(final_metadata.mtime(), first_metadata.mtime());
        assert_eq!(final_metadata.mtime_nsec(), first_metadata.mtime_nsec());
        assert_eq!(
            observe_recovery_at(&root.join("state"), &owner)
                .expect("recovery observation")
                .fence_started,
            Some(first)
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn persisted_fence_remains_observable_without_residual_roots() {
        let root = std::env::temp_dir().join(format!(
            "openkit-fenced-empty-recovery-{}-{}",
            std::process::id(),
            NEXT_ROOT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&root).expect("recovery root");
        let state = root.join("state");
        fs::create_dir(&state).expect("state root");
        let marker = RebuildMarker::new(root.join("fence-started"));
        marker
            .record_observed_start_at(UNIX_EPOCH + Duration::from_secs(1))
            .expect("fence marker");

        let recovery = observe_recovery_at(&state, &marker).expect("recovery observation");

        assert_eq!(recovery.residual_roots, 0);
        assert!(recovery.absent_prior_epochs.is_none());
        assert_eq!(
            recovery.fence_started,
            Some(UNIX_EPOCH + Duration::from_secs(1))
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn retains_newest_artifact_across_kinds() {
        const VALID_SEQUENCE: &str = "000000000000000000000000000000000000001-00000000000000000001";
        for kind in ["epoch-invalidation", "prior-epoch-disposition"] {
            let name = format!("{kind}-{VALID_SEQUENCE}.json");
            assert_eq!(artifact_sequence(Path::new(&name)), Some(VALID_SEQUENCE));
        }
        assert!(artifact_sequence(Path::new("epoch-invalidation-invalid.json")).is_none());
        assert!(artifact_sequence(Path::new("unrelated.json")).is_none());

        for first_is_note in [true, false] {
            let root = std::env::temp_dir().join(format!(
                "openkit-epoch-retention-{}-{}",
                std::process::id(),
                NEXT_ROOT.fetch_add(1, Ordering::Relaxed)
            ));
            let mut writer = EpochEvidenceWriter::new(root.clone()).expect("private evidence root");
            let mut export = |note| {
                if note {
                    writer.export_absent_disposition(
                        AbsentEpochTrigger::NanoHostCrash,
                        &[],
                        Instant::now(),
                    )
                } else {
                    writer.export_invalidation(
                        EpochInvalidationTrigger::UncertainCreate,
                        &[],
                        Instant::now(),
                    )
                }
                .expect("retained artifact")
            };
            let first = export(first_is_note);
            for _ in 1..RETAINED_ARTIFACTS {
                export(first_is_note);
            }
            let newest = export(!first_is_note);

            assert!(newest.path.exists());
            assert!(!first.path.exists());
            assert_eq!(
                fs::read_dir(&root).expect("retained evidence").count(),
                RETAINED_ARTIFACTS
            );
            let _ = fs::remove_dir_all(root);
        }
    }

    /// Every name in one evidence root, sorted.
    fn names(root: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(root)
            .expect("evidence inventory")
            .map(|entry| {
                entry
                    .expect("entry")
                    .file_name()
                    .into_string()
                    .expect("name")
            })
            .collect();
        names.sort();
        names
    }

    #[test]
    fn artifact_whose_export_ends_after_the_time_bound_is_published_incomplete() {
        // One second of the time bound is left when each export starts. The hook holds the staged artifact.
        for (held, complete) in [(Duration::ZERO, true), (Duration::from_millis(1200), false)] {
            let root = std::env::temp_dir().join(format!(
                "openkit-epoch-late-publication-{}-{}",
                std::process::id(),
                NEXT_ROOT.fetch_add(1, Ordering::Relaxed)
            ));
            let mut writer = EpochEvidenceWriter::new(root.clone()).expect("private evidence root");
            let staged = Arc::new(Mutex::new(Vec::new()));
            let hold = {
                let (root, staged) = (root.clone(), staged.clone());
                Arc::new(move || {
                    *staged.lock().unwrap() = names(&root);
                    std::thread::sleep(held);
                })
            };
            writer.before_publish(hold);

            let artifact = writer
                .export_invalidation(
                    EpochInvalidationTrigger::MemberExit,
                    &[("epoch", "epoch-one")],
                    Instant::now() - (EXPORT_TIMEOUT - Duration::from_secs(1)),
                )
                .expect("published artifact");

            let staged = staged.lock().unwrap().clone();
            assert!(
                staged.len() == 1 && staged[0].ends_with(".json.staged"),
                "an artifact had a published name before the last read of the time bound: {staged:?}"
            );
            assert_eq!(
                artifact.complete, complete,
                "an export that was held for {held:?} returned the wrong completeness"
            );
            let published: serde_json::Value =
                serde_json::from_slice(&fs::read(&artifact.path).expect("artifact"))
                    .expect("one whole artifact");
            assert_eq!(
                published["complete"], complete,
                "an artifact that was held for {held:?} made the wrong completeness claim"
            );
            assert_eq!(
                published["fields"],
                if complete {
                    serde_json::json!({"epoch": "epoch-one"})
                } else {
                    serde_json::json!({})
                }
            );
            assert_eq!(
                names(&root),
                [artifact.path.file_name().unwrap().to_str().unwrap()],
                "the publication left its staged file"
            );
            let _ = fs::remove_dir_all(root);
        }
    }

    #[test]
    fn retention_bound_removes_a_staged_file_that_an_ended_process_left() {
        const OLDEST: &str = "000000000000000000000000000000000000001-00000000000000000001";
        let name = format!("epoch-invalidation-{OLDEST}.json.staged");
        assert_eq!(
            artifact_sequence(Path::new(&name)),
            Some(OLDEST),
            "a staged file does not have the sequence of its artifact"
        );

        let root = std::env::temp_dir().join(format!(
            "openkit-epoch-staged-retention-{}-{}",
            std::process::id(),
            NEXT_ROOT.fetch_add(1, Ordering::Relaxed)
        ));
        let mut writer = EpochEvidenceWriter::new(root.clone()).expect("private evidence root");
        let left = root.join(name);
        fs::write(&left, b"{}").expect("staged file of an ended process");
        let mut export = || {
            writer
                .export_invalidation(EpochInvalidationTrigger::MemberExit, &[], Instant::now())
                .expect("retained artifact")
        };
        for _ in 1..RETAINED_ARTIFACTS {
            export();
        }
        assert!(left.exists(), "the bound removed a file inside it");

        export();

        assert!(!left.exists(), "a staged file stayed outside the bound");
        assert_eq!(names(&root).len(), RETAINED_ARTIFACTS);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn removes_only_observed_prior_epoch_roots_before_fresh_start() {
        let root = std::env::temp_dir().join(format!(
            "openkit-epoch-recovery-{}-{}",
            std::process::id(),
            NEXT_ROOT.fetch_add(1, Ordering::Relaxed)
        ));
        let state_root = root.join("state");
        let run_root = root.join("run");
        let prior_epoch = "epoch-123-456-0";
        fs::create_dir_all(state_root.join(prior_epoch).join("docker")).expect("prior state root");
        fs::write(
            state_root.join(prior_epoch).join("docker").join("blob"),
            b"stale",
        )
        .expect("prior state bytes");
        fs::create_dir_all(run_root.join(prior_epoch).join("containerd")).expect("prior run root");
        fs::create_dir_all(state_root.join("preserved")).expect("unrelated state root");
        fs::create_dir_all(run_root.join("preserved")).expect("unrelated run root");

        let marker = RebuildMarker::new(root.join("fence-started"));
        let recovery = observe_recovery_at(&state_root, &marker).expect("prior epoch observation");
        assert_eq!(recovery.residual_roots, 1);
        recovery
            .remove_prior_epoch_roots(&state_root, &run_root)
            .expect("prior epoch cleanup");

        assert!(!state_root.join(prior_epoch).exists());
        assert!(!run_root.join(prior_epoch).exists());
        assert!(state_root.join("preserved").is_dir());
        assert!(run_root.join("preserved").is_dir());

        let replaced_epoch = "epoch-123-456-1";
        fs::create_dir_all(state_root.join(replaced_epoch)).expect("second prior state root");
        let recovery =
            observe_recovery_at(&state_root, &marker).expect("second prior epoch observation");
        fs::remove_dir(state_root.join(replaced_epoch)).expect("replace observed epoch root");
        symlink(
            state_root.join("preserved"),
            state_root.join(replaced_epoch),
        )
        .expect("replacement symlink");
        assert!(
            recovery
                .remove_prior_epoch_roots(&state_root, &run_root)
                .is_err()
        );
        assert!(state_root.join("preserved").is_dir());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn wp3c_epoch_evidence_is_closed_bounded_redacted_and_non_authoritative() {
        assert_eq!(EVIDENCE_ROOT, "/var/lib/openkit/nanohost-evidence");
        assert_eq!(MAX_ARTIFACT_BYTES, 8 * 1024 * 1024);
        assert_eq!(EXPORT_TIMEOUT, Duration::from_secs(2));
        assert_eq!(RETAINED_ARTIFACTS, 20);
        assert_eq!(REBUILD_TARGET, Duration::from_secs(90));
        assert_eq!(REBUILD_HARD_LIMIT, Duration::from_secs(300));

        for trigger in [
            "uncertain-create",
            "uncertain-delete",
            "member-exit",
            "member-identity-change",
            "member-local-restart",
            "containment-loss",
            "epoch-creation-failure",
            "operator-action",
            "terminal-session-failure",
        ] {
            assert!(trigger.parse::<EpochInvalidationTrigger>().is_ok());
            assert!(trigger.parse::<AbsentEpochTrigger>().is_err());
        }
        for trigger in [
            "nanohost-crash",
            "nanohost-killed",
            "nanohost-identity-loss",
            "execution-server-restart",
            "host-loss",
        ] {
            assert!(trigger.parse::<AbsentEpochTrigger>().is_ok());
            assert!(trigger.parse::<EpochInvalidationTrigger>().is_err());
        }
        for rejected in ["", "member_exit", "nanohost-crash ", "other"] {
            assert!(rejected.parse::<EpochInvalidationTrigger>().is_err());
            assert!(rejected.parse::<AbsentEpochTrigger>().is_err());
        }

        let root = std::env::temp_dir().join(format!(
            "openkit-wp3c-evidence-{}-{}",
            std::process::id(),
            NEXT_ROOT.fetch_add(1, Ordering::Relaxed)
        ));
        let mut writer = EpochEvidenceWriter::new(root.clone()).expect("private evidence root");
        assert_eq!(
            fs::metadata(&root)
                .expect("evidence root mode")
                .permissions()
                .mode()
                & 0o777,
            0o700
        );

        let aws_access_key = ["AKIA", "FAKEREVIEW123456"].concat();
        let dangerous_diagnostic = concat!(
            "okt_FAKE_901c ",
            "nanohost_token_hash=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ",
            "-----BEGIN ",
            "PRIVATE KEY-----private-key-material ",
            "prompt=worker prompt transcript=worker transcript ",
            "Workspace bytes Artifact bytes ",
            "/home/operator/unrestricted/private/path"
        );
        let report = writer
            .export_invalidation(
                "member-exit"
                    .parse::<EpochInvalidationTrigger>()
                    .expect("closed trigger"),
                &[
                    ("epoch", "epoch-redacted-7"),
                    ("generation", "7"),
                    ("nanohost", "nanohost-redacted"),
                    ("timing", "lifetime_ms=45000"),
                    (
                        "operation",
                        "sk-FAKE_REVIEW_MARKER_1234567890 path=/run/openkit/private.sock",
                    ),
                    ("created_at", aws_access_key.as_str()),
                    ("attempt", "xoxb-FAKE-REVIEW-MARKER-1234567890"),
                    ("members", "gateway=exited"),
                    ("backend", "docker=29.6.1"),
                    ("images", "sha256:fixture"),
                    ("readiness", "gateway-health=passed"),
                    ("connection", "generation=3"),
                    ("fence", "initiated"),
                    ("bridges", "session-redacted=closed"),
                    ("lineage", "session-redacted-a"),
                    ("diagnostics", dangerous_diagnostic),
                ],
                Instant::now(),
            )
            .expect("bounded initiated-invalidation export");
        assert!(report.complete);
        assert_eq!(report.path.parent(), Some(root.as_path()));
        assert_eq!(
            fs::metadata(&report.path)
                .expect("report mode")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        let report_contents = fs::read_to_string(&report.path).expect("redacted report");
        for prohibited in [
            "okt_FAKE_901c",
            "sk-FAKE_REVIEW_MARKER_1234567890",
            aws_access_key.as_str(),
            "xoxb-FAKE-REVIEW-MARKER-1234567890",
            "nanohost_token_hash=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "path=/run/openkit/private.sock",
            "private-key-material",
            "worker prompt",
            "worker transcript",
            "Workspace bytes",
            "Artifact bytes",
            "/home/operator/unrestricted/private/path",
        ] {
            assert!(
                !report_contents.contains(prohibited),
                "retained {prohibited}"
            );
        }

        let before_note = fs::read_dir(&root).expect("evidence inventory").count();
        let note = writer
            .export_absent_disposition(
                "execution-server-restart"
                    .parse::<AbsentEpochTrigger>()
                    .expect("closed absent trigger"),
                &[
                    ("classification", "nanohost-absent"),
                    ("prior_epoch", "epoch-redacted-7"),
                    ("generation", "7"),
                    (
                        "residual_inventory",
                        "processes=0 roots=0 networks=0 sockets=0 sandboxes=0",
                    ),
                    ("fence", "proved"),
                ],
                Instant::now(),
            )
            .expect("observable-state disposition note");
        assert_eq!(
            fs::read_dir(&root).expect("note inventory").count(),
            before_note + 1
        );
        assert!(
            fs::read_to_string(note.path)
                .expect("disposition note")
                .contains("nanohost-absent")
        );

        let oversized = "x".repeat(MAX_ARTIFACT_BYTES + 1);
        let truncated = writer
            .export_invalidation(
                "operator-action"
                    .parse::<EpochInvalidationTrigger>()
                    .expect("closed trigger"),
                &[("diagnostics", oversized.as_str())],
                Instant::now(),
            )
            .expect("size-bounded export");
        assert!(!truncated.complete);
        assert!(
            fs::metadata(truncated.path).expect("bounded report").len()
                <= MAX_ARTIFACT_BYTES as u64
        );

        let timed_out = writer
            .export_invalidation(
                "containment-loss"
                    .parse::<EpochInvalidationTrigger>()
                    .expect("closed trigger"),
                &[("diagnostics", "bounded")],
                Instant::now() - Duration::from_secs(3),
            )
            .expect("time-bounded export");
        assert!(!timed_out.complete);

        for generation in 0..22 {
            let marker = format!("retention-marker-{generation}");
            writer
                .export_invalidation(
                    "member-exit"
                        .parse::<EpochInvalidationTrigger>()
                        .expect("closed trigger"),
                    &[("diagnostics", marker.as_str())],
                    Instant::now(),
                )
                .expect("retained report");
        }
        let retained = fs::read_dir(&root)
            .expect("retained evidence")
            .map(|entry| {
                fs::read_to_string(entry.expect("owned evidence").path()).expect("evidence text")
            })
            .collect::<Vec<_>>();
        assert_eq!(retained.len(), RETAINED_ARTIFACTS);
        assert!(
            !retained
                .iter()
                .any(|artifact| artifact.contains("retention-marker-0"))
        );
        assert!(
            retained
                .iter()
                .any(|artifact| artifact.contains("retention-marker-21"))
        );

        assert_eq!(
            measure_fence_to_ready(Duration::from_secs(90), true),
            RebuildMeasurement {
                ready: true,
                target_met: true
            }
        );
        assert_eq!(
            measure_fence_to_ready(Duration::from_secs(300), true),
            RebuildMeasurement {
                ready: true,
                target_met: false
            }
        );
        assert_eq!(
            measure_fence_to_ready(Duration::from_secs(301), true),
            RebuildMeasurement {
                ready: false,
                target_met: false
            }
        );
        assert!(!measure_fence_to_ready(Duration::from_secs(1), false).ready);

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn member_exit_report_keeps_the_failed_member_token() {
        let root = std::env::temp_dir().join(format!(
            "openkit-failed-member-{}-{}",
            std::process::id(),
            NEXT_ROOT.fetch_add(1, Ordering::Relaxed)
        ));
        let mut writer = EpochEvidenceWriter::new(root.clone()).expect("private evidence root");
        let report = writer
            .export_invalidation(
                EpochInvalidationTrigger::MemberExit,
                &[
                    (
                        "failed_member",
                        "subject=dockerd;observation=exit-code;code=7",
                    ),
                    ("fence", "initiated"),
                ],
                Instant::now(),
            )
            .expect("member-exit export");
        let contents = fs::read_to_string(&report.path).expect("report text");
        assert!(
            report.complete,
            "failed_member must stay inside the closed report field set"
        );
        assert!(contents.contains("subject=dockerd;observation=exit-code;code=7"));
        assert!(!contents.contains("code=0"));
        let _ = fs::remove_dir_all(root);
    }
}
