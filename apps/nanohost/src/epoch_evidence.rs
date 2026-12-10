//! Structured logs for Runtime Epoch invalidation, plus the fence marker and prior-epoch custody.
//!
//! Invalidation and absent-disposition facts are one log line each. Recovery never reads them back.

use std::collections::BTreeMap;
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[cfg(test)]
use serde_json::json;
use serde_json::{Map, Value};

/// Temporary first-fence timestamp carried across NanoHost process restarts until readiness.
pub const REBUILD_FENCE_STARTED_PATH: &str = "/var/lib/openkit/nanohost/.rebuild-fence-started";

/// Maximum time the fence worker may spend on the marker write and invalidation log.
pub const EXPORT_TIMEOUT: Duration = Duration::from_secs(2);

/// Accepted fence-to-ready target for one fresh Runtime Epoch.
pub const REBUILD_TARGET: Duration = Duration::from_secs(90);

/// Inclusive fence-to-ready hard bound; a violation is reported before the next process rebuilds.
pub const REBUILD_HARD_LIMIT: Duration = Duration::from_secs(300);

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
    ///
    /// NanoCore's epoch audit still names this spelling. This crate does not construct it.
    #[allow(dead_code)]
    MemberLocalRestart,
    /// Sandbox containment is lost or cannot be proved.
    ///
    /// NanoCore's epoch audit still names this spelling. This crate does not construct it.
    #[allow(dead_code)]
    ContainmentLoss,
    /// Fresh epoch creation did not complete.
    EpochCreationFailure,
    /// An explicit operator action invalidated the epoch.
    ///
    /// NanoCore's epoch audit still names this spelling. This crate does not construct it.
    #[allow(dead_code)]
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

/// Closed trigger vocabulary for invalidation observed after NanoHost absence.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AbsentEpochTrigger {
    /// NanoHost exited without a live invalidation log.
    NanoHostCrash,
    /// NanoHost was killed before it could log the invalidation.
    ///
    /// NanoCore's epoch audit still names this spelling. This crate does not construct it.
    #[allow(dead_code)]
    NanoHostKilled,
    /// NanoHost lost its own configured identity.
    ///
    /// NanoCore's epoch audit still names this spelling. This crate does not construct it.
    #[allow(dead_code)]
    NanoHostIdentityLoss,
    /// The execution server restarted.
    ///
    /// NanoCore's epoch audit still names this spelling. This crate does not construct it.
    #[allow(dead_code)]
    ExecutionServerRestart,
    /// The execution host was lost.
    ///
    /// NanoCore's epoch audit still names this spelling. This crate does not construct it.
    #[allow(dead_code)]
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

/// Logs one invalidation or absent-disposition record. Recovery does not read it back.
#[derive(Clone)]
pub struct EpochEvidenceLog {
    #[cfg(test)]
    records: std::sync::Arc<std::sync::Mutex<Vec<Value>>>,
    #[cfg(test)]
    before_export: Option<std::sync::Arc<dyn Fn() + Send + Sync>>,
    /// Pauses only a fixture's measurement between its initial and final image observations.
    #[cfg(test)]
    pub(crate) inventory_recheck: Option<std::sync::Arc<dyn Fn() + Send + Sync>>,
}

impl EpochEvidenceLog {
    /// Builds a log handle. No evidence directory is created.
    pub fn new() -> Self {
        Self {
            #[cfg(test)]
            records: std::sync::Arc::new(std::sync::Mutex::new(Vec::new())),
            #[cfg(test)]
            before_export: None,
            #[cfg(test)]
            inventory_recheck: None,
        }
    }

    /// Holds only a fixture's evidence worker, so tests can observe the real fence deadline.
    #[cfg(test)]
    pub(crate) fn before_export(&mut self, hook: std::sync::Arc<dyn Fn() + Send + Sync>) {
        self.before_export = Some(hook);
    }

    /// Logs one live-NanoHost invalidation. Field values stay on the closed allowlist and are redacted.
    pub fn log_invalidation(&self, trigger: EpochInvalidationTrigger, fields: &[(&str, &str)]) {
        self.record("epoch-invalidation", trigger.as_str(), fields, false);
    }

    /// Logs one prior-epoch note from observable host state.
    pub fn log_absent_disposition(&self, trigger: AbsentEpochTrigger, fields: &[(&str, &str)]) {
        self.record("prior-epoch-disposition", trigger.as_str(), fields, true);
    }

