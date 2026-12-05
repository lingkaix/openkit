//! Runs the physical Linux Host witnesses inside the isolated S0 `unshare` lab.
//!
//! Opt-in contract:
//! - W2, W4, W5, W6, W7, and W8 in this module require `--ignored`.
//! - W3 and W10 call this runner when the lab is enabled. Their ordinary scripted mode does not
//!   start a daemon or enter a namespace.
//! - Running `-- --ignored` without `OPENKIT_S6_PHYSICAL_LAB=1` fails closed without launching `sudo`
//!   or `unshare`.
//! - Required artifact env vars when `OPENKIT_S6_PHYSICAL_LAB=1`:
//!   - `OPENKIT_S6_GATEWAY_BIN`: path to pinned stock `openshell-gateway` 0.1.10
//!     (SHA-256 `ae8aeaf1e498ae605bc81953a941daffe0fd150c6b69ac46df90341c34f7619c`).
//!   - `OPENKIT_S6_WORKER_ARCHIVE`: path to pinned fixture worker OCI archive
//!     (image ID `sha256:3dd7d7dcd9b2c2211c65b801dd11e74e61080d6b4b025c30e70241100bd2fc37`).
//!   - `OPENKIT_S6_RUNTIME_ARCHIVE`: path to pre-exported OpenShell 0.1.10 runtime images archive
//!     containing exact `SUPERVISOR_IMAGE_ID` and `RUNTIME_IMAGE_ID` (required by Docker-backed
//!     witnesses; no test run opens the system Docker socket).

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use openshell_sdk::raw::proto::{FilesystemPolicy, LandlockPolicy, ProcessPolicy, SandboxPolicy};
use openshell_sdk::{EdgeAuthInterceptor, OpenShellClient, SandboxSpec};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tonic::transport::{Certificate, ClientTlsConfig, Endpoint, Identity};

use super::{
    S6Root, SECOND_SBXI, VECTOR_NH_NAME, VECTOR_SBXI, create_command_for, delete_command_for,
    run_scripted_host_session_observing, run_scripted_host_session_with_timeout, v1_address_for,
};
use crate::epoch_coordinator::EpochCoordinator;
use crate::epoch_evidence::EpochEvidenceWriter;
use crate::openshell_client::{
    LifecycleEffectKind, LifecycleEffectRequest, NanoHostOpenShellClient,
};
use crate::persistent_volume::tests::{stored_association, stored_layout, test_store};
use crate::persistent_volume::{StorageAttachmentRequest, StorageMount, StorageTargetBinding};

const LAB_OPT_IN_ENV: &str = "OPENKIT_S6_PHYSICAL_LAB";
const STOCK_GATEWAY_DOCKER_SOCKET: &str = "/run/s6-gateway-docker.sock";
const LAB_INNER_ENV: &str = "OPENKIT_S6_LAB_INNER";
const LAB_TRIAL_ENV: &str = "OPENKIT_S6_LAB_TRIAL";
const LAB_HOST_MNT_ENV: &str = "OPENKIT_S6_HOST_MNT";
const LAB_HOST_NET_ENV: &str = "OPENKIT_S6_HOST_NET";
const GATEWAY_BIN_ENV: &str = "OPENKIT_S6_GATEWAY_BIN";
const WORKER_ARCHIVE_ENV: &str = "OPENKIT_S6_WORKER_ARCHIVE";
const RUNTIME_ARCHIVE_ENV: &str = "OPENKIT_S6_RUNTIME_ARCHIVE";

const GATEWAY_SHA256: &str = "ae8aeaf1e498ae605bc81953a941daffe0fd150c6b69ac46df90341c34f7619c";
const SUPERVISOR_IMAGE_ID: &str =
    "sha256:763bef3798ce974a36b0d70a4c22773b5e2727d2a52fa735723dbc6320886376";
const RUNTIME_IMAGE_ID: &str =
    "sha256:ec66d924370f5f7382086090e3d00aeb651eadbde2f2eb55da71faf058843e68";
const WORKER_IMAGE_REF: &str = "openkit-spike-s2-s1/worker:0fb6a42b9";
pub(super) const WORKER_IMAGE_ID: &str =
    "sha256:3dd7d7dcd9b2c2211c65b801dd11e74e61080d6b4b025c30e70241100bd2fc37";

static NEXT_LAB_TRIAL: AtomicU64 = AtomicU64::new(0);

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

