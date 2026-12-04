//! S3 Create receipt pilot: Host-side (M8) witnesses.
//!
//! Owners: `s3-design.md` Sections 3, 4 and 7 (W3, W5, W6, W8, W11, W12), amended by
//! `s3-closure.md` items 1, 4 and 7. Where the two differ, the closure wins.
//!
//! These tests drive the real outer-session loop (`run_sessions`) against a scripted
//! revision-3 Core peer and the fixture Gateway. They observe only owner-required facts:
//! the bodies the Host sends to Core, the Gateway `CreateSandbox` calls, physical Volume
//! inspection, Host termination versus reconnect, and the flat retained receipt layout
//! that Section 3 fixes (`<Q>.json`, `.<Q>.tmp`, `.store-identity.json` under one root).
//! They never call a `ReceiptStore` Rust API and never write a receipt themselves; each
//! receipt comes from a Create that ran through the Host. Fault injection after valid
//! setup (renaming, corrupting, or removing stored bytes, and directory permissions)
//! models the crash cuts and storage read errors that the design names.
//!
//! Enable with one line in `main.rs`: `#[cfg(test)] mod create_receipt_witness_tests;`.
//! The builder adapts only [`witness_coordinator`] and [`witness_host`] to bind the
//! receipt store; see their fixture contract.

use std::collections::{BTreeMap, VecDeque};
use std::future::Future;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;

use crate::epoch_coordinator::EpochCoordinator;
use crate::openshell_client::tests::{
    CreateGatewayFixture, create_gateway_fixture, on_create_fixture_stack,
};
use crate::persistent_volume::tests::{stored_layout, test_store};

const ADMIT: &str = "/api/nanohost/transport/session/admit";
const READINESS: &str = "/api/nanohost/transport/session/readiness";
const RECEIPTS_POLL: &str = "/api/nanohost/transport/receipts/poll";
const RECEIPTS_REPORT: &str = "/api/nanohost/transport/receipts/report";
const CREATE_POLL: &str = "/api/nanohost/transport/effects/sandbox.create";
const CREATE_RESULT: &str = "/api/nanohost/transport/effects/sandbox.create/result";
const ORIGIN_EPOCH_HEADER: &str = "x-openkit-origin-physical-epoch";
/// Section 3: each receipt file is at most 16 KiB.
const RECEIPT_MAX_BYTES: u64 = 16 * 1024;
/// Section 3 Rule 4: one `receipts/poll` advertises at most 64 retained pairs.
const RETAINED_PAGE: usize = 64;

// ---------------------------------------------------------------------------
// Fixture seams (the only code the builder adapts to bind the receipt store).
// ---------------------------------------------------------------------------

/// Returns the receipt root for one witness: the fixed
/// `/var/lib/openkit/nanohost-receipts` root bound under the private test root, as the
/// fixtures already bind `volumes` and `fence-started` under it.
fn receipt_root(test_root: &Path) -> PathBuf {
    test_root.join("nanohost-receipts")
}

/// Builds one Epoch coordinator for a witness Host run.
///
/// Fixture contract for the builder: `receipts` is the receipt root of this run. When
/// `receipts` does not exist yet, the call models a fresh Host installation, and the
/// fixture lets the store mint its `.store-identity.json` even though
/// `collection_fixture` pre-seeds one Volume association (mint before that seeding, or an
/// equivalent fixture-only order). When `receipts` exists, the call models a restart of
/// an existing Host over its retained receipts, and the design's fail-closed identity
/// rule applies unchanged. Several runs in one witness share one `receipts` path and use
/// distinct `root` paths; the physical Epoch of every run is the fixture Epoch.
fn witness_coordinator(receipts: &Path, root: &Path) -> EpochCoordinator {
    let _ = receipts;
    let (mut coordinator, _) = EpochCoordinator::collection_fixture(root);
    coordinator.fixture_invalidation_reports(root);
    coordinator.fixture_image_probe("/usr/bin/true".into());
    coordinator.fixture_storage_layout = Some(stored_layout());
    coordinator
}

/// Starts the production outer-session loop for one witness Host run.
///
/// Fixture contract for the builder: the Host of this run uses the receipt store at
/// `receipts`. A store-open refusal (for example a missing `.store-identity.json` on an
/// existing Host) surfaces as the returned future resolving to `Err` before any request
/// reaches Core.
fn witness_host(receipts: &Path, root: &Path, url: &str, coordinator: EpochCoordinator) -> Host {
    let _ = receipts;
    let inputs = crate::tests::loopback_session_inputs(root, url);
    Host {
        future: Some(Box::pin(super::run_sessions(
            inputs,
            coordinator,
            None,
            tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
        ))),
        ended: None,
    }
}

// ---------------------------------------------------------------------------
// Create command identity (Section 3: Q is the canonical Create commitment).
// ---------------------------------------------------------------------------

