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
    CreateGatewayFixture, create_gateway_fixture_for, on_create_fixture_stack,
};
use crate::persistent_volume::tests::{stored_layout, test_store};

const ADMIT: &str = "/api/nanohost/transport/session/admit";
const READINESS: &str = "/api/nanohost/transport/session/readiness";
const RECEIPTS_POLL: &str = "/api/nanohost/transport/receipts/poll";
const RECEIPTS_REPORT: &str = "/api/nanohost/transport/receipts/report";
const CREATE_POLL: &str = "/api/nanohost/transport/effects/sandbox.create";
const CREATE_RESULT: &str = "/api/nanohost/transport/effects/sandbox.create/result";
const STOP_POLL: &str = "/api/nanohost/transport/effects/sandbox.delete";
const STOP_RESULT: &str = "/api/nanohost/transport/effects/sandbox.delete/result";
// The stock Core command fixture maps this original incarnation to this provider name.
const INCARNATION: &str = "sbxi_00000000-0000-7000-8000-000000000001";
const SANDBOX: &str = "nh-asjzlhxwhcrey2dr";
const EPOCH: &str = "hepoch_019af584-0000-7abc-8123-456789abcdef";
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
    let (mut coordinator, _) = EpochCoordinator::collection_fixture_for(root, SANDBOX);
    coordinator.fixture_invalidation_reports(root);
    coordinator.fixture_image_probe("/usr/bin/true".into());
    coordinator.fixture_storage_layout = Some(stored_layout());
    coordinator
}

/// Binds the stock Gateway peer to the same original name and labels as the Core fixture.
async fn create_gateway_fixture(
    case: &'static str,
) -> (openshell_sdk::OpenShellClient, CreateGatewayFixture) {
    create_gateway_fixture_for(case, SANDBOX, Some((INCARNATION, EPOCH))).await
}