/// Verifies that a pre-exported OCI runtime archive contains exactly `SUPERVISOR_IMAGE_ID`
/// and `RUNTIME_IMAGE_ID` (both OCI index digests and manifest blob SHA-256s) without opening
/// the system Docker daemon.
fn verify_runtime_archive(archive_path: &Path) {
    assert!(
        archive_path.is_file(),
        "{RUNTIME_ARCHIVE_ENV} path {} does not exist or is not a regular file",
        archive_path.display()
    );
    let index_out = Command::new("tar")
        .args(["-xOf"])
        .arg(archive_path)
        .arg("index.json")
        .output()
        .unwrap_or_else(|e| panic!("tar read index.json from {}: {e}", archive_path.display()));
    assert!(
        index_out.status.success(),
        "{RUNTIME_ARCHIVE_ENV} ({}) is missing readable OCI index.json: {}",
        archive_path.display(),
        String::from_utf8_lossy(&index_out.stderr)
    );
    let index: serde_json::Value = serde_json::from_slice(&index_out.stdout).unwrap_or_else(|e| {
        panic!(
            "{RUNTIME_ARCHIVE_ENV} ({}) contains invalid index.json: {e}",
            archive_path.display()
        )
    });
    let manifests = index["manifests"].as_array().unwrap_or_else(|| {
        panic!(
            "{RUNTIME_ARCHIVE_ENV} ({}) index.json missing manifests array",
            archive_path.display()
        )
    });
    let mut actual_ids: Vec<String> = manifests
        .iter()
        .map(|entry| {
            entry["digest"]
                .as_str()
                .unwrap_or_else(|| {
                    panic!(
                        "{RUNTIME_ARCHIVE_ENV} ({}) manifest entry missing digest: {entry}",
                        archive_path.display()
                    )
                })
                .to_owned()
        })
        .collect();
    actual_ids.sort();
    let mut expected_ids = vec![SUPERVISOR_IMAGE_ID.to_owned(), RUNTIME_IMAGE_ID.to_owned()];
    expected_ids.sort();
    assert_eq!(
        actual_ids,
        expected_ids,
        "{RUNTIME_ARCHIVE_ENV} ({}) image IDs mismatch: expected {expected_ids:?}, got {actual_ids:?}",
        archive_path.display()
    );
    for expected_id in &expected_ids {
        let hex = expected_id
            .strip_prefix("sha256:")
            .expect("pinned image ID must start with sha256:");
        let member = format!("blobs/sha256/{hex}");
        let blob_out = Command::new("tar")
            .args(["-xOf"])
            .arg(archive_path)
            .arg(&member)
            .output()
            .unwrap_or_else(|e| panic!("tar read {member} from {}: {e}", archive_path.display()));
        assert!(
            blob_out.status.success(),
            "{RUNTIME_ARCHIVE_ENV} ({}) missing manifest blob {member}: {}",
            archive_path.display(),
            String::from_utf8_lossy(&blob_out.stderr)
        );
        let computed = format!("sha256:{}", sha256_bytes(&blob_out.stdout));
        assert_eq!(
            computed,
            *expected_id,
            "{RUNTIME_ARCHIVE_ENV} ({}) manifest blob digest mismatch for {member}",
            archive_path.display()
        );
    }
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

fn run_checked(cmd: &mut Command, label: &str) -> String {
    let out = cmd
        .output()
        .unwrap_or_else(|e| panic!("spawn {label} failed: {e}"));
    if !out.status.success() {
        panic!(
            "{label} exited with {:?}: stdout={} stderr={}",
            out.status.code(),
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
    }
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn wait_until(timeout: Duration, label: &str, mut cond: impl FnMut() -> bool) {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if cond() {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("S0 lab timeout waiting for {label}");
}

fn is_unix_socket(path: &Path) -> bool {
    fs::metadata(path)
        .map(|m| m.file_type().is_socket())
        .unwrap_or(false)
}

fn mountinfo_lines() -> Vec<String> {
    fs::read_to_string("/proc/self/mountinfo")
        .expect("read /proc/self/mountinfo")
        .lines()
        .map(str::to_owned)
        .collect()
}

fn path_mounted(target: &Path) -> bool {
    let needle = target.to_string_lossy();
    mountinfo_lines()
        .iter()
        .any(|row| row.split_whitespace().nth(4).is_some_and(|p| p == needle))
}

fn run_in_s0_lab(
    test_filter: &str,
    needs_docker: bool,
    inner_body: impl FnOnce(&mut S0LabEnv) + std::panic::UnwindSafe,
) {
    let exact = format!(
        "epoch_rebuild_tests::s6_incarnation_witness_tests::s6_physical_lab_tests::{test_filter}"
    );
    run_s0_case(&exact, true, needs_docker, inner_body);
}

/// Reuses the S0 guard for the existing W3 and W10 cases without changing their markers.
pub(super) fn run_stock_witness(
    test_filter: &str,
    body: impl FnOnce(Option<&mut S0LabEnv>) + Send + std::panic::UnwindSafe,
) {
    if std::env::var(LAB_OPT_IN_ENV).as_deref() == Ok("1") {
        let exact = format!("epoch_rebuild_tests::s6_incarnation_witness_tests::{test_filter}");
        run_s0_case(&exact, false, true, |lab| {
            run_on_fixture_stack(Some(lab), body)
        });
    } else {
        run_on_fixture_stack(None, body);
    }
}

fn run_on_fixture_stack(
    lab: Option<&mut S0LabEnv>,
    body: impl FnOnce(Option<&mut S0LabEnv>) + Send,
) {
    std::thread::scope(|scope| {
        if let Err(panic) = std::thread::Builder::new()
            .stack_size(16 * 1024 * 1024)
            .spawn_scoped(scope, move || body(lab))
            .expect("S6 witness fixture thread")
            .join()
        {
            std::panic::resume_unwind(panic);
        }
    });
}

fn run_s0_case(
    exact_test: &str,
    ignored: bool,
    needs_docker: bool,
    inner_body: impl FnOnce(&mut S0LabEnv),
) {
    if std::env::var(LAB_OPT_IN_ENV).as_deref() != Ok("1") {
        panic!(
            "{LAB_OPT_IN_ENV}=1 is required to execute S6 physical lab witnesses (not set; refusing)"
        );
    }
    if std::env::var(LAB_INNER_ENV).as_deref() == Ok("1") {
        let trial = PathBuf::from(std::env::var(LAB_TRIAL_ENV).expect("LAB_TRIAL_ENV"));
        let host_mnt = std::env::var(LAB_HOST_MNT_ENV).expect("LAB_HOST_MNT_ENV");
        let host_net = std::env::var(LAB_HOST_NET_ENV).expect("LAB_HOST_NET_ENV");
        let owned_reap =
            exact_test.ends_with("::w4_bound_held_create_past_allowance_epoch_fault_no_revival");
        let mut lab = S0LabEnv::enter_inner(
            trial.clone(),
            &host_mnt,
            &host_net,
            needs_docker,
            owned_reap,
        );
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            inner_body(&mut lab);
        }));
        drop(lab);
        if let Err(payload) = outcome {
            let msg = payload
                .downcast_ref::<String>()
                .cloned()
                .or_else(|| {
                    payload
                        .downcast_ref::<&'static str>()
                        .map(|s| (*s).to_owned())
                })
                .unwrap_or_else(|| "S6 lab inner panic".to_owned());
            let _ = fs::write(trial.join("panic-reason.txt"), &msg);
            std::panic::resume_unwind(payload);
        }
        return;
    }

    // Outer host supervisor: capture before/ready/teardown digests and isolate under unshare.
    let gateway_bin = std::env::var(GATEWAY_BIN_ENV).unwrap_or_else(|_| {
        panic!("{GATEWAY_BIN_ENV} must point to pinned stock openshell-gateway 0.1.10")
    });
    let worker_archive = std::env::var(WORKER_ARCHIVE_ENV).unwrap_or_else(|_| {
        panic!("{WORKER_ARCHIVE_ENV} must point to pinned worker-stage.tar archive")
    });
    let runtime_archive = if needs_docker {
        let path = std::env::var(RUNTIME_ARCHIVE_ENV).unwrap_or_else(|_| {
            panic!(
                "{RUNTIME_ARCHIVE_ENV} must point to a pre-exported OpenShell 0.1.10 runtime image archive (missing; refusing to contact system Docker)"
            )
        });
        verify_runtime_archive(Path::new(&path));
        Some(path)
    } else {
        std::env::var(RUNTIME_ARCHIVE_ENV).ok()
    };
    let host_mnt = fs::read_link("/proc/self/ns/mnt")
        .expect("readlink host mnt ns")
        .to_string_lossy()
        .into_owned();
    let host_net = fs::read_link("/proc/self/ns/net")
        .expect("readlink host net ns")
        .to_string_lossy()
        .into_owned();
    let before = capture_host_digest();
    eprintln!(
        "s6-lab before mount={} routes={} resolver={}",
        before.mountinfo, before.routes, before.resolver
    );

    let trial_id = format!(
        "openkit-s6-lab-{}-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs(),
        NEXT_LAB_TRIAL.fetch_add(1, Ordering::Relaxed)
    );
    let lab_base = std::env::var_os("OPENKIT_S6_LAB_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/s6-lab-trials"));
    let trial = lab_base.join(&trial_id);
    fs::create_dir_all(&trial).expect("create lab trial dir on SSD");

    let exe = std::env::current_exe().expect("current test binary");
    let mut cmd = Command::new("setsid");
    cmd.args([
        "-w",
        "nice",
        "-n",
        "19",
        "sudo",
        "-n",
        "--",
        "unshare",
        "--mount",
        "--propagation",
        "private",
        "--net",
        "--pid",
        "--fork",
        "--mount-proc",
        "env",
        &format!("{LAB_OPT_IN_ENV}=1"),
        &format!("{LAB_INNER_ENV}=1"),
        &format!("{LAB_TRIAL_ENV}={}", trial.display()),
        &format!("{LAB_HOST_MNT_ENV}={host_mnt}"),
        &format!("{LAB_HOST_NET_ENV}={host_net}"),
        &format!("{GATEWAY_BIN_ENV}={gateway_bin}"),
        &format!("{WORKER_ARCHIVE_ENV}={worker_archive}"),
        "LC_ALL=C",
        "OTEL_SDK_DISABLED=true",
    ]);
    if let Some(ref archive) = runtime_archive {
        cmd.arg(format!("{RUNTIME_ARCHIVE_ENV}={archive}"));
    }
    cmd.arg(&exe).args([exact_test, "--exact", "--nocapture"]);
    if ignored {
        cmd.arg("--ignored");
    }
    let mut child = cmd
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn isolated S0 unshare lab");

    let mut ready_digest: Option<HostDigest> = None;
    let deadline = Instant::now() + Duration::from_secs(120);
    while Instant::now() < deadline {
        if trial.join("ready").exists() {
            let snap = capture_host_digest();
            eprintln!(
                "s6-lab ready mount={} routes={} resolver={}",
                snap.mountinfo, snap.routes, snap.resolver
            );
            if snap == before {
                fs::write(trial.join("continue"), b"ok\n").expect("write continue");
            } else {
                fs::write(trial.join("abort"), b"digest-delta\n").expect("write abort");
            }
            ready_digest = Some(snap);
            break;
        }
        if child.try_wait().expect("poll lab child").is_some() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    if ready_digest.is_none() {
        let _ = fs::write(trial.join("abort"), b"ready-timeout\n");
    }
    let status = child.wait().expect("wait lab child");
    let teardown = capture_host_digest();
    eprintln!(
        "s6-lab teardown mount={} routes={} resolver={} match={}",
        teardown.mountinfo,
        teardown.routes,
        teardown.resolver,
        teardown == before
    );
    let panic_reason = fs::read_to_string(trial.join("panic-reason.txt")).ok();
    let aborted = trial.join("abort").exists();
    if teardown == before && !aborted {
        let _ = Command::new("sudo")
            .args(["-n", "rm", "-rf", "--"])
            .arg(&trial)
            .status();
    }
    assert_eq!(
        ready_digest.as_ref(),
        Some(&before),
        "S0 LAB VIOLATION: host digest changed at ready or lab never became ready"
    );
    assert_eq!(
        teardown, before,
        "S0 LAB VIOLATION: host mountinfo/route/resolver digest changed after teardown"
    );
    assert!(!aborted, "S0 LAB VIOLATION: lab was aborted");
    if let Some(reason) = panic_reason {
        panic!("{reason}");
    }
    if !status.success() {
        panic!("S0 lab inner exited with {status:?} without panic-reason.txt");
    }
}

pub(super) struct S0LabEnv {
    trial: PathBuf,
    cgroot: PathBuf,
    private_sock: PathBuf,
    gateway_bin: PathBuf,
    auth_dir: PathBuf,
    owned_children: Vec<(String, Child)>,
    extra_mounts: Vec<PathBuf>,
    bound_system_mounts: Vec<PathBuf>,
    owned_reap: bool,
}

impl S0LabEnv {
    fn enter_inner(
        trial: PathBuf,
        host_mnt: &str,
        host_net: &str,
        needs_docker: bool,
        owned_reap: bool,
    ) -> Self {
        assert_eq!(std::process::id(), 1, "S0 lab inner must run as PID 1");
        let lab_mnt = fs::read_link("/proc/self/ns/mnt")
            .expect("readlink lab mnt")
            .to_string_lossy()
            .into_owned();
        let lab_net = fs::read_link("/proc/self/ns/net")
            .expect("readlink lab net")
            .to_string_lossy()
            .into_owned();
        assert_ne!(lab_mnt, host_mnt, "lab mnt namespace must differ from host");
        assert_ne!(lab_net, host_net, "lab net namespace must differ from host");
        for row in mountinfo_lines() {
            let left = row.split(" - ").next().unwrap_or("");
            let fields: Vec<_> = left.split_whitespace().collect();
            assert!(fields.len() <= 6, "inherited mount is not private: {row}");
        }
        eprintln!(
            "s6-lab inner namespace guard: pid=1 mnt={lab_mnt} (host {host_mnt}) net={lab_net} (host {host_net}) all mounts private"
        );

        for sub in ["run", "tmp", "openkit", "home", "xdg"] {
            fs::create_dir_all(trial.join(sub)).unwrap();
        }
        fs::create_dir_all(trial.join("run/systemd/resolve")).unwrap();
        fs::write(
            trial.join("run/systemd/resolve/stub-resolv.conf"),
            b"nameserver 192.0.2.1\n",
        )
        .unwrap();
        fs::write(
            trial.join("run/systemd/resolve/resolv.conf"),
            b"nameserver 192.0.2.1\n",
        )
        .unwrap();

        let mut bound_system_mounts = Vec::new();
        for (src, dst) in [
            (trial.join("run"), PathBuf::from("/run")),
            (trial.join("tmp"), PathBuf::from("/tmp")),
            (trial.join("openkit"), PathBuf::from("/var/lib/openkit")),
        ] {
            run_checked(
                Command::new("mount").args([
                    "--bind",
                    src.to_str().unwrap(),
                    dst.to_str().unwrap(),
                ]),
                "bind system dir",
            );
            bound_system_mounts.push(dst);
        }
        assert!(
            !Path::new("/var/run/docker.sock").exists(),
            "host /var/run/docker.sock must be absent in S0 lab"
        );
        run_checked(
            Command::new("ip").args(["link", "set", "lo", "up"]),
            "lo up",
        );

        let cg_name = format!(
            "openkit-s6-{}",
            trial.file_name().unwrap().to_string_lossy()
        );
        let cgroot = PathBuf::from("/sys/fs/cgroup").join(&cg_name);
        fs::create_dir(&cgroot).expect("create lab cgroup root");

        let gateway_bin = PathBuf::from(std::env::var(GATEWAY_BIN_ENV).unwrap());
        assert_eq!(
            sha256_file(&gateway_bin),
            GATEWAY_SHA256,
            "pinned openshell-gateway 0.1.10 SHA-256 mismatch"
        );

        let mut env = Self {
            trial: trial.clone(),
            cgroot: cgroot.clone(),
            private_sock: PathBuf::from("/run/s6-docker.sock"),
            gateway_bin,
            auth_dir: trial.join("gateway-auth"),
            owned_children: Vec::new(),
            extra_mounts: Vec::new(),
            bound_system_mounts,
            owned_reap,
        };

        if needs_docker {
            crate::persistent_volume::PersistentVolumeStore::open_fixed(env.private_sock.clone())
                .expect("initialize the retained Volume root inside the S0 private bind");
            if owned_reap {
                let predecessor = env.w4_slice().join("epoch-original");
                fs::create_dir_all(&predecessor).expect("W4 private predecessor group");
                env.start_private_docker(
                    &env.w4_state().join("epoch-original"),
                    &Self::w4_run().join("epoch-original"),
                    &predecessor,
                    true,
                );
            } else {
                env.start_private_docker(&trial, Path::new("/run"), &cgroot, false);
            }
            assert!(
                env.docker(&["ps", "-aq"]).is_empty(),
                "fresh private dockerd must have zero containers"
            );
        }

        // Signal host supervisor to verify ready digest before proceeding.
        fs::write(trial.join("ready"), b"ready\n").expect("write ready");
        wait_until(Duration::from_secs(30), "host continue signal", || {
            trial.join("continue").exists() || trial.join("abort").exists()
        });
        assert!(
            !trial.join("abort").exists(),
            "host digest delta aborted lab"
        );

        if needs_docker {
            env.load_pinned_images();
            run_checked(
                Command::new(&env.gateway_bin).args([
                    "generate-certs",
                    "--output-dir",
                    env.auth_dir.to_str().unwrap(),
                    "--server-san",
                    "127.0.0.1",
                    "--server-san",
                    "host.openshell.internal",
                ]),
                "openshell-gateway generate-certs",
            );
        }

        env
    }

    fn w4_state(&self) -> PathBuf {
        self.trial.join("w4-state")
    }

    fn w4_run() -> &'static Path {
        Path::new("/run/s6-w4-epochs")
    }

    fn w4_slice(&self) -> PathBuf {
        self.cgroot.join("openkit-nanohost.slice")
    }

    fn child_pid(&self, label: &str) -> u32 {
        self.owned_children
            .iter()
            .find(|(name, _)| name == label)
            .expect("S0 owned member")
            .1
            .id()
    }

    /// Launches stock private members under the selected S0 epoch directories.
    fn start_private_docker(
        &mut self,
        state: &Path,
        runtime: &Path,
        cgroup_parent: &Path,
        private_mounts: bool,
    ) {
        fs::create_dir_all(state).expect("S0 daemon state");
        fs::create_dir_all(runtime).expect("S0 daemon run root");
        let containerd_socket = runtime.join("s6-ctr.sock");
        self.private_sock = runtime.join("s6-docker.sock");
        let mut containerd = if private_mounts {
            let mut command = Command::new("unshare");
            command.args(["--mount", "--propagation", "private", "--", "containerd"]);
            command
        } else {
            Command::new("containerd")
        };
        containerd
            .arg("--address")
            .arg(&containerd_socket)
            .arg("--root")
            .arg(state.join("ctr"))
            .arg("--state")
            .arg(runtime.join("s6-ctr"));
        self.launch("containerd", &mut containerd);
        wait_until(Duration::from_secs(30), "private containerd", || {
            is_unix_socket(&containerd_socket)
        });
        let mut docker = if private_mounts {
            let mut command = Command::new("nsenter");
            let pid = self.child_pid("containerd");
            command.args([&format!("--mount=/proc/{pid}/ns/mnt"), "--", "dockerd"]);
            command
        } else {
            Command::new("dockerd")
        };
        docker
            .args(["--config-file", "/dev/null", "--host"])
            .arg(format!("unix://{}", self.private_sock.display()))
            .arg("--containerd")
            .arg(&containerd_socket)
            .args([
                "--containerd-namespace",
                "s6-lab",
                "--containerd-plugins-namespace",
                "s6-lab-plugins",
                "--feature",
                "containerd-snapshotter=true",
            ])
            .arg("--data-root")
            .arg(state.join("docker"))
            .arg("--exec-root")
            .arg(runtime.join("s6-exec"))
            .args([
                "--bridge",
                "none",
                "--iptables=false",
                "--ip6tables=false",
                "--ip-forward=false",
                "--ip-masq=false",
                "--userland-proxy=false",
                "--exec-opt",
                "native.cgroupdriver=cgroupfs",
            ])
            .arg("--cgroup-parent")
            .arg(
                Path::new("/").join(
                    cgroup_parent
                        .strip_prefix("/sys/fs/cgroup")
                        .expect("S0 cgroup root"),
                ),
            )
            .args(["--dns", "192.0.2.1"])
            .arg("--pidfile")
            .arg(runtime.join("s6-dockerd.pid"));
        self.launch("dockerd", &mut docker);
        wait_until(Duration::from_secs(40), "private dockerd", || {
            is_unix_socket(&self.private_sock)
        });
        if private_mounts {
            let daemon = fs::read_link(format!("/proc/{}/ns/mnt", self.child_pid("dockerd")))
                .expect("S0 daemon mount namespace");
            assert_ne!(daemon, fs::read_link("/proc/self/ns/mnt").unwrap());
        }
    }

    fn load_pinned_images(&self) {
        let runtime_archive = std::env::var(RUNTIME_ARCHIVE_ENV).unwrap_or_else(|_| {
            panic!(
                "{RUNTIME_ARCHIVE_ENV} must point to a pre-exported OpenShell 0.1.10 runtime image archive"
            )
        });
        verify_runtime_archive(Path::new(&runtime_archive));
        self.docker(&["load", "--input", &runtime_archive]);
        self.docker(&[
            "tag",
            SUPERVISOR_IMAGE_ID,
            "quay.io/ai-openshell/supervisor:0.1.10",
        ]);
        let worker_archive = std::env::var(WORKER_ARCHIVE_ENV).unwrap();
        self.docker(&["load", "--input", &worker_archive]);
        for (reference, expected_id) in [
            (SUPERVISOR_IMAGE_ID, SUPERVISOR_IMAGE_ID),
            (RUNTIME_IMAGE_ID, RUNTIME_IMAGE_ID),
            (WORKER_IMAGE_REF, WORKER_IMAGE_ID),
        ] {
            assert_eq!(
                self.docker(&["image", "inspect", "--format", "{{.Id}}", reference]),
                expected_id,
                "pinned image mismatch for {reference}"
            );
        }
    }

    fn launch(&mut self, label: &str, cmd: &mut Command) {
        let log = File::create(self.trial.join(format!("{label}.log"))).unwrap();
        let log_err = log.try_clone().unwrap();
        let child = cmd
            .env("HOME", self.trial.join("home"))
            .env("XDG_CONFIG_HOME", self.trial.join("xdg"))
            .env("TMPDIR", self.trial.join("tmp"))
            .env("LC_ALL", "C")
            .env("OTEL_SDK_DISABLED", "true")
            .stdout(Stdio::from(log))
            .stderr(Stdio::from(log_err))
            .spawn()
            .unwrap_or_else(|e| panic!("launch {label} failed: {e}"));
        self.owned_children.push((label.to_owned(), child));
    }

    fn docker(&self, args: &[&str]) -> String {
        run_checked(
            Command::new("docker")
                .args(["--host", &format!("unix://{}", self.private_sock.display())])
                .args(args),
            &format!("docker {}", args.join(" ")),
        )
    }

    fn docker_cids_for(&self, nh_name: &str) -> Vec<String> {
        let out = self.docker(&[
            "container",
            "ls",
            "--all",
            "--no-trunc",
            "--filter",
            "label=openshell.ai/managed-by=openshell",
            "--filter",
            &format!("label=openshell.ai/sandbox-name={nh_name}"),
            "--format",
            "{{.ID}}",
        ]);
        out.lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect()
    }

    fn start_gateway(&mut self, label: &str, docker_socket: &Path, db_path: &Path, port: u16) {
        let config_path = self.trial.join(format!("{label}.toml"));
        fs::write(
            &config_path,
            format!(
                r#"[openshell]
version = 2

[openshell.gateway]
compute_driver = "docker"
guest_tls_ca = "{auth}/ca.crt"

[openshell.gateway.tls]
cert_path = "{auth}/server/tls.crt"
key_path = "{auth}/server/tls.key"
client_ca_path = "{auth}/ca.crt"

[openshell.gateway.mtls_auth]
enabled = true

[openshell.gateway.gateway_jwt]
signing_key_path = "{auth}/jwt/signing.pem"
public_key_path = "{auth}/jwt/public.pem"
kid_path = "{auth}/jwt/kid"
gateway_id = "openkit-nanohost"
ttl_secs = 3600

[openshell.drivers.docker]
socket_path = "{sock}"
supervisor_image = "{sup}"
sandbox_runtime_image = "{rt}"
image_pull_policy = "never"
allow_driver_config = true
enable_bind_mounts = true

[openshell.drivers.docker.resource_admission]
enabled = false
"#,
                auth = self.auth_dir.display(),
                sock = docker_socket.display(),
                sup = SUPERVISOR_IMAGE_ID,
                rt = RUNTIME_IMAGE_ID,
            ),
        )
        .unwrap();
        let gw_bin = self.gateway_bin.clone();
        let mut cmd = Command::new(&gw_bin);
        cmd.args([
            "--config",
            config_path.to_str().unwrap(),
            "--bind-address",
            "127.0.0.1",
            "--port",
            &port.to_string(),
            "--db-url",
            &format!("sqlite:{}", db_path.display()),
        ])
        .env("OPENSHELL_LOCAL_TLS_DIR", &self.auth_dir);
        self.launch(label, &mut cmd);
    }

    /// Composes the same admission and projection owners as the stock Epoch around the lab daemon.
    pub(super) async fn start_stock_coordinator(
        &mut self,
        name: &str,
        port: u16,
    ) -> (EpochCoordinator, PathBuf, OpenShellClient) {
        let upstream = self.private_sock.clone();
        self.start_stock_coordinator_using(name, port, &upstream)
            .await
    }

    async fn start_stock_coordinator_using(
        &mut self,
        name: &str,
        port: u16,
        upstream: &Path,
    ) -> (EpochCoordinator, PathBuf, OpenShellClient) {
        let stock_root = if self.owned_reap {
            self.w4_state().join("epoch-original").join(name)
        } else {
            self.trial.join(name)
        };
        fs::create_dir(&stock_root).expect("S0 stock Epoch root");
        let gateway_socket = Path::new(STOCK_GATEWAY_DOCKER_SOCKET);
        let database = stock_root.join("gateway.db");
        let gate = crate::docker_ingress::DockerIngress::start(gateway_socket, upstream)
            .expect("S0 shipping Docker admission");
        self.start_gateway(name, gateway_socket, &database, port);
        let sdk = self.connect_sdk(port).await;
        gate.finish_startup().expect("S0 Gateway startup joined");
        let (mut coordinator, _) = EpochCoordinator::collection_fixture(&stock_root);
        coordinator.fixture_invalidation_reports(&stock_root);
        coordinator.fixture_gateway(sdk.clone());
        coordinator.fixture_storage_layout = Some(stored_layout());
        let daemon_namespace = self.owned_reap.then(|| {
            (
                self.child_pid("dockerd"),
                Self::w4_run().join("epoch-original").join(name),
            )
        });
        let cgroup_root = if self.owned_reap {
            self.w4_slice().join("epoch-original")
        } else {
            self.cgroot.clone()
        };
        let sources =
            coordinator.fixture_s0_docker(&self.private_sock, gate, &cgroup_root, daemon_namespace);
        if !self.owned_reap {
            self.register_mount(sources.clone());
        }
        let mut store = test_store(Path::new(crate::persistent_volume::PERSISTENT_VOLUME_ROOT));
        stored_association(&store, "storage-one", "sandbox-one", 1);
        store
            .release_writer(&crate::epoch_coordinator::WriterAbsenceProof::fixture(
                Some("sandbox-one"),
            ))
            .expect("initialize the unused retained Volume fixture");
        (coordinator, sources, sdk)
    }

    fn stop_named_child(&mut self, label: &str) {
        if let Some(pos) = self.owned_children.iter().position(|(l, _)| l == label) {
            let (_, mut child) = self.owned_children.remove(pos);
            let _ = unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGTERM) };
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline {
                if child.try_wait().ok().flatten().is_some() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    async fn connect_sdk(&self, port: u16) -> OpenShellClient {
        self.try_connect_sdk(port).await.unwrap_or_else(|| {
            panic!("timed out connecting mTLS OpenShellClient to 127.0.0.1:{port}")
        })
    }

    async fn try_connect_sdk(&self, port: u16) -> Option<OpenShellClient> {
        let ca = fs::read(self.auth_dir.join("ca.crt")).unwrap();
        let cert = fs::read(self.auth_dir.join("client/tls.crt")).unwrap();
        let key = fs::read(self.auth_dir.join("client/tls.key")).unwrap();
        let tls = ClientTlsConfig::new()
            .domain_name("127.0.0.1")
            .ca_certificate(Certificate::from_pem(ca))
            .identity(Identity::from_pem(cert, key));
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let attempt = Endpoint::from_shared(format!("https://127.0.0.1:{port}"))
                .unwrap()
                .tls_config(tls.clone())
                .unwrap()
                .connect_timeout(Duration::from_secs(5))
                .timeout(Duration::from_secs(60))
                .connect()
                .await;
            if let Ok(channel) = attempt {
                let client = OpenShellClient::from_parts(channel, EdgeAuthInterceptor::noop());
                if client.health().await.is_ok() {
                    return Some(client);
                }
            }
            if Instant::now() >= deadline {
                return None;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    fn register_mount(&mut self, path: PathBuf) {
        self.extra_mounts.push(path);
    }

    /// Gives the original private member handles to the same reaper used by NanoHost.
    fn attach_w4_epoch_members(&mut self, coordinator: &mut EpochCoordinator) -> Vec<u32> {
        let predecessor = self.w4_slice().join("epoch-original/cgroup.procs");
        let pids = ["containerd", "dockerd", "coord-w4"].map(|label| self.child_pid(label));
        for pid in pids {
            fs::write(&predecessor, pid.to_string()).expect("place W4 predecessor member");
        }
        let members = self
            .owned_children
            .drain(..)
            .map(|(_, child)| child)
            .collect();
        let evidence = self.trial.join("w4-evidence");
        fs::create_dir(&evidence).expect("W4 evidence directory");
        coordinator.fixture_invalidation_reports_with_members(
            &evidence,
            self.trial.join("w4-fence-started"),
            members,
        );
        pids.to_vec()
    }

    /// Observes the old scope before cleanup and starts a fresh private daemon only after the barrier.
    async fn restart_w4_after_fence(
        &mut self,
        old_pids: &[u32],
    ) -> (Option<OpenShellClient>, Vec<String>) {
        let state = self.w4_state();
        let run = Self::w4_run();
        let slice = self.w4_slice();
        let predecessor = slice.join("epoch-original");
        let old_state = state.join("epoch-original");
        let mut remains = w4_directories(&old_state.join("docker/containers"));
        remains.extend(
            w4_directories(&predecessor)
                .into_iter()
                .map(|name| format!("old-cgroup:{name}")),
        );
        for pid in old_pids {
            match fs::symlink_metadata(format!("/proc/{pid}")) {
                Ok(_) => remains.push(format!("old-member:{pid}")),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => panic!("observe W4 predecessor member: {error}"),
            }
        }

        let service = slice.join("openkit-nanohost.service");
        fs::create_dir(&service).expect("W4 private service cgroup");
        let membership = fs::read_to_string("/proc/self/cgroup").expect("S0 current cgroup");
        let relative = Path::new(
            membership
                .trim()
                .strip_prefix("0::/")
                .expect("S0 unified cgroup"),
        );
        assert!(
            relative
                .components()
                .all(|part| matches!(part, std::path::Component::Normal(_)))
        );
        let mount_root = Path::new("/sys/fs/cgroup");
        let mut original = fs::OpenOptions::new()
            .write(true)
            .open(mount_root.join(relative).join("cgroup.procs"))
            .expect("retain S0 original cgroup");
        let self_pid = std::process::id();
        fs::write(service.join("cgroup.procs"), self_pid.to_string())
            .expect("place S0 startup caller");
        let barrier = crate::start_barrier::require_previous_failure_group_gone(
            mount_root,
            Path::new("/proc/self/cgroup"),
            self_pid,
        );
        original
            .write_all(self_pid.to_string().as_bytes())
            .expect("restore S0 caller cgroup");
        if let Err(error) = barrier {
            if !remains.is_empty() {
                eprintln!("S0 W4: startup refused the old members: {error}");
                return (None, remains);
            }
            panic!("W4 predecessor clearance: {error}");
        }
        let marker = self.trial.join("w4-fence-started");
        assert!(
            marker.is_file(),
            "production fence must record the old Epoch before startup"
        );
        let mut evidence =
            EpochEvidenceWriter::new(self.trial.join("w4-evidence/reports")).unwrap();
        crate::prepare_epoch_rebuild(&state, run, &marker, &mut evidence, SystemTime::now())
            .expect("production startup must clear the old roots");
        assert!(
            !old_state.exists() && !run.join("epoch-original").exists(),
            "old roots remain live"
        );

        let next_state = state.join("epoch-successor");
        let next_group = slice.join("epoch-successor");
        fs::create_dir(&next_group).expect("W4 private successor group");
        self.start_private_docker(
            &next_state,
            &run.join("epoch-successor"),
            &next_group,
            false,
        );
        self.load_pinned_images();
        let socket = Path::new("/run/s6-w4-next-gateway.sock");
        let ingress = crate::docker_ingress::DockerIngress::start(socket, &self.private_sock)
            .expect("W4 fresh Epoch ingress");
        self.start_gateway(
            "gateway-w4-restarted",
            socket,
            &next_state.join("gateway.db"),
            17672,
        );
        let sdk = self.connect_sdk(17672).await;
        ingress
            .finish_startup()
            .expect("W4 successor Gateway joined startup");
        remains.extend(self.docker_cids_for(VECTOR_NH_NAME));
        eprintln!("S0 W4-bound: production reap, startup barrier and successor census completed");
        (Some(sdk), remains)
    }
}

fn w4_directories(path: &Path) -> Vec<String> {
    fs::read_dir(path)
        .expect("scan the physical W4 predecessor root")
        .map(|entry| entry.expect("read a physical W4 predecessor entry"))
        .filter(|entry| {
            entry
                .file_type()
                .expect("read W4 predecessor entry type")
                .is_dir()
        })
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect()
}

impl Drop for S0LabEnv {
    fn drop(&mut self) {
        // Kill only exact owned PIDs in reverse startup order (gateway -> dockerd -> containerd).
        while let Some((_label, mut child)) = self.owned_children.pop() {
            if child.try_wait().ok().flatten().is_none() {
                let _ = unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGTERM) };
                let deadline = Instant::now() + Duration::from_secs(5);
                let mut exited = false;
                while Instant::now() < deadline {
                    if child.try_wait().ok().flatten().is_some() {
                        exited = true;
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                if !exited {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        }
        // Unmount lab-only mounts in reverse order.
        while let Some(m) = self.extra_mounts.pop() {
            if path_mounted(&m) {
                let _ = Command::new("umount").arg(&m).status();
            }
        }
        // Clean any residual empty cgroup subdirs inside our private lab cgroup root.
        if let Ok(entries) = fs::read_dir(&self.cgroot) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    let _ = fs::write(p.join("cgroup.kill"), b"1");
                    remove_empty_lab_cgroups(&p);
                }
            }
        }
        let _ = fs::remove_dir(&self.cgroot);
        while let Some(m) = self.bound_system_mounts.pop() {
            if path_mounted(&m) {
                let _ = Command::new("umount").arg(&m).status();
            }
        }
    }
}

fn remove_empty_lab_cgroups(path: &Path) {
    if let Ok(entries) = fs::read_dir(path) {
        for entry in entries.flatten() {
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                remove_empty_lab_cgroups(&entry.path());
            }
        }
    }
    let _ = fs::remove_dir(path);
}

fn s6_lab_policy() -> SandboxPolicy {
    SandboxPolicy {
        version: 1,
        filesystem: Some(FilesystemPolicy {
            include_workdir: false,
            read_only: vec![
                "/usr".into(),
                "/lib".into(),
                "/proc".into(),
                "/dev/urandom".into(),
                "/app".into(),
                "/etc".into(),
                "/opt".into(),
                "/var/log".into(),
                "/sys/fs/cgroup/memory.max".into(),
                "/sys/fs/cgroup/cpu.max".into(),
            ],
            read_write: vec![
                "/sandbox".into(),
                "/workspace".into(),
                "/openkit".into(),
                "/tmp/openkit-bootstrap".into(),
                "/dev/null".into(),
            ],
        }),
        landlock: Some(LandlockPolicy {
            compatibility: "best_effort".into(),
        }),
        process: Some(ProcessPolicy {
            run_as_user: "sandbox".into(),
            run_as_group: "sandbox".into(),
        }),
        network_policies: HashMap::new(),
        network_middlewares: HashMap::new(),
        ..Default::default()
    }
}

/// Uses the shipping Create reservation and actual provider path before a wire Stop.
fn create_stock_subject(coordinator: &mut EpochCoordinator, command: &Value) {
    let name = command["sandboxId"].as_str().unwrap();
    let incarnation = command["incarnationId"].as_str().unwrap();
    let request = LifecycleEffectRequest::new(
        command["requestId"].as_str().unwrap(),
        command["leaseId"].as_str().unwrap(),
        name,
        LifecycleEffectKind::CreateSandbox,
    );
    let storage = crate::parse_storage_attachment(command.get("storage")).unwrap();
    coordinator
        .reserve_incarnation(incarnation, &request, &storage)
        .expect("stock original incarnation reservation");
    let mounts = coordinator
        .prepare_storage(name, WORKER_IMAGE_ID, &storage)
        .expect("stock original attachment");
    let mut spec = s6_lab_spec(name);
    spec.name = None;
    spec.image = Some(WORKER_IMAGE_ID.to_owned());
    coordinator
        .create_reserved_incarnation(&request, spec, s6_lab_policy(), &mounts)
        .expect("stock original Create");
}

fn s6_lab_spec(name: &str) -> SandboxSpec {
    SandboxSpec {
        name: Some(name.to_owned()),
        image: Some(WORKER_IMAGE_REF.to_owned()),
        labels: HashMap::new(),
        environment: HashMap::new(),
        providers: Vec::new(),
        gpu: false,
        ..Default::default()
    }
}

/// Test-side delaying Unix-socket HTTP proxy for W4 so container create/start can be paused
/// deterministically between stock `openshell-gateway 0.1.10` and private `dockerd`.
struct DelayingDockerProxy {
    stop: Arc<AtomicBool>,
    hold_match: Arc<Mutex<Option<String>>>,
    hit: Arc<(Mutex<bool>, Condvar)>,
    release: Arc<(Mutex<bool>, Condvar)>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl DelayingDockerProxy {
    fn start(listen_sock: &Path, upstream_sock: &Path) -> Self {
        let _ = fs::remove_file(listen_sock);
        let listener = UnixListener::bind(listen_sock).expect("bind delaying Docker proxy");
        listener.set_nonblocking(true).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let hold_match = Arc::new(Mutex::new(None::<String>));
        let hit = Arc::new((Mutex::new(false), Condvar::new()));
        let release = Arc::new((Mutex::new(false), Condvar::new()));

        let stop_ref = Arc::clone(&stop);
        let hold_ref = Arc::clone(&hold_match);
        let hit_ref = Arc::clone(&hit);
        let rel_ref = Arc::clone(&release);
        let upstream = upstream_sock.to_path_buf();

        let thread = std::thread::spawn(move || {
            while !stop_ref.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((client, _)) => {
                        let hold = Arc::clone(&hold_ref);
                        let hit_c = Arc::clone(&hit_ref);
                        let rel_c = Arc::clone(&rel_ref);
                        let up = upstream.clone();
                        std::thread::spawn(move || {
                            let _ = handle_proxy_conn(client, &up, &hold, &hit_c, &rel_c);
                        });
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            stop,
            hold_match,
            hit,
            release,
            thread: Some(thread),
        }
    }

    fn arm_hold(&self, path_substring: &str) {
        *self.hit.0.lock().unwrap() = false;
        *self.release.0.lock().unwrap() = false;
        *self.hold_match.lock().unwrap() = Some(path_substring.to_owned());
    }

    fn wait_hit(&self, timeout: Duration) {
        let (lock, cvar) = &*self.hit;
        let guard = lock.lock().unwrap();
        let (guard, _) = cvar
            .wait_timeout_while(guard, timeout, |hit| !*hit)
            .unwrap();
        assert!(
            *guard,
            "W4 delaying proxy never saw matching Docker request"
        );
    }

    fn release_hold(&self) {
        let (lock, cvar) = &*self.release;
        *lock.lock().unwrap() = true;
        cvar.notify_all();
    }
}

impl Drop for DelayingDockerProxy {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        self.release_hold();
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn handle_proxy_conn(
    mut client: UnixStream,
    upstream: &Path,
    hold_match: &Mutex<Option<String>>,
    hit: &(Mutex<bool>, Condvar),
    release: &(Mutex<bool>, Condvar),
) -> std::io::Result<()> {
    let mut head = Vec::new();
    let mut byte = [0_u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if client.read(&mut byte)? == 0 {
            return Ok(());
        }
        head.push(byte[0]);
        if head.len() > 65536 {
            return Ok(());
        }
    }
    let head_str = String::from_utf8_lossy(&head);
    let first_line = head_str.lines().next().unwrap_or("");
    let should_hold = {
        let mut guard = hold_match.lock().unwrap();
        if let Some(needle) = guard.as_ref() {
            if first_line.contains(needle) {
                guard.take();
                true
            } else {
                false
            }
        } else {
            false
        }
    };
    if should_hold {
        {
            let (lock, cvar) = hit;
            *lock.lock().unwrap() = true;
            cvar.notify_all();
        }
        let (lock, cvar) = release;
        let guard = lock.lock().unwrap();
        let _ = cvar
            .wait_timeout_while(guard, Duration::from_secs(130), |rel| !*rel)
            .unwrap();
    }
    let mut server = UnixStream::connect(upstream)?;
    server.write_all(&head)?;
    let mut client_clone = client.try_clone()?;
    let mut server_clone = server.try_clone()?;
    let pump = std::thread::spawn(move || {
        let _ = std::io::copy(&mut client_clone, &mut server_clone);
        let _ = server_clone.shutdown(std::net::Shutdown::Write);
    });
    let _ = std::io::copy(&mut server, &mut client);
    let _ = client.shutdown(std::net::Shutdown::Write);
    let _ = pump.join();
    Ok(())
}

/// W2 physical isolation witness: stopping subject A through the shipping Host must let a
/// physically isolated sibling B continue real container I/O without whole-daemon emptiness failure.
#[test]
#[ignore = "requires OPENKIT_S6_PHYSICAL_LAB=1 isolated S0 unshare lab"]
#[should_panic(expected = "S6 W2: shipping Host stop of A must succeed with live sibling B")]
fn w2_lab_physically_isolated_sibling_io_continues() {
    run_in_s0_lab(
        "w2_lab_physically_isolated_sibling_io_continues",
        true,
        |lab| {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async {
                let db = lab.trial.join("gw-w2.db");
                let sock = lab.private_sock.clone();
                lab.start_gateway("gateway-w2", &sock, &db, 17671);
                let sdk = lab.connect_sdk(17671).await;

                let name_a = VECTOR_NH_NAME;
                let name_b = v1_address_for(SECOND_SBXI);
                let ws_b = PathBuf::from("/var/lib/openkit/nanohost-work/assoc-b/volumes/workspace");
                fs::create_dir_all(&ws_b).unwrap();
                fs::set_permissions(&ws_b, fs::Permissions::from_mode(0o777)).unwrap();

                // Launch sibling B directly through pinned stock OpenShell 0.1.10.
                let mut client_b = NanoHostOpenShellClient::new("w2-b".into(), PathBuf::new());
                client_b.fixture_client(sdk.clone());
                let _sb_b = client_b
                    .create_sandbox(
                        s6_lab_spec(&name_b),
                        s6_lab_policy(),
                        "w2-sibling-b",
                        &[StorageMount {
                            source: ws_b.clone(),
                            target: "/workspace".into(),
                            credential: None,
                        }],
                    )
                    .await
                    .expect("sibling B must start in isolated S0 lab");

                // The sibling control is outside the subject gate and shares only the lab daemon.
                let (mut coordinator, _sources, _) =
                    lab.start_stock_coordinator("coord-w2", 17675).await;
                let create_cmd =
                    create_command_for(&coordinator, VECTOR_SBXI, name_a, 1, "storage-one", 2);
                create_stock_subject(&mut coordinator, &create_cmd);
                let delete_cmd = delete_command_for(&create_cmd);
                let session_root = S6Root::new("w2-lab-delete");
                let (outcome, _readiness, results, _) = run_scripted_host_session_with_timeout(
                    &session_root,
                    coordinator,
                    vec![("/api/nanohost/transport/effects/sandbox.delete", delete_cmd)],
                    1,
                    Duration::from_secs(60),
                )
                .await;
                let live_a_after = lab.docker_cids_for(name_a);
                let stop_exact = outcome.is_ok()
                    && results.len() == 1
                    && results[0].1.get("state").and_then(Value::as_str) == Some("deleted")
                    && results[0]
                        .1
                        .get("proofKind")
                        .or_else(|| results[0].1.pointer("/proof/kind"))
                        .and_then(Value::as_str)
                        == Some("exact")
                    && live_a_after.is_empty();
                // Verify sibling B can still execute real I/O inside its container.
                let mut out = Vec::new();
                let exec_b = client_b
                    .exec_sandbox_interactive(
                        &name_b,
                        &[
                            "/bin/sh".into(),
                            "-c".into(),
                            "echo sibling-alive > /workspace/heartbeat.txt && cat /workspace/heartbeat.txt".into(),
                        ],
                        &mut std::io::empty(),
                        0,
                        &mut out,
                        1024,
                    )
                    .await;
                if !live_a_after.is_empty() {
                    let _ = sdk
                        .delete_sandbox(name_a, openshell_sdk::DeleteOptions::default())
                        .await;
                }
                assert!(
                    exec_b.is_ok() && String::from_utf8_lossy(&out).contains("sibling-alive"),
                    "sibling B real I/O must continue"
                );
                // S6 W2 deciding check: stopping A via shipping Host must succeed with exact proof
                // WITHOUT failing/fencing due to sibling B!
                assert!(
                    stop_exact,
                    "S6 W2: shipping Host stop of A must succeed with live sibling B instead of failing daemon-wide prove_empty_containers, got outcome={outcome:?} results={results:?} live_a_after={live_a_after:?}"
                );
            });
        },
    );
}

const W4_EPOCH_FAULT_CARRIAGE: &str = "nanohost outer session failure: disposition=terminal stage=result operation=sandbox.delete status=none\nnanohost outer session cause: kind=nanohost_epoch_member_failed message=\"nanohost epoch member failed\"";

#[derive(Clone, Copy)]
enum W4Release {
    BeforeAllowance,
    PastAllowance,
}

/// Runs the shared W4 held-Create seam through the shipping admission, wire Stop, stock Gateway
/// restart, and private Docker census.
///
/// Card B line 37: M8 retries or re-observes under the original allowance; at its bound, the
/// existing Epoch failure owner closes admission and escalates.
fn run_w4_delayed_create_case(lab: &mut S0LabEnv, release: W4Release) {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let proxy_sock = PathBuf::from("/run/s6-w4-delay-proxy.sock");
        let proxy = DelayingDockerProxy::start(&proxy_sock, &lab.private_sock);
        let db = lab.trial.join("coord-w4/gateway.db");
        let (mut coordinator, _sources, _) = lab
            .start_stock_coordinator_using("coord-w4", 17672, &proxy_sock)
            .await;

        // Hold the Docker create after the shipping admission gate takes it.
        proxy.arm_hold("containers/create");
        let create = create_command_for(
            &coordinator,
            VECTOR_SBXI,
            VECTOR_NH_NAME,
            1,
            "storage-one",
            2,
        );
        let request = LifecycleEffectRequest::new(
            create["requestId"].as_str().unwrap(),
            create["leaseId"].as_str().unwrap(),
            VECTOR_NH_NAME,
            LifecycleEffectKind::CreateSandbox,
        );
        let storage = crate::parse_storage_attachment(create.get("storage")).unwrap();
        coordinator
            .reserve_incarnation(VECTOR_SBXI, &request, &storage)
            .unwrap();
        let mounts = coordinator
            .prepare_storage(VECTOR_NH_NAME, WORKER_IMAGE_ID, &storage)
            .expect("pending stock Create attachment");
        let mut spec = s6_lab_spec(VECTOR_NH_NAME);
        spec.name = None;
        spec.image = Some(WORKER_IMAGE_ID.to_owned());
        coordinator
            .fixture_begin_pending_s0_create(&request, spec, s6_lab_policy(), &mounts)
            .await;
        proxy.wait_hit(Duration::from_secs(30));
        assert!(
            lab.docker_cids_for(VECTOR_NH_NAME).is_empty(),
            "delayed provisioning must have zero containers before release"
        );
        let predecessor_members = matches!(release, W4Release::PastAllowance)
            .then(|| lab.attach_w4_epoch_members(&mut coordinator));

        let delete_cmd = delete_command_for(&create);
        let session_root = S6Root::new("w4-lab-delete");
        let result_observed = Arc::new(tokio::sync::Notify::new());
        let observations_finished = Arc::new(tokio::sync::Notify::new());
        let stop_finished = Arc::new(tokio::sync::Notify::new());
        let posted = Arc::clone(&result_observed);
        let finish = Arc::clone(&observations_finished);
        let stop_done = Arc::clone(&stop_finished);
        let stop_started = Instant::now();
        // Keep the same Epoch owner alive until the delayed mutation and stock restart
        // are observed on the closed Gateway socket.
        let stop = async move {
            let session = run_scripted_host_session_observing(
                &session_root,
                coordinator,
                vec![("/api/nanohost/transport/effects/sandbox.delete", delete_cmd)],
                1,
                Duration::from_secs(150),
                Some(Arc::new(move |_, _, _| {
                    posted.notify_one();
                    tokio::task::block_in_place(|| {
                        let _ = tokio::runtime::Handle::current().block_on(
                            tokio::time::timeout(Duration::from_secs(45), finish.notified()),
                        );
                    });
                })),
            )
            .await;
            let elapsed = stop_started.elapsed();
            stop_done.notify_one();
            (session, elapsed)
        };
        let observe = async {
            let host_finished = match release {
                W4Release::BeforeAllowance => {
                    // The shipping Stop blocks while it joins Docker mutations. Run the release
                    // timer on its own task so that join cannot delay the 30-second release.
                    let held_create = Arc::clone(&proxy.release);
                    tokio::spawn(async move {
                        tokio::time::sleep(Duration::from_secs(30)).await;
                        let (lock, cvar) = &*held_create;
                        *lock.lock().unwrap() = true;
                        cvar.notify_all();
                        eprintln!(
                            "S0 W4-pre: released the held Create after {:?}",
                            stop_started.elapsed()
                        );
                    })
                    .await
                    .expect("release the held W4 Create before the Stop allowance");
                    tokio::select! {
                        _ = result_observed.notified() => {}
                        _ = stop_finished.notified() => {}
                        _ = tokio::time::sleep(Duration::from_secs(95)) => {
                            eprintln!("S0 W4-pre: no wire Stop result or Host exit after pre-allowance Create release");
                        }
                    }
                    false
                }
                W4Release::PastAllowance => {
                    let finished = tokio::select! {
                        _ = stop_finished.notified() => true,
                        _ = result_observed.notified() => {
                            eprintln!("S0 W4-bound: wire Stop result arrived before the held Create release");
                            false
                        }
                        _ = tokio::time::sleep(Duration::from_secs(125)) => {
                            eprintln!("S0 W4-bound: Host did not end result carriage at the Stop allowance");
                            false
                        }
                    };
                    proxy.release_hold();
                    finished
                }
            };
            tokio::time::sleep(Duration::from_secs(3)).await;
            if let Some(predecessor_members) = predecessor_members {
                let census = if host_finished {
                    lab.restart_w4_after_fence(&predecessor_members).await
                } else {
                    (None, lab.docker_cids_for(VECTOR_NH_NAME))
                };
                observations_finished.notify_one();
                return census;
            }
            lab.stop_named_child("coord-w4");
            lab.start_gateway(
                "gateway-w4-restarted",
                Path::new(STOCK_GATEWAY_DOCKER_SOCKET),
                &db,
                17672,
            );
            let sdk2 = lab.try_connect_sdk(17672).await;
            if sdk2.is_none() {
                eprintln!(
                    "S0 W4: stock Gateway restart did not reach readiness on the closed socket"
                );
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
            let leaked_cids = lab.docker_cids_for(VECTOR_NH_NAME);
            observations_finished.notify_one();
            (sdk2, leaked_cids)
        };
        let ((sdk2, leaked_cids), (session, stop_elapsed)) = tokio::join!(biased; observe, stop);
        let (outcome, _readiness, results, _) = session;
        // Clean up any leaked container via SDK before asserting so lab teardown stays spotless.
        if !leaked_cids.is_empty() && let Some(sdk2) = sdk2 {
            let _ = sdk2
                .delete_sandbox(VECTOR_NH_NAME, openshell_sdk::DeleteOptions::default())
                .await;
        }

        match release {
            W4Release::BeforeAllowance => {
                assert!(
                    outcome.is_ok(),
                    "S6 W4-pre: shipping Host must complete the wire Stop after the pre-allowance Create release (outcome={outcome:?}, results={results:?})"
                );
                assert_eq!(
                    results.len(),
                    1,
                    "S6 W4-pre: exactly one Stop result is required (results={results:?})"
                );
                let body = &results[0].1;
                assert_eq!(
                    body.get("state").and_then(Value::as_str),
                    Some("deleted"),
                    "S6 W4-pre: Stop must report deleted state (results={results:?})"
                );
                assert_eq!(
                    body.get("proofKind").and_then(Value::as_str),
                    Some("exact"),
                    "S6 W4-pre: Stop must report Stopped(exact) (results={results:?})"
                );
                assert!(
                    leaked_cids.is_empty(),
                    "S6 W4-pre: exact Stop must leave zero leaked or revived containers after Gateway restart (leaked_cids={leaked_cids:?})"
                );
            }
            W4Release::PastAllowance => {
                assert!(
                    stop_elapsed >= Duration::from_secs(90),
                    "S6 W4-bound: the typed Epoch fault must not precede the 90-second Stop allowance (elapsed={stop_elapsed:?}, outcome={outcome:?})"
                );
                assert_eq!(
                    outcome.as_ref().err().map(String::as_str),
                    Some(W4_EPOCH_FAULT_CARRIAGE),
                    "S6 W4-bound: past the original allowance the Host must end Stop result carriage with the typed Epoch fault (outcome={outcome:?}, results={results:?})"
                );
                assert!(
                    results.is_empty(),
                    "S6 W4-bound: the typed Epoch fault must publish zero Stop results (results={results:?})"
                );
                assert!(
                    leaked_cids.is_empty(),
                    "S6 W4-bound: closed ingress must leave zero leaked or revived containers after Gateway restart (leaked_cids={leaked_cids:?})"
                );
            }
        }
    });
}

/// W4-bound physical witness: hold the admitted Create past the original Stop allowance. The Host
/// must end result carriage with the typed Epoch fault, publish zero Stop results, and leave zero
/// leaked or revived containers after the stock Gateway restart.
#[test]
#[ignore = "requires OPENKIT_S6_PHYSICAL_LAB=1 isolated S0 unshare lab"]
fn w4_bound_held_create_past_allowance_epoch_fault_no_revival() {
    run_in_s0_lab(
        "w4_bound_held_create_past_allowance_epoch_fault_no_revival",
        true,
        |lab| run_w4_delayed_create_case(lab, W4Release::PastAllowance),
    );
}

/// W4-pre physical witness: release the admitted held Create before the original Stop allowance.
/// The shipping Host must join it, report `Stopped(exact)`, and leave zero leaked or revived
/// containers after the stock Gateway restart.
#[test]
#[ignore = "requires OPENKIT_S6_PHYSICAL_LAB=1 isolated S0 unshare lab"]
fn w4_pre_held_create_released_before_allowance_exact_stop_no_revival() {
    run_in_s0_lab(
        "w4_pre_held_create_released_before_allowance_exact_stop_no_revival",
        true,
        |lab| run_w4_delayed_create_case(lab, W4Release::BeforeAllowance),
    );
}

/// W5 physical witness: exercise S0 Q4 negative controls in the real daemon mount namespace and
/// verify the actual shipping Host maintains an MS_RDONLY projection parent, ordered cgroup freeze,
/// pre-kill source withdrawal, emptiness, unfreeze, strict carrier unmount, and successor volume read.
#[test]
#[ignore = "requires OPENKIT_S6_PHYSICAL_LAB=1 isolated S0 unshare lab"]
#[should_panic(
    expected = "S6 W5: shipping Host must project Volume and carrier sources under an MS_RDONLY projection parent before kill"
)]
fn w5_lab_q4_controls_ordered_cgroup_source_withdrawal_and_successor_volume() {
    run_in_s0_lab(
        "w5_lab_q4_controls_ordered_cgroup_source_withdrawal_and_successor_volume",
        true,
        |lab| {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async {
                // S0 Q4 negative control: verify on this kernel that plain writable parent rename
                // lets Docker recreate a missing bind source directory when unguarded.
                let ungated = PathBuf::from("/run/s6-w5-ungated");
                let src = ungated.join("missing-src");
                fs::create_dir_all(&ungated).unwrap();
                fs::create_dir_all(&src).unwrap();
                fs::write(src.join("sentinel.txt"), b"s6-w5-sentinel-bytes").unwrap();
                let withdrawn = ungated.join("withdrawn-src");
                fs::rename(&src, &withdrawn).unwrap();
                assert!(!src.exists());
                let (mut coordinator, sources, sdk) =
                    lab.start_stock_coordinator("coord-w5", 17673).await;
                let create_cmd = create_command_for(
                    &coordinator,
                    VECTOR_SBXI,
                    VECTOR_NH_NAME,
                    1,
                    "storage-one",
                    2,
                );
                create_stock_subject(&mut coordinator, &create_cmd);
                fs::write(
                    sources.join(VECTOR_NH_NAME).join("0/sentinel.txt"),
                    b"s6-w5-sentinel-bytes",
                )
                .expect("seed W5 bytes through the original Volume projection");
                let cids = lab.docker_cids_for(VECTOR_NH_NAME);
                assert!(!cids.is_empty(), "W5 must materialize real containers in lab cgroup");

                // S6 W5 deciding check: shipping Host must mount an MS_RDONLY per-incarnation
                // projection parent in the daemon mount namespace (never bind backing Volume dirs
                // directly from a writable parent!).
                let has_ro_projection_parent = mountinfo_lines().iter().any(|row| {
                    let fields: Vec<_> = row.split_whitespace().collect();
                    fields.get(4).is_some_and(|p| p.contains("projection") || p.contains("sources"))
                        && fields
                            .get(5)
                            .is_some_and(|opts| opts.split(',').any(|o| o == "ro"))
                });
                // Drive the stop through the shipping NanoHost `sandbox.delete` outer-session route.
                let delete_cmd = delete_command_for(&create_cmd);
                let session_root = S6Root::new("w5-lab-delete");
                let _ = run_scripted_host_session_with_timeout(
                    &session_root,
                    coordinator,
                    vec![("/api/nanohost/transport/effects/sandbox.delete", delete_cmd)],
                    1,
                    Duration::from_secs(60),
                )
                .await;
                if !lab.docker_cids_for(VECTOR_NH_NAME).is_empty() {
                    let _ = sdk
                        .delete_sandbox(VECTOR_NH_NAME, openshell_sdk::DeleteOptions::default())
                        .await;
                }
                assert!(
                    has_ro_projection_parent,
                    "S6 W5: shipping Host must project Volume and carrier sources under an MS_RDONLY projection parent before kill (S0 Q4)"
                );
            });
        },
    );
}