/// Serializes like Core's `stableNanoHostEffectJson`: object keys in UTF-16 code-unit
/// order, strings and numbers as `JSON.stringify` writes them.
fn canonical_json(value: &Value) -> String {
    match value {
        Value::Array(items) => format!(
            "[{}]",
            items
                .iter()
                .map(canonical_json)
                .collect::<Vec<_>>()
                .join(",")
        ),
        Value::Object(object) => {
            let mut entries = object.iter().collect::<Vec<_>>();
            entries.sort_by(|(left, _), (right, _)| left.encode_utf16().cmp(right.encode_utf16()));
            format!(
                "{{{}}}",
                entries
                    .iter()
                    .map(|(key, item)| format!(
                        "{}:{}",
                        serde_json::to_string(key).unwrap(),
                        canonical_json(item)
                    ))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
        other => serde_json::to_string(other).unwrap(),
    }
}

/// Derives Q for one Create input as Core's `createNanoHostEffectRequest` does.
///
/// The derivation is calibrated once against vectors that Core's own code produced
/// (`create-receipt-witness-vectors.json`), so the oracle is not read from the Host.
fn create_q(input: &Value) -> String {
    static CALIBRATED: std::sync::Once = std::sync::Once::new();
    CALIBRATED.call_once(|| {
        let vectors: Value =
            serde_json::from_str(include_str!("create-receipt-witness-vectors.json")).unwrap();
        for vector in vectors.as_array().unwrap() {
            let derived = derive_q(&vector["command"]["input"]);
            let carried = vector["command"]["requestId"].as_str().unwrap();
            match vector["expectedOutcome"].as_str().unwrap() {
                "admit" => assert_eq!(derived, carried, "oracle drift: {}", vector["name"]),
                _ => assert_ne!(derived, carried, "oracle drift: {}", vector["name"]),
            }
        }
    });
    derive_q(input)
}

fn derive_q(input: &Value) -> String {
    let identity = json!({
        "backendSessionId": input["backendSessionId"],
        "input": input,
        "leaseId": input["leaseId"],
        "operation": "sandbox.create",
        "packageSnapshotId": input["packageSnapshotId"],
    });
    Sha256::digest(canonical_json(&identity).as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Returns one Create input from the shared Core command fixture for the fixture Sandbox.
fn create_input(attempt: u64, storage: Value) -> Value {
    let fixture: Value =
        serde_json::from_str(include_str!("core-effect-command-fixture.json")).unwrap();
    let mut input = fixture
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["kind"] == "sandbox.create")
        .unwrap()["command"]
        .clone();
    let object = input.as_object_mut().unwrap();
    object.remove("requestId");
    object.insert("sandboxId".into(), json!("sandbox-one"));
    object.insert(
        "leaseId".into(),
        json!(format!("attempt_00000000-0000-7000-8000-{attempt:012}")),
    );
    object.insert("storage".into(), storage);
    input
}

/// Returns the wire command: the canonical input plus its derived Q.
fn command(input: &Value) -> (String, Value) {
    let q = create_q(input);
    let mut body = input.clone();
    body["requestId"] = json!(q);
    (q, body)
}

/// Storage of the fixture association (`storage-one`, attached to `sandbox-one` at G=1).
fn fixture_storage(coordinator: &EpochCoordinator, generation: u64) -> Value {
    json!({
        "storageRef": "storage-one",
        "scopeDigest": coordinator.inspect_storage("storage-one", 1)["scopeDigest"],
        "attachmentGeneration": generation,
        "layoutDigest": stored_layout().layout_digest(),
        "targets": [{"target": "/workspace", "volumeRef": "storage-one-volume"}],
    })
}

/// Storage whose only target the admitted policy does not grant: a pure policy refusal
/// before `prepare_storage` (design Section 1, second fault row).
fn policy_refused_storage(storage_ref: &str, generation: u64) -> Value {
    json!({
        "storageRef": storage_ref,
        "scopeDigest": format!("sha256:{}", "b".repeat(64)),
        "attachmentGeneration": generation,
        "layoutDigest": stored_layout().layout_digest(),
        "targets": [{"target": "/data", "volumeRef": format!("{storage_ref}-volume")}],
    })
}

// ---------------------------------------------------------------------------
// Scripted revision-3 Core peer.
// ---------------------------------------------------------------------------

/// One request the Host sent to Core.
#[derive(Clone, Debug)]
struct Seen {
    /// Zero-based physical connection index.
    connection: usize,
    path: String,
    body: Value,
}

/// Core's answer to one Host request.
enum Reply {
    /// Empty response with this status.
    Status(u16),
    /// `200` with this JSON body.
    Json(Value),
    /// `200` Create command, with the origin-Epoch header when present.
    Command {
        body: Value,
        origin_epoch: Option<String>,
    },
    /// Closes the physical connection without an answer: the response is lost.
    Close,
}

type Script = Box<dyn FnMut(&Seen, &[Seen]) -> Reply + Send>;

/// Accepts every connection the Host opens, answers admission and readiness, and asks the
/// script for every other answer.
struct CorePeer {
    url: String,
    seen: Arc<Mutex<Vec<Seen>>>,
    version: tokio::sync::watch::Receiver<usize>,
    accept: tokio::task::JoinHandle<()>,
}

impl CorePeer {
    async fn start(script: impl FnMut(&Seen, &[Seen]) -> Reply + Send + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (changed, version) = tokio::sync::watch::channel(0_usize);
        let changed = Arc::new(changed);
        let script: Arc<Mutex<Script>> = Arc::new(Mutex::new(Box::new(script)));
        let log = seen.clone();
        let accept = tokio::spawn(async move {
            let mut connections = tokio::task::JoinSet::new();
            let mut index = 0;
            while let Ok((socket, _)) = listener.accept().await {
                connections.spawn(serve_connection(
                    socket,
                    index,
                    log.clone(),
                    changed.clone(),
                    script.clone(),
                ));
                index += 1;
            }
        });
        Self {
            url,
            seen,
            version,
            accept,
        }
    }

    fn seen(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }
}

impl Drop for CorePeer {
    fn drop(&mut self) {
        self.accept.abort();
    }
}

async fn serve_connection(
    socket: tokio::net::TcpStream,
    index: usize,
    log: Arc<Mutex<Vec<Seen>>>,
    changed: Arc<tokio::sync::watch::Sender<usize>>,
    script: Arc<Mutex<Script>>,
) {
    let Ok(mut connection) = h2::server::handshake(socket).await else {
        return;
    };
    while let Some(Ok((request, mut respond))) = connection.accept().await {
        let path = request.uri().path().to_string();
        let mut body = request.into_body();
        let mut bytes = Vec::new();
        while let Some(chunk) = body.data().await {
            let Ok(chunk) = chunk else { break };
            let _ = body.flow_control().release_capacity(chunk.len());
            bytes.extend_from_slice(&chunk);
        }
        let seen = Seen {
            connection: index,
            path: path.clone(),
            body: serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        };
        let reply = if path == ADMIT {
            Reply::Json(json!({
                "connectionGeneration": index + 1,
                "deploymentId": "deployment-main",
                "identityId": "integration_nanohost_main",
                "mayCarryWork": true,
                "role": "authoritative"
            }))
        } else if path == READINESS {
            Reply::Status(204)
        } else {
            let previous = log.lock().unwrap().clone();
            let mut script = script.lock().unwrap();
            (script.as_mut())(&seen, &previous)
        };
        log.lock().unwrap().push(seen);
        changed.send_modify(|version| *version += 1);
        let (status, payload, origin_epoch) = match reply {
            Reply::Close => return,
            Reply::Status(status) => (status, None, None),
            Reply::Json(body) => (200, Some(body), None),
            Reply::Command { body, origin_epoch } => (200, Some(body), origin_epoch),
        };
        let mut response = http::Response::builder().status(status);
        if path == ADMIT {
            response = response.header(
                crate::nanocore_session::NANOHOST_TRANSPORT_REVISION_HEADER,
                crate::nanocore_session::NANOHOST_TRANSPORT_REVISION.trim(),
            );
        }
        if let Some(epoch) = origin_epoch {
            response = response.header(ORIGIN_EPOCH_HEADER, epoch);
        }
        let Ok(mut stream) = respond.send_response(response.body(()).unwrap(), payload.is_none())
        else {
            return;
        };
        if let Some(payload) = payload {
            let _ = stream.send_data(
                bytes::Bytes::from(serde_json::to_vec(&payload).unwrap()),
                true,
            );
        }
    }
}

type HostFuture = Pin<Box<dyn Future<Output = Result<(), super::NanoHostRunFailure>>>>;

/// One running witness Host; `ended` holds its terminal outcome once observed.
struct Host {
    future: Option<HostFuture>,
    ended: Option<String>,
}

/// How a wait ended.
enum Waited {
    Met,
    HostEnded(String),
    TimedOut,
}

impl Host {
    /// Drives the Host until `done` holds over Core's log, the Host ends, or `timeout`.
    async fn wait(
        &mut self,
        peer: &mut CorePeer,
        timeout: Duration,
        done: impl Fn(&[Seen]) -> bool,
    ) -> Waited {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if done(&peer.seen()) {
                return Waited::Met;
            }
            if let Some(ended) = &self.ended {
                return Waited::HostEnded(ended.clone());
            }
            let future = self.future.as_mut().expect("running Host");
            let ended = tokio::select! {
                biased;
                result = future.as_mut() => Some(result),
                _ = peer.version.changed() => None,
                () = tokio::time::sleep_until(deadline) => return Waited::TimedOut,
            };
            if let Some(result) = ended {
                self.ended = Some(match result {
                    Ok(()) => "Host returned Ok".to_string(),
                    Err(failure) => format!("Host ended: {failure}"),
                });
                self.future = None;
            }
        }
    }

    /// Models a Host process kill: the loop stops at its current await and is dropped.
    fn kill(&mut self) {
        self.future = None;
        self.ended
            .get_or_insert_with(|| "killed by the witness".to_string());
    }
}

fn describe(waited: &Waited) -> String {
    match waited {
        Waited::Met => "condition met".into(),
        Waited::HostEnded(reason) => reason.clone(),
        Waited::TimedOut => "timed out".into(),
    }
}

// ---------------------------------------------------------------------------
// Observations.
// ---------------------------------------------------------------------------

fn is_effect_poll(seen: &Seen) -> bool {
    seen.path.starts_with("/api/nanohost/transport/effects/") && !seen.path.ends_with("/result")
}

fn results_for<'a>(seen: &'a [Seen], q: &str) -> Vec<&'a Seen> {
    seen.iter()
        .filter(|entry| entry.path == CREATE_RESULT && entry.body["requestId"] == q)
        .collect()
}

