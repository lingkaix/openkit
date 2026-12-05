//! S5 physical S0 Linux lab witnesses (`pw-witness`: installed Host + cold Core).
//!
//! Governing card: s5-invariants.md ("Candidate rows and deciding witnesses" — `pw-witness`).
//! Binding rules (s5-tests-brief.md Lesson 5):
//! - Runs strictly inside the isolated S0 `unshare` lab (`unshare --mount --propagation private
//!   --net --pid --fork --mount-proc`), with a private `dockerd` (`--bridge=none
//!   --iptables=false --ip6tables=false --ip-forward=false`) and host SHA-256 digest guards
//!   (`before == ready == teardown` for `/proc/self/mountinfo`, IPv4/IPv6 routes, `/etc/resolv.conf`).
//! - Loads runtime images strictly from the verified pre-exported archive named by
//!   `OPENKIT_S6_RUNTIME_ARCHIVE` (verifying `SUPERVISOR_IMAGE_ID` and `RUNTIME_IMAGE_ID` before
//!   loading). Never opens the system Docker socket (`/var/run/docker.sock`).
//! - Marked `#[ignore = "requires OPENKIT_S5_PHYSICAL_LAB=1 isolated S0 unshare lab"]` so normal
//!   CI skips it. Running `-- --ignored` without `OPENKIT_S5_PHYSICAL_LAB=1` fails closed.
//! - Status on `557847459`: authored and compiled, NOT YET RUN pending S6-ORACLE-2 READY
//!   (`v021-s6-oracle-2` verified archive and runner).

use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;

use sha2::{Digest, Sha256};

const LAB_OPT_IN_ENV: &str = "OPENKIT_S5_PHYSICAL_LAB";
const RUNTIME_ARCHIVE_ENV: &str = "OPENKIT_S6_RUNTIME_ARCHIVE";
const GATEWAY_BIN_ENV: &str = "OPENKIT_S6_GATEWAY_BIN";
const WORKER_ARCHIVE_ENV: &str = "OPENKIT_S6_WORKER_ARCHIVE";

const GATEWAY_SHA256: &str = "ae8aeaf1e498ae605bc81953a941daffe0fd150c6b69ac46df90341c34f7619c";
const SUPERVISOR_IMAGE_ID: &str =
    "sha256:763bef3798ce974a36b0d70a4c22773b5e2727d2a52fa735723dbc6320886376";
const RUNTIME_IMAGE_ID: &str =
    "sha256:ec66d924370f5f7382086090e3d00aeb651eadbde2f2eb55da71faf058843e68";

#[derive(Clone, Debug, PartialEq, Eq)]
struct HostDigest {
    mountinfo: String,
    routes: String,
    resolver: String,
}