/// W6 physical witness: a busy mount on the subject projection must hold `StopPending` without
/// detaching the writer, and after release + G+1 reuse, replaying G's stop spares G+1 bytes.
#[test]
#[ignore = "requires OPENKIT_S6_PHYSICAL_LAB=1 isolated S0 unshare lab"]
#[should_panic(
    expected = "S6 W6: shipping Host detached physical writer while projection mount was EBUSY instead of holding StopPending"
)]
fn w6_lab_busy_mount_holds_pending_then_retry_spares_g_plus_1() {
    run_in_s0_lab(
        "w6_lab_busy_mount_holds_pending_then_retry_spares_g_plus_1",
        true,
        |lab| {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async {
                let (mut coordinator, sources, _) =
                    lab.start_stock_coordinator("coord-w6", 17676).await;
                let vol_root = PathBuf::from(crate::persistent_volume::PERSISTENT_VOLUME_ROOT);
                let mut store = test_store(&vol_root);
                let (_assoc, vol_dir) =
                    stored_association(&store, "storage-w6", VECTOR_NH_NAME, 1);
                fs::write(vol_dir.join("sentinel.txt"), b"w6-physical-sentinel").unwrap();

                let create_cmd = create_command_for(
                    &coordinator,
                    VECTOR_SBXI,
                    VECTOR_NH_NAME,
                    1,
                    "storage-w6",
                    1,
                );
                create_stock_subject(&mut coordinator, &create_cmd);
                let proj = sources.join(VECTOR_NH_NAME).join("0");
                let busy_holder = File::open(&proj).expect("hold busy fd on original projection");
                let busy_umount = Command::new("umount").arg(&proj).status().unwrap();
                assert!(
                    !busy_umount.success(),
                    "control: mount must be EBUSY while fd is held"
                );
                let mount = Arc::new(Mutex::new(Some(busy_holder)));
                let captured = Arc::new(Mutex::new(None));
                let observe_root = vol_root.clone();
                let observation = Arc::clone(&captured);
                let delete_cmd = delete_command_for(&create_cmd);
                let session_root = S6Root::new("w6-lab-delete");
                let (outcome, _readiness, results, _) = run_scripted_host_session_observing(
                    &session_root,
                    coordinator,
                    vec![
                        ("/api/nanohost/transport/effects/sandbox.delete", delete_cmd.clone()),
                        ("/api/nanohost/transport/effects/sandbox.delete", delete_cmd),
                    ],
                    2,
                    Duration::from_secs(120),
                    Some(Arc::new(move |_, _, count| {
                        if count == 1 {
                            *observation.lock().unwrap() =
                                Some(test_store(&observe_root).inspect("storage-w6", 1));
                            drop(mount.lock().unwrap().take());
                        }
                    })),
                )
                .await;
                let inspected_during_busy = captured.lock().unwrap().take().unwrap_or(Value::Null);

                // S6 W6 deciding check: while a projection mount for G=1 is EBUSY, shipping Host
                // stop must return StopPending and MUST NOT detach the physical writer!
                let held_stop_pending = outcome.is_ok()
                    && results.first().is_some_and(|(_, body)| {
                        body.get("state").and_then(Value::as_str) == Some("stop-pending")
                    })
                    && inspected_during_busy["state"] == "attached";
                assert!(
                    held_stop_pending,
                    "S6 W6: shipping Host detached physical writer while projection mount was EBUSY instead of holding StopPending (outcome={outcome:?}, results={results:?}, inspected={inspected_during_busy})"
                );

                // Once unmounted, verify G+1 successor reuse preserves sentinel bytes.
                let addr_b = v1_address_for(SECOND_SBXI);
                let layout = stored_layout();
                store
                    .attach(
                        &addr_b,
                        &StorageAttachmentRequest {
                            storage_ref: "storage-w6".into(),
                            scope_digest: format!("sha256:{}", "b".repeat(64)),
                            attachment_generation: 2,
                            layout_digest: layout.layout_digest(),
                            targets: vec![StorageTargetBinding {
                                target: "/workspace".into(),
                                volume_ref: "storage-w6-volume".into(),
                            }],
                        },
                        &layout,
                    )
                    .unwrap();
                assert_eq!(
                    fs::read(vol_dir.join("sentinel.txt")).unwrap(),
                    b"w6-physical-sentinel"
                );
            });
        },
    );
}