/// Returns the position of the first entry after `start` that matches `predicate`.
fn position_after(seen: &[Seen], start: usize, predicate: impl Fn(&Seen) -> bool) -> Option<usize> {
    seen.iter()
        .enumerate()
        .skip(start + 1)
        .find(|(_, entry)| predicate(entry))
        .map(|(index, _)| index)
}

/// Returns whether at least `cycles` full effect cycles followed position `start`.
fn idle_cycles_after(seen: &[Seen], start: usize, cycles: usize) -> bool {
    seen.iter()
        .skip(start + 1)
        .filter(|entry| is_effect_poll(entry))
        .count()
        >= cycles * crate::nanocore_session::EFFECT_OPERATION_COUNT
}

fn report_for(seen: &[Seen], q: &str) -> Option<(Value, Value)> {
    seen.iter()
        .filter(|entry| entry.path == RECEIPTS_REPORT)
        .find_map(|entry| {
            entry.body["reports"]
                .as_array()?
                .iter()
                .find(|report| report["requestId"] == q)
                .map(|report| (entry.body.clone(), report.clone()))
        })
}

fn provider_creates(gateway: &CreateGatewayFixture) -> usize {
    gateway
        .calls
        .lock()
        .unwrap()
        .iter()
        .filter(|(method, _)| method == "CreateSandbox")
        .count()
}

fn is_hex64(value: &Value) -> bool {
    value.as_str().is_some_and(|text| {
        text.len() == 64
            && text
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    })
}

/// Reads every file under `root` with its mode, for byte-preservation checks.
fn snapshot(root: &Path) -> BTreeMap<PathBuf, (u32, Vec<u8>)> {
    let mut files = BTreeMap::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        for entry in std::fs::read_dir(&directory).unwrap() {
            let path = entry.unwrap().path();
            let metadata = std::fs::symlink_metadata(&path).unwrap();
            if metadata.is_dir() {
                pending.push(path);
            } else {
                files.insert(
                    path.clone(),
                    (
                        metadata.permissions().mode(),
                        std::fs::read(&path).unwrap_or_default(),
                    ),
                );
            }
        }
    }
    files
}

/// Returns the metadata file of the fixture association under the Volume root.
fn fixture_metadata_file(volumes: &Path) -> PathBuf {
    std::fs::read_dir(volumes)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .map(|association| association.join("identity.json"))
        .find(|metadata| metadata.is_file())
        .expect("fixture association metadata")
}

/// One private witness root, removed on drop after permissions are restored.
struct WitnessRoot(PathBuf);

impl WitnessRoot {
    fn new(label: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "nanohost-s3-witness-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        Self(root)
    }

    fn run(&self, index: usize) -> PathBuf {
        let run = self.0.join(format!("run-{index}"));
        std::fs::create_dir_all(&run).unwrap();
        run
    }
}

impl Drop for WitnessRoot {
    fn drop(&mut self) {
        let mut pending = vec![self.0.clone()];
        while let Some(directory) = pending.pop() {
            let _ = std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700));
            if let Ok(entries) = std::fs::read_dir(&directory) {
                pending.extend(
                    entries
                        .flatten()
                        .map(|entry| entry.path())
                        .filter(|path| path.is_dir()),
                );
            }
        }
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Runs one witness body on the fixture stack with a multi-thread runtime, because the
/// coordinator blocks in place around Gateway calls.
fn witness(body: impl FnOnce() -> Pin<Box<dyn Future<Output = ()>>> + Send + 'static) {
    on_create_fixture_stack(move || {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap()
            .block_on(body());
    });
}

/// Runs every case of one witness and fails once with the message of each failing case, so
/// one red case does not hide the state of the others.
fn for_each_case(cases: &[&'static str], run: impl Fn(&'static str)) {
    let failures = cases
        .iter()
        .filter_map(|&case| {
            let panic =
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(case))).err()?;
            let message = panic
                .downcast_ref::<String>()
                .cloned()
                .or_else(|| panic.downcast_ref::<&str>().map(|text| text.to_string()))
                .unwrap_or_default();
            Some(format!("[{case}] {message}"))
        })
        .collect::<Vec<_>>();
    assert!(
        failures.is_empty(),
        "{} of {} cases failed:\n{}",
        failures.len(),
        cases.len(),
        failures.join("\n")
    );
}

/// Script state shared between a witness and its peer.
type Shared<T> = Arc<Mutex<T>>;

fn shared<T>(value: T) -> Shared<T> {
    Arc::new(Mutex::new(value))
}

// ---------------------------------------------------------------------------
// Witnesses.
// ---------------------------------------------------------------------------

/// Section 4: the receipt routes ship as transport revision 3, read by both sides from
/// one source.
#[test]
fn host_transport_revision_is_three() {
    assert_eq!(
        crate::nanocore_session::NANOHOST_TRANSPORT_REVISION.trim(),
        "3",
        "S3 bumps the shared NanoHost transport revision from 2 to 3"
    );
}

/// W12 (a), Section 3 Rules 1 and 2: a duplicate identical Q on the same Epoch replays the
/// stored outcome with zero provider calls; the receipt is durable before the live reply;
/// raw `environment` values never reach the receipt file.
#[test]
fn duplicate_identical_q_replays_stored_outcome_without_a_provider_call() {
    witness(|| {
        Box::pin(async {
            let root = WitnessRoot::new("duplicate");
            let receipts = receipt_root(&root.0);
            let run = root.run(1);
            let (client, gateway) = create_gateway_fixture("foreign-delete-completed").await;
            let mut coordinator = witness_coordinator(&receipts, &run);
            coordinator.fixture_gateway(client);
            let epoch = coordinator.physical_epoch().to_string();
            let mut input = create_input(1, fixture_storage(&coordinator, 1));
            input["environment"] = json!({"OPENKIT_S3_WITNESS": "s3-witness-secret \"quoted\" back\\slash\nline \u{e9}"});
            let (q, body) = command(&input);
            let receipt = receipts.join(format!("{q}.json"));
            let durable_before_reply = shared(Vec::<bool>::new());
            let deliveries = shared(0_usize);
            let mut peer = CorePeer::start({
                let (q, durable_before_reply, deliveries, receipt) = (
                    q.clone(),
                    durable_before_reply.clone(),
                    deliveries.clone(),
                    receipt.clone(),
                );
                move |seen, previous| {
                    if seen.path == CREATE_RESULT && seen.body["requestId"] == q {
                        durable_before_reply.lock().unwrap().push(receipt.is_file());
                        return Reply::Status(204);
                    }
                    let mut delivered = deliveries.lock().unwrap();
                    let answered = results_for(previous, &q).len();
                    if seen.path == CREATE_POLL && *delivered == answered && *delivered < 2 {
                        *delivered += 1;
                        return Reply::Command {
                            body: body.clone(),
                            origin_epoch: Some(epoch.clone()),
                        };
                    }
                    Reply::Status(204)
                }
            })
            .await;
            let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
            let waited = host
                .wait(&mut peer, Duration::from_secs(20), |seen| {
                    results_for(seen, &q).len() == 2
                        && position_after(
                            seen,
                            seen.iter()
                                .rposition(|entry| entry.path == CREATE_RESULT)
                                .unwrap(),
                            is_effect_poll,
                        )
                        .is_some()
                })
                .await;
            let seen = peer.seen();
            let results = results_for(&seen, &q);
            assert_eq!(
                provider_creates(&gateway),
                1,
                "a duplicate Q re-entered the provider ({})",
                describe(&waited)
            );
            assert_eq!(
                results.len(),
                2,
                "the duplicate Q was not answered from its stored outcome ({})",
                describe(&waited)
            );
            assert_eq!(
                results[0].body, results[1].body,
                "the replay must carry the stored outcome"
            );
            assert!(
                matches!(waited, Waited::Met),
                "the Host must stay up: {}",
                describe(&waited)
            );
            assert_eq!(
                *durable_before_reply.lock().unwrap(),
                vec![true, true],
                "Rule 2: `<Q>.json` must be durable before the live reply"
            );
            let stored = std::fs::read(&receipt).expect("settled receipt retained until ACK");
            assert!(stored.len() as u64 <= RECEIPT_MAX_BYTES);
            assert!(
                !String::from_utf8_lossy(&stored).contains("s3-witness-secret"),
                "raw environment values must never be written to the receipt"
            );
            host.kill();
            gateway.peer.abort();
        })
    });
}

