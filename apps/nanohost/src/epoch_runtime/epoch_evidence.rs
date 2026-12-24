//! Runtime Epoch fence marker, rebuild timing bound and prior-epoch custody.
//!
//! Invalidation and prior-epoch facts are plain log lines written by their callers. Recovery never reads them back.

// Owner of Epoch rebuild fence evidence files.
#![allow(clippy::disallowed_methods)]

use std::collections::BTreeMap;
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Temporary first-fence timestamp carried across NanoHost process restarts until readiness.
pub const REBUILD_FENCE_STARTED_PATH: &str = "/var/lib/openkit/nanohost/.rebuild-fence-started";

/// Accepted fence-to-ready target for one fresh Runtime Epoch.
pub const REBUILD_TARGET: Duration = Duration::from_secs(90);

/// Inclusive fence-to-ready hard bound; a violation is reported before the next process rebuilds.
pub const REBUILD_HARD_LIMIT: Duration = Duration::from_secs(300);

/// Writes one private epoch configuration file with mode `0600`.
pub(super) fn write_private_file(path: &Path, contents: &str) -> io::Result<()> {
    fs::write(path, contents)?;
    fs::set_permissions(path, PermissionsExt::from_mode(0o600))
}

/// Observable startup state needed to distinguish fresh start from recovery.
pub struct RecoveryObservation {
    /// Persisted prior initiated-fence timestamp, when one exists.
    pub fence_started: Option<SystemTime>,
    /// Whether a fence began at a time that its damaged marker no longer tells.
    pub fence_time_lost: bool,
    /// Redacted residual prior-epoch identities proving NanoHost-absent recovery.
    pub absent_prior_epochs: Option<String>,
    /// Number of residual prior epoch roots observed at startup.
    pub residual_roots: usize,
    // Each key is an observed Epoch name. The value records whether its state root was present.
    prior_epochs: BTreeMap<String, bool>,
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
                super::credential_carrier::remove_fenced_epoch_carriers(&runtime_path)?;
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
                super::credential_carrier::remove_fenced_epoch_carriers(&runtime_path)?;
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
pub fn observe_recovery_at(
    state_root: &Path,
    run_root: &Path,
    fence_path: &Path,
) -> io::Result<RecoveryObservation> {
    let mark = read_fence_mark(fence_path)?;
    let fence_time_lost = matches!(mark, FenceMark::Damaged);
    let fence_started = match mark {
        FenceMark::Started(started) => Some(started),
        FenceMark::Damaged | FenceMark::Absent => None,
    };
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
        fence_time_lost,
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

/// What one first-fence marker proves.
enum FenceMark {
    Absent,
    Started(SystemTime),
    /// The file exists and tells no time: a fence began, and its writer was cut off.
    Damaged,
}

/// Reads one first-fence marker without consulting forensic artifacts.
fn read_fence_mark(path: &Path) -> io::Result<FenceMark> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(FenceMark::Absent),
        Err(error) => return Err(error),
    };
    Ok(std::str::from_utf8(&bytes)
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .and_then(|nanos| UNIX_EPOCH.checked_add(Duration::from_nanos(nanos)))
        .map_or(FenceMark::Damaged, FenceMark::Started))
}

/// Creates one marker, whole or not at all, and preserves an existing first-fence timestamp.
///
/// A damaged marker is replaced. It is never absent in between, because it still proves a fence.
pub fn record_fence_started_at(path: &Path, fence_started: SystemTime) -> io::Result<()> {
    let nanos = u64::try_from(
        fence_started
            .duration_since(UNIX_EPOCH)
            .map_err(io::Error::other)?
            .as_nanos(),
    )
    .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "fence timestamp overflow"))?;
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("fence marker parent missing"))?;
    fs::create_dir_all(parent)?;
    let damaged = match read_fence_mark(path)? {
        FenceMark::Started(_) => return Ok(()),
        FenceMark::Damaged => true,
        FenceMark::Absent => false,
    };
    // The name follows the content, so two writers of one name write the same bytes.
    let draft = path.with_extension(format!("{nanos}.draft"));
    let mut file = OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(&draft)?;
    file.set_permissions(fs::Permissions::from_mode(0o600))?;
    write!(file, "{nanos}")?;
    file.sync_all()?;
    if damaged {
        fs::rename(&draft, path)?;
    } else {
        // A link never replaces the marker of a fence that began in the meantime.
        match fs::hard_link(&draft, path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
        fs::remove_file(&draft)?;
    }
    sync_directory(parent)
}

/// Removes one consumed marker at an explicit path while preserving removal failures.
pub fn clear_fence_started_at(path: &Path) -> io::Result<()> {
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

#[cfg(all(test, unix))]
mod tests {
    use std::fs;
    use std::os::unix::fs::MetadataExt;
    use std::os::unix::fs::symlink;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, UNIX_EPOCH};

    use super::{
        REBUILD_HARD_LIMIT, RebuildMeasurement, measure_fence_to_ready, observe_recovery_at,
        record_fence_started_at,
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
    fn a_damaged_marker_still_proves_a_fence_and_the_next_one_is_whole() {
        for damaged in [&b""[..], &b"12x"[..], &[0xff, 0xfe][..]] {
            let root = std::env::temp_dir().join(format!(
                "openkit-damaged-fence-{}-{}",
                std::process::id(),
                NEXT_ROOT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&root).expect("marker root");
            let marker = root.join("fence-started");
            fs::write(&marker, damaged).expect("damaged marker");
            let observe = || {
                observe_recovery_at(&root.join("state"), &root.join("run"), &marker)
                    .expect("recovery observation")
            };
            assert!(observe().fence_time_lost);
            assert_eq!(observe().fence_started, None);

            let started = UNIX_EPOCH + Duration::from_secs(3);
            record_fence_started_at(&marker, started).expect("whole marker");
            assert!(!observe().fence_time_lost);
            assert_eq!(observe().fence_started, Some(started));
            assert_eq!(fs::read_dir(&root).expect("marker root").count(), 1);
            let _ = fs::remove_dir_all(root);
        }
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
}