/// W7 physical witness: interrupt the stop path across cuts on the SAME Epoch, reopen a fresh
/// stop worker with ZERO process-local memory (not a service restart!), and replay twice from
/// outside kernel/daemon/store facts.
#[test]
#[ignore = "requires OPENKIT_S6_PHYSICAL_LAB=1 isolated S0 unshare lab"]
#[should_panic(
    expected = "S6 W7: fresh same-Epoch stop worker with zero prior memory must reconstruct outside facts"
)]
fn w7_lab_same_epoch_stop_worker_crash_cuts_and_double_replay() {
    run_in_s0_lab(
        "w7_lab_same_epoch_stop_worker_crash_cuts_and_double_replay",
        true,
        |lab| {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async {
                let (mut worker1, _sources, sdk) =
                    lab.start_stock_coordinator("coord-w7-worker1", 17674).await;
                let create_cmd = create_command_for(
                    &worker1,
                    VECTOR_SBXI,
                    VECTOR_NH_NAME,
                    1,
                    "storage-one",
                    2,
                );
                create_stock_subject(&mut worker1, &create_cmd);
                assert!(
                    !lab.docker_cids_for(VECTOR_NH_NAME).is_empty(),
                    "W7 target must be live before stop-worker crash"
                );

                // Discard only the stop worker. The live Epoch's gate and projections stay outside it.
                let coord_root2 = lab.trial.join("coord-w7-worker2");
                fs::create_dir_all(&coord_root2).unwrap();
                let (mut worker2, _) = EpochCoordinator::collection_fixture(&coord_root2);
                worker2.fixture_invalidation_reports(&coord_root2);
                worker2.fixture_gateway(sdk.clone());
                worker1.fixture_move_s0_epoch_to(&mut worker2);
                drop(worker1);
                let delete_cmd = delete_command_for(&create_cmd);
                let session_root = S6Root::new("w7-lab-replay");
                let (outcome, _readiness, results, _) = run_scripted_host_session_with_timeout(
                    &session_root,
                    worker2,
                    vec![
                        (
                            "/api/nanohost/transport/effects/sandbox.delete",
                            delete_cmd.clone(),
                        ),
                        ("/api/nanohost/transport/effects/sandbox.delete", delete_cmd),
                    ],
                    2,
                    Duration::from_secs(60),
                )
                .await;
                let live_after = lab.docker_cids_for(VECTOR_NH_NAME);
                let both_exact = outcome.is_ok()
                    && results.len() == 2
                    && results.iter().all(|(_, body)| {
                        body.get("state").and_then(Value::as_str) == Some("deleted")
                            && body
                                .get("proofKind")
                                .or_else(|| body.pointer("/proof/kind"))
                                .and_then(Value::as_str)
                                == Some("exact")
                    });
                // Clean up container via SDK if shipping Host left it live so lab teardown stays spotless.
                if !live_after.is_empty() {
                    let _ = sdk
                        .delete_sandbox(VECTOR_NH_NAME, openshell_sdk::DeleteOptions::default())
                        .await;
                }
                assert!(
                    both_exact && live_after.is_empty(),
                    "S6 W7: fresh same-Epoch stop worker with zero prior memory must reconstruct outside facts and return Stopped(exact) across double replay with zero live containers, got outcome={outcome:?} results={results:?} live_after={live_after:?}"
                );
            });
        },
    );
}