/// W12 (b), Section 3 Rule 1: a command whose input no longer derives its carried Q is
/// refused before any disk write or provider call.
#[test]
fn mutated_input_under_an_existing_q_is_refused_before_any_effect() {
    witness(|| {
        Box::pin(async {
            let root = WitnessRoot::new("mutated");
            let receipts = receipt_root(&root.0);
            let run = root.run(1);
            let (client, gateway) = create_gateway_fixture("foreign-delete-completed").await;
            let mut coordinator = witness_coordinator(&receipts, &run);
            coordinator.fixture_gateway(client);
            let epoch = coordinator.physical_epoch().to_string();
            let input = create_input(1, fixture_storage(&coordinator, 1));
            let (q, mut body) = command(&input);
            // A mutation that the pre-S3 Create path accepts, so only Q admission can refuse it.
            body["environment"] = json!({"OPENKIT_S3_MUTATED": "1"});
            assert_ne!(
                create_q(&{
                    let mut mutated = body.clone();
                    mutated.as_object_mut().unwrap().remove("requestId");
                    mutated
                }),
                q
            );
            let delivered = shared(false);
            let mut peer = CorePeer::start({
                let delivered = delivered.clone();
                move |seen, _| {
                    let mut delivered = delivered.lock().unwrap();
                    if seen.path == CREATE_POLL && !*delivered {
                        *delivered = true;
                        return Reply::Command {
                            body: body.clone(),
                            origin_epoch: Some(epoch.clone()),
                        };
                    }
                    Reply::Status(204)
                }
            })
            .await;
            let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
            let waited = host
                .wait(&mut peer, Duration::from_secs(20), |seen| {
                    seen.iter()
                        .position(|entry| entry.path == CREATE_POLL)
                        .is_some_and(|first| idle_cycles_after(seen, first, 1))
                })
                .await;
            assert_eq!(
                provider_creates(&gateway),
                0,
                "a mismatched Q reached the provider ({})",
                describe(&waited)
            );
            assert!(
                !receipts.join(format!("{q}.json")).exists(),
                "a mismatched Q was admitted to the store"
            );
            assert!(
                !receipts.join(format!(".{q}.tmp")).exists(),
                "a mismatched Q staged a receipt"
            );
            host.kill();
            gateway.peer.abort();
        })
    });
}

/// W12 (c), Section 3 Rule 1: the Create poll must carry `x-openkit-origin-physical-epoch`
/// equal to the current Epoch; a missing or different header is refused before admission.
#[test]
fn origin_epoch_header_must_match_before_admission() {
    for_each_case(&["missing", "mismatched"], |label| {
        let header = (label == "mismatched").then(|| "b".repeat(64));
        witness(move || {
            Box::pin(async move {
                let root = WitnessRoot::new(&format!("origin-{label}"));
                let receipts = receipt_root(&root.0);
                let run = root.run(1);
                let (client, gateway) = create_gateway_fixture("foreign-delete-completed").await;
                let mut coordinator = witness_coordinator(&receipts, &run);
                coordinator.fixture_gateway(client);
                let (q, body) = command(&create_input(1, fixture_storage(&coordinator, 1)));
                let delivered = shared(false);
                let mut peer = CorePeer::start({
                    let delivered = delivered.clone();
                    move |seen, _| {
                        let mut delivered = delivered.lock().unwrap();
                        if seen.path == CREATE_POLL && !*delivered {
                            *delivered = true;
                            return Reply::Command {
                                body: body.clone(),
                                origin_epoch: header.clone(),
                            };
                        }
                        Reply::Status(204)
                    }
                })
                .await;
                let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
                let waited = host
                    .wait(&mut peer, Duration::from_secs(20), |seen| {
                        seen.iter()
                            .position(|entry| entry.path == CREATE_POLL)
                            .is_some_and(|first| idle_cycles_after(seen, first, 1))
                    })
                    .await;
                assert_eq!(
                    provider_creates(&gateway),
                    0,
                    "{label} origin Epoch header reached the provider ({})",
                    describe(&waited)
                );
                assert!(
                    !receipts.join(format!("{q}.json")).exists(),
                    "{label} origin Epoch header was admitted"
                );
                host.kill();
                gateway.peer.abort();
            })
        })
    });
}

