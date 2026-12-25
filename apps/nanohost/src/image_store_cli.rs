//! Local administrator command surface for the fixed NanoHost Image Store.

// Owner of image-store CLI command deadline clocks.
#![allow(clippy::disallowed_methods)]

use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::durable_store::{ImageStore, StoreEntryStatus, StoreError, StoreLineage};

/// Result of inspecting process arguments before service initialization.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImageStoreCliOutcome {
    /// The arguments do not select the literal `image` command family.
    NotHandled,
    /// The local operation completed; text excludes its terminal newline.
    Completed(String),
}

/// Bounded local command failure classes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageStoreCliError {
    /// The `image` command shape or canonical numeric input is invalid.
    Usage,
    /// The shared store operation failed with its closed local error class.
    Store(StoreError),
    /// A closed acquisition reason that the CLI may print as-is.
    Reason(&'static str),
}

impl From<StoreError> for ImageStoreCliError {
    fn from(error: StoreError) -> Self {
        Self::Store(error)
    }
}

/// Dispatches one fixed-root local Image Store command before service startup.
///
/// `args` excludes the executable name. This function starts no runtime,
/// listener, network request, environment parser, or service lifecycle action.
/// Successful text never includes a terminal newline; the caller prints one.
///
/// # Errors
///
/// Returns a bounded usage or shared store failure without partial fallback.
pub fn dispatch(args: &[String]) -> Result<ImageStoreCliOutcome, ImageStoreCliError> {
    if args.first().map(String::as_str) != Some("image") {
        return Ok(ImageStoreCliOutcome::NotHandled);
    }
    #[derive(Clone, Copy)]
    enum Command<'a> {
        Import(&'a str, &'a str),
        Remove(&'a str),
        List,
        Capacity(Option<u64>),
    }
    let command = match args.get(1).map(String::as_str) {
        Some("import") if args.len() == 4 && canonical_digest(&args[3]) => {
            Command::Import(&args[2], &args[3])
        }
        Some("remove") if args.len() == 3 && canonical_digest(&args[2]) => {
            Command::Remove(&args[2])
        }
        Some("list") if args.len() == 2 => Command::List,
        Some("capacity") if args.len() == 2 => Command::Capacity(None),
        Some("capacity") if args.len() == 3 => Command::Capacity(Some(parse_capacity(&args[2])?)),
        _ => return Err(ImageStoreCliError::Usage),
    };
    let archive = match command {
        Command::Import(path, _) => Some(open_archive_for_import(Path::new(path))?),
        _ => None,
    };
    let store = ImageStore::open_fixed()?;
    match command {
        Command::Import(_, digest) => {
            let acquired_at = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|error| StoreError::from(std::io::Error::other(error)))?
                .as_secs();
            let archive_file = archive.expect("validated import command owns archive");
            let admitted = admit_import_file(&store, archive_file, digest, acquired_at)?;
            Ok(ImageStoreCliOutcome::Completed(admitted))
        }
        Command::Remove(digest) => {
            store.remove(digest)?;
            Ok(ImageStoreCliOutcome::Completed(digest.to_string()))
        }
        Command::List => {
            let lines = store
                .list()?
                .into_iter()
                .map(|entry| {
                    let status = match entry.status {
                        StoreEntryStatus::Usable => "usable",
                        StoreEntryStatus::Incomplete => "incomplete",
                    };
                    let lineage = entry.lineage.map_or_else(
                        || "unavailable".to_string(),
                        |lineage| match lineage {
                            StoreLineage::Registry(value) => format!("registry:{value}"),
                            StoreLineage::Build(value) => format!("build:{value}"),
                            StoreLineage::LocalArchive(value) => {
                                format!("local-archive:{value}")
                            }
                        },
                    );
                    format!(
                        "digest={} size={} status={status} lineage={lineage}",
                        entry.digest, entry.size
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");
            Ok(ImageStoreCliOutcome::Completed(lines))
        }
        Command::Capacity(limit) => {
            let capacity = match limit {
                Some(limit) => store.set_capacity(limit)?,
                None => store.capacity()?,
            };
            Ok(ImageStoreCliOutcome::Completed(format!(
                "limit={} used={}",
                capacity.limit, capacity.used
            )))
        }
    }
}

fn canonical_digest(value: &str) -> bool {
    value.strip_prefix("sha256:").is_some_and(|hex| {
        hex.len() == 64
            && hex
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    })
}

fn open_archive_for_import(path: &Path) -> Result<std::fs::File, ImageStoreCliError> {
    ImageStore::open_archive_nofollow(path).map_err(|error| match error {
        StoreError::InvalidMetadata => ImageStoreCliError::Reason(
            "archive path is not a regular file: supply a direct path to a regular uncompressed OCI layout tar file",
        ),
        StoreError::Io(_) => ImageStoreCliError::Reason(
            "could not open archive file: verify the path exists, is not a symlink, and is readable",
        ),
        other => cli_import_store_error(other),
    })
}

fn admit_import_file(
    store: &ImageStore,
    archive_file: std::fs::File,
    digest: &str,
    acquired_at: u64,
) -> Result<String, ImageStoreCliError> {
    store
        .admit_local_archive(digest, archive_file, acquired_at)
        .map_err(|error| match error {
            crate::durable_store::LocalArchiveError::Store(error) => cli_import_store_error(error),
            crate::durable_store::LocalArchiveError::Acquisition(error) => {
                cli_acquisition_error(error)
            }
        })
}

/// Maps local import store failures to actionable static reasons while preserving busy status.
fn cli_import_store_error(error: StoreError) -> ImageStoreCliError {
    match error {
        StoreError::Busy => ImageStoreCliError::Store(StoreError::Busy),
        StoreError::Capacity => ImageStoreCliError::Reason(
            "image store capacity exceeded: raise the limit with 'nanohost image capacity <bytes>' or remove unused images with 'nanohost image remove <digest>'",
        ),
        StoreError::DigestMismatch => ImageStoreCliError::Reason(
            "archive verification failed: supply a nonempty uncompressed plain ustar OCI layout tar archive matching the exact sha256 digest and blobs",
        ),
        StoreError::Corrupt => ImageStoreCliError::Reason(
            "existing image store entry was corrupt and discarded: retry the import",
        ),
        StoreError::InvalidMetadata => ImageStoreCliError::Reason(
            "image store metadata is invalid: inspect entries with 'nanohost image list' and remove incomplete digests before retrying",
        ),
        StoreError::InvalidDigest => ImageStoreCliError::Reason(
            "invalid image digest: supply a lowercase sha256:<64-hex> digest",
        ),
        StoreError::Missing => {
            ImageStoreCliError::Reason("image archive or store entry is missing")
        }
        StoreError::UnsafePlacement => ImageStoreCliError::Reason(
            "image store placement is unsafe: check /var/lib/openkit/nanohost-images ownership and permissions",
        ),
        StoreError::Io(_) => ImageStoreCliError::Reason(
            "image store I/O failed: check free disk space and permissions under /var/lib/openkit/nanohost-images",
        ),
    }
}

/// Maps archive acquisition failures to actionable static CLI reasons.
fn cli_acquisition_error(error: crate::durable_store::AcquisitionError) -> ImageStoreCliError {
    use crate::durable_store::AcquisitionError;
    match error {
        AcquisitionError::UnsupportedArchiveHeader => ImageStoreCliError::Reason(
            "unsupported archive header: import requires an uncompressed plain ustar OCI layout tar archive with regular files and directories only (no PAX or GNU extended headers)",
        ),
        AcquisitionError::InvalidOciResult => ImageStoreCliError::Reason(
            "invalid OCI archive: import requires an uncompressed plain ustar OCI layout tar archive containing oci-layout, index.json, and matching blobs (no compression or leading './')",
        ),
        AcquisitionError::DigestMismatch => ImageStoreCliError::Reason(
            "archive digest mismatch: supply the exact lowercase sha256 manifest or index digest for this archive",
        ),
        AcquisitionError::UnsupportedManifest => ImageStoreCliError::Reason(
            "unsupported manifest media type: import requires an OCI or Docker image manifest or image index",
        ),
        AcquisitionError::NoHostPlatform => ImageStoreCliError::Reason(
            "image index has no host platform: supply an archive containing a manifest for this host architecture",
        ),
        AcquisitionError::AmbiguousHostPlatform => ImageStoreCliError::Reason(
            "image index host platform is ambiguous: supply a single-platform archive or an index with one manifest for this host architecture",
        ),
        AcquisitionError::Io(_) => ImageStoreCliError::Reason(
            "could not read archive or write image store: verify the archive is readable and check image store permissions and free space",
        ),
        _ => ImageStoreCliError::Reason(
            "image archive import rejected: supply an uncompressed plain ustar OCI layout tar archive matching the exact sha256 digest",
        ),
    }
}

fn parse_capacity(value: &str) -> Result<u64, ImageStoreCliError> {
    if value.is_empty()
        || (value.len() > 1 && value.starts_with('0'))
        || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(ImageStoreCliError::Usage);
    }
    let capacity = value
        .parse::<u64>()
        .map_err(|_| ImageStoreCliError::Usage)?;
    if capacity == 0 {
        Err(ImageStoreCliError::Usage)
    } else {
        Ok(capacity)
    }
}

#[cfg(test)]
mod tests {
    use super::{
        ImageStoreCliError, ImageStoreCliOutcome, admit_import_file, cli_import_store_error,
        dispatch, open_archive_for_import, parse_capacity,
    };
    use crate::durable_store::StoreError;

    #[test]
    fn capacity_input_is_positive_canonical_decimal() {
        assert_eq!(parse_capacity("1"), Ok(1));
        assert_eq!(parse_capacity(&u64::MAX.to_string()), Ok(u64::MAX));
        for invalid in ["", "0", "01", "+1", " 1", "1\n", "18446744073709551616"] {
            assert_eq!(parse_capacity(invalid), Err(ImageStoreCliError::Usage));
        }
    }

    #[test]
    fn unrelated_and_invalid_commands_finish_before_fixed_store_open() {
        assert_eq!(dispatch(&[]), Ok(ImageStoreCliOutcome::NotHandled));
        assert_eq!(
            dispatch(&["version".to_string()]),
            Ok(ImageStoreCliOutcome::NotHandled)
        );
        assert_eq!(
            dispatch(&["image".to_string(), "unknown".to_string()]),
            Err(ImageStoreCliError::Usage)
        );
        assert_eq!(
            dispatch(&[
                "image".to_string(),
                "capacity".to_string(),
                "01".to_string(),
            ]),
            Err(ImageStoreCliError::Usage)
        );
    }

    #[test]
    fn import_failures_report_actionable_reasons_for_pax_and_malformed_archives() {
        let dir =
            std::env::temp_dir().join(format!("openkit-image-cli-reasons-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        let store = crate::durable_store::ImageStore::open(
            dir.join("images"),
            dir.join("epoch"),
            &[dir.join("creds")],
        )
        .expect("open temp store");

        let valid = crate::durable_store::test_oci_archive(b"cli-reason-fixture");
        let valid_digest =
            crate::durable_store::oci_manifest_digest(&valid).expect("manifest digest");

        // 1. PAX per-file ('x'), PAX global ('g'), and GNU long-name ('L') extended headers.
        for (label, header_name, type_flag) in [
            ("pax-x", "PaxHeaders.0/./oci-layout", b'x'),
            ("pax-g", "/pax_global_header", b'g'),
            ("gnu-l", "././@LongLink", b'L'),
        ] {
            let mut archive = Vec::new();
            crate::durable_store::append_test_tar_entry(
                &mut archive,
                header_name,
                b"20 mtime=1700000000\n",
                type_flag,
            );
            archive.extend_from_slice(&valid);
            let path = dir.join(format!("{label}.oci.tar"));
            std::fs::write(&path, &archive).expect("write extended header archive");
            let file = open_archive_for_import(&path).expect("open archive");
            match admit_import_file(&store, file, &valid_digest, 1_700_000_000) {
                Err(ImageStoreCliError::Reason(reason)) => {
                    assert!(
                        reason.contains("unsupported archive header"),
                        "{label}: expected unsupported archive header reason, got: {reason}"
                    );
                    assert!(
                        reason.contains("ustar"),
                        "{label}: expected accepted archive form in reason, got: {reason}"
                    );
                }
                other => panic!("{label}: expected CLI Reason, got {other:?}"),
            }
        }

        // 2. Non-tar / compressed bytes report the accepted OCI ustar format.
        let gz_path = dir.join("compressed.tar.gz");
        std::fs::write(&gz_path, b"\x1f\x8b\x08\x00not-a-plain-tar").expect("write gz bytes");
        let gz_file = open_archive_for_import(&gz_path).expect("open gz");
        match admit_import_file(&store, gz_file, &valid_digest, 1_700_000_000) {
            Err(ImageStoreCliError::Reason(reason)) => {
                assert!(
                    reason.contains("invalid OCI archive") && reason.contains("ustar"),
                    "expected invalid OCI archive reason, got: {reason}"
                );
            }
            other => panic!("expected CLI Reason for compressed bytes, got {other:?}"),
        }

        // 3. Valid ustar OCI archive with a different expected digest reports digest mismatch.
        let valid_path = dir.join("valid.oci.tar");
        std::fs::write(&valid_path, &valid).expect("write valid archive");
        let wrong_digest =
            "sha256:0000000000000000000000000000000000000000000000000000000000000000";
        let mismatch_file = open_archive_for_import(&valid_path).expect("open valid");
        match admit_import_file(&store, mismatch_file, wrong_digest, 1_700_000_000) {
            Err(ImageStoreCliError::Reason(reason)) => {
                assert!(
                    reason.contains("archive digest mismatch"),
                    "expected digest mismatch reason, got: {reason}"
                );
            }
            other => panic!("expected CLI Reason for digest mismatch, got {other:?}"),
        }

        // 4. Capacity exhaustion names the operator remediation commands.
        store.set_capacity(1).expect("set tiny capacity");
        let cap_file = open_archive_for_import(&valid_path).expect("open valid for cap");
        match admit_import_file(&store, cap_file, &valid_digest, 1_700_000_000) {
            Err(ImageStoreCliError::Reason(reason)) => {
                assert!(
                    reason.contains("capacity exceeded")
                        && reason.contains("nanohost image capacity"),
                    "expected capacity remediation reason, got: {reason}"
                );
            }
            other => panic!("expected CLI Reason for capacity exceeded, got {other:?}"),
        }

        // 5. Missing and non-regular archive paths return actionable reasons.
        match open_archive_for_import(&dir.join("absent.oci.tar")) {
            Err(ImageStoreCliError::Reason(reason)) => {
                assert!(reason.contains("could not open archive file"), "{reason}");
            }
            other => panic!("expected CLI Reason for missing archive, got {other:?}"),
        }
        match open_archive_for_import(&dir) {
            Err(ImageStoreCliError::Reason(reason)) => {
                assert!(
                    reason.contains("archive path is not a regular file"),
                    "{reason}"
                );
            }
            other => panic!("expected CLI Reason for directory path, got {other:?}"),
        }

        // 6. Store busy stays StoreError::Busy so main prints "nanohost image store busy".
        assert_eq!(
            cli_import_store_error(StoreError::Busy),
            ImageStoreCliError::Store(StoreError::Busy)
        );

        // 7. Raising capacity lets the plain ustar archive import cleanly.
        store
            .set_capacity(10 * 1024 * 1024)
            .expect("raise capacity");
        let ok_file = open_archive_for_import(&valid_path).expect("open valid");
        let imported =
            admit_import_file(&store, ok_file, &valid_digest, 1_700_000_000).expect("import valid");
        assert_eq!(imported, valid_digest);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