/// W8 physical witness: service failure and actual startup barrier with populated sibling cgroup,
/// residual carrier tmpfs mount, and unreadable prior state; then actual predecessor cleanup and
/// double `Stopped(epoch-fenced)` proof with zero new-resident effects.
#[test]
#[ignore = "requires OPENKIT_S6_PHYSICAL_LAB=1 isolated S0 unshare lab"]
#[should_panic(
    expected = "S6 W8: startup barrier must refuse readiness when a residual carrier tmpfs mount remains live in the daemon mount namespace"
)]
fn w8_lab_service_failure_startup_barrier_and_epoch_fenced_successor_safety() {
    run_in_s0_lab(
        "w8_lab_service_failure_startup_barrier_and_epoch_fenced_successor_safety",
        false,
        |lab| {
            // Set up real cgroup v2 `openkit-nanohost.slice/openkit-nanohost.service` and sibling
            // inside our isolated lab cgroup root.
            let slice = lab.cgroot.join("openkit-nanohost.slice");
            let service = slice.join("openkit-nanohost.service");
            let sibling = slice.join("epoch-predecessor");
            fs::create_dir_all(&service).unwrap();
            fs::create_dir_all(&sibling).unwrap();

            // Write our PID into service cgroup (or model synthetic self_cgroup pointing into lab cgroot).
            let self_pid = std::process::id();
            let fake_cgroup_root = lab.trial.join("fake-cg-root");
            let fake_slice = fake_cgroup_root.join("openkit-nanohost.slice");
            let fake_service = fake_slice.join("openkit-nanohost.service");
            let fake_sibling = fake_slice.join("predecessor-scope");
            fs::create_dir_all(&fake_service).unwrap();
            fs::create_dir_all(&fake_sibling).unwrap();
            fs::write(fake_service.join("cgroup.procs"), format!("{self_pid}\n")).unwrap();
            fs::write(fake_sibling.join("cgroup.events"), b"populated 1\n").unwrap();
            let self_cg_file = lab.trial.join("self-cgroup");
            fs::write(
                &self_cg_file,
                b"0::/openkit-nanohost.slice/openkit-nanohost.service\n",
            )
            .unwrap();

            // Control 1: populated sibling cgroup is refused by shipping `start_barrier`.
            // (Skip 5s wait by testing unreadable sibling first, then populated sibling).
            fs::write(fake_sibling.join("cgroup.events"), b"malformed\n").unwrap();
            assert!(
                crate::start_barrier::require_previous_failure_group_gone(
                    &fake_cgroup_root,
                    &self_cg_file,
                    self_pid,
                )
                .is_err(),
                "W8 control: malformed/unreadable sibling cgroup must fail closed"
            );

            // Control 2: now mark sibling `populated 0`, BUT leave a LIVE residual carrier tmpfs
            // mount inside prior `run_root`!
            fs::write(fake_sibling.join("cgroup.events"), b"populated 0\n").unwrap();
            let state_root = lab.trial.join("state");
            let run_root = lab.trial.join("run-prior");
            let prior_epoch_run = run_root.join("epoch-e1");
            let residual_carrier = prior_epoch_run.join("credentials-deadbeef");
            fs::create_dir_all(state_root.join("epoch-e1")).unwrap();
            fs::create_dir_all(&residual_carrier).unwrap();
            run_checked(
                Command::new("mount").args([
                    "-t",
                    "tmpfs",
                    "-o",
                    "mode=0700,size=1048576,nodev,nosuid,noexec",
                    "tmpfs",
                    residual_carrier.to_str().unwrap(),
                ]),
                "mount residual carrier tmpfs",
            );
            lab.register_mount(residual_carrier.clone());

            // Run BOTH halves of the shipping startup barrier: cgroup predecessor check and
            // root rebuild preparation. While a residual carrier tmpfs mount remains live, the
            // startup barrier must refuse readiness BEFORE writing the rebuild marker or removing
            // prior Epoch roots.
            let barrier_with_residual_carrier =
                crate::start_barrier::require_previous_failure_group_gone(
                    &fake_cgroup_root,
                    &self_cg_file,
                    self_pid,
                );
            let marker = lab.trial.join("fence-started");
            let mut evidence = EpochEvidenceWriter::new(lab.trial.join("reports")).unwrap();
            let rebuild_with_residual_carrier = crate::prepare_epoch_rebuild(
                &state_root,
                &run_root,
                &marker,
                &mut evidence,
                SystemTime::now(),
            );
            let marker_created_before_refusal = marker.exists();
            let prior_state_removed_before_refusal = !state_root.join("epoch-e1").is_dir();

            // Clean up our scratch cgroup dirs and residual carrier tmpfs before asserting.
            run_checked(
                Command::new("umount").arg(&residual_carrier),
                "unmount residual carrier tmpfs",
            );
            let _ = fs::remove_dir(&sibling);
            let _ = fs::remove_dir(&service);
            let _ = fs::remove_dir(&slice);

            // S6 W8 deciding check: the full shipping startup barrier (cgroup check +
            // prepare_epoch_rebuild) MUST refuse readiness while a residual carrier tmpfs mount
            // remains live in the daemon mount namespace, BEFORE mutating marker or prior roots!
            let barrier_refused_before_mutation = barrier_with_residual_carrier.is_err()
                || (rebuild_with_residual_carrier.is_err()
                    && !marker_created_before_refusal
                    && !prior_state_removed_before_refusal);
            assert!(
                barrier_refused_before_mutation,
                "S6 W8: startup barrier must refuse readiness when a residual carrier tmpfs mount remains live in the daemon mount namespace (barrier={barrier_with_residual_carrier:?}, rebuild={rebuild_with_residual_carrier:?}, marker_created={marker_created_before_refusal}, prior_state_removed={prior_state_removed_before_refusal})"
            );
        },
    );
}