/// W3 (Host side), Section 4 and closure item 1: a lost `effects/sandbox.create` poll
/// response reconnects instead of ending the Epoch, at the first poll, at a wrapped cursor,
/// and at the first poll of a successor connection. The successor sends `receiptStoreId`
/// on readiness and drains `receipts/poll` before any effect poll; Core's query for the
/// lost Q gets intact same-Epoch `absent`, after which one redelivery runs the provider
/// exactly once.
#[test]
fn lost_create_poll_response_reconnects_and_looks_up_q_before_effects() {
    for_each_case(
        &["first-poll", "wrapped-cursor", "successor-first-poll"],
        |case| {
            witness(move || {
                Box::pin(async move {
                    let root = WitnessRoot::new(&format!("lost-poll-{case}"));
                    let receipts = receipt_root(&root.0);
                    let run = root.run(1);
                    let (client, gateway) =
                        create_gateway_fixture("foreign-delete-completed").await;
                    let mut coordinator = witness_coordinator(&receipts, &run);
                    coordinator.fixture_gateway(client);
                    let epoch = coordinator.physical_epoch().to_string();
                    let (q, body) = command(&create_input(1, fixture_storage(&coordinator, 1)));
                    // Connection on which Core commits the delivery whose response is lost.
                    let lost_on = if case == "successor-first-poll" { 1 } else { 0 };
                    let state = shared((false, false, false)); // (lost, queried, redelivered)
                    let mut peer = CorePeer::start({
                    let (state, q) = (state.clone(), q.clone());
                    move |seen, previous| {
                        let mut state = state.lock().unwrap();
                        let create_polls = previous
                            .iter()
                            .filter(|entry| entry.connection == seen.connection && entry.path == CREATE_POLL)
                            .count();
                        if case == "successor-first-poll" && seen.connection == 0 && seen.path == "/api/nanohost/transport/effects/sandbox.delete" {
                            return Reply::Close;
                        }
                        if !state.0 && seen.connection == lost_on && seen.path == CREATE_POLL {
                            let lose_now = match case {
                                "wrapped-cursor" => create_polls == 1,
                                _ => create_polls == 0,
                            };
                            if lose_now {
                                state.0 = true;
                                return Reply::Close;
                            }
                        }
                        if state.0 && seen.path == RECEIPTS_POLL && !state.1 {
                            state.1 = true;
                            return Reply::Json(json!({"schemaVersion": 1, "queries": [q], "ackRequestIds": []}));
                        }
                        let reported = previous.iter().any(|entry| entry.path == RECEIPTS_REPORT);
                        if reported && seen.path == CREATE_POLL && !state.2 {
                            state.2 = true;
                            return Reply::Command { body: body.clone(), origin_epoch: Some(epoch.clone()) };
                        }
                        Reply::Status(204)
                    }
                })
                .await;
                    let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
                    let successor = lost_on + 1;
                    let waited = host
                        .wait(&mut peer, Duration::from_secs(25), |seen| {
                            !results_for(seen, &q).is_empty()
                                || seen
                                    .iter()
                                    .position(|entry| {
                                        entry.connection == successor && entry.path == READINESS
                                    })
                                    .is_some_and(|ready| idle_cycles_after(seen, ready, 2))
                        })
                        .await;
                    let seen = peer.seen();
                    assert!(
                        !matches!(waited, Waited::HostEnded(_)),
                        "{case}: a lost Create poll response must reconnect, not end the Epoch: {}",
                        describe(&waited)
                    );
                    assert!(
                        !run.join("fence-started").exists(),
                        "{case}: a lost Create poll fenced the Epoch"
                    );
                    let successor_requests = seen
                        .iter()
                        .filter(|entry| entry.connection == successor && entry.path != ADMIT)
                        .collect::<Vec<_>>();
                    assert_eq!(
                        successor_requests.first().map(|entry| entry.path.as_str()),
                        Some(READINESS),
                        "{case}: successor readiness"
                    );
                    assert_eq!(
                        successor_requests.get(1).map(|entry| entry.path.as_str()),
                        Some(RECEIPTS_POLL),
                        "{case}: the successor must drain receipts/poll before any effect poll"
                    );
                    let store_id = &successor_requests[0].body["receiptStoreId"];
                    assert!(
                        is_hex64(store_id),
                        "{case}: readiness must carry receiptStoreId, got {}",
                        successor_requests[0].body
                    );
                    let (report, entry) =
                        report_for(&seen, &q).expect("receipts/report for the lost Q");
                    assert_eq!(
                        entry["status"], "absent",
                        "{case}: an intact same-Epoch store proves non-admission"
                    );
                    assert_eq!(&report["storeInstanceId"], store_id);
                    assert_eq!(report["currentPhysicalEpoch"], json!(run_epoch()));
                    assert_eq!(
                        report["lastReadinessGeneration"],
                        json!(successor + 1),
                        "{case}: readiness of the successor connection is recorded before lookup"
                    );
                    assert_eq!(
                        results_for(&seen, &q).len(),
                        1,
                        "{case}: the proved-absent Q runs once after redelivery"
                    );
                    assert_eq!(
                        provider_creates(&gateway),
                        1,
                        "{case}: exactly one provider Create for Q"
                    );
                    host.kill();
                    gateway.peer.abort();
                })
            })
        },
    );
}

/// The fixture physical Epoch of every witness run.
fn run_epoch() -> String {
    "a".repeat(64)
}