/// Starts the production outer-session loop for one witness Host run.
///
/// Fixture contract for the builder: the Host of this run uses the receipt store at
/// `receipts`. A store-open refusal (for example a missing `.store-identity.json` on an
/// existing Host) surfaces as the returned future resolving to `Err` before any request
/// reaches Core.
fn witness_host(receipts: &Path, root: &Path, url: &str, coordinator: EpochCoordinator) -> Host {
    let inputs = crate::tests::loopback_session_inputs(root, url);
    let store = crate::receipt_store::ReceiptStore::open(
        receipts,
        &root.join("unused-receipt-volume-root"),
        &inputs.rebuild_marker,
        &inputs.selection_context,
        coordinator.physical_epoch(),
    );
    Host {
        future: Some(Box::pin(async move {
            let store = store.map_err(|_| "nanohost receipt store unavailable")?;
            super::run_sessions(
                inputs,
                coordinator,
                store,
                None,
                tokio::time::Instant::now() + super::STARTUP_READINESS_HARD_LIMIT,
            )
            .await
        })),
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
    assert_eq!(object["incarnationId"], INCARNATION);
    assert_eq!(object["sandboxId"], SANDBOX);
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

/// Builds the exact Stop for the original Create identity.
fn stop_command(input: &Value) -> Value {
    let mut stop = json!({
        "backendSessionId": input["backendSessionId"],
        "incarnationId": input["incarnationId"],
        "leaseId": input["leaseId"],
        "packageSnapshotId": input["packageSnapshotId"],
        "sandboxId": input["sandboxId"],
    });
    let hash = Sha256::digest(
        canonical_json(&json!({
            "backendSessionId": stop["backendSessionId"],
            "input": stop,
            "leaseId": stop["leaseId"],
            "operation": "sandbox.delete",
            "packageSnapshotId": stop["packageSnapshotId"],
        }))
        .as_bytes(),
    );
    stop["requestId"] = json!(format!("{hash:x}"));
    stop
}

/// Storage of the fixture association (`storage-one`, attached to the original Sandbox at G=1).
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

/// Valid secret-free `credentialBindings` intent that passes `parse_bindings` before
/// `prepare_storage` and then fails `prepare_credentials` in the unprivileged fixture.
fn valid_credential_bindings() -> Value {
    json!([{
        "declarationId": "decl_s3_witness",
        "planId": "plan_s3_witness",
        "receiptId": "rcpt_s3_witness",
        "material": {
            "referenceId": "00000000-0000-7000-8000-000000000001",
            "version": 1,
            "format": "utf8",
        },
        "target": {
            "kind": "file",
            "path": "/sandbox/s3-credential.txt",
        },
        "access": "read-only",
        "requiredProtection": {
            "ephemeral": true,
            "outsideRetainedStorage": true,
            "excludedFromCapture": true,
            "excludedFromExport": true,
        },
    }])
}

fn volume_component_key(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

fn assert_filesystem_capacity_positive(path: &Path) {
    use std::os::unix::ffi::OsStrExt;
    let c_path = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
    let mut info = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    assert_eq!(
        unsafe { libc::statvfs(c_path.as_ptr(), info.as_mut_ptr()) },
        0,
        "statvfs must succeed on {}",
        path.display()
    );
    let info = unsafe { info.assume_init() };
    assert!(info.f_bavail > 0, "filesystem capacity must stay positive");
}

/// Pre-seeds a 32-target Volume association whose target array exceeds 19,817 bytes and
/// exercises the maximum 4,096-byte target path and 512-byte volumeRef with JSON-escaped characters.
fn preseed_32_escaped_max_targets(
    volumes: &Path,
    storage_ref: &str,
) -> (crate::persistent_volume::ImageStorageLayout, Value) {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};

    let mut pairs = Vec::with_capacity(32);
    // Target 0: exact 4,096-byte admitted path + exact 512-byte volumeRef with `"` and `\`.
    let mut max_target = String::from("/workspace/t00");
    while max_target.len() + 181 <= 4096 {
        max_target.push('/');
        max_target.push_str("seg\"quote\\slash_é_");
        max_target.push_str(&"a".repeat(160));
    }
    let remaining = 4096 - max_target.len();
    assert!(remaining >= 2, "remaining target budget {remaining}");
    max_target.push('/');
    max_target.push_str(&"z".repeat(remaining - 1));
    assert_eq!(max_target.len(), 4096);

    let mut max_volume_ref = String::from("wsv_00_\"escaped\\ref_");
    max_volume_ref.push_str(&"v".repeat(512 - max_volume_ref.len()));
    assert_eq!(max_volume_ref.len(), 512);
    pairs.push((max_target, max_volume_ref));

    for index in 1..32 {
        let target = format!(
            "/workspace/t{index:02}/dir\"q\\s_{}/leaf\"q\\s_{}",
            "p".repeat(180),
            "q".repeat(180),
        );
        let volume_ref = format!("wsv_{index:02}_\"escaped\\_{}", "r".repeat(48));
        pairs.push((target, volume_ref));
    }
    pairs.sort_by(|left, right| left.0.cmp(&right.0));

    let mut layout = stored_layout();
    layout.targets = pairs.iter().map(|(target, _)| target.clone()).collect();
    let layout_digest = layout.layout_digest();
    let scope_digest = format!("sha256:{}", "b".repeat(64));

    let association = volumes.join(volume_component_key(storage_ref));
    let volumes_dir = association.join("volumes");
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&association)
        .unwrap();
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&volumes_dir)
        .unwrap();
    for (_, volume_ref) in &pairs {
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(volumes_dir.join(volume_component_key(volume_ref)))
            .unwrap();
    }
    let mut metadata: Value =
        serde_json::from_slice(&std::fs::read(fixture_metadata_file(volumes)).unwrap()).unwrap();
    let target_template = metadata["targets"][0].clone();
    metadata["storageRef"] = json!(storage_ref);
    metadata["scopeDigest"] = json!(scope_digest);
    metadata["layoutDigest"] = json!(layout_digest);
    metadata["targets"] = Value::Array(
        pairs
            .iter()
            .map(|(target, volume_ref)| {
                let mut entry = target_template.clone();
                entry["target"] = json!(target);
                entry["volumeRef"] = json!(volume_ref);
                entry["initialized"] = json!(true);
                entry
            })
            .collect(),
    );
    let mut metadata_file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(association.join("identity.json"))
        .unwrap();
    std::io::Write::write_all(&mut metadata_file, &serde_json::to_vec(&metadata).unwrap()).unwrap();

    let wire_targets = pairs
        .iter()
        .map(|(target, volume_ref)| json!({"target": target, "volumeRef": volume_ref}))
        .collect::<Vec<_>>();
    let encoded_targets_len = serde_json::to_vec(&wire_targets).unwrap().len();
    assert!(
        encoded_targets_len >= 19_817,
        "expected >= 19,817-byte target array, got {encoded_targets_len}"
    );
    let storage = json!({
        "storageRef": storage_ref,
        "scopeDigest": scope_digest,
        "attachmentGeneration": 1,
        "layoutDigest": layout_digest,
        "targets": wire_targets,
    });
    (layout, storage)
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
        Self::start_after(0, script).await
    }

    /// Reopens the peer without lowering the durable connection generation.
    async fn start_after(
        previous_generation: usize,
        script: impl FnMut(&Seen, &[Seen]) -> Reply + Send + 'static,
    ) -> Self {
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
                    previous_generation + index + 1,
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
    generation: usize,
    log: Arc<Mutex<Vec<Seen>>>,
    changed: Arc<tokio::sync::watch::Sender<usize>>,
    script: Arc<Mutex<Script>>,
) {
    let mut builder = h2::server::Builder::new();
    builder
        .initial_connection_window_size(
            crate::sandbox_bridge::CONNECTION_RECEIVE_WINDOW_BYTES as u32,
        )
        .initial_window_size(crate::sandbox_bridge::PER_STREAM_RECEIVE_WINDOW_BYTES as u32)
        .max_send_buffer_size(crate::sandbox_bridge::PER_STREAM_RECEIVE_WINDOW_BYTES);
    let Ok(mut connection) = builder.handshake(socket).await else {
        return;
    };
    let mut streams = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            done = streams.join_next(), if !streams.is_empty() => {
                if matches!(done, Some(Ok(true))) {
                    return;
                }
            }
            accepted = connection.accept() => {
                let Some(Ok((request, mut respond))) = accepted else {
                    break;
                };
                let (log, changed, script) = (log.clone(), changed.clone(), script.clone());
                streams.spawn(async move {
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
                            "connectionGeneration": generation,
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
                        Reply::Close => return true,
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
                    let Ok(mut stream) =
                        respond.send_response(response.body(()).unwrap(), payload.is_none())
                    else {
                        return true;
                    };
                    if let Some(payload) = payload {
                        let _ = stream.send_data(
                            bytes::Bytes::from(serde_json::to_vec(&payload).unwrap()),
                            true,
                        );
                    }
                    false
                });
            }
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
                    assert_eq!(report["currentPhysicalEpoch"], json!(EPOCH));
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
            "post-attach-credential-failure",
            "prior-available",
            "conflicting-attachment",
            "purging-marker",
            "seed-failure",
            "unreadable-metadata",
            "missing-metadata-in-association",
            "absent-control",
            "lookup-error",
            "association-lookup-error",
        ],
        |case| {
            if matches!(case, "lookup-error" | "association-lookup-error")
                && unsafe { libc::geteuid() } == 0
            {
                eprintln!(
                    "skip {case}: root bypasses directory permissions, so EACCES cannot be injected"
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
                    if gateway_case == "invalid-argument" {
                        coordinator.fixture_empty_stop_daemon(&run);
                        coordinator.fixture_image_probe("/usr/bin/true".into());
                    }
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
                        // Valid first attachments whose purge-marker or association lookups fail or find an incomplete association.
                        "lookup-error" | "missing-metadata-in-association" => {
                            command(&create_input(
                                1,
                                json!({
                                    "storageRef": "storage-fresh",
                                    "scopeDigest": format!("sha256:{}", "b".repeat(64)),
                                    "attachmentGeneration": 1,
                                    "layoutDigest": stored_layout().layout_digest(),
                                    "targets": [{"target": "/workspace", "volumeRef": "storage-fresh-volume"}],
                                }),
                            ))
                        }
                        "post-attach-credential-failure" => {
                            let mut input = create_input(1, fixture_storage(&coordinator, 1));
                            input["credentialBindings"] = valid_credential_bindings();
                            command(&input)
                        }
                        "cleanup-proved"
                        | "unreadable-metadata"
                        | "purging-marker"
                        | "association-lookup-error" => {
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
                            let mut input = create_input(2, storage);
                            let replacement = "sbxi_00000000-0000-7000-8000-000000000002";
                            let (_, suffix) = input["backendSessionId"]
                                .as_str()
                                .unwrap()
                                .rsplit_once('-')
                                .unwrap();
                            input["backendSessionId"] = json!(format!("{replacement}-{suffix}"));
                            input["incarnationId"] = json!(replacement);
                            input["sandboxId"] =
                                json!(crate::openshell_address::sandbox_name(replacement).unwrap());
                            command(&input)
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
                    if case == "purging-marker" {
                        use std::os::unix::fs::DirBuilderExt;
                        std::fs::DirBuilder::new()
                            .mode(0o700)
                            .create(
                                volumes.join(format!(
                                    ".purging-{}",
                                    volume_component_key("storage-one")
                                )),
                            )
                            .unwrap();
                    } else if case == "missing-metadata-in-association" {
                        use std::os::unix::fs::DirBuilderExt;
                        let broken = volumes.join(volume_component_key("storage-fresh"));
                        std::fs::DirBuilder::new()
                            .mode(0o700)
                            .create(&broken)
                            .unwrap();
                        std::fs::DirBuilder::new()
                            .mode(0o700)
                            .create(broken.join("volumes"))
                            .unwrap();
                    }
                    let before = snapshot(&volumes);
                    let metadata = fixture_metadata_file(&volumes);
                    let association_dir = metadata.parent().unwrap().to_path_buf();
                    // The storage fault starts when Core delivers Q, after the Host is ready.
                    let fault = match case {
                        "unreadable-metadata" => Some((metadata.clone(), 0o644)),
                        "lookup-error" => Some((volumes.clone(), 0o000)),
                        // `.purging-<key>` under `volumes` (`0o700`) gets definite ENOENT while
                        // lookups inside the association (`0o000`) fail with EACCES and capacity > 0.
                        "association-lookup-error" => Some((association_dir, 0o000)),
                        _ => None,
                    }
                    .map(|(path, mode)| {
                        let original = std::fs::metadata(&path).unwrap().permissions().mode();
                        (path, mode, original)
                    });
                    let restore = fault.clone();
                    let check_volumes = volumes.clone();
                    let observed_capacity_during_fault = shared(false);
                    let observed_capacity = observed_capacity_during_fault.clone();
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
                                    assert_filesystem_capacity_positive(&check_volumes);
                                    *observed_capacity.lock().unwrap() = true;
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
                        "cleanup-proved" | "post-attach-credential-failure" => "detached_available",
                        "prior-available" => "prior_available",
                        _ => "unusable",
                    };
                    assert!(
                        matches!(waited, Waited::Met),
                        "{case}: a definite failure must settle and keep the Epoch: {}. Gateway calls: {:?}. Writer: {}. Receipt outcome: {}",
                        describe(&waited),
                        gateway
                            .calls
                            .lock()
                            .unwrap()
                            .iter()
                            .map(|(method, _)| method)
                            .collect::<Vec<_>>(),
                        test_store(&volumes).inspect("storage-one", 1)["state"],
                        std::fs::read(receipts.join(format!("{q}.json")))
                            .ok()
                            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                            .map_or(Value::Null, |receipt| receipt["outcome"].clone())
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
                        "cleanup-proved" | "post-attach-credential-failure" => {
                            // Closure item 7 carries the verified storage as a digest, so the
                            // witness checks the physical facts that the digest commits to.
                            let inspection = store.inspect("storage-one", 1);
                            assert_eq!(inspection["state"], "available");
                            assert_eq!(inspection["attachment"], Value::Null);
                        }
                        "prior-available" => {
                            let prior = store.inspect("storage-one", 1);
                            assert_eq!(prior["state"], "available");
                            assert_ne!(
                                prior["targets"][0]["volumeRef"],
                                "storage-one-moved-volume"
                            );
                            assert_eq!(
                                result["outcomeDigest"],
                                crate::receipt_store::outcome_digest(&json!({
                                    "failureCode": "effect_failed",
                                    "storageEvidence": {
                                        "kind": "prior_available",
                                        "storage": {
                                            "storageRef": "storage-one",
                                            "attachmentGeneration": 1,
                                            "scopeDigest": prior["scopeDigest"],
                                            "layoutDigest": prior["layoutDigest"],
                                            "targets": prior["targets"],
                                        },
                                    },
                                }))
                                .unwrap()
                            );
                        }
                        "seed-failure" => {
                            let state = store.inspect("storage-seed", 1)["state"].clone();
                            assert!(
                                state != "missing" && state != "available",
                                "{case}: seeded state {state}"
                            );
                        }
                        "purging-marker" | "missing-metadata-in-association" => {
                            let target_ref = if case == "purging-marker" {
                                "storage-one"
                            } else {
                                "storage-fresh"
                            };
                            assert_eq!(store.inspect(target_ref, 1)["state"], "unknown");
                            assert_eq!(
                                snapshot(&volumes),
                                before,
                                "{case}: closure item 4 preserves all Volume bytes"
                            );
                        }
                        "unreadable-metadata" | "lookup-error" | "association-lookup-error" => {
                            assert!(*observed_capacity_during_fault.lock().unwrap());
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
                    if case != "unproved-provider-fault" {
                        coordinator.fixture_empty_stop_daemon(&first);
                        coordinator.fixture_image_probe("/usr/bin/true".into());
                    }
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

/// A proved error reply permits listing. Only the original can enter the exact stop owner.
#[test]
fn create_error_reply_recovers_only_after_qualified_listing() {
    for_each_case(
        &["rejected-present", "rejected-foreign", "create-reply-lost"],
        |case| {
            witness(move || {
                Box::pin(async move {
                    let root = WitnessRoot::new(case);
                    let receipts = receipt_root(&root.0);
                    let run = root.run(1);
                    let mut coordinator = witness_coordinator(&receipts, &run);
                    let docker_reads = coordinator.fixture_empty_stop_daemon(&run);
                    coordinator.fixture_image_probe("/usr/bin/true".into());
                    let (client, gateway) = create_gateway_fixture(case).await;
                    coordinator.fixture_gateway(client);
                    let (q, body) = command(&create_input(1, fixture_storage(&coordinator, 1)));
                    let mut delivered = false;
                    let mut peer = CorePeer::start(move |seen, _| {
                        if seen.path == CREATE_POLL && !delivered {
                            delivered = true;
                            return Reply::Command {
                                body: body.clone(),
                                origin_epoch: Some(EPOCH.to_owned()),
                            };
                        }
                        Reply::Status(204)
                    })
                    .await;
                    let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
                    let waited = host
                        .wait(&mut peer, Duration::from_secs(20), |seen| {
                            !results_for(seen, &q).is_empty()
                        })
                        .await;
                    let seen = peer.seen();
                    let calls = gateway.calls.lock().unwrap();
                    let methods: Vec<_> = calls.iter().map(|(name, _)| name.as_str()).collect();
                    let stored: Value = serde_json::from_slice(
                        &std::fs::read(receipts.join(format!("{q}.json"))).unwrap(),
                    )
                    .unwrap();
                    let writer = test_store(&run.join("volumes")).inspect("storage-one", 1);
                    let reads = docker_reads.load(std::sync::atomic::Ordering::Relaxed);
                    if case == "rejected-present" {
                        assert_eq!(methods, ["CreateSandbox", "ListSandboxes"]);
                        assert!(matches!(waited, Waited::Met), "{}", describe(&waited));
                        assert!(
                            reads >= 2,
                            "the exact stop owner must verify the daemon census"
                        );
                        assert_eq!(
                            results_for(&seen, &q)[0].body["storageEvidence"]["kind"],
                            "detached_available"
                        );
                        assert_eq!(writer["state"], "available");
                        assert_eq!(writer["attachment"], Value::Null);
                        assert!(!stored["outcome"].is_null());
                    } else {
                        if case == "rejected-foreign" {
                            assert_eq!(methods, ["CreateSandbox", "ListSandboxes"]);
                            assert!(
                                describe(&waited).contains(
                                    "Sandbox Create rejection listing identity conflicts"
                                )
                            );
                        } else {
                            assert_eq!(methods, ["CreateSandbox"]);
                        }
                        assert!(matches!(waited, Waited::HostEnded(_)));
                        assert!(results_for(&seen, &q).is_empty());
                        assert_eq!(reads, 0);
                        assert_eq!(writer["state"], "attached");
                        assert_eq!(stored["outcome"], Value::Null);
                    }
                })
            })
        },
    );
}

/// A conflicting or missing provider label at the mapped name keeps Create unsettled.
#[test]
fn rejected_create_with_colliding_provider_name_keeps_writer_and_receipt() {
    for_each_case(
        &["rejected-conflicting-name", "rejected-missing-label"],
        |case| {
            witness(move || {
                Box::pin(async move {
                    let root = WitnessRoot::new(case);
                    let receipts = receipt_root(&root.0);
                    let run = root.run(1);
                    let mut coordinator = witness_coordinator(&receipts, &run);
                    let docker_reads = coordinator.fixture_empty_stop_daemon(&run);
                    let (client, gateway) = create_gateway_fixture(case).await;
                    coordinator.fixture_gateway(client);
                    let (q, body) = command(&create_input(1, fixture_storage(&coordinator, 1)));
                    let mut delivered = false;
                    let mut peer = CorePeer::start(move |seen, _| {
                        if seen.path == CREATE_POLL && !delivered {
                            delivered = true;
                            return Reply::Command {
                                body: body.clone(),
                                origin_epoch: Some(EPOCH.to_owned()),
                            };
                        }
                        Reply::Status(204)
                    })
                    .await;
                    let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
                    let waited = host
                        .wait(&mut peer, Duration::from_secs(20), |seen| {
                            !results_for(seen, &q).is_empty()
                        })
                        .await;
                    let writer = test_store(&run.join("volumes")).inspect("storage-one", 1);
                    let receipt: Value = serde_json::from_slice(
                        &std::fs::read(receipts.join(format!("{q}.json"))).unwrap(),
                    )
                    .unwrap();
                    let calls = gateway.calls.lock().unwrap();
                    let methods: Vec<_> = calls.iter().map(|(method, _)| method.as_str()).collect();
                    assert_eq!(methods, ["CreateSandbox", "ListSandboxes"]);
                    assert_eq!(docker_reads.load(std::sync::atomic::Ordering::Relaxed), 0);
                    assert_eq!(writer["state"], "attached");
                    assert_eq!(receipt["outcome"], Value::Null);
                    assert!(results_for(&peer.seen(), &q).is_empty());
                    assert!(matches!(waited, Waited::HostEnded(_)));
                    assert!(
                        describe(&waited)
                            .contains("Sandbox Create rejection listing identity conflicts")
                    );
                })
            })
        },
    );
}

/// G5/D16: a same-Epoch duplicate replays an acknowledged Stop without physical I/O.
#[test]
fn rejected_create_replays_the_settled_stop_across_reconnect() {
    witness(|| {
        Box::pin(async {
            use std::sync::atomic::{AtomicBool, Ordering};

            let root = WitnessRoot::new("rejected-create-stop-replay");
            let receipts = receipt_root(&root.0);
            let run = root.run(1);
            let mut coordinator = witness_coordinator(&receipts, &run);
            let docker_reads = coordinator.fixture_empty_stop_daemon(&run);
            let (client, gateway) = create_gateway_fixture("invalid-argument").await;
            coordinator.fixture_gateway(client);
            let input = create_input(1, fixture_storage(&coordinator, 1));
            let (q, create) = command(&input);
            let stop = stop_command(&input);
            let mut create_sent = false;
            let mut stop_sent = [false; 2];
            let replay_allowed = Arc::new(AtomicBool::new(false));
            let permit_replay = Arc::clone(&replay_allowed);
            let mut peer = CorePeer::start(move |seen, previous| {
                if seen.path == CREATE_POLL && !create_sent {
                    create_sent = true;
                    return Reply::Command {
                        body: create.clone(),
                        origin_epoch: Some(EPOCH.into()),
                    };
                }
                if seen.path == STOP_POLL
                    && seen.connection < stop_sent.len()
                    && previous.iter().any(|entry| entry.path == CREATE_RESULT)
                {
                    if seen.connection == 1 && !permit_replay.load(Ordering::Acquire) {
                        return Reply::Status(204);
                    }
                    if !stop_sent[seen.connection] {
                        stop_sent[seen.connection] = true;
                        return Reply::Command {
                            body: stop.clone(),
                            origin_epoch: Some(EPOCH.into()),
                        };
                    }
                    if seen.connection == 0 {
                        return Reply::Close;
                    }
                }
                Reply::Status(204)
            })
            .await;
            let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
            let reconnected = host
                .wait(&mut peer, Duration::from_secs(30), |seen| {
                    seen.iter()
                        .any(|entry| entry.path == STOP_POLL && entry.connection == 1)
                })
                .await;
            assert!(
                matches!(reconnected, Waited::Met),
                "{}",
                describe(&reconnected)
            );
            let first_calls = gateway.calls.lock().unwrap().clone();
            let first_docker_reads = docker_reads.load(Ordering::Relaxed);
            assert!(
                first_calls
                    .iter()
                    .any(|(method, _)| method == "ListSandboxes")
            );
            assert!(first_docker_reads > 0);
            replay_allowed.store(true, Ordering::Release);
            let waited = host
                .wait(&mut peer, Duration::from_secs(30), |seen| {
                    seen.iter()
                        .filter(|entry| entry.path == STOP_RESULT)
                        .count()
                        == 2
                })
                .await;
            assert!(matches!(waited, Waited::Met), "{}", describe(&waited));
            let seen = peer.seen();
            assert_eq!(
                results_for(&seen, &q)[0].body["storageEvidence"]["kind"],
                "detached_available"
            );
            let replies: Vec<_> = seen
                .iter()
                .filter(|entry| entry.path == STOP_RESULT)
                .collect();
            assert_eq!(replies[0].connection, 0);
            assert_eq!(replies[1].connection, 1);
            assert_eq!(replies[0].body, replies[1].body);
            assert_eq!(replies[1].body["state"], "deleted");
            assert_eq!(replies[1].body["proofKind"], "exact");
            assert_eq!(replies[1].body["sandboxId"], SANDBOX);
            assert_eq!(replies[1].body["incarnationId"], INCARNATION);
            assert_eq!(replies[1].body["originPhysicalEpoch"], EPOCH);
            assert_eq!(replies[1].body["observingPhysicalEpoch"], EPOCH);
            assert_eq!(docker_reads.load(Ordering::Relaxed), first_docker_reads);
            let writer = test_store(&run.join("volumes")).inspect("storage-one", 1);
            assert_eq!(writer["state"], "available");
            assert_eq!(writer["attachment"], Value::Null);
            assert_eq!(
                replies[1].body["writerObservation"],
                json!({"state": "detached", "storageRef": "storage-one",
                    "scopeDigest": writer["scopeDigest"], "attachmentGeneration": 1})
            );
            assert_eq!(*gateway.calls.lock().unwrap(), first_calls);
        })
    });
}

/// A terminal historical Stop re-proof emits no result on the authenticated connection.
#[test]
fn terminal_rejected_create_stop_has_no_wire_result() {
    witness(|| {
        Box::pin(async {
            let root = WitnessRoot::new("terminal-rejected-create-reproof");
            let receipts = receipt_root(&root.0);
            let run = root.run(1);
            let mut coordinator = witness_coordinator(&receipts, &run);
            let docker_reads = coordinator.fixture_empty_stop_daemon(&run);
            let (client, gateway) = create_gateway_fixture("rejected-reproof-conflict").await;
            coordinator.fixture_gateway(client);
            let input = create_input(1, fixture_storage(&coordinator, 1));
            let (q, create) = command(&input);
            let stop = stop_command(&input);
            let mut create_sent = false;
            let mut stop_sent = false;
            let mut peer = CorePeer::start(move |seen, previous| {
                if seen.path == CREATE_POLL && !create_sent {
                    create_sent = true;
                    return Reply::Command {
                        body: create.clone(),
                        origin_epoch: Some(EPOCH.into()),
                    };
                }
                if seen.path == STOP_POLL
                    && !stop_sent
                    && previous.iter().any(|entry| entry.path == CREATE_RESULT)
                {
                    stop_sent = true;
                    return Reply::Command {
                        body: stop.clone(),
                        origin_epoch: Some(EPOCH.into()),
                    };
                }
                Reply::Status(204)
            })
            .await;
            let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
            let waited = host
                .wait(&mut peer, Duration::from_secs(30), |seen| {
                    seen.iter().any(|entry| entry.path == STOP_RESULT)
                })
                .await;
            let seen = peer.seen();
            assert_eq!(
                results_for(&seen, &q)[0].body["storageEvidence"]["kind"],
                "detached_available"
            );
            assert_eq!(
                seen.iter()
                    .filter(|entry| entry.path == STOP_RESULT)
                    .count(),
                0
            );
            assert!(
                matches!(waited, Waited::HostEnded(_)),
                "{}",
                describe(&waited)
            );
            assert!(
                describe(&waited).contains("operation=sandbox.delete"),
                "{}",
                describe(&waited)
            );
            assert!(docker_reads.load(std::sync::atomic::Ordering::Relaxed) >= 2);
            let writer = test_store(&run.join("volumes")).inspect("storage-one", 1);
            assert_eq!(writer["state"], "available");
            let calls = gateway.calls.lock().unwrap();
            let methods: Vec<_> = calls.iter().map(|(method, _)| method.as_str()).collect();
            assert_eq!(methods, ["CreateSandbox", "ListSandboxes", "ListSandboxes"]);
        })
    });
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
            coordinator.fixture_empty_stop_daemon(&run);
            coordinator.fixture_image_probe("/usr/bin/true".into());
            coordinator.fixture_gateway(client);
            let epoch = coordinator.physical_epoch().to_string();
            let input = create_input(1, fixture_storage(&coordinator, 1));
            let attempt = input["leaseId"].clone();
            let (q, body) = command(&input);
            let receipt = receipts.join(format!("{q}.json"));
            let state = shared((0_usize, false, false)); // (deliveries, acked, queried)
            let mut peer = CorePeer::start({
                let (state, q, receipt, body) =
                    (state.clone(), q.clone(), receipt.clone(), body.clone());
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
            drop(peer);

            // W11 (e) on E2: after Host restart (`retiredInCurrentEpoch` cleared on Epoch bind),
            // a post-deletion late copy carrying the prior origin Epoch header (`E1 != E2`) is
            // refused before admission with provider calls unchanged.
            let second = root.run(2);
            let (client2, gateway2) = create_gateway_fixture("foreign-delete-completed").await;
            let mut coordinator2 = witness_coordinator(&receipts, &second);
            coordinator2.fixture_gateway(client2);
            let prior_origin_epoch = "hepoch_019af584-0001-7abc-8123-456789abcdef".to_owned();
            let late_delivered = shared(false);
            let mut peer2 = CorePeer::start({
                let late_delivered = late_delivered.clone();
                move |seen, _| {
                    let mut delivered = late_delivered.lock().unwrap();
                    if seen.path == CREATE_POLL && !*delivered {
                        *delivered = true;
                        return Reply::Command {
                            body: body.clone(),
                            origin_epoch: Some(prior_origin_epoch.clone()),
                        };
                    }
                    Reply::Status(204)
                }
            })
            .await;
            let mut host2 = witness_host(&receipts, &second, &peer2.url, coordinator2);
            let waited2 = host2
                .wait(&mut peer2, Duration::from_secs(20), |seen| {
                    seen.iter()
                        .position(|entry| entry.path == CREATE_POLL)
                        .is_some_and(|first| idle_cycles_after(seen, first, 1))
                })
                .await;
            assert_eq!(
                provider_creates(&gateway2),
                0,
                "post-deletion Q from E1 reached the provider on E2 ({})",
                describe(&waited2)
            );
            assert!(
                !receipt.exists(),
                "post-deletion Q from E1 was admitted on E2"
            );
            host2.kill();
            gateway2.peer.abort();
        })
    });
}

/// Closure item 7 (W5/W6/W12): a 32-target Create (>= 19,817-byte target array including the
/// 4,096-byte target and 512-byte volumeRef caps with JSON-escaped characters) commits one
/// bounded `<= 16 KiB` receipt on both `created` and `detached_available`, survives a dropped
/// live reply and Host restart with the identical outcome digest, and executes zero duplicate
/// provider calls.
#[test]
fn bounded_outcome_handles_32_max_escaped_targets_across_created_and_detached_failure() {
    for_each_case(&["created", "detached-available"], |case| {
        witness(move || {
            Box::pin(async move {
                let root = WitnessRoot::new(&format!("bounded-{case}"));
                let receipts = receipt_root(&root.0);
                let first = root.run(1);
                let volumes = first.join("volumes");
                let (client, gateway) = create_gateway_fixture("foreign-delete-completed").await;
                let mut coordinator = witness_coordinator(&receipts, &first);
                let (large_layout, large_storage) =
                    preseed_32_escaped_max_targets(&volumes, "storage-large");
                coordinator.fixture_storage_layout = Some(large_layout);
                coordinator.fixture_gateway(client);
                let epoch = coordinator.physical_epoch().to_string();

                let mut input = create_input(1, large_storage);
                if case == "detached-available" {
                    input["credentialBindings"] = valid_credential_bindings();
                }
                let (q, body) = command(&input);
                let receipt = receipts.join(format!("{q}.json"));

                let state = shared((0_usize, false)); // (create_deliveries, queried_on_reconnect)
                let mut peer = CorePeer::start({
                    let (state, q, body, epoch) =
                        (state.clone(), q.clone(), body.clone(), epoch.clone());
                    move |seen, previous| {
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
                        let reported = previous.iter().any(|entry| entry.path == RECEIPTS_REPORT);
                        if seen.path == CREATE_POLL && (state.0 == 0 || (state.0 == 1 && reported))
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
                let mut host = witness_host(&receipts, &first, &peer.url, coordinator);
                let waited = host
                    .wait(&mut peer, Duration::from_secs(25), |seen| {
                        seen.iter()
                            .filter(|entry| entry.connection > 0 && entry.path == CREATE_RESULT)
                            .count()
                            >= 1
                            || seen
                                .iter()
                                .position(|entry| entry.connection == 1 && entry.path == READINESS)
                                .is_some_and(|ready| idle_cycles_after(seen, ready, 2))
                    })
                    .await;
                let seen1 = peer.seen();
                host.kill();
                gateway.peer.abort();
                drop(peer);

                let expected_creates = usize::from(case == "created");
                assert!(
                    matches!(waited, Waited::Met),
                    "{case}: Host must stay up across large-target settlement and dropped reply: {}",
                    describe(&waited)
                );
                assert_eq!(
                    provider_creates(&gateway),
                    expected_creates,
                    "{case}: duplicate Q or dropped reply must not re-enter the provider"
                );
                let stored = std::fs::read(&receipt).unwrap_or_else(|_| {
                    panic!("{case}: `<Q>.json` was not committed for the 32-target Create")
                });
                assert!(
                    stored.len() as u64 <= RECEIPT_MAX_BYTES,
                    "{case}: `<Q>.json` overflowed RECEIPT_MAX_BYTES ({} > {})",
                    stored.len(),
                    RECEIPT_MAX_BYTES
                );
                let (_, report1) =
                    report_for(&seen1, &q).expect("reconnect receipts/report for 32-target Q");
                assert_eq!(report1["status"], "settled", "{case}: {report1}");
                if case == "detached-available" {
                    let inspection = test_store(&volumes).inspect("storage-large", 1);
                    assert_eq!(inspection["state"], "available");
                    assert_eq!(inspection["attachment"], Value::Null);
                }

                // Restart over the same receipt directory and verify identical stored outcome.
                let second = root.run(2);
                let (client2, gateway2) = create_gateway_fixture("foreign-delete-completed").await;
                let mut coordinator2 = witness_coordinator(&receipts, &second);
                coordinator2.fixture_gateway(client2);
                let queried2 = shared(false);
                let prior_generation = seen1.iter().filter(|seen| seen.path == ADMIT).count();
                let mut peer2 = CorePeer::start_after(prior_generation, {
                    let (queried2, q) = (queried2.clone(), q.clone());
                    move |seen, _| {
                        let mut queried = queried2.lock().unwrap();
                        if seen.path == RECEIPTS_POLL && !*queried {
                            *queried = true;
                            return Reply::Json(
                                json!({"schemaVersion": 1, "queries": [q], "ackRequestIds": []}),
                            );
                        }
                        Reply::Status(204)
                    }
                })
                .await;
                let mut host2 = witness_host(&receipts, &second, &peer2.url, coordinator2);
                let waited2 = host2
                    .wait(&mut peer2, Duration::from_secs(20), |seen| {
                        report_for(seen, &q).is_some()
                    })
                    .await;
                let seen2 = peer2.seen();
                assert!(
                    matches!(waited2, Waited::Met),
                    "{case}: restart lookup failed: {}",
                    describe(&waited2)
                );
                let (_, report2) =
                    report_for(&seen2, &q).expect("restart receipts/report for 32-target Q");
                assert_eq!(report2["status"], "settled", "{case}: {report2}");
                assert_eq!(
                    report1["record"]["outcome"], report2["record"]["outcome"],
                    "{case}: stored outcome digest drifted across Host restart"
                );
                assert_eq!(provider_creates(&gateway2), 0);
                host2.kill();
                gateway2.peer.abort();
            })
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