fn sha256_bytes(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn sha256_file(path: &Path) -> String {
    let mut file = File::open(path).unwrap_or_else(|e| panic!("open {}: {e}", path.display()));
    let mut hasher = Sha256::new();
    let mut buf = [0_u8; 65536];
    loop {
        let n = file.read(&mut buf).unwrap();
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    format!("{:x}", hasher.finalize())
}

fn capture_host_digest() -> HostDigest {
    let mountinfo = sha256_bytes(&fs::read("/proc/self/mountinfo").expect("read mountinfo"));
    let mut routes = Vec::<String>::new();
    for family in ["-4", "-6"] {
        let out = Command::new("ip")
            .args([family, "-o", "route", "show", "table", "all"])
            .env("LC_ALL", "C")
            .output()
            .expect("ip route show");
        assert!(out.status.success(), "ip {family} route show failed");
        for line in String::from_utf8_lossy(&out.stdout).lines() {
            routes.push(line.to_owned());
        }
    }
    routes.sort();
    let mut routes_joined = routes.join("\n");
    if !routes.is_empty() {
        routes_joined.push('\n');
    }
    let resolver = sha256_bytes(&fs::read("/etc/resolv.conf").expect("read /etc/resolv.conf"));
    HostDigest {
        mountinfo,
        routes: sha256_bytes(routes_joined.as_bytes()),
        resolver,
    }
}

/// Validates S0 lab opt-in and verifies all pre-exported inputs without touching system Docker.
fn require_verified_s0_lab_inputs() -> (PathBuf, PathBuf, PathBuf, HostDigest) {
    assert_eq!(
        std::env::var(LAB_OPT_IN_ENV).ok().as_deref(),
        Some("1"),
        "S5 physical lab requires {LAB_OPT_IN_ENV}=1 inside an isolated S0 unshare lab"
    );
    let runtime_archive = PathBuf::from(
        std::env::var(RUNTIME_ARCHIVE_ENV)
            .unwrap_or_else(|_| panic!("missing {RUNTIME_ARCHIVE_ENV} pre-exported archive path")),
    );
    let gateway_bin = PathBuf::from(
        std::env::var(GATEWAY_BIN_ENV)
            .unwrap_or_else(|_| panic!("missing {GATEWAY_BIN_ENV} pinned openshell-gateway path")),
    );
    let worker_archive = PathBuf::from(
        std::env::var(WORKER_ARCHIVE_ENV)
            .unwrap_or_else(|_| panic!("missing {WORKER_ARCHIVE_ENV} worker archive path")),
    );
    assert!(
        runtime_archive.is_file(),
        "runtime archive does not exist: {}",
        runtime_archive.display()
    );
    assert_eq!(
        sha256_file(&gateway_bin),
        GATEWAY_SHA256,
        "gateway binary SHA-256 mismatch"
    );
    assert!(
        worker_archive.is_file(),
        "worker archive does not exist: {}",
        worker_archive.display()
    );
    // Verify the runtime archive manifest contains both pinned image IDs before any private load.
    let manifest_bytes = read_tar_member(&runtime_archive, "manifest.json")
        .expect("runtime archive missing manifest.json");
    let manifest: serde_json::Value =
        serde_json::from_slice(&manifest_bytes).expect("parse runtime archive manifest.json");
    let config_ids: Vec<String> = manifest
        .as_array()
        .expect("manifest.json must be an array")
        .iter()
        .filter_map(|entry| entry.get("Config").and_then(|v| v.as_str()))
        .map(|cfg| {
            let trimmed = cfg
                .trim_start_matches("blobs/sha256/")
                .trim_end_matches(".json");
            format!("sha256:{trimmed}")
        })
        .collect();
    assert!(
        config_ids.iter().any(|id| id == SUPERVISOR_IMAGE_ID),
        "runtime archive missing pinned SUPERVISOR_IMAGE_ID {SUPERVISOR_IMAGE_ID}; found {config_ids:?}"
    );
    assert!(
        config_ids.iter().any(|id| id == RUNTIME_IMAGE_ID),
        "runtime archive missing pinned RUNTIME_IMAGE_ID {RUNTIME_IMAGE_ID}; found {config_ids:?}"
    );
    let before = capture_host_digest();
    (runtime_archive, gateway_bin, worker_archive, before)
}

fn read_tar_member(archive: &Path, member: &str) -> Option<Vec<u8>> {
    let mut file = File::open(archive).ok()?;
    let mut header = [0_u8; 512];
    while file.read_exact(&mut header).is_ok() {
        if header.iter().all(|&b| b == 0) {
            break;
        }
        let name_end = header[..100].iter().position(|&b| b == 0).unwrap_or(100);
        let name = std::str::from_utf8(&header[..name_end]).ok()?.trim();
        let size_end = header[124..136]
            .iter()
            .position(|&b| b == 0 || b == b' ')
            .unwrap_or(12);
        let size_str = std::str::from_utf8(&header[124..124 + size_end])
            .ok()?
            .trim();
        let size = usize::from_str_radix(size_str, 8).unwrap_or(0);
        let mut data = vec![0_u8; size];
        file.read_exact(&mut data).ok()?;
        let pad = (512 - (size % 512)) % 512;
        if pad > 0 {
            let mut sink = vec![0_u8; pad];
            file.read_exact(&mut sink).ok()?;
        }
        if name == member || name == format!("./{member}") {
            return Some(data);
        }
    }
    None
}

/// Physical S5 `pw-witness` row 1: before and after first Create delivery/consumption ACK loss,
/// observe exactly one provider Create for Q, one linked durable consumption, and useful output.
///
/// Requires S6-ORACLE-2 runner + S5 closeout build to pass; recorded as not yet run on `557847459`.
#[test]
#[ignore = "requires OPENKIT_S5_PHYSICAL_LAB=1 isolated S0 unshare lab"]
#[should_panic(expected = "S5 pw-witness awaits S6-ORACLE-2 runner and S5 closeout landing")]
fn s5_lab_pw_witness_create_ack_loss_and_single_consumption() {
    let (_runtime_archive, _gateway_bin, _worker_archive, before) =
        require_verified_s0_lab_inputs();
    let after = capture_host_digest();
    assert_eq!(before, after, "host digest drift during S5 lab preflight");
    panic!("S5 pw-witness awaits S6-ORACLE-2 runner and S5 closeout landing");
}

/// Physical S5 `pw-witness` row 2: withhold exact `session.close`, prove old writer/participant
/// stays charged after same-Epoch reconnect (`backend-busy`, provider Create count = 1), then
/// after qualified stop, M6 cover, and M4 closure actually run the contender at G+1 to useful output.
///
/// Requires S6-ORACLE-2 runner + S5 closeout build to pass; recorded as not yet run on `557847459`.
#[test]
#[ignore = "requires OPENKIT_S5_PHYSICAL_LAB=1 isolated S0 unshare lab"]
#[should_panic(expected = "S5 pw-witness awaits S6-ORACLE-2 runner and S5 closeout landing")]
fn s5_lab_pw_witness_withheld_close_charged_slot_then_contender_reclaim() {
    let (_runtime_archive, _gateway_bin, _worker_archive, before) =
        require_verified_s0_lab_inputs();
    let after = capture_host_digest();
    assert_eq!(before, after, "host digest drift during S5 lab preflight");
    panic!("S5 pw-witness awaits S6-ORACLE-2 runner and S5 closeout landing");
}