/// W5 and closure item 4: every definite Create failure at a Rust producer site settles
/// `effect_failed` with the `storageEvidence` that physical Volume inspection supports,
/// and the Epoch stays up. Design Section 1 row 18 fixes `not_touched` for a pure
/// pre-`prepare_storage` policy refusal; row 19 rules (a) to (d) decide every
/// `prepare_storage` refusal and `CreateCleanupProved` by inspection. A lookup error other
/// than ENOENT (EACCES here, for the whole "every other error" class) never reads as
/// `missing` and keeps all bytes, while a genuinely absent G=1 association through the
/// same `prepare_storage` path still proves `not_touched`.
#[test]
fn definite_create_failures_settle_with_verified_storage_evidence() {
    for_each_case(
        &[
            "policy-refusal-fresh",
            "cleanup-proved",
            "prior-available",
            "conflicting-attachment",
            "seed-failure",
            "unreadable-metadata",
            "absent-control",
            "lookup-error",
        ],
        |case| {
            if case == "lookup-error" && unsafe { libc::geteuid() } == 0 {
                eprintln!(
                    "skip lookup-error: root bypasses directory permissions, so EACCES cannot be injected"
                );
                return;
            }
            witness(move || {
                Box::pin(async move {
                    let root = WitnessRoot::new(&format!("evidence-{case}"));
                    let receipts = receipt_root(&root.0);
                    let run = root.run(1);
                    let volumes = run.join("volumes");
                    let gateway_case = if matches!(case, "cleanup-proved" | "prior-available") {
                        "invalid-argument"
                    } else {
                        "foreign-delete-completed"
                    };
                    let (client, gateway) = create_gateway_fixture(gateway_case).await;
                    let mut coordinator = witness_coordinator(&receipts, &run);
                    coordinator.fixture_gateway(client);
                    let epoch = coordinator.physical_epoch().to_string();
                    let mut commands = VecDeque::new();
                    let (q, body) = match case {
                        "policy-refusal-fresh" => {
                            command(&create_input(1, policy_refused_storage("storage-fresh", 1)))
                        }
                        // A pre-mutation `prepare_storage` refusal (layout digest) for an absent G=1.
                        "absent-control" => command(&create_input(
                            1,
                            json!({
                                "storageRef": "storage-fresh",
                                "scopeDigest": format!("sha256:{}", "b".repeat(64)),
                                "attachmentGeneration": 1,
                                "layoutDigest": format!("sha256:{}", "d".repeat(64)),
                                "targets": [{"target": "/workspace", "volumeRef": "storage-fresh-volume"}],
                            }),
                        )),
                        // A valid first attachment whose Volume root lookups fail with EACCES.
                        "lookup-error" => command(&create_input(
                            1,
                            json!({
                                "storageRef": "storage-fresh",
                                "scopeDigest": format!("sha256:{}", "b".repeat(64)),
                                "attachmentGeneration": 1,
                                "layoutDigest": stored_layout().layout_digest(),
                                "targets": [{"target": "/workspace", "volumeRef": "storage-fresh-volume"}],
                            }),
                        )),
                        "cleanup-proved" | "unreadable-metadata" => {
                            command(&create_input(1, fixture_storage(&coordinator, 1)))
                        }
                        // G=1 ends detached and available; G=2 then fails the pre-mutation target
                        // identity check (design lines 373-436) before any write at G=2.
                        "prior-available" => {
                            commands.push_back(
                                command(&create_input(1, fixture_storage(&coordinator, 1))).1,
                            );
                            let mut storage = fixture_storage(&coordinator, 2);
                            storage["targets"][0]["volumeRef"] = json!("storage-one-moved-volume");
                            command(&create_input(2, storage))
                        }
                        "conflicting-attachment" => {
                            command(&create_input(1, fixture_storage(&coordinator, 2)))
                        }
                        "seed-failure" => command(&create_input(
                            1,
                            json!({
                                "storageRef": "storage-seed",
                                "scopeDigest": format!("sha256:{}", "b".repeat(64)),
                                "attachmentGeneration": 1,
                                "layoutDigest": stored_layout().layout_digest(),
                                "targets": [{"target": "/workspace", "volumeRef": "storage-seed-volume"}],
                            }),
                        )),
                        _ => unreachable!(),
                    };
                    commands.push_back(body);
                    let expected_creates =
                        usize::from(matches!(case, "cleanup-proved" | "prior-available"));
                    let before = snapshot(&volumes);
                    let metadata = fixture_metadata_file(&volumes);
                    // The storage fault starts when Core delivers Q, after the Host is ready.
                    let fault = match case {
                        "unreadable-metadata" => Some((metadata.clone(), 0o644)),
                        "lookup-error" => Some((volumes.clone(), 0o000)),
                        _ => None,
                    }
                    .map(|(path, mode)| {
                        let original = std::fs::metadata(&path).unwrap().permissions().mode();
                        (path, mode, original)
                    });
                    let restore = fault.clone();
                    let mut peer = CorePeer::start({
                        let mut delivered = 0;
                        move |seen, previous| {
                            let answered = previous
                                .iter()
                                .filter(|entry| entry.path == CREATE_RESULT)
                                .count();
                            if seen.path == CREATE_POLL
                                && answered == delivered
                                && let Some(body) = commands.pop_front()
                            {
                                delivered += 1;
                                if commands.is_empty()
                                    && let Some((path, mode, _)) = &fault
                                {
                                    std::fs::set_permissions(
                                        path,
                                        std::fs::Permissions::from_mode(*mode),
                                    )
                                    .unwrap();
                                }
                                return Reply::Command {
                                    body,
                                    origin_epoch: Some(epoch.clone()),
                                };
                            }
                            Reply::Status(204)
                        }
                    })
                    .await;
                    let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
                    let waited = host
                        .wait(&mut peer, Duration::from_secs(20), |seen| {
                            results_for(seen, &q).first().is_some_and(|_| {
                                let last = seen
                                    .iter()
                                    .rposition(|entry| entry.path == CREATE_RESULT)
                                    .unwrap();
                                position_after(seen, last, is_effect_poll).is_some()
                            })
                        })
                        .await;
                    if let Some((path, _, mode)) = &restore {
                        std::fs::set_permissions(path, std::fs::Permissions::from_mode(*mode))
                            .unwrap();
                    }
                    let seen = peer.seen();
                    let result = results_for(&seen, &q)
                        .first()
                        .map(|entry| entry.body.clone());
                    let expected_kind = match case {
                        "policy-refusal-fresh" | "absent-control" => "not_touched",
                        "cleanup-proved" => "detached_available",
                        "prior-available" => "prior_available",
                        _ => "unusable",
                    };
                    assert!(
                        matches!(waited, Waited::Met),
                        "{case}: a definite failure must settle and keep the Epoch: {}",
                        describe(&waited)
                    );
                    let result = result.unwrap();
                    assert_eq!(result["failureCode"], "effect_failed", "{case}");
                    assert_eq!(
                        result["storageEvidence"]["kind"], expected_kind,
                        "{case}: {result}"
                    );
                    assert_eq!(
                        provider_creates(&gateway),
                        expected_creates,
                        "{case}: provider Create count"
                    );
                    assert!(
                        receipts.join(format!("{q}.json")).is_file(),
                        "{case}: settled receipt retained until ACK"
                    );
                    let store = test_store(&volumes);
                    match case {
                        "policy-refusal-fresh" | "absent-control" => {
                            assert_eq!(store.inspect("storage-fresh", 1)["state"], "missing");
                            assert_eq!(
                                snapshot(&volumes),
                                before,
                                "{case}: the store was never entered"
                            );
                        }
                        "cleanup-proved" => {
                            // Closure item 7 carries the verified storage as a digest, so the
                            // witness checks the physical facts that the digest commits to.
                            let inspection = store.inspect("storage-one", 1);
                            assert_eq!(inspection["state"], "available");
                            assert_eq!(inspection["attachment"], Value::Null);
                        }
                        "prior-available" => {
                            assert_eq!(store.inspect("storage-one", 1)["state"], "available");
                        }
                        "seed-failure" => {
                            let state = store.inspect("storage-seed", 1)["state"].clone();
                            assert!(
                                state != "missing" && state != "available",
                                "{case}: seeded state {state}"
                            );
                        }
                        "unreadable-metadata" | "lookup-error" => {
                            assert_eq!(
                                snapshot(&volumes),
                                before,
                                "{case}: closure item 4 preserves all Volume bytes"
                            );
                        }
                        _ => {}
                    }
                    host.kill();
                    gateway.peer.abort();
                })
            })
        },
    );
}