    fn record(&self, kind: &str, trigger: &str, fields: &[(&str, &str)], absent: bool) {
        #[cfg(test)]
        let started = std::time::Instant::now();
        #[cfg(test)]
        if let Some(hook) = &self.before_export {
            hook();
        }
        let mut safe_fields = Map::new();
        let mut complete = true;
        for &(name, value) in fields {
            if accepted_field(name, absent) {
                safe_fields.insert(name.to_owned(), Value::String(redact(value)));
            } else {
                complete = false;
            }
        }
        #[cfg(test)]
        if started.elapsed() > EXPORT_TIMEOUT {
            complete = false;
        }
        let mut parts = vec![
            format!("kind={kind}"),
            format!("trigger={trigger}"),
            format!("complete={complete}"),
        ];
        for &(name, _) in fields {
            if let Some(value) = safe_fields.get(name).and_then(Value::as_str) {
                parts.push(format!("{name}={value}"));
            }
        }
        eprintln!("nanohost epoch evidence {}", parts.join(" "));
        #[cfg(test)]
        self.records
            .lock()
            .expect("epoch evidence log")
            .push(json!({
                "kind": kind,
                "trigger": trigger,
                "complete": complete,
                "fields": safe_fields,
            }));
    }

    /// Returns the records this handle has logged. Production does not read them.
    #[cfg(test)]
    pub(crate) fn recorded(&self) -> Vec<Value> {
        self.records.lock().expect("epoch evidence log").clone()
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
    // Each key is an observed Epoch name. The value records whether its state root was present.
    prior_epochs: BTreeMap<String, bool>,
}

impl RecoveryObservation {
    /// Lists the distinct prior Epoch identities observed in either operational root.
    pub fn prior_epoch_names(&self) -> String {
        epoch_names(&self.prior_epochs)
    }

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
    pub fn custody_prior_epoch_roots(&self, state_root: &Path, run_root: &Path) -> io::Result<()> {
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
        record_fence_started_at(
            &state_custody.join(&name).join(".rebuild-fence-started"),
            started,
        )?;
        for (epoch, &state_observed) in &self.prior_epochs {
            let runtime_path = run_root.join(epoch);
            if observed_runtime_root(&runtime_path)? {
                crate::credential_carrier::remove_fenced_epoch_carriers(&runtime_path)?;
                custody_rename(&runtime_path, &run_custody.join(&name).join(epoch))?;
            }
            if state_observed {
                let state_path = state_root.join(epoch);
                if !fs::symlink_metadata(&state_path)?.file_type().is_dir() {
                    return Err(io::Error::other("prior epoch root changed shape"));
                }
                custody_rename(&state_path, &state_custody.join(&name).join(epoch))?;
            }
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
        for (epoch, &state_observed) in &self.prior_epochs {
            let runtime_path = run_root.join(epoch);
            if observed_runtime_root(&runtime_path)? {
                crate::credential_carrier::remove_fenced_epoch_carriers(&runtime_path)?;
                fs::remove_dir_all(&runtime_path)?;
            }
            if state_observed {
                let state_path = state_root.join(epoch);
                if !fs::symlink_metadata(&state_path)?.file_type().is_dir() {
                    return Err(io::Error::other("prior epoch root changed shape"));
                }
                fs::remove_dir_all(&state_path)?;
            }
        }
        Ok(())
    }
}

/// Rechecks the exact runtime root, which may also disappear when /run is cleared.
fn observed_runtime_root(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_dir() => Ok(true),
        Ok(_) => Err(io::Error::other("prior runtime root changed shape")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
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
    run_root: &Path,
    fence_path: &Path,
) -> io::Result<RecoveryObservation> {
    let fence_started = read_fence_started(fence_path)?;
    let mut prior_epochs = BTreeMap::new();
    for (root, state_observed) in [(run_root, false), (state_root, true)] {
        let entries = match fs::read_dir(root) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        for entry in entries {
            let entry = entry?;
            let name = entry.file_name();
            let Some(name) = name.to_str().filter(|name| name.starts_with("epoch-")) else {
                continue;
            };
            if entry.file_type()?.is_dir() {
                prior_epochs.insert(name.to_owned(), state_observed);
            }
        }
    }
    let residual_roots = prior_epochs.len();
    Ok(RecoveryObservation {
        fence_started,
        absent_prior_epochs: (fence_started.is_none() && residual_roots > 0)
            .then(|| epoch_names(&prior_epochs)),
        residual_roots,
        prior_epochs,
    })
}

fn epoch_names(prior_epochs: &BTreeMap<String, bool>) -> String {
    prior_epochs
        .keys()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join(",")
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

/// Creates one marker atomically and preserves an existing first-fence timestamp.
pub(crate) fn record_fence_started_at(path: &Path, fence_started: SystemTime) -> io::Result<()> {
    let nanos = u64::try_from(
        fence_started
            .duration_since(UNIX_EPOCH)
            .map_err(io::Error::other)?
            .as_nanos(),
    )
    .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "fence timestamp overflow"))?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut file = match OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => return Ok(()),
        Err(error) => return Err(error),
    };
    file.set_permissions(fs::Permissions::from_mode(0o600))?;
    write!(file, "{nanos}")?;
    file.sync_all()
}

/// Removes one consumed marker at an explicit path while preserving removal failures.
pub(crate) fn clear_fence_started_at(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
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

#[cfg(all(test, unix))]
mod tests {
    use std::fs;
    use std::os::unix::fs::MetadataExt;
    use std::os::unix::fs::symlink;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, UNIX_EPOCH};

    use super::{
        EXPORT_TIMEOUT, EpochEvidenceLog, EpochInvalidationTrigger, REBUILD_HARD_LIMIT,
        RebuildMeasurement, measure_fence_to_ready, observe_recovery_at, record_fence_started_at,
    };

    static NEXT_ROOT: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn preserves_first_fence_timestamp_across_repeated_failure() {
        let root = std::env::temp_dir().join(format!(
            "openkit-fence-marker-{}-{}",
            std::process::id(),
            NEXT_ROOT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&root).expect("marker root");
        let marker = root.join("fence-started");
        let first = UNIX_EPOCH + Duration::from_secs(1);
        let later = UNIX_EPOCH + Duration::from_secs(2);

        record_fence_started_at(&marker, first).expect("first fence marker");
        let first_bytes = fs::read(&marker).expect("first marker bytes");
        let first_metadata = fs::metadata(&marker).expect("first marker metadata");
        record_fence_started_at(&marker, later).expect("repeated fence marker");
        let final_metadata = fs::metadata(&marker).expect("final marker metadata");

        assert_eq!(fs::read(&marker).expect("final marker bytes"), first_bytes);
        assert_eq!(final_metadata.ino(), first_metadata.ino());
        assert_eq!(final_metadata.mtime(), first_metadata.mtime());
        assert_eq!(final_metadata.mtime_nsec(), first_metadata.mtime_nsec());
        assert_eq!(
            observe_recovery_at(&root.join("state"), &root.join("run"), &marker)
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
        let marker = root.join("fence-started");
        record_fence_started_at(&marker, UNIX_EPOCH + Duration::from_secs(1))
            .expect("fence marker");

        let recovery =
            observe_recovery_at(&state, &root.join("run"), &marker).expect("recovery observation");

        assert_eq!(recovery.residual_roots, 0);
        assert!(recovery.absent_prior_epochs.is_none());
        assert_eq!(
            recovery.fence_started,
            Some(UNIX_EPOCH + Duration::from_secs(1))
        );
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

        let marker = root.join("fence-started");
        let recovery =
            observe_recovery_at(&state_root, &run_root, &marker).expect("prior epoch observation");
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
        let recovery = observe_recovery_at(&state_root, &run_root, &marker)
            .expect("second prior epoch observation");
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
    fn measure_fence_to_ready_uses_the_hard_limit_and_target() {
        assert_eq!(EXPORT_TIMEOUT, std::time::Duration::from_secs(2));
        assert_eq!(
            measure_fence_to_ready(std::time::Duration::from_secs(90), true),
            RebuildMeasurement {
                ready: true,
                target_met: true
            }
        );
        assert_eq!(
            measure_fence_to_ready(std::time::Duration::from_secs(300), true),
            RebuildMeasurement {
                ready: true,
                target_met: false
            }
        );
        assert_eq!(
            measure_fence_to_ready(REBUILD_HARD_LIMIT + std::time::Duration::from_secs(1), true),
            RebuildMeasurement {
                ready: false,
                target_met: false
            }
        );
        assert!(!measure_fence_to_ready(std::time::Duration::from_secs(1), false).ready);
    }

    #[test]
    fn invalidation_log_redacts_secret_fields_and_keeps_failed_member() {
        let log = EpochEvidenceLog::new();
        log.log_invalidation(
            EpochInvalidationTrigger::MemberExit,
            &[
                (
                    "failed_member",
                    "subject=dockerd;observation=exit-code;code=7",
                ),
                ("fence", "initiated"),
                ("diagnostics", "token=raw-secret"),
            ],
        );
        let records = log.recorded();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0]["trigger"], "member-exit");
        assert_eq!(records[0]["complete"], true);
        assert_eq!(
            records[0]["fields"]["failed_member"],
            "subject=dockerd;observation=exit-code;code=7"
        );
        assert_eq!(records[0]["fields"]["diagnostics"], "[redacted]");
        assert!(!records[0].to_string().contains("raw-secret"));
    }
}