/// W8: an admitted Create whose provider outcome stays unproved leaves `outcome: null` on
/// disk and exits the Epoch; after restart that Q reports `admitted` and never runs again.
/// A staged `.<Q>.tmp` without `<Q>.json` and a corrupt `<Q>.json` report `unknown` and
/// never authorize replay. A missing `.store-identity.json` on an existing Host fails
/// closed before readiness.
#[test]
fn crash_cuts_reopen_as_admitted_or_unknown_and_never_replay() {
    for_each_case(
        &[
            "unproved-provider-fault",
            "staged-tmp",
            "corrupt-receipt",
            "missing-identity",
        ],
        |case| {
            witness(move || {
                Box::pin(async move {
                    let root = WitnessRoot::new(&format!("cut-{case}"));
                    let receipts = receipt_root(&root.0);
                    let first = root.run(1);
                    let (client, gateway) =
                        create_gateway_fixture(if case == "unproved-provider-fault" {
                            "unavailable"
                        } else {
                            "invalid-argument"
                        })
                        .await;
                    let mut coordinator = witness_coordinator(&receipts, &first);
                    coordinator.fixture_gateway(client);
                    let epoch = coordinator.physical_epoch().to_string();
                    let (q, body) = command(&create_input(1, fixture_storage(&coordinator, 1)));
                    let delivered = shared(false);
                    let mut peer = CorePeer::start({
                        let (delivered, body, epoch) =
                            (delivered.clone(), body.clone(), epoch.clone());
                        move |seen, _| {
                            let mut delivered = delivered.lock().unwrap();
                            if seen.path == CREATE_POLL && !*delivered {
                                *delivered = true;
                                return Reply::Command {
                                    body: body.clone(),
                                    origin_epoch: Some(epoch.clone()),
                                };
                            }
                            Reply::Status(204)
                        }
                    })
                    .await;
                    let mut host = witness_host(&receipts, &first, &peer.url, coordinator);
                    let waited = host
                        .wait(&mut peer, Duration::from_secs(20), |seen| {
                            seen.iter()
                                .rposition(|entry| entry.path == CREATE_RESULT)
                                .is_some_and(|last| {
                                    position_after(seen, last, is_effect_poll).is_some()
                                })
                        })
                        .await;
                    host.kill();
                    gateway.peer.abort();
                    drop(peer);
                    assert_eq!(
                        provider_creates(&gateway),
                        1,
                        "{case}: the original delivery entered the provider"
                    );
                    let receipt = receipts.join(format!("{q}.json"));
                    if case == "unproved-provider-fault" {
                        assert!(
                            matches!(waited, Waited::HostEnded(_)),
                            "unproved outcome must end the Epoch: {}",
                            describe(&waited)
                        );
                    }
                    assert!(
                        receipt.is_file(),
                        "{case}: Rule 1 admits Q durably before provider entry ({})",
                        describe(&waited)
                    );
                    match case {
                        "staged-tmp" => {
                            std::fs::rename(&receipt, receipts.join(format!(".{q}.tmp"))).unwrap()
                        }
                        "corrupt-receipt" => {
                            std::fs::write(&receipt, b"{\"schemaVersion\":1,\"requestId\":")
                                .unwrap()
                        }
                        "missing-identity" => {
                            std::fs::remove_file(receipts.join(".store-identity.json")).unwrap()
                        }
                        _ => {}
                    }

                    // Restart: a fresh coordinator over the same retained receipts.
                    let second = root.run(2);
                    let (client, gateway) =
                        create_gateway_fixture("foreign-delete-completed").await;
                    let mut coordinator = witness_coordinator(&receipts, &second);
                    coordinator.fixture_gateway(client);
                    let state = shared((false, false)); // (queried, redelivered)
                    let mut peer = CorePeer::start({
                    let (state, q) = (state.clone(), q.clone());
                    move |seen, previous| {
                        let mut state = state.lock().unwrap();
                        if seen.path == RECEIPTS_POLL && !state.0 {
                            state.0 = true;
                            return Reply::Json(json!({"schemaVersion": 1, "queries": [q], "ackRequestIds": []}));
                        }
                        let reported = previous.iter().any(|entry| entry.path == RECEIPTS_REPORT);
                        if reported && seen.path == CREATE_POLL && !state.1 {
                            state.1 = true;
                            return Reply::Command { body: body.clone(), origin_epoch: Some(epoch.clone()) };
                        }
                        Reply::Status(204)
                    }
                })
                .await;
                    let mut host = witness_host(&receipts, &second, &peer.url, coordinator);
                    let waited = host
                        .wait(&mut peer, Duration::from_secs(20), |seen| {
                            seen.iter()
                                .position(|entry| entry.path == READINESS)
                                .is_some_and(|ready| idle_cycles_after(seen, ready, 2))
                        })
                        .await;
                    let seen = peer.seen();
                    assert_eq!(
                        provider_creates(&gateway),
                        0,
                        "{case}: a restart must never replay Q ({})",
                        describe(&waited)
                    );
                    if case == "missing-identity" {
                        assert!(
                            matches!(waited, Waited::HostEnded(_))
                                && seen.iter().all(|entry| entry.path != READINESS),
                            "a missing store identity on an existing Host must fail closed before readiness: {}",
                            describe(&waited)
                        );
                    } else {
                        let (_, entry) = report_for(&seen, &q).unwrap_or_else(|| {
                            panic!("{case}: no receipts/report for Q ({})", describe(&waited))
                        });
                        let expected = if case == "unproved-provider-fault" {
                            "admitted"
                        } else {
                            "unknown"
                        };
                        assert_eq!(entry["status"], expected, "{case}: {entry}");
                        if case != "unproved-provider-fault" {
                            assert!(
                                !receipt.exists() || case == "corrupt-receipt",
                                "{case}: a replay recreated `<Q>.json`"
                            );
                        }
                    }
                    host.kill();
                    gateway.peer.abort();
                })
            })
        },
    );
}

/// W11 (e) and closure item 6, Section 3 Rules 1, 3 and 5: Core's ACK unlinks `<Q>.json`
/// and retires Q in the current Epoch; a late lookup of Q reports `retired` (never a
/// created or replayable outcome), and a late copy of Q on that Epoch is refused with
/// provider calls unchanged.
#[test]
fn acked_q_is_retired_and_a_late_copy_never_reaches_the_provider() {
    witness(|| {
        Box::pin(async {
            let root = WitnessRoot::new("retired");
            let receipts = receipt_root(&root.0);
            let run = root.run(1);
            let (client, gateway) = create_gateway_fixture("invalid-argument").await;
            let mut coordinator = witness_coordinator(&receipts, &run);
            coordinator.fixture_gateway(client);
            let epoch = coordinator.physical_epoch().to_string();
            let input = create_input(1, fixture_storage(&coordinator, 1));
            let attempt = input["leaseId"].clone();
            let (q, body) = command(&input);
            let receipt = receipts.join(format!("{q}.json"));
            let state = shared((0_usize, false, false)); // (deliveries, acked, queried)
            let mut peer = CorePeer::start({
                let (state, q, receipt) = (state.clone(), q.clone(), receipt.clone());
                move |seen, previous| {
                    let mut state = state.lock().unwrap();
                    if seen.path == RECEIPTS_POLL
                        && !state.1
                        && seen.body["retained"].as_array().is_some_and(|retained| {
                            retained.iter().any(|pair| pair["requestId"] == q)
                        })
                    {
                        state.1 = true;
                        return Reply::Json(
                            json!({"schemaVersion": 1, "queries": [], "ackRequestIds": [q]}),
                        );
                    }
                    if seen.path == RECEIPTS_POLL && state.1 && !state.2 && !receipt.exists() {
                        state.2 = true;
                        return Reply::Json(
                            json!({"schemaVersion": 1, "queries": [q], "ackRequestIds": []}),
                        );
                    }
                    let late_copy_due =
                        state.2 && previous.iter().any(|entry| entry.path == RECEIPTS_REPORT);
                    if seen.path == CREATE_POLL && (state.0 == 0 || (state.0 == 1 && late_copy_due))
                    {
                        state.0 += 1;
                        return Reply::Command {
                            body: body.clone(),
                            origin_epoch: Some(epoch.clone()),
                        };
                    }
                    Reply::Status(204)
                }
            })
            .await;
            let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
            let waited = host
                .wait(&mut peer, Duration::from_secs(20), |seen| {
                    let deliveries = state.lock().unwrap().0;
                    let first_result = seen.iter().position(|entry| entry.path == CREATE_RESULT);
                    (deliveries == 2
                        && seen
                            .iter()
                            .rposition(|entry| entry.path == CREATE_POLL)
                            .is_some_and(|last| idle_cycles_after(seen, last, 1)))
                        || first_result.is_some_and(|first| idle_cycles_after(seen, first, 3))
                })
                .await;
            let seen = peer.seen();
            let advertised = seen
                .iter()
                .filter(|entry| entry.path == RECEIPTS_POLL)
                .flat_map(|entry| {
                    entry.body["retained"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default()
                })
                .find(|pair| pair["requestId"] == q);
            assert_eq!(
                advertised.map(|pair| pair["attemptId"].clone()),
                Some(attempt),
                "receipts/poll must advertise the retained (Q, attemptId) pair ({})",
                describe(&waited)
            );
            assert!(!receipt.exists(), "Core's ACK must unlink `<Q>.json`");
            let (_, lookup) =
                report_for(&seen, &q).expect("receipts/report for the late lookup of a retired Q");
            assert_eq!(
                lookup["status"], "retired",
                "a retirement marker is the only Host fact: {lookup}"
            );
            assert_eq!(
                state.lock().unwrap().0,
                2,
                "the late copy of Q was delivered"
            );
            assert_eq!(
                provider_creates(&gateway),
                1,
                "a retired Q reached the provider again"
            );
            assert!(!receipt.exists(), "a retired Q was admitted again");
            host.kill();
            gateway.peer.abort();
        })
    });
}

/// W11 (f), Section 3 Rule 4: `receipts/poll` advertises at most 64 retained pairs and a
/// wrapping cursor visits receipt 129 within ceil(129 / 64) = 3 polls although 128 older
/// receipts are never ACKed; ACKing it unlinks only that receipt.
#[test]
fn retained_cursor_reaches_the_129th_receipt_within_three_polls() {
    witness(|| {
        Box::pin(async {
            const COUNT: u64 = 129;
            let root = WitnessRoot::new("cursor");
            let receipts = receipt_root(&root.0);
            let run = root.run(1);
            let coordinator = witness_coordinator(&receipts, &run);
            let epoch = coordinator.physical_epoch().to_string();
            let commands = (1..=COUNT)
                .map(|attempt| {
                    command(&create_input(
                        attempt,
                        policy_refused_storage(&format!("storage-bulk-{attempt}"), 1),
                    ))
                })
                .collect::<Vec<_>>();
            let qs = commands.iter().map(|(q, _)| q.clone()).collect::<Vec<_>>();
            let last = qs.last().unwrap().clone();
            let acked = shared(false);
            let mut peer = CorePeer::start({
                let mut pending = commands
                    .into_iter()
                    .map(|(_, body)| body)
                    .collect::<VecDeque<_>>();
                let (acked, last) = (acked.clone(), last.clone());
                move |seen, previous| {
                    let answered = previous
                        .iter()
                        .filter(|entry| entry.path == CREATE_RESULT)
                        .count();
                    if seen.path == RECEIPTS_POLL
                        && answered == COUNT as usize
                        && !*acked.lock().unwrap()
                    {
                        let listed = seen.body["retained"].as_array().is_some_and(|retained| {
                            retained.iter().any(|pair| pair["requestId"] == last)
                        });
                        if listed {
                            *acked.lock().unwrap() = true;
                            return Reply::Json(
                                json!({"schemaVersion": 1, "queries": [], "ackRequestIds": [last]}),
                            );
                        }
                    }
                    if seen.path == CREATE_POLL
                        && answered == COUNT as usize - pending.len()
                        && let Some(body) = pending.pop_front()
                    {
                        return Reply::Command {
                            body,
                            origin_epoch: Some(epoch.clone()),
                        };
                    }
                    Reply::Status(204)
                }
            })
            .await;
            let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
            let waited = host
                .wait(&mut peer, Duration::from_secs(120), |seen| {
                    *acked.lock().unwrap() && !receipts.join(format!("{last}.json")).exists()
                        || seen
                            .iter()
                            .filter(|entry| entry.path == CREATE_RESULT)
                            .count()
                            == COUNT as usize
                            && seen
                                .iter()
                                .filter(|entry| entry.path == RECEIPTS_POLL)
                                .count()
                                > COUNT as usize + 8
                })
                .await;
            let seen = peer.seen();
            let settled_at = seen
                .iter()
                .enumerate()
                .filter(|(_, entry)| entry.path == CREATE_RESULT)
                .nth(COUNT as usize - 1)
                .map(|(index, _)| index)
                .unwrap_or_else(|| {
                    panic!(
                        "all {COUNT} definite refusals must settle ({})",
                        describe(&waited)
                    )
                });
            let polls = seen
                .iter()
                .filter(|entry| entry.path == RECEIPTS_POLL)
                .collect::<Vec<_>>();
            assert!(
                polls.iter().all(|poll| poll.body["retained"]
                    .as_array()
                    .is_some_and(|retained| retained.len() <= RETAINED_PAGE)),
                "a receipts/poll exceeded {RETAINED_PAGE} retained pairs"
            );
            let after = seen
                .iter()
                .skip(settled_at + 1)
                .filter(|entry| entry.path == RECEIPTS_POLL)
                .take(3)
                .any(|poll| {
                    poll.body["retained"].as_array().is_some_and(|retained| {
                        retained.iter().any(|pair| pair["requestId"] == last)
                    })
                });
            assert!(
                after,
                "receipt 129 must be advertised within 3 polls after it settled"
            );
            assert!(
                !receipts.join(format!("{last}.json")).exists(),
                "the ACK must unlink receipt 129"
            );
            for q in &qs[..qs.len() - 1] {
                assert!(
                    receipts.join(format!("{q}.json")).is_file(),
                    "an un-ACKed receipt was deleted"
                );
            }
            host.kill();
        })
    });
}

/// W6 (Host side), Section 4: when the live `/effects/sandbox.create/result` reply is lost,
/// the Host does not retain or resend that result on the successor; Core recovers it by
/// lookup as a settled receipt, with exactly one provider Create.
#[test]
fn lost_create_result_reply_is_recovered_by_lookup_not_resent() {
    witness(|| {
        Box::pin(async {
            let root = WitnessRoot::new("lost-result");
            let receipts = receipt_root(&root.0);
            let run = root.run(1);
            let (client, gateway) = create_gateway_fixture("foreign-delete-completed").await;
            let mut coordinator = witness_coordinator(&receipts, &run);
            coordinator.fixture_gateway(client);
            let epoch = coordinator.physical_epoch().to_string();
            let (q, body) = command(&create_input(1, fixture_storage(&coordinator, 1)));
            let state = shared((false, false)); // (delivered, queried)
            let mut peer = CorePeer::start({
                let (state, q) = (state.clone(), q.clone());
                move |seen, _| {
                    let mut state = state.lock().unwrap();
                    if seen.connection == 0 && seen.path == CREATE_RESULT {
                        return Reply::Close;
                    }
                    if seen.connection > 0 && seen.path == RECEIPTS_POLL && !state.1 {
                        state.1 = true;
                        return Reply::Json(
                            json!({"schemaVersion": 1, "queries": [q], "ackRequestIds": []}),
                        );
                    }
                    if seen.path == CREATE_POLL && !state.0 {
                        state.0 = true;
                        return Reply::Command {
                            body: body.clone(),
                            origin_epoch: Some(epoch.clone()),
                        };
                    }
                    Reply::Status(204)
                }
            })
            .await;
            let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
            let waited = host
                .wait(&mut peer, Duration::from_secs(20), |seen| {
                    seen.iter()
                        .position(|entry| entry.connection == 1 && entry.path == READINESS)
                        .is_some_and(|ready| idle_cycles_after(seen, ready, 2))
                })
                .await;
            let seen = peer.seen();
            assert!(
                !matches!(waited, Waited::HostEnded(_)),
                "a lost result reply must reconnect: {}",
                describe(&waited)
            );
            assert_eq!(
                seen.iter()
                    .filter(|entry| entry.connection == 1 && entry.path == CREATE_RESULT)
                    .count(),
                0,
                "the Host must not retain or resend a Create result on the successor"
            );
            let (_, entry) =
                report_for(&seen, &q).expect("receipts/report for the Q whose reply was lost");
            assert_eq!(entry["status"], "settled", "{entry}");
            assert_eq!(entry["record"]["requestId"], json!(q));
            assert!(!entry["record"]["outcome"].is_null(), "{entry}");
            assert_eq!(provider_creates(&gateway), 1);
            host.kill();
            gateway.peer.abort();
        })
    });
}
