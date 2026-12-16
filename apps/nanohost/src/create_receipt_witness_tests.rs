//! S3 Create receipt pilot: Host-side (M8) witnesses.
//!
//! Owners: `s3-design.md` Sections 3, 4 and 7 (W3, W5, W6, W8, W11, W12), amended by
//! `s3-closure.md` items 1, 4 and 7. Where the two differ, the closure wins.
//!
//! These tests drive the real outer-session loop (`run_sessions`) against a scripted
//! revision-5 Core peer and the fixture Gateway. They observe only owner-required facts:
//! the bodies the Host sends to Core, the Gateway `CreateSandbox` calls, physical Volume
//! inspection, Host termination versus reconnect, and the flat retained receipt layout
//! that Section 3 fixes (`<Q>.json`, `.<Q>.tmp`, `.store-identity.json` under one root).
//! They never fabricate a receipt: setup drives the Host session or the real
//! executor action boundary. Fault injection after valid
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

use crate::durable_store::tests::{stored_layout, test_store};
use crate::epoch_runtime::EpochCoordinator;
use crate::epoch_runtime::tests::{
    CreateGatewayFixture, create_gateway_fixture_for, on_create_fixture_stack,
};

#[cfg(target_os = "linux")]
#[path = "host_u3_session_tests.rs"]
mod host_u3_session_tests;

const ADMIT: &str = "/api/nanohost/transport/session/admit";
const READINESS: &str = "/api/nanohost/transport/session/readiness";
const EXCHANGE: &str = "/api/nanohost/transport/objects/exchange";

// The stock Core command fixture maps this original incarnation to this provider name.
const INCARNATION: &str = "sbxi_00000000-0000-7000-8000-000000000001";
const SANDBOX: &str = INCARNATION;
const LOCATOR: &str = "nh-asjzlhxwhcrey2dr";
const EPOCH: &str = "hepoch_019af584-0000-7abc-8123-456789abcdef";

/// Section 3: each receipt file is at most 16 KiB.
const RECEIPT_MAX_BYTES: u64 = 16 * 1024;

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
    let (mut coordinator, _) = EpochCoordinator::collection_fixture_for(root, LOCATOR);
    coordinator.fixture_invalidation_reports(root);
    coordinator.fixture_image_probe("/usr/bin/true".into());
    coordinator.fixture_storage_layout = Some(stored_layout());
    coordinator
}

/// Binds the stock Gateway peer to the same original name and labels as the Core fixture.
async fn create_gateway_fixture(
    case: &'static str,
) -> (openshell_sdk::OpenShellClient, CreateGatewayFixture) {
    create_gateway_fixture_for(case, LOCATOR, Some((INCARNATION, EPOCH))).await
}

/// Real failed Create followed by a Stop with no earlier deletion receipt.
#[cfg(target_os = "linux")]
pub(crate) async fn reconnect_fixture(
    receipts: &Path,
    root: &Path,
) -> (EpochCoordinator, CreateGatewayFixture, Value) {
    let (client, gateway) = create_gateway_fixture("invalid-argument").await;
    let mut coordinator = witness_coordinator(receipts, root);
    coordinator.fixture_empty_stop_daemon(root);
    coordinator.fixture_image_probe("/usr/bin/true".into());
    coordinator.fixture_gateway(client);
    let (_, body) = command(&create_input(1, fixture_storage(&coordinator, 1)));
    let object = sandbox_object(body, coordinator.physical_epoch());
    (coordinator, gateway, object)
}

/// Starts the production outer-session loop for one witness Host run.
///
/// Fixture contract for the builder: the Host of this run uses the receipt store at
/// `receipts`. A store-open refusal (for example a missing `.store-identity.json` on an
/// existing Host) surfaces as the returned future resolving to `Err` before any request
/// reaches Core.
fn witness_host(receipts: &Path, root: &Path, url: &str, coordinator: EpochCoordinator) -> Host {
    let inputs = crate::tests::loopback_session_inputs(root, url);
    let store = crate::exec_core::ReceiptStore::open(
        receipts,
        &root.join("unused-receipt-volume-root"),
        &inputs.rebuild_marker,
        &inputs.selection_context,
        coordinator.physical_epoch(),
    );
    Host {
        future: Some(Box::pin(async move {
            let store = store.map_err(|_| "nanohost receipt store unavailable")?;
            crate::run_sessions(
                inputs,
                coordinator,
                store,
                None,
                tokio::time::Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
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

/// Pass policy and admission, then refuse a mismatched layout before storage mutation.
fn layout_refused_storage(storage_ref: &str) -> Value {
    json!({
        "storageRef": storage_ref,
        "scopeDigest": format!("sha256:{}", "b".repeat(64)),
        "attachmentGeneration": 1,
        "layoutDigest": format!("sha256:{}", "d".repeat(64)),
        "targets": [{"target": "/workspace", "volumeRef": format!("{storage_ref}-volume")}],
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
) -> (crate::durable_store::ImageStorageLayout, Value) {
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
// Scripted revision-5 Core peer.
// ---------------------------------------------------------------------------

/// One request the Host sent to Core.
#[derive(Clone, Debug)]
pub(crate) struct Seen {
    /// Zero-based physical connection index.
    pub(crate) connection: usize,
    pub(crate) path: String,
    pub(crate) body: Value,
}

/// Core's answer to one Host request.
pub(crate) enum Reply {
    /// Empty response with this status.
    Status(u16),
    /// `200` with this JSON body.
    Json(Value),
    /// Delay one exchange ACK without blocking other HTTP/2 streams.
    Held(tokio::sync::oneshot::Receiver<()>, Value),

    /// Keep this stream open without replying. Other streams can still progress.
    Pending,
    Reset,
    /// Closes the physical connection without an answer: the response is lost.
    Close,
}

type Script = Box<dyn FnMut(&Seen, &[Seen]) -> Reply + Send>;

/// Accepts every connection the Host opens, answers admission and readiness, and asks the
/// script for every other answer.
pub(crate) struct CorePeer {
    pub(crate) url: String,
    seen: Arc<Mutex<Vec<Seen>>>,
    pub(crate) version: tokio::sync::watch::Receiver<usize>,
    accept: tokio::task::JoinHandle<()>,
    first_connection: Arc<std::sync::OnceLock<tokio::task::AbortHandle>>,
    // Count physical dials, not just requests which got as far as admission.
    dials: Arc<Mutex<Vec<AcceptedDial>>>,
}

struct AcceptedDial {
    connection: tokio::task::AbortHandle,
    commits_returned: usize,
}

impl CorePeer {
    pub(crate) async fn start(
        script: impl FnMut(&Seen, &[Seen]) -> Reply + Send + 'static,
    ) -> Self {
        Self::start_after(0, script).await
    }

    /// Reopens the peer without lowering the durable connection generation.
    async fn start_after(
        previous_generation: usize,
        mut script: impl FnMut(&Seen, &[Seen]) -> Reply + Send + 'static,
    ) -> Self {
        Self::start_scripted(previous_generation, move |request, prior| {
            if request.path == READINESS {
                Reply::Status(204)
            } else {
                script(request, prior)
            }
        })
        .await
    }

    /// Keep real admission but let the test choose the readiness response too.
    async fn start_scripted(
        previous_generation: usize,
        script: impl FnMut(&Seen, &[Seen]) -> Reply + Send + 'static,
    ) -> Self {
        Self::listen(previous_generation, false, script).await
    }

    async fn listen(
        previous_generation: usize,
        single: bool,
        script: impl FnMut(&Seen, &[Seen]) -> Reply + Send + 'static,
    ) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (changed, version) = tokio::sync::watch::channel(0_usize);
        let changed = Arc::new(changed);
        let script: Arc<Mutex<Script>> = Arc::new(Mutex::new(Box::new(script)));
        let log = seen.clone();
        let first_connection = Arc::new(std::sync::OnceLock::new());
        let first = first_connection.clone();
        let dials = Arc::new(Mutex::new(Vec::new()));
        let accepted = dials.clone();
        let accept = tokio::spawn(async move {
            let mut connections = tokio::task::JoinSet::new();
            let mut index = 0;
            while let Ok((socket, _)) = listener.accept().await {
                let commits_returned =
                    crate::exec_core::test_points::readiness_commit_return_count();
                let task = connections.spawn(serve_connection(
                    socket,
                    index,
                    previous_generation + index + 1,
                    log.clone(),
                    changed.clone(),
                    script.clone(),
                ));
                accepted.lock().unwrap().push(AcceptedDial {
                    connection: task.clone(),
                    commits_returned,
                });
                if index == 0 {
                    first.set(task).unwrap();
                }
                // Do not let a successor ACK overwrite the generation under test.
                if single {
                    std::future::pending::<()>().await;
                }
                index += 1;
            }
        });
        Self {
            url,
            seen,
            version,
            accept,
            first_connection,
            dials,
        }
    }

    pub(crate) fn seen(&self) -> Vec<Seen> {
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
        .initial_connection_window_size(crate::contract::CONNECTION_RECEIVE_WINDOW_BYTES as u32)
        .initial_window_size(crate::contract::PER_STREAM_RECEIVE_WINDOW_BYTES as u32)
        .max_send_buffer_size(crate::contract::PER_STREAM_RECEIVE_WINDOW_BYTES);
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
                    } else {
                        let previous = log.lock().unwrap().clone();
                        let mut script = script.lock().unwrap();
                        (script.as_mut())(&seen, &previous)
                    };
                    log.lock().unwrap().push(seen);
                    changed.send_modify(|version| *version += 1);
                let (status, payload) = match reply {
                    Reply::Pending => std::future::pending().await,
                    Reply::Reset => {
                        respond.send_reset(h2::Reason::CANCEL);
                        return false;
                    }
                    Reply::Close => return true,
                    Reply::Status(status) => (status, None),
                    Reply::Json(body) => (200, Some(body)),
                    Reply::Held(gate, body) => {
                        if gate.await.is_err() {
                            return true;
                        }
                        (200, Some(body))
                    }
                };
                    let mut response = http::Response::builder().status(status);
                    if path == ADMIT {
                        response = response.header(
                            crate::contract::NANOHOST_TRANSPORT_REVISION_HEADER,
                            crate::contract::NANOHOST_TRANSPORT_REVISION.trim(),
                        );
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

type HostFuture = Pin<Box<dyn Future<Output = Result<(), crate::NanoHostRunFailure>>>>;

/// Hold the first connection's work after its first exchange. The next
/// connection must keep both an in-flight route and a fresh route.
#[tokio::test]
async fn r2_delayed_route_bind_preserves_successor() {
    use crate::boundary_tests::host_u3_cases_a_tests::{LIMIT, root};
    use tokio::sync::oneshot;
    use tokio::time::timeout;

    const ROUTE: &str = "/worker-control/heartbeat";
    let dir = root("late-route");
    let receipts = receipt_root(&dir.0);
    let (coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let epoch = coordinator.physical_epoch().to_owned();
    let projection = coordinator.outer_route_projection();
    let (ack, first) = oneshot::channel();
    let (respond, active) = oneshot::channel();
    let mut first = Some(first);
    let mut active = Some(active);
    let mut peer = CorePeer::start(move |seen, _| {
        if seen.path == ROUTE {
            return match active.take() {
                Some(gate) => Reply::Held(gate, json!({})),
                None => Reply::Status(204),
            };
        }
        let answer = exchange(seen, 1, &[]);
        match (first.take(), answer) {
            (Some(gate), Reply::Json(body)) => Reply::Held(gate, body),
            (_, answer) => answer,
        }
    })
    .await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    let initial = host
        .wait(&mut peer, LIMIT, |log| {
            log.iter().any(|e| e.connection == 0 && e.path == EXCHANGE)
        })
        .await;
    assert!(matches!(initial, Waited::Met), "missing first exchange");

    // Pause the worker that receives the next spawn. The live connection
    // and the Host future continue to run on the original runtime.
    let (ready, worker) = oneshot::channel();
    let (resume, start) = oneshot::channel();
    let delayed = tokio::task::spawn_blocking(move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        ready.send(runtime.handle().clone()).unwrap();
        if start.blocking_recv().is_ok() {
            runtime.block_on(async {
                timeout(LIMIT, async {
                    while runtime.metrics().num_alive_tasks() != 0 {
                        tokio::task::yield_now().await;
                    }
                })
                .await
                .expect("first connection work did not end");
            });
        }
    });
    let worker = worker.await.unwrap();
    ack.send(()).unwrap();
    timeout(
        LIMIT,
        std::future::poll_fn(|cx| {
            let _entered = worker.enter();
            assert!(host.future.as_mut().unwrap().as_mut().poll(cx).is_pending());
            if worker.metrics().num_alive_tasks() > 0 {
                std::task::Poll::Ready(())
            } else {
                std::task::Poll::Pending
            }
        }),
    )
    .await
    .expect("no work after first exchange");
    peer.first_connection.get().unwrap().abort();
    // The first exchange precedes the bind. The second proves that the
    // successor is already serving before the delayed work resumes.
    let successor = host
        .wait(&mut peer, LIMIT, |log| {
            log.iter()
                .filter(|e| e.connection == 1 && e.path == EXCHANGE)
                .count()
                >= 2
        })
        .await;
    assert!(
        matches!(successor, Waited::Met),
        "successor did not start serving"
    );
    let log = peer.seen();
    for connection in 0..=1 {
        let exchange = log
            .iter()
            .find(|e| e.connection == connection && e.path == EXCHANGE)
            .unwrap();
        assert_eq!(exchange.body["session"]["physicalEpoch"], epoch);
        assert_eq!(
            exchange.body["session"]["connectionGeneration"],
            connection + 1
        );
    }

    let (client, server) = tokio::io::duplex(65536);
    let bridge = tokio::spawn(async move {
        let mut h2 = h2::server::handshake(server).await.unwrap();
        while let Some(Ok((request, reply))) = h2.accept().await {
            let projection = projection.clone();
            tokio::spawn(async move {
                projection
                    .forward(
                        crate::contract::RouteFamily::WorkerControl,
                        request,
                        reply,
                        "integration",
                        "sandbox",
                    )
                    .await
            });
        }
    });
    let (mut client, connection) = h2::client::handshake(client).await.unwrap();
    let connection = tokio::spawn(connection);
    let request = || {
        http::Request::post(format!("http://nested{ROUTE}"))
            .body(())
            .unwrap()
    };
    let (pending, _) = client.send_request(request(), true).unwrap();
    let in_flight = host
        .wait(&mut peer, LIMIT, |log| {
            log.iter().any(|e| e.connection == 1 && e.path == ROUTE)
        })
        .await;
    assert!(
        matches!(in_flight, Waited::Met),
        "first route did not reach the successor"
    );
    resume.send(()).unwrap();
    delayed.await.unwrap();
    let _ = respond.send(());
    let (pending, fresh) = timeout(LIMIT, async {
        let mut client = client.ready().await.unwrap();
        let (fresh, _) = client.send_request(request(), true).unwrap();
        tokio::join!(pending, fresh)
    })
    .await
    .expect("heartbeat responses");
    let routes: Vec<_> = peer
        .seen()
        .into_iter()
        .filter(|e| e.path == ROUTE)
        .map(|e| e.connection)
        .collect();
    connection.abort();
    bridge.abort();
    assert_eq!(
        (
            pending.map(|r| r.status().as_u16()).ok(),
            fresh.map(|r| r.status().as_u16()).ok(),
            routes,
        ),
        (Some(200), Some(204), vec![1, 1]),
        "delayed first bind fenced or replaced the successor"
    );
}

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

/// R4/R6: the outer ID addresses the incarnation. Create and Stop identities
/// live inside the immutable spec; neither is an independently pollable command.
pub(crate) fn sandbox_object(mut input: Value, origin: &str) -> Value {
    let q = input.as_object_mut().unwrap().remove("requestId").unwrap();
    let mut spec = input.clone();
    spec["createInput"] = input.clone();
    spec["createRequestId"] = q;
    spec["deleteRequestId"] = stop_command(&input)["requestId"].clone();
    spec["originPhysicalEpoch"] = json!(origin);
    spec["attemptId"] = input["leaseId"].clone();
    spec["sandboxBindingRef"] = json!("binding");
    spec["sandboxIntegrationBindingRef"] = json!("integration_nanohost_main");
    json!({"id":input["incarnationId"], "kind":"sandbox", "want":"run", "spec":spec})
}

pub(crate) fn exchange(seen: &Seen, revision: u64, objects: &[Value]) -> Reply {
    assert_eq!(seen.path, EXCHANGE);
    let session = &seen.body["session"];
    assert!(is_hex64(&session["receiptStoreId"]));
    Reply::Json(json!({
        "schemaVersion": 1,
        "session": {"physicalEpoch":session["physicalEpoch"], "connectionGeneration":session["connectionGeneration"]},
        "revision": revision, "objects":objects
    }))
}

pub(crate) fn status<'a>(seen: &'a Seen, id: &str) -> Option<&'a Value> {
    seen.body["objects"]
        .as_array()?
        .iter()
        .find(|entry| entry["id"] == id)
}

fn settled<'a>(seen: &'a Seen, id: &str) -> Option<&'a Value> {
    status(seen, id).filter(|entry| {
        matches!(
            entry["phase"].as_str(),
            Some("running" | "failed" | "unknown" | "absent")
        )
    })
}

async fn drive(host: &mut Host, peer: &mut CorePeer, done: impl Fn(&Seen) -> bool) -> Seen {
    let waited = host
        .wait(peer, Duration::from_secs(20), |log| log.iter().any(&done))
        .await;
    let log = peer.seen();
    assert!(
        matches!(waited, Waited::Met),
        "{}: last inventory {:?}",
        describe(&waited),
        log.last().map(|s| &s.body["objects"])
    );
    log.into_iter().find(done).unwrap()
}

fn create_facts(entry: &Value) -> &Value {
    if entry["phase"] == "running" {
        &entry["facts"]
    } else {
        &entry["detail"]
    }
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

/// R1: both owners must advertise the object-only transport revision.
#[test]
fn host_transport_revision_is_five() {
    assert_eq!(crate::contract::NANOHOST_TRANSPORT_REVISION.trim(), "5");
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
            let durable_before_reply = shared(Vec::new());
            let object = sandbox_object(body, &epoch);
            let mut peer = CorePeer::start({
                let (log, receipt) = (durable_before_reply.clone(), receipt.clone());
                move |seen, _| {
                    if settled(seen, INCARNATION).is_some() {
                        log.lock().unwrap().push(receipt.is_file());
                    }
                    exchange(seen, 1, std::slice::from_ref(&object))
                }
            })
            .await;
            let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
            let waited = host
                .wait(&mut peer, Duration::from_secs(20), |log| {
                    log.iter().filter_map(|s| settled(s, INCARNATION)).count() >= 2
                })
                .await;
            let seen = peer.seen();
            let results: Vec<_> = seen
                .iter()
                .filter_map(|s| settled(s, INCARNATION))
                .collect();
            assert_eq!(
                provider_creates(&gateway),
                1,
                "same Q reached the provider twice"
            );
            assert_eq!(results.len(), 2, "{}", describe(&waited));
            assert_eq!(results[0], results[1]);
            assert_eq!(results[0]["attempt"], 1);
            assert_eq!(create_facts(results[0])["createRequestId"], q);
            let disk: Value = serde_json::from_slice(&std::fs::read(&receipt).unwrap()).unwrap();
            let digest = &create_facts(results[0])["outcomeDigest"];
            assert_eq!(digest, &disk["outcome"]["outcomeDigest"]);
            assert!(is_hex64(&json!(
                digest.as_str().unwrap().strip_prefix("sha256:").unwrap()
            )));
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
            let object = sandbox_object(body, &epoch);
            let mut peer =
                CorePeer::start(move |seen, _| exchange(seen, 1, std::slice::from_ref(&object)))
                    .await;
            let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
            let waited = host
                .wait(&mut peer, Duration::from_secs(20), |log| {
                    log.iter().any(|s| settled(s, INCARNATION).is_some())
                })
                .await;
            assert!(!matches!(waited, Waited::TimedOut), "no refusal observed");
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

/// R5: originPhysicalEpoch is mandatory, and a prior Epoch permits lookup only.
#[test]
fn origin_epoch_in_the_spec_must_match_before_admission() {
    for_each_case(&["missing", "mismatched"], |label| {
        let other = "hepoch_019af584-0000-7abc-8123-456789abcdee";
        witness(move || {
            Box::pin(async move {
                let root = WitnessRoot::new(&format!("origin-{label}"));
                let receipts = receipt_root(&root.0);
                let run = root.run(1);
                let (client, gateway) = create_gateway_fixture("foreign-delete-completed").await;
                let mut coordinator = witness_coordinator(&receipts, &run);
                coordinator.fixture_gateway(client);
                let (q, body) = command(&create_input(1, fixture_storage(&coordinator, 1)));
                let mut object = sandbox_object(body, other);
                if label == "missing" {
                    object["spec"]
                        .as_object_mut()
                        .unwrap()
                        .remove("originPhysicalEpoch");
                }
                let mut peer =
                    CorePeer::start(move |s, _| exchange(s, 1, std::slice::from_ref(&object)))
                        .await;
                let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
                let waited = host
                    .wait(&mut peer, Duration::from_secs(20), |log| {
                        log.iter().any(|s| settled(s, INCARNATION).is_some())
                            || (label == "missing"
                                && log.iter().filter(|s| s.path == EXCHANGE).count() >= 2)
                    })
                    .await;
                assert!(matches!(waited, Waited::Met), "{}", describe(&waited));
                if label == "missing" {
                    let log = peer.seen();
                    let inventory = &log.last().unwrap().body;
                    assert_eq!(inventory["appliedRevision"], 0);
                    assert_eq!(inventory["objects"], json!([]));
                }
                if label == "mismatched" {
                    let log = peer.seen();
                    let entry = log.iter().find_map(|s| settled(s, INCARNATION)).unwrap();
                    assert_eq!(entry["cause"], "prior_epoch_receipt");
                    assert_eq!(entry["detail"]["originPhysicalEpoch"], other);
                    assert_eq!(entry["detail"]["receiptStatus"], "absent");
                }
                assert_eq!(
                    provider_creates(&gateway),
                    0,
                    "{label} origin Epoch reached the provider ({})",
                    describe(&waited)
                );
                assert!(
                    !receipts.join(format!("{q}.json")).exists(),
                    "{label} origin Epoch was admitted"
                );
                host.kill();
                gateway.peer.abort();
            })
        })
    });
}

/// R2/R6: a lost desired response never starts work. The successor first
/// reports its inventory and only the repeated durable intent can start Create.
#[test]
fn lost_create_desired_response_reconnects_before_any_effect() {
    for_each_case(&["first", "after-idle", "successor-first"], |case| {
        witness(move || {
            Box::pin(async move {
                let root = WitnessRoot::new(&format!("lost-desired-{case}"));
                let receipts = receipt_root(&root.0);
                let run = root.run(1);
                let (client, gateway) = create_gateway_fixture("foreign-delete-completed").await;
                let mut coordinator = witness_coordinator(&receipts, &run);
                coordinator.fixture_gateway(client);
                let epoch = coordinator.physical_epoch().to_string();
                let (q, body) = command(&create_input(1, fixture_storage(&coordinator, 1)));
                let lost_on = usize::from(case == "successor-first");
                let object = sandbox_object(body, &epoch);
                let mut peer = CorePeer::start(move |s, prior| {
                    if s.connection == lost_on
                        && case == "after-idle"
                        && !prior.iter().any(|p| p.path == EXCHANGE)
                    {
                        return exchange(s, 1, &[]);
                    }
                    if s.connection <= lost_on {
                        return Reply::Close;
                    }
                    exchange(s, 2, std::slice::from_ref(&object))
                })
                .await;
                let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
                let last = drive(&mut host, &mut peer, |s| settled(s, INCARNATION).is_some()).await;
                let log = peer.seen();
                let successor = log
                    .iter()
                    .find(|s| s.path == EXCHANGE && s.connection == lost_on + 1)
                    .unwrap();
                assert!(successor.body["objects"].as_array().unwrap().is_empty());
                let first = log.iter().find(|s| s.path == READINESS).unwrap();
                assert_eq!(
                    successor.body["session"]["receiptStoreId"],
                    first.body["receiptStoreId"]
                );
                let status = settled(&last, INCARNATION).unwrap();
                assert_eq!(status["attempt"], 1);
                assert_eq!(create_facts(status)["createRequestId"], q);
                assert_eq!(
                    provider_creates(&gateway),
                    1,
                    "{case}: exactly one provider Create for Q"
                );
                host.kill();
                gateway.peer.abort();
            })
        })
    });
}

/// W5 and closure item 4: an admitted definite Create failure settles with the
/// storage evidence that physical Volume inspection supports. The Epoch stays up.
/// D6/B10: a pre-admission policy refusal reports not_touched without a receipt.
/// Design Section 1 row 19 rules (a) to (d) decide every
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
                        "absent-control" => {
                            command(&create_input(1, layout_refused_storage("storage-fresh")))
                        }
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
                            input["backendSessionId"] = json!(replacement);
                            input["incarnationId"] = json!(replacement);
                            input["sandboxId"] = json!(replacement);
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
                        let mut active: Option<Value> = None;
                        let mut revision = 0;
                        move |seen, _| {
                            // Only prior-available has a second Create. T10 retains the
                            // writer: withdraw the first Sandbox (T17) and wait for T20.
                            if !commands.is_empty()
                                && let Some(prior) = active.as_mut()
                            {
                                let observed = status(seen, prior["id"].as_str().unwrap());
                                if prior["want"] == "run"
                                    && observed.is_some_and(|s| s["phase"] == "failed")
                                {
                                    prior["want"] = json!("absent");
                                    revision += 1;
                                }
                                if prior["want"] != "absent"
                                    || !observed.is_some_and(|s| {
                                        s["phase"] == "absent"
                                            && s["proof"]["kind"] == "exact_stop"
                                            && s["proof"]["incarnationId"] == prior["id"]
                                    })
                                {
                                    return exchange(seen, revision, active.as_slice());
                                }
                            }
                            if let Some(body) = commands.pop_front() {
                                revision += 1;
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
                                active = Some(sandbox_object(body, &epoch));
                            }
                            exchange(seen, revision, active.as_slice())
                        }
                    })
                    .await;
                    let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
                    let waited = host
                        .wait(&mut peer, Duration::from_secs(20), |log| {
                            log.iter().any(|s| {
                                s.body["objects"].as_array().is_some_and(|entries| {
                                    entries.iter().any(|entry| {
                                        entry["detail"]["createRequestId"] == q
                                            && entry["phase"] == "failed"
                                    })
                                })
                            })
                        })
                        .await;
                    if let Some((path, _, mode)) = &restore {
                        std::fs::set_permissions(path, std::fs::Permissions::from_mode(*mode))
                            .unwrap();
                    }
                    let seen = peer.seen();
                    let result = seen
                        .iter()
                        .filter_map(|s| s.body["objects"].as_array())
                        .flatten()
                        .find(|entry| entry["detail"]["createRequestId"] == q)
                        .map(|entry| &entry["detail"]);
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
                    let record = receipts.join(format!("{q}.json"));
                    if case == "policy-refusal-fresh" {
                        // D6 / Delta 1 D10: admission never committed, so there is no key to settle.
                        let failed = seen.iter().find_map(|s| settled(s, INCARNATION)).unwrap();
                        assert_eq!(failed["phase"], "failed");
                        assert_eq!(failed["residue"], "none");
                        assert_eq!(failed["detail"]["createRequestId"], q);
                        assert!(
                            !record.try_exists().unwrap(),
                            "gate refusal wrote a receipt"
                        );
                        assert!(!receipts.join(format!(".{q}.tmp")).try_exists().unwrap());
                    } else {
                        assert!(
                            record.is_file(),
                            "{case}: settled receipt retained until ACK"
                        );
                    }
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
                                crate::exec_core::outcome_digest(&json!({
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
/// A staged `.<Q>.tmp` without `<Q>.json` and a corrupt `<Q>.json` read as `unknown`.
/// B1 keeps the Run queued. A missing `.store-identity.json` on an existing Host fails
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
                    let first_object = sandbox_object(body.clone(), &epoch);
                    let mut peer = CorePeer::start(move |s, _| {
                        exchange(s, 1, std::slice::from_ref(&first_object))
                    })
                    .await;
                    let mut host = witness_host(&receipts, &first, &peer.url, coordinator);
                    let waited = host
                        .wait(&mut peer, Duration::from_secs(20), |log| {
                            log.iter().any(|s| settled(s, INCARNATION).is_some())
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
                        assert_epoch_fenced(&waited, &first);
                        let record: Value =
                            serde_json::from_slice(&std::fs::read(&receipt).unwrap()).unwrap();
                        assert!(record["outcome"].is_null());
                    } else {
                        assert!(matches!(waited, Waited::Met), "{}", describe(&waited));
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

                    let staged = receipts.join(format!(".{q}.tmp"));
                    let uncertain = match case {
                        "staged-tmp" => Some(&staged),
                        "corrupt-receipt" => Some(&receipt),
                        _ => None,
                    };
                    let retained = uncertain.map(|path| (path, std::fs::read(path).unwrap()));

                    // Restart: a fresh coordinator over the same retained receipts.
                    let second = root.run(2);
                    let (client, gateway) =
                        create_gateway_fixture("foreign-delete-completed").await;
                    let mut coordinator = witness_coordinator(&receipts, &second);
                    coordinator.fixture_gateway(client);
                    coordinator.fixture_successor_epoch();
                    let successor = coordinator.physical_epoch().to_owned();
                    let object = sandbox_object(body.clone(), &epoch);
                    let mut peer =
                        CorePeer::start(move |s, _| exchange(s, 1, std::slice::from_ref(&object)))
                            .await;
                    let mut host = witness_host(&receipts, &second, &peer.url, coordinator);
                    let waited = host
                        .wait(&mut peer, Duration::from_secs(20), |log| {
                            log.iter().any(|s| {
                                if retained.is_some() {
                                    status(s, INCARNATION).is_some()
                                } else {
                                    settled(s, INCARNATION).is_some()
                                }
                            })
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
                    } else if let Some((path, before)) = retained {
                        assert!(
                            matches!(waited, Waited::Met),
                            "{case}: {}",
                            describe(&waited)
                        );
                        let queued = seen.iter().find_map(|s| status(s, INCARNATION)).unwrap();
                        assert_eq!(queued["phase"], "queued", "{case}: {queued}");
                        assert_eq!(queued["waitsFor"], json!(["receipt_index"]));
                        assert_ne!(successor, epoch);
                        assert_eq!(std::fs::read(path).unwrap(), before);
                        assert_eq!(receipt.exists(), case == "corrupt-receipt");
                        assert_eq!(staged.exists(), case == "staged-tmp");

                        // No prior-Epoch worker runs for an uncertain name. Reopen the same
                        // store after the Host releases its lock and check both read paths.
                        host.kill();
                        let inputs = crate::tests::loopback_session_inputs(&root.run(3), &peer.url);
                        let store = tokio::time::timeout(Duration::from_secs(5), async {
                            loop {
                                match ReceiptStore::open(
                                    &receipts,
                                    &second.join("unused-receipt-volume-root"),
                                    &inputs.rebuild_marker,
                                    &inputs.selection_context,
                                    &successor,
                                ) {
                                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                                        tokio::task::yield_now().await;
                                    }
                                    result => break result.unwrap(),
                                }
                            }
                        })
                        .await
                        .expect("receipt writer did not release the store lock");
                        let store = SharedReceiptStore::try_new(store).unwrap();
                        let key = ReceiptStore::create_key(
                            q.clone(),
                            body["leaseId"].as_str().unwrap().into(),
                            body["sandboxId"].as_str().unwrap().into(),
                            body["incarnationId"].as_str().unwrap().into(),
                            body["storage"]["storageRef"].as_str().unwrap().into(),
                            body["storage"]["attachmentGeneration"].as_u64().unwrap(),
                        );
                        assert_eq!(store.lookup_receipt(&q).0, "unknown");
                        assert!(store.snapshot().readback(&key).is_err());
                        assert_eq!(std::fs::read(path).unwrap(), before);
                    } else {
                        let failed = seen
                            .iter()
                            .find_map(|s| settled(s, INCARNATION))
                            .unwrap_or_else(|| {
                                panic!("{case}: no prior receipt status ({})", describe(&waited))
                            });
                        assert_eq!(failed["cause"], "prior_epoch_receipt");
                        let entry = &failed["detail"];
                        assert_eq!(entry["createRequestId"], q);
                        assert_eq!(entry["originPhysicalEpoch"], epoch);
                        assert_ne!(entry["receiptPhysicalEpoch"], epoch);
                        assert_eq!(entry["receiptStatus"], "admitted", "{case}: {entry}");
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
                    let object = sandbox_object(body, EPOCH);
                    let mut peer =
                        CorePeer::start(move |s, _| exchange(s, 1, std::slice::from_ref(&object)))
                            .await;
                    let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
                    let waited = host
                        .wait(&mut peer, Duration::from_secs(20), |log| {
                            log.iter().any(|s| settled(s, INCARNATION).is_some())
                        })
                        .await;
                    let seen = peer.seen();
                    let observed = seen.iter().find_map(|s| settled(s, INCARNATION));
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
                            observed.unwrap()["detail"]["storageEvidence"]["kind"],
                            "detached_available"
                        );
                        assert_eq!(writer["state"], "available");
                        assert_eq!(writer["attachment"], Value::Null);
                        assert!(!stored["outcome"].is_null());
                    } else {
                        if case == "rejected-foreign" {
                            assert_eq!(methods, ["CreateSandbox", "ListSandboxes"]);
                        } else {
                            assert_eq!(methods, ["CreateSandbox"]);
                        }
                        assert_epoch_fenced(&waited, &run);
                        assert!(
                            observed.is_none(),
                            "uncertain Create must not publish a terminal outcome"
                        );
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
                    let object = sandbox_object(body, EPOCH);
                    let mut peer =
                        CorePeer::start(move |s, _| exchange(s, 1, std::slice::from_ref(&object)))
                            .await;
                    let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
                    let waited = host
                        .wait(&mut peer, Duration::from_secs(20), |log| {
                            log.iter().any(|s| settled(s, INCARNATION).is_some())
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
                    assert_epoch_fenced(&waited, &run);
                    assert!(
                        peer.seen()
                            .iter()
                            .all(|s| settled(s, INCARNATION).is_none())
                    );
                })
            })
        },
    );
}

fn assert_epoch_fenced(waited: &Waited, run: &Path) {
    assert!(
        matches!(waited, Waited::HostEnded(_)),
        "{}",
        describe(waited)
    );
    assert!(describe(waited).contains("nanohost_epoch_member_failed"));
    assert!(run.join("fence-started").is_file());
}

// A residue-free rejection leaves no automatic Stop. For historical re-proof and replay,
// drive a fresh control owner over the same real receipts, not a fabricated settlement.
use crate::SessionControlLoop;
use crate::boundary_tests::release_recut_tests::{Dispatch, Observation};
use crate::contract::{
    FailureResidue, HostDesiredObject, HostDesiredSet, HostObjectKind, HostObjectWant,
    HostSessionRef,
};
use crate::exec_core::AttemptExitNotice;
use crate::exec_core::ExecutorOutcome;
use crate::exec_core::{
    AttemptGrant, AttemptLoans, AttemptOp, AttemptResidue, AttemptReturns, ControlAction,
    ControlEvent, PublicationDecision, PublicationProposal, SandboxFacts, SandboxStorageTuple,
};
use crate::exec_core::{Clock, SystemClock};
use crate::exec_core::{ReceiptStore, SharedReceiptStore};
use crate::workers::OwnerControlBridge;

pub(crate) fn test_session(host: &EpochCoordinator, store: ReceiptStore) -> SessionControlLoop {
    let receipts = SharedReceiptStore::try_new(store).unwrap();
    session_with_store(host, receipts)
}

pub(crate) fn session_with_store(
    host: &EpochCoordinator,
    receipts: SharedReceiptStore,
) -> SessionControlLoop {
    let (bridge, rx) = OwnerControlBridge::channel();
    let deps = crate::workers::build_sandbox_worker_deps(
        &host,
        receipts.clone(),
        bridge.clone(),
        crate::epoch_runtime::StandingResourceVault::new(),
    );
    let mut session = SessionControlLoop::new(
        2,
        bridge,
        rx,
        deps,
        crate::RootWorkerPorts::from_coordinator(host),
        receipts,
        Arc::new(SystemClock::new()),
    );
    session.control.step(
        ControlEvent::SessionConnected {
            physical_epoch: host.physical_epoch().to_owned(),
            connection_generation: 1,
            receipt_store_id: session.shared_receipts.instance_id().unwrap(),
        },
        session.clock.now(),
    );
    session.control.step(
        ControlEvent::ReadinessUpdated { ready: true },
        session.clock.now(),
    );
    session
}

pub(crate) fn open_session(
    root: &Path,
    receipts: &Path,
    host: &EpochCoordinator,
) -> SessionControlLoop {
    let inputs = crate::tests::loopback_session_inputs(root, "http://127.0.0.1:1");
    let store = ReceiptStore::open(
        receipts,
        &root.join("unused-receipt-volume-root"),
        &inputs.rebuild_marker,
        &inputs.selection_context,
        host.physical_epoch(),
    )
    .unwrap();
    test_session(host, store)
}

// Use the production scheduler to mint identities. The reducer witnesses also run a
// separate Scenario with their own review times; no worker receives a forged key.
pub(crate) fn desired(
    session: &mut SessionControlLoop,
    object: HostDesiredObject,
    now: std::time::Instant,
) -> Vec<ControlAction> {
    let revision = session
        .control
        .snapshot_inventory(session.clock.now_ms())
        .unwrap()
        .applied_revision
        + 1;
    let desired = HostDesiredSet {
        schema_version: 1,
        session: HostSessionRef {
            physical_epoch: session.worker_env.physical_epoch.clone(),
            connection_generation: 1,
        },
        revision,
        objects: vec![object],
    };
    let canonical_bytes = crate::contract::canonical_json_string(&json!(desired));
    session.control.step(
        ControlEvent::DesiredReceived {
            desired,
            canonical_bytes,
            core_remaining_ms: BTreeMap::new(),
        },
        now,
    )
}

pub(crate) fn admit(
    session: &mut SessionControlLoop,
    object: HostDesiredObject,
) -> (AttemptGrant, AttemptLoans) {
    let id = object.id.clone();
    let now = session.clock.now();
    let actions = desired(session, object, now);
    actions
        .into_iter()
        .find_map(|a| match a {
            ControlAction::SpawnAttempt { grant, loans } if grant.key.object_id == id => {
                Some((grant, loans))
            }
            _ => None,
        })
        .unwrap_or_else(|| panic!("no admission for {id}"))
}

pub(crate) fn collection_facts(native_id: String) -> SandboxFacts {
    SandboxFacts {
        incarnation_id: INCARNATION.into(),
        sandbox_id: SANDBOX.into(),
        sandbox_binding_ref: format!("binding-{SANDBOX}"),
        sandbox_integration_binding_ref: INCARNATION.into(),
        origin_physical_epoch: EPOCH.into(),
        native_id: Some(native_id),
        storage: SandboxStorageTuple {
            storage_ref: "storage-one".into(),
            attachment_generation: 1,
            scope_digest: format!("sha256:{}", "b".repeat(64)),
            layout_digest: stored_layout().layout_digest(),
        },
        credential_view_custody: None,
        bridge_open: false,
        static_provider_names: Vec::new(),
        standing_services: Vec::new(),
        cleanup_facts: None,
    }
}

// Publish only the fixture's already admitted writer, never a production Create result.
pub(crate) fn resident(session: &mut SessionControlLoop, native_id: String) {
    let (grant, _) = admit(
        session,
        crate::boundary_tests::release_recut_tests::sandbox(INCARNATION, HostObjectWant::Run),
    );
    join_fixture_create(
        session,
        grant.key,
        json!({"state":"created"}),
        Some(collection_facts(native_id)),
    );
    assert!(session.control.has_live_sandbox_named(LOCATOR));
}

// These fixtures stand in for the worker. Deliver its facts and joined exit separately.
pub(crate) fn join_fixture_create(
    session: &mut SessionControlLoop,
    key: crate::exec_core::AttemptKey,
    facts: Value,
    sandbox_facts: Option<SandboxFacts>,
) {
    let exec = session.control.kernel_exec_id_for(&key).unwrap();
    if let Some(facts) = sandbox_facts {
        let proposal = PublicationProposal::NewSandboxFacts {
            sandbox_id: facts.sandbox_id.clone(),
            facts,
            carrier: None,
        };
        assert_eq!(
            session
                .control
                .publish(key.clone(), proposal, session.clock.now()),
            PublicationDecision::Accepted
        );
    }
    let attached = session.control.publish(
        key.clone(),
        PublicationProposal::TransitionRunning { facts },
        session.clock.now(),
    );
    assert_eq!(
        attached,
        PublicationDecision::Accepted,
        "facts must not schedule work"
    );
    assert_eq!(session.control.kernel_exec_id_for(&key), Some(exec));
    assert_eq!(session.control.running_attempt_key(&key.object_id), None);
    session.control.step(
        crate::exec_core::ControlEvent::AttemptExited(
            crate::exec_core::AttemptExitNotice::for_unit_test(
                key.clone(),
                ExecutorOutcome::Succeeded {
                    result: Value::Null,
                },
                AttemptReturns::default(),
                AttemptResidue::None,
                None,
            ),
        ),
        session.clock.now(),
    );
    assert_eq!(session.control.kernel_exec_id_for(&key), None);
    assert_eq!(
        session.control.running_attempt_key(&key.object_id).as_ref(),
        Some(&key)
    );
}

// Preserve only what the observer needs. The worker receives the one grant.
pub(crate) struct DispatchedAttempt {
    pub key: crate::exec_core::AttemptKey,
    pub kind: HostObjectKind,
    pub op: AttemptOp,
    pub spec: Value,
    pub deadline_at: std::time::Instant,
    pub ctx: crate::exec_core::ExecCtx,
    pub budget_ms: u64,
}

impl From<&AttemptGrant> for DispatchedAttempt {
    fn from(grant: &AttemptGrant) -> Self {
        Self {
            key: grant.key.clone(),
            kind: grant.kind,
            op: grant.op,
            spec: grant.spec.clone(),
            deadline_at: grant.deadline_at,
            ctx: grant.ctx.clone(),
            budget_ms: grant.budget.effective_budget_ms(),
        }
    }
}

pub(crate) fn start(
    session: &mut SessionControlLoop,
    action: Dispatch,
    authority: Option<&str>,
    sender: Option<&h2::client::SendRequest<bytes::Bytes>>,
) -> DispatchedAttempt {
    let Dispatch::StartObject {
        id,
        kind,
        spec,
        attempt,
        ..
    } = action
    else {
        panic!("expected a start");
    };
    let (grant, loans) = admit(
        session,
        HostDesiredObject {
            id,
            kind,
            spec,
            want: HostObjectWant::Run,
        },
    );
    assert_eq!(
        session.control.kernel_exec_id_for(&grant.key),
        Some(attempt)
    );
    let observed = DispatchedAttempt::from(&grant);
    let spawn = ControlAction::SpawnAttempt { grant, loans };
    let sender = sender
        .cloned()
        .map(crate::epoch_runtime::SessionSender::for_test);
    assert!(
        session
            .apply_control_actions(vec![spawn], authority, sender.as_ref())
            .is_ok()
    );
    observed
}

// Standalone Stop witnesses start after an earlier physical Create. Recover through T17,
// retaining the original release deadline even when the reducer has already spent part of it.
pub(crate) fn grant_stop(
    session: &mut SessionControlLoop,
    action: Dispatch,
) -> (AttemptGrant, AttemptLoans) {
    let Dispatch::StopObject {
        id,
        kind,
        spec,
        attempt,
        deadline_ms,
    } = action
    else {
        panic!("expected a Stop");
    };
    let mut object = HostDesiredObject {
        id: id.clone(),
        kind,
        spec,
        want: HostObjectWant::Run,
    };
    let status = session
        .control
        .snapshot_inventory(session.clock.now_ms())
        .unwrap();
    if !status.objects.iter().any(|s| json!(s)["id"] == id) {
        let (create, _) = admit(session, object.clone());
        session.control.step(
            crate::exec_core::ControlEvent::AttemptExited(
                crate::exec_core::AttemptExitNotice::for_unit_test(
                    create.key,
                    ExecutorOutcome::Failed {
                        cause: "prior create".into(),
                        residue: FailureResidue::Present,
                        detail: None,
                    },
                    AttemptReturns::default(),
                    AttemptResidue::Present,
                    None,
                ),
            ),
            session.clock.now(),
        );
    }
    object.want = HostObjectWant::Absent;
    let spent = Duration::from_millis(120_000u64.saturating_sub(deadline_ms));
    let now = session.clock.now() - spent;
    let actions = desired(session, object, now);
    let (grant, loans) = actions
        .into_iter()
        .find_map(|action| match action {
            ControlAction::SpawnAttempt { grant, loans } if grant.key.object_id == id => {
                Some((grant, loans))
            }
            _ => None,
        })
        .unwrap_or_else(|| panic!("no Stop grant for {id}: {:?}", status.objects));
    assert_eq!(grant.op, AttemptOp::StopObject);
    assert_eq!(
        session.control.kernel_exec_id_for(&grant.key),
        Some(attempt)
    );
    (grant, loans)
}

pub(crate) fn start_stop(session: &mut SessionControlLoop, action: Dispatch) -> DispatchedAttempt {
    let (grant, loans) = grant_stop(session, action);
    let observed = DispatchedAttempt::from(&grant);
    let spawn = ControlAction::SpawnAttempt { grant, loans };
    assert!(
        session
            .apply_control_actions(vec![spawn], None, None)
            .is_ok()
    );
    observed
}

pub(crate) fn withdraw(
    session: &mut SessionControlLoop,
    grant: &DispatchedAttempt,
    action: Dispatch,
) {
    assert!(
        matches!(action, Dispatch::CancelAttempt { ref id, kind } if id == &grant.key.object_id && kind == grant.kind)
    );
    if grant.op == AttemptOp::StopObject {
        session.control.step(ControlEvent::Tick, grant.deadline_at);
    } else {
        let now = session.clock.now();
        desired(
            session,
            HostDesiredObject {
                id: grant.key.object_id.clone(),
                kind: grant.kind,
                want: HostObjectWant::Absent,
                spec: grant.spec.clone(),
            },
            now,
        );
    }
    assert!(
        grant.ctx.check().is_err(),
        "cancellation missed the active attempt"
    );
}

// Drive owner replies while awaiting real worker exit. Observe the worker outcome even
// when the Epoch fence suppresses its submission to Core.
pub(crate) async fn next_exit(session: &mut SessionControlLoop) -> AttemptExitNotice {
    loop {
        tokio::select! {
            biased;
            Some(msg) = session.owner_rx.recv() => {
                let _ = session.handle_owner_msg(msg, None, None);
            }
            exit = session.attempt_done_rx.recv() => return exit.expect("attempt exit channel closed"),
        }
    }
}

// A second reducer may observe ordinary results. Only the live owner receives a Stop proof.
pub(crate) fn effect_result(outcome: &ExecutorOutcome) -> ExecutorOutcome {
    match outcome {
        ExecutorOutcome::Succeeded { result } => ExecutorOutcome::Succeeded {
            result: result.clone(),
        },
        ExecutorOutcome::Failed {
            cause,
            residue,
            detail,
        } => ExecutorOutcome::Failed {
            cause: cause.clone(),
            residue: *residue,
            detail: detail.clone(),
        },
        ExecutorOutcome::Unknown {
            what,
            inspection,
            detail,
        } => ExecutorOutcome::Unknown {
            what: what.clone(),
            inspection: inspection.clone(),
            detail: detail.clone(),
        },
        ExecutorOutcome::Absent { .. } => panic!("expected a non-Stop effect, got {outcome:?}"),
    }
}

#[derive(Debug)]
pub(crate) enum StopObservation {
    Absent(crate::contract::HostObjectAbsenceProof),
    Other(ExecutorOutcome),
}

// Feed the independent reducer only a completion that matches a real owner grant.
pub(crate) async fn completion(session: &mut SessionControlLoop) -> Observation {
    let exit = next_exit(session).await;
    let attempt = session
        .control
        .kernel_exec_id_for(exit.key())
        .expect("stale worker exit");
    let event = Observation::ExecutorFinished {
        id: exit.key().object_id.clone(),
        attempt,
        outcome: effect_result(exit.outcome()),
    };
    let _ = session.handle_attempt_exit(exit, None, None);
    event
}

pub(crate) async fn historical_stop(
    session: &mut SessionControlLoop,
    object: &Value,
) -> StopObservation {
    let id = object["id"].as_str().unwrap().to_owned();
    let grant = start_stop(
        session,
        Dispatch::StopObject {
            id: id.clone(),
            kind: HostObjectKind::Sandbox,
            spec: object["spec"].clone(),
            attempt: 2,
            deadline_ms: 120_000,
        },
    );
    let exit = next_exit(session).await;
    assert_eq!(exit.key(), &grant.key);
    let outcome = match exit.outcome() {
        ExecutorOutcome::Absent { proof } => StopObservation::Absent(proof.as_wire_proof().clone()),
        other => StopObservation::Other(effect_result(other)),
    };
    let _ = session.handle_attempt_exit(exit, None, None);
    outcome
}

async fn execute_stop(session: &mut SessionControlLoop, object: &Value) -> StopObservation {
    tokio::time::timeout(Duration::from_secs(20), historical_stop(session, object))
        .await
        .expect("worker did not join")
}

async fn execute(session: &mut SessionControlLoop, object: &Value) -> ExecutorOutcome {
    tokio::time::timeout(Duration::from_secs(20), async {
        let id = object["id"].as_str().unwrap().to_owned();
        let grant = start(
            session,
            Dispatch::StartObject {
                id,
                kind: HostObjectKind::Sandbox,
                spec: object["spec"].clone(),
                attempt: 1,
                deadline_ms: 300_000,
            },
            None,
            None,
        );
        let exit = next_exit(session).await;
        assert_eq!(exit.key(), &grant.key);
        let outcome = effect_result(exit.outcome());
        let _ = session.handle_attempt_exit(exit, None, None);
        outcome
    })
    .await
    .expect("worker did not join")
}

/// B6 R7/T12: after cancellation exec:image stays occupied until Docker has
/// actually stopped importing. Hold the real blocking backend inside image load.
#[test]
fn b6_r7_cancelled_acquire_joins_blocking_import_before_executor_finished() {
    use std::fs;
    use tokio::io::AsyncReadExt;
    use tokio::time::timeout;

    witness(|| {
        Box::pin(async {
            let root = WitnessRoot::new("b6");
            let run = root.run(1);
            let receipts = receipt_root(&root.0);
            let mut coordinator = witness_coordinator(&receipts, &run);
            let archive = crate::durable_store::test_oci_archive(b"join-import");
            let digest = crate::durable_store::oci_manifest_digest(&archive).unwrap();
            let tar = run.join("image.tar");
            fs::write(&tar, archive).unwrap();
            coordinator
                .image_store_handle()
                .admit_local_archive(&digest, fs::File::open(tar).unwrap(), 1)
                .unwrap();

            let listener = tokio::net::UnixListener::bind(run.join("gate")).unwrap();
            let program = run.join("docker");
            fs::write(
                &program,
                r#"#!/usr/bin/python3
import os, socket, sys
if sys.argv[-2:] == ["image", "load"]:
    assert sys.stdin.buffer.read()
    with socket.socket(socket.AF_UNIX) as gate:
        gate.connect(os.path.join(os.path.dirname(__file__), "gate"))
        gate.sendall(b"L")
        gate.recv(1)  # No voluntary exit during the join window.
elif "--format" in sys.argv:
    print(sys.argv[-1])
else:
    sys.exit(1)
"#,
            )
            .unwrap();
            fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();
            coordinator.fixture_image_probe(program);
            let mut runtime = open_session(&run, &receipts, &coordinator);
            let id = "b6".repeat(32);
            let kind = HostObjectKind::Image;
            let grant = start(
                &mut runtime,
                Dispatch::StartObject {
                    id: id.clone(),
                    kind,
                    attempt: 1,
                    deadline_ms: 900_000,
                    spec: json!({"operation":"acquire", "imageReference":digest}),
                },
                None,
                None,
            );

            let (mut gate, _) = tokio::select! {
                event = completion(&mut runtime) => panic!("import never started: {event:?}"),
                accepted = timeout(Duration::from_secs(5), listener.accept()) => accepted.unwrap().unwrap(),
            };
            assert_eq!(gate.read_u8().await.unwrap(), b'L');
            let pid = gate.peer_cred().unwrap().pid().unwrap();
            let child = PathBuf::from(format!("/proc/{pid}"));
            assert!(child.try_exists().unwrap());
            let grace = Duration::from_millis(crate::contract::CANCEL_JOIN_GRACE_MS);
            let deadline = tokio::time::Instant::now() + grace;
            withdraw(
                &mut runtime,
                &grant,
                Dispatch::CancelAttempt {
                    id: id.clone(),
                    kind,
                },
            );
            // G8: keep the peer open. An exited but uncollected child still has a proc entry.
            let event = tokio::time::timeout_at(deadline, completion(&mut runtime))
                .await
                .unwrap_or_else(|_| {
                    panic!(
                        "B6: load did not join within cancelJoinGraceMs; child still present: {}",
                        child.try_exists().unwrap()
                    )
                });
            assert!(
                !child.try_exists().unwrap(),
                "B6: final event before child collection"
            );
            assert!(tokio::time::Instant::now() <= deadline);
            assert!(
                runtime.attempt_done_rx.try_recv().is_err(),
                "B6: duplicate final event"
            );
            // Stopping the child does not prove that the backend made no change.
            assert!(matches!(
                event,
                Observation::ExecutorFinished {
                    id: returned,
                    attempt: 1,
                    outcome: ExecutorOutcome::Unknown { .. },
                } if returned == id
            ));
        })
    });
}

async fn rejected(runtime: &mut SessionControlLoop, object: &Value) {
    let outcome = execute(runtime, object).await;
    let ExecutorOutcome::Failed {
        detail: Some(detail),
        ..
    } = outcome
    else {
        panic!("expected a definite rejection: {outcome:?}");
    };
    assert_eq!(detail["createRequestId"], object["spec"]["createRequestId"]);
    assert_eq!(detail["storageEvidence"]["kind"], "detached_available");
}

async fn exact_stop(runtime: &mut SessionControlLoop, object: &Value) -> Value {
    let outcome = execute_stop(runtime, object).await;
    let StopObservation::Absent(proof) = outcome else {
        panic!("no exact Stop proof: {outcome:?}");
    };
    serde_json::to_value(proof).unwrap()
}

/// R5/R6: even if another executor action asks for the same Stop, replay
/// the settled receipt without touching the provider, daemon or writer.
#[test]
fn rejected_create_replays_the_settled_stop_without_physical_io() {
    witness(|| {
        Box::pin(async {
            use std::sync::atomic::Ordering;

            let root = WitnessRoot::new("rejected-create-stop-replay");
            let receipts = receipt_root(&root.0);
            let run = root.run(1);
            let mut coordinator = witness_coordinator(&receipts, &run);
            let docker_reads = coordinator.fixture_empty_stop_daemon(&run);
            let (client, gateway) = create_gateway_fixture("invalid-argument").await;
            coordinator.fixture_gateway(client);
            let input = create_input(1, fixture_storage(&coordinator, 1));
            let object = sandbox_object(command(&input).1, EPOCH);
            let mut runtime = open_session(&run, &receipts, &coordinator);
            rejected(&mut runtime, &object).await;
            let first = exact_stop(&mut runtime, &object).await;
            let first_calls = gateway.calls.lock().unwrap().clone();
            let first_docker_reads = docker_reads.load(Ordering::Relaxed);
            assert!(
                first_calls
                    .iter()
                    .any(|(method, _)| method == "ListSandboxes")
            );
            assert!(first_docker_reads > 0);
            let mut reconnected = session_with_store(&coordinator, runtime.shared_receipts.clone());
            // A settled Stop can complete directly from the driver index, without a grant.
            let id = object["id"].as_str().unwrap().to_owned();
            let (prior, _) = admit(
                &mut reconnected,
                HostDesiredObject {
                    id: id.clone(),
                    kind: HostObjectKind::Sandbox,
                    want: HostObjectWant::Run,
                    spec: object["spec"].clone(),
                },
            );
            reconnected.control.step(
                ControlEvent::AttemptExited(crate::exec_core::AttemptExitNotice::for_unit_test(
                    prior.key,
                    ExecutorOutcome::Failed {
                        cause: "prior create".into(),
                        residue: FailureResidue::Present,
                        detail: None,
                    },
                    AttemptReturns::default(),
                    AttemptResidue::Present,
                    None,
                )),
                reconnected.clock.now(),
            );
            let now = reconnected.clock.now();
            reconnected.drain_receipt_index_updates();
            let actions = desired(
                &mut reconnected,
                HostDesiredObject {
                    id: id.clone(),
                    kind: HostObjectKind::Sandbox,
                    want: HostObjectWant::Absent,
                    spec: object["spec"].clone(),
                },
                now,
            );
            reconnected
                .apply_control_actions(actions, None, None)
                .unwrap();
            let inventory = reconnected
                .control
                .snapshot_inventory(reconnected.clock.now_ms())
                .unwrap();
            let replay = inventory
                .objects
                .into_iter()
                .find_map(|status| match status {
                    crate::contract::HostObjectStatus::Absent {
                        id: observed,
                        proof,
                        ..
                    } if observed == id => Some(serde_json::to_value(proof).unwrap()),
                    _ => None,
                })
                .expect("settled Stop must replay without physical work");
            assert_eq!(first, replay);
            assert_eq!(replay["kind"], "exact_stop");
            assert_eq!(replay["sandboxId"], SANDBOX);
            assert_eq!(replay["incarnationId"], INCARNATION);
            assert_eq!(replay["originPhysicalEpoch"], EPOCH);
            assert_eq!(replay["observingPhysicalEpoch"], EPOCH);
            assert_eq!(docker_reads.load(Ordering::Relaxed), first_docker_reads);
            let writer = test_store(&run.join("volumes")).inspect("storage-one", 1);
            assert_eq!(writer["state"], "available");
            assert_eq!(writer["attachment"], Value::Null);
            assert_eq!(
                replay["writerObservation"],
                json!({"state": "detached", "storageRef": "storage-one",
                    "scopeDigest": writer["scopeDigest"], "attachmentGeneration": 1})
            );
            assert_eq!(*gateway.calls.lock().unwrap(), first_calls);
        })
    });
}

/// R6: failed historical re-proof never produces absence evidence.
#[test]
fn terminal_rejected_create_stop_requires_epoch_replacement() {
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
            let object = sandbox_object(command(&input).1, EPOCH);
            let mut runtime = open_session(&run, &receipts, &coordinator);
            rejected(&mut runtime, &object).await;
            let outcome = execute_stop(&mut runtime, &object).await;
            let StopObservation::Other(ExecutorOutcome::Unknown {
                what, inspection, ..
            }) = outcome
            else {
                panic!("conflicting re-proof must fence Stop: {outcome:?}");
            };
            assert_eq!(what, "sandbox_stop_epoch_fault");
            assert_eq!(inspection, "epoch_replacement_required");
            assert!(run.join("fence-started").is_file());
            assert!(docker_reads.load(std::sync::atomic::Ordering::Relaxed) >= 2);
            let writer = test_store(&run.join("volumes")).inspect("storage-one", 1);
            assert_eq!(writer["state"], "available");
            let calls = gateway.calls.lock().unwrap();
            let methods: Vec<_> = calls.iter().map(|(method, _)| method.as_str()).collect();
            assert_eq!(methods, ["CreateSandbox", "ListSandboxes", "ListSandboxes"]);
        })
    });
}

/// R5: forget retires Q in this Epoch. Neither a late same-Epoch copy
/// nor a stale origin on a successor may invoke the provider.
#[test]
fn acked_q_is_retired_and_a_late_copy_never_reaches_the_provider() {
    fn available_storage(volumes: &Path) -> Vec<u8> {
        let state = test_store(volumes).inspect("storage-one", 1);
        assert_eq!(state["state"], "available");
        // Compare the persisted association. Host free space can change during the exchange.
        std::fs::read(fixture_metadata_file(volumes)).unwrap()
    }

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
            let (q, body) = command(&input);
            let receipt = receipts.join(format!("{q}.json"));
            let object = sandbox_object(body, &epoch);
            let before_late = std::sync::Arc::new(std::sync::OnceLock::new());
            let mut peer = CorePeer::start({
                let before_late = before_late.clone();
                let volumes = run.join("volumes");
                let (object, receipt) = (object.clone(), receipt.clone());
                let mut revision = 1;
                move |s, _| {
                    if revision == 1 && settled(s, INCARNATION).is_some() {
                        revision = 2;
                    } else if revision == 2 && s.body["appliedRevision"] == 2 && !receipt.exists() {
                        before_late.set(available_storage(&volumes)).unwrap();
                        revision = 3;
                    }
                    let mut entry = object.clone();
                    if revision == 2 {
                        entry["want"] = json!("forget");
                    }
                    exchange(s, revision, &[entry])
                }
            })
            .await;
            let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
            let late = drive(&mut host, &mut peer, |s| {
                s.body["appliedRevision"] == 3 && settled(s, INCARNATION).is_some()
            })
            .await;
            let blocked = settled(&late, INCARNATION).unwrap();
            // D6/B10: the retired key is refused before another admission or provider call.
            assert_eq!(blocked["phase"], "failed");
            assert_eq!(blocked["residue"], "none");
            assert_eq!(blocked["cause"], "receipt_request_id_conflict");
            assert_eq!(blocked["detail"]["requestId"], q);
            // T01 rejects before worker admission. Check storage on disk.
            let after_late = available_storage(&run.join("volumes"));
            assert_eq!(before_late.get(), Some(&after_late));
            let identity: Value = serde_json::from_slice(
                &std::fs::read(receipts.join(".store-identity.json")).unwrap(),
            )
            .unwrap();
            assert!(
                identity["retiredInCurrentEpoch"]
                    .as_array()
                    .unwrap()
                    .contains(&json!(q))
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
            // A successor has no live owner and must not recreate the deleted receipt.
            let second = root.run(2);
            let (client2, gateway2) = create_gateway_fixture("foreign-delete-completed").await;
            let mut coordinator2 = witness_coordinator(&receipts, &second);
            coordinator2.fixture_gateway(client2);
            coordinator2.fixture_successor_epoch();
            let mut peer2 =
                CorePeer::start(move |s, _| exchange(s, 1, std::slice::from_ref(&object))).await;
            let mut host2 = witness_host(&receipts, &second, &peer2.url, coordinator2);
            let old = drive(&mut host2, &mut peer2, |s| {
                settled(s, INCARNATION).is_some()
            })
            .await;
            let detail = &settled(&old, INCARNATION).unwrap()["detail"];
            assert_eq!(detail["createRequestId"], q);
            assert_eq!(detail["receiptStatus"], "absent");
            assert_eq!(
                provider_creates(&gateway2),
                0,
                "post-deletion Q from E1 reached the provider on E2"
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

                let object = sandbox_object(body, &epoch);
                let mut peer = CorePeer::start({
                    let object = object.clone();
                    move |s, _| {
                        if s.connection == 0 && settled(s, INCARNATION).is_some() {
                            return Reply::Close;
                        }
                        exchange(s, 1, std::slice::from_ref(&object))
                    }
                })
                .await;
                let mut host = witness_host(&receipts, &first, &peer.url, coordinator);
                let waited = host
                    .wait(&mut peer, Duration::from_secs(20), |log| {
                        log.iter()
                            .any(|s| s.connection == 1 && settled(s, INCARNATION).is_some())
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
                let record: Value = serde_json::from_slice(&stored).unwrap();
                let digest = &record["outcome"]["outcomeDigest"];
                assert!(digest.is_string(), "{case}: no settled outcome");
                for connection in [0, 1] {
                    let observed = seen1
                        .iter()
                        .filter(|s| s.connection == connection)
                        .find_map(|s| settled(s, INCARNATION))
                        .unwrap();
                    assert_eq!(create_facts(observed)["createRequestId"], q);
                    assert_eq!(&create_facts(observed)["outcomeDigest"], digest);
                }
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
                coordinator2.fixture_successor_epoch();
                let prior = seen1.iter().filter(|s| s.path == ADMIT).count();
                let mut peer2 = CorePeer::start_after(prior, move |s, _| {
                    exchange(s, 1, std::slice::from_ref(&object))
                })
                .await;
                let mut host2 = witness_host(&receipts, &second, &peer2.url, coordinator2);
                let old = drive(&mut host2, &mut peer2, |s| {
                    settled(s, INCARNATION).is_some()
                })
                .await;
                let detail = &settled(&old, INCARNATION).unwrap()["detail"];
                assert_eq!(detail["receiptStatus"], "settled");
                assert_eq!(
                    detail["receiptRecord"]["outcome"], record["outcome"],
                    "{case}: stored outcome digest drifted across Host restart"
                );
                assert_eq!(provider_creates(&gateway2), 0);
                host2.kill();
                gateway2.peer.abort();
            })
        })
    });
}

/// R5: recovery addresses Q directly, even beyond two former cursor pages.
/// An exact forget must not remove any of the other 128 unacknowledged receipts.
#[test]
fn exact_recovery_and_forget_reach_only_the_129th_retained_receipt() {
    check_retained_receipts(Recovery::SameEpoch);
}

/// A successor can read the retained result, but cannot infer local absence from it.
#[test]
fn successor_epoch_forget_keeps_all_129_retained_receipts() {
    check_retained_receipts(Recovery::Successor);
}

/// After Core reconciles the old object, the next full snapshot needs both slots.
#[test]
fn successor_omission_returns_the_prior_slot_and_volume() {
    check_retained_receipts(Recovery::Reconciled);
}

enum Recovery {
    SameEpoch,
    Successor,
    Reconciled,
}

fn retained_command(attempt: u64, volume: u64) -> (String, Value) {
    // D6 requires an admitted request, so let the layout check refuse the operation.
    let mut input = create_input(
        attempt,
        layout_refused_storage(&format!("storage-bulk-{volume}")),
    );
    let id = format!("sbxi_00000000-0000-7000-8000-{attempt:012}");
    for field in ["incarnationId", "sandboxId", "backendSessionId"] {
        input[field] = json!(id);
    }
    command(&input)
}

fn check_retained_receipts(recovery: Recovery) {
    let successor_epoch = !matches!(recovery, Recovery::SameEpoch);
    let reconcile = matches!(recovery, Recovery::Reconciled);
    witness(move || {
        Box::pin(async move {
            let root = WitnessRoot::new("retained");
            let receipts = receipt_root(&root.0);
            let run = root.run(1);
            let coordinator = witness_coordinator(&receipts, &run);
            // Retain one store across the 129 requests, not 129 concurrent Sandbox claims.
            let store = open_session(&run, &receipts, &coordinator).shared_receipts;
            let mut qs = Vec::new();
            let mut object = Value::Null;
            for attempt in 1..=129 {
                let (q, body) = retained_command(attempt, attempt);
                object = sandbox_object(body, EPOCH);
                let mut runtime = session_with_store(&coordinator, store.clone());
                let outcome = execute(&mut runtime, &object).await;
                assert!(
                    matches!(outcome, ExecutorOutcome::Failed { .. }),
                    "{outcome:?}"
                );
                assert!(receipts.join(format!("{q}.json")).is_file());
                let (status, record) = store.lookup_receipt(&q);
                assert_eq!(status, "settled", "seed {attempt}");
                let settled = json!(record.unwrap());
                assert_eq!(settled["outcome"]["kind"], "effect_failed");
                assert_eq!(settled["outcome"]["storageEvidence"]["kind"], "not_touched");
                qs.push(q);
            }
            drop(store);
            let last = qs.last().unwrap();
            let id = object["id"].as_str().unwrap().to_owned();
            let second = root.run(2);
            let mut coordinator = witness_coordinator(&receipts, &second);
            let _gateway = if successor_epoch {
                coordinator.fixture_successor_epoch();
                None
            } else {
                // Same-Epoch Forget must obtain a real Stop observation before retirement.
                let name = crate::contract::sandbox_name(&id).unwrap();
                let (client, gateway) =
                    create_gateway_fixture_for("invalid-argument", &name, Some((&id, EPOCH))).await;
                coordinator.fixture_gateway(client);
                coordinator.fixture_empty_stop_daemon(&second);
                Some(gateway)
            };
            // One replacement reuses the exact storage reference held by object 129.
            let replacements = [(130, 130), (131, 129)].map(|(attempt, volume)| {
                sandbox_object(
                    retained_command(attempt, volume).1,
                    coordinator.physical_epoch(),
                )
            });
            let send_replacements = shared(false);
            let mut peer = CorePeer::start({
                let send_replacements = send_replacements.clone();
                let id = id.clone();
                let replacements = replacements.clone();
                let mut revision = 1;
                move |s, _| {
                    if *send_replacements.lock().unwrap() {
                        return exchange(s, 3, &replacements);
                    }
                    if settled(s, &id).is_some() {
                        object["want"] = json!("forget");
                        revision = 2;
                    }
                    exchange(s, revision, std::slice::from_ref(&object))
                }
            })
            .await;
            let mut host = witness_host(&receipts, &second, &peer.url, coordinator);
            let readback = drive(&mut host, &mut peer, |s| settled(s, &id).is_some()).await;
            let recovered = settled(&readback, &id).unwrap();
            let detail = &recovered["detail"];
            if successor_epoch {
                assert_eq!(detail["receiptStatus"], "settled");
                assert_eq!(detail["receiptRecord"]["requestId"], last.as_str());
                let held = drive(&mut host, &mut peer, |s| {
                    s.body["appliedRevision"] == 2
                        && status(s, &id).is_some_and(|entry| entry["phase"] == "unknown")
                })
                .await;
                let entry = status(&held, &id).expect("prior object retired without a proof");
                assert_eq!(entry["phase"], "unknown");
                assert_eq!(entry["inspection"], "epoch_replacement_required");
                assert!(
                    receipts.join(format!("{last}.json")).is_file(),
                    "receipt 129 lost"
                );
            } else {
                assert_eq!(recovered["phase"], "failed", "{recovered}");
                assert_eq!(detail["createRequestId"], last.as_str(), "{recovered}");
                assert_eq!(detail["storageEvidence"]["kind"], "not_touched");
                drive(&mut host, &mut peer, |s| {
                    s.body["appliedRevision"] == 2
                        && status(s, &id).is_none()
                        && !receipts.join(format!("{last}.json")).exists()
                })
                .await;
                assert!(
                    !receipts.join(format!("{last}.json")).exists(),
                    "the ACK must unlink receipt 129"
                );
            }
            for q in &qs[..qs.len() - 1] {
                assert!(
                    receipts.join(format!("{q}.json")).is_file(),
                    "an un-ACKed receipt was deleted"
                );
            }
            if reconcile || !successor_epoch {
                *send_replacements.lock().unwrap() = true;
                // Each layout refusal occurs after admission and produces a distinct receipt.
                let inventory = drive(&mut host, &mut peer, |s| {
                    s.body["appliedRevision"] == 3
                        && replacements
                            .iter()
                            .all(|next| settled(s, next["id"].as_str().unwrap()).is_some())
                })
                .await;
                assert!(status(&inventory, &id).is_none(), "prior object still held");
                if successor_epoch {
                    for q in &qs {
                        assert!(
                            receipts.join(format!("{q}.json")).is_file(),
                            "omission must not retire a prior receipt"
                        );
                    }
                }
                for next in &replacements {
                    let entry = status(&inventory, next["id"].as_str().unwrap()).unwrap();
                    let q = next["spec"]["createRequestId"].as_str().unwrap();
                    assert_eq!(entry["phase"], "failed");
                    assert_eq!(entry["cause"], "effect_failed");
                    assert_eq!(entry["detail"]["createRequestId"], q);
                    assert_eq!(entry["detail"]["storageEvidence"]["kind"], "not_touched");
                    assert!(receipts.join(format!("{q}.json")).is_file());
                }
            }
            host.kill();
        })
    });
}

/// R2/R6: loss of a response to settled inventory re-reports the same
/// object, attempt and durable digest, without running Create again.
#[test]
fn lost_create_inventory_reply_reconnects_with_same_receipt_and_attempt() {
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
            let object = sandbox_object(body, &epoch);
            let mut peer = CorePeer::start(move |s, _| {
                if s.connection == 0 && settled(s, INCARNATION).is_some() {
                    return Reply::Close;
                }
                exchange(s, 1, std::slice::from_ref(&object))
            })
            .await;
            let mut host = witness_host(&receipts, &run, &peer.url, coordinator);
            let successor = drive(&mut host, &mut peer, |s| {
                s.connection == 1 && s.path == EXCHANGE
            })
            .await;
            let log = peer.seen();
            let before = log.iter().find_map(|s| settled(s, INCARNATION)).unwrap();
            let after = settled(&successor, INCARNATION).unwrap();
            assert_eq!(before, after);
            assert_eq!(after["attempt"], 1);
            let record: Value =
                serde_json::from_slice(&std::fs::read(receipts.join(format!("{q}.json"))).unwrap())
                    .unwrap();
            assert_eq!(record["requestId"], q);
            assert!(!record["outcome"].is_null());
            assert_eq!(
                create_facts(after)["outcomeDigest"],
                record["outcome"]["outcomeDigest"]
            );
            assert_eq!(provider_creates(&gateway), 1);
            host.kill();
            gateway.peer.abort();
        })
    });
}

#[test]
fn r1_h01_stop_ack_keeps_other_incarnation_create() {
    use crate::boundary_tests::host_u3_cases_a_tests as h;
    witness(|| {
        Box::pin(async {
            let root = WitnessRoot::new("h01-create");
            let run = root.run(1);
            let receipts = receipt_root(&root.0);
            let host = witness_coordinator(&receipts, &run);
            let mut s = open_session(&run, &receipts, &host);
            let (q, body) = retained_command(129, 129);
            let first: crate::contract::HostDesiredObject =
                serde_json::from_value(sandbox_object(body, EPOCH)).unwrap();
            h::send(&mut s, 1, vec![first.clone()]).await;
            h::join(&mut s).await;
            assert_eq!(s.shared_receipts.lookup_receipt(&q).0, "settled");
            let mut other: crate::contract::HostDesiredObject =
                serde_json::from_value(sandbox_object(retained_command(130, 130).1, EPOCH))
                    .unwrap();
            other.spec["sandboxId"] = first.spec["sandboxId"].clone();
            other.spec["deleteRequestId"] = json!(q);
            other.want = crate::contract::HostObjectWant::Absent;
            h::send(&mut s, 2, vec![first.clone(), other.clone()]).await;
            assert_eq!(h::status(&mut s, &other.id)["phase"], "absent");
            other.want = crate::contract::HostObjectWant::Forget;
            h::send(&mut s, 3, vec![first.clone(), other]).await;
            s.shared_receipts.check_identity().unwrap();
            assert_eq!(h::status(&mut s, &first.id)["phase"], "failed");
            assert_eq!(
                s.shared_receipts.lookup_receipt(&q).0,
                "settled",
                "other T18 unlinked original Create via delete key"
            );
            assert!(receipts.join(format!("{q}.json")).is_file());
        })
    });
}

#[test]
fn r1_h04_prior_epoch_does_not_report_unpublished_commit_absent() {
    check_pending_receipt(crate::exec_core::test_points::arm_writer_before_index_publish);
}

#[test]
fn r2_02_disk_commit_is_pending_until_publication() {
    check_pending_receipt(crate::exec_core::test_points::arm_writer_after_disk_commit);
}

fn check_pending_receipt(
    arm: fn() -> (
        crate::exec_core::test_points::PauseGuard,
        crate::exec_core::test_points::PauseController,
    ),
) {
    if crate::boundary_tests::host_u3_cases_a_tests::run_in_child() {
        return;
    }
    use crate::boundary_tests::host_u3_cases_a_tests as h;
    use crate::exec_core::test_points as p;
    witness(move || {
        Box::pin(async move {
            let root = WitnessRoot::new("h04-absent");
            let run = root.run(1);
            let receipts = receipt_root(&root.0);
            let host = witness_coordinator(&receipts, &run);
            let mut s = open_session(&run, &receipts, &host);
            let (q, body) = retained_command(129, 129);
            let first: crate::contract::HostDesiredObject =
                serde_json::from_value(sandbox_object(body, EPOCH)).unwrap();
            let (_guard, pause) = arm();
            h::send(&mut s, 1, vec![first.clone()]).await;
            tokio::time::timeout(h::LIMIT, pause.wait_arrived())
                .await
                .unwrap();
            let on_disk = receipts.join(format!("{q}.json")).is_file();
            let store = &s.shared_receipts;
            let ahead = p::observe_writer_commit_version(store) > store.snapshot().version();
            let observed = store.lookup_receipt(&q).0;
            // Read this object's own request through the prior-Epoch path.
            // The reader shares the writer's index but has a new session.
            let mut prior = first;
            prior.spec["originPhysicalEpoch"] =
                json!("hepoch_019af583-ffff-7abc-8123-456789abcdef");
            assert_eq!(prior.id, prior.spec["incarnationId"]);
            assert_eq!(prior.spec["createRequestId"], q);
            let mut reader = session_with_store(&host, store.clone());
            let id = prior.id.clone();
            let key = crate::exec_core::ReceiptStore::create_key(
                q.clone(),
                prior.spec["attemptId"].as_str().unwrap().into(),
                prior.spec["sandboxId"].as_str().unwrap().into(),
                id.clone(),
                prior.spec["storage"]["storageRef"].as_str().unwrap().into(),
                prior.spec["storage"]["attachmentGeneration"]
                    .as_u64()
                    .unwrap(),
            );
            // B1 keeps an unproven name queued even for a prior-Epoch reader.
            let snapshot = store.snapshot();
            let unknown = snapshot.readback(&key).is_err();
            let event = h::frame(&mut reader, 1, vec![prior]).await;
            let actions = reader.control.step(event, reader.clock.now());
            let before = h::status(&mut reader, &id);
            pause.release();
            h::join(&mut s).await;
            assert!(on_disk);
            assert_eq!(observed, "unknown", "lookup during commit");
            assert!(unknown, "readback gave a definite answer during commit");
            assert_eq!(before["phase"], "queued", "prior Run during commit");
            assert_eq!(before["waitsFor"], json!(["receipt_index"]));
            assert!(
                !actions
                    .iter()
                    .any(|a| matches!(a, ControlAction::SpawnAttempt { .. }))
            );
            assert_eq!(s.shared_receipts.lookup_receipt(&q).0, "settled");
            assert!(matches!(
                snapshot.readback(&key),
                Ok(crate::exec_core::ReadbackEvidence::Settled(_))
            ));
            let actions = reader.control.step(ControlEvent::Tick, reader.clock.now());
            reader.apply_control_actions(actions, None, None).unwrap();
            h::join(&mut reader).await;
            let after = h::status(&mut reader, &id);
            assert_eq!(after["cause"], "prior_epoch_receipt");
            assert_eq!(after["detail"]["receiptStatus"], "settled");
            assert!(ahead, "writer version must precede the disk commit");
        })
    });
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn r2_06_inspection_reply_does_not_stall_restart() {
    use crate::boundary_tests::host_u3_cases_a_tests::{LIMIT, root, run_in_child};
    use crate::exec_core::test_points as points;
    if run_in_child() {
        return;
    }
    let dir = root("reply-restart");
    let receipts = receipt_root(&dir.0);
    let (mut coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let mut monitor = tokio::process::Command::new("sleep")
        .arg("20")
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let inspection = crate::observe::InspectionState::new(
        coordinator.physical_epoch().to_owned(),
        monitor.id().unwrap(),
    )
    .unwrap();
    coordinator.fixture_attach_inspection_state(inspection.clone());
    // End the established session with a retryable Core response while
    // the reply worker still holds its guard. Time from before the 503.
    let (ready, measurement) = std::sync::mpsc::channel();
    let mut peer = CorePeer::start(move |seen, previous| {
        if seen.connection == 0 && previous.iter().any(|e| e.path == EXCHANGE) {
            let (held, release) = inspection.fixture_hold_reply_guard();
            held.recv_timeout(LIMIT)
                .expect("inspection reply not ready");
            ready
                .send((
                    std::time::Instant::now(),
                    points::completed_ticks(),
                    release,
                ))
                .unwrap();
            return Reply::Status(503);
        }
        exchange(seen, 1, &[])
    })
    .await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    let initial = host
        .wait(&mut peer, LIMIT, |log| {
            log.iter()
                .filter(|e| e.connection == 0 && e.path == EXCHANGE)
                .count()
                >= 2
        })
        .await;
    assert!(
        matches!(initial, Waited::Met),
        "missing established session"
    );
    let (start, before, release) = measurement.try_recv().unwrap();
    tokio::select! {
        () = tokio::time::sleep(Duration::from_millis(900)) => {}
        _ = host.future.as_mut().unwrap().as_mut() => panic!("Host ended during restart"),
    }
    let elapsed = start.elapsed();
    let ticks = points::completed_ticks() - before;
    let held = release.send(()).is_ok();
    assert!(
        held && elapsed < Duration::from_secs(2) && ticks >= 2,
        "inspection reply stalled the driver during restart: {elapsed:?}, {ticks} ticks"
    );
    let next = host
        .wait(&mut peer, LIMIT, |log| {
            log.iter().any(|e| e.connection == 1 && e.path == EXCHANGE)
        })
        .await;
    assert!(matches!(next, Waited::Met), "missing successor exchange");
    monitor.kill().await.unwrap();
}

#[test]
fn r2_01_forget_keeps_create_for_another_incarnation() {
    use crate::boundary_tests::host_u3_cases_a_tests as h;
    use crate::contract::{HostDesiredObject, HostObjectWant};

    witness(|| {
        Box::pin(async {
            let root = WitnessRoot::new("same-create");
            let run = root.run(1);
            let receipts = receipt_root(&root.0);
            let host = witness_coordinator(&receipts, &run);
            let mut s = open_session(&run, &receipts, &host);
            let (request, body) = retained_command(129, 129);
            let original: HostDesiredObject =
                serde_json::from_value(sandbox_object(body, EPOCH)).unwrap();
            h::send(&mut s, 1, vec![original.clone()]).await;
            h::join(&mut s).await;
            assert_eq!(s.shared_receipts.lookup_receipt(&request).0, "settled");
            let path = receipts.join(format!("{request}.json"));
            let committed = std::fs::read(&path).unwrap();

            // Match the original Create fields except for incarnation.
            let mut other: HostDesiredObject =
                serde_json::from_value(sandbox_object(retained_command(130, 130).1, EPOCH))
                    .unwrap();
            for field in ["sandboxId", "createRequestId", "leaseId", "storage"] {
                other.spec[field] = original.spec[field].clone();
            }
            assert_eq!(other.spec["createRequestId"], request);
            assert_ne!(original.spec["incarnationId"], other.spec["incarnationId"]);
            other.want = HostObjectWant::Absent;
            h::send(&mut s, 2, vec![original.clone(), other.clone()]).await;
            assert_eq!(h::status(&mut s, &other.id)["phase"], "absent");
            other.want = HostObjectWant::Forget;
            h::send(&mut s, 3, vec![original.clone(), other]).await;
            s.shared_receipts.check_identity().unwrap();
            assert_eq!(h::status(&mut s, &original.id)["phase"], "failed");
            assert_eq!(
                s.shared_receipts.lookup_receipt(&request).0,
                "settled",
                "Forget retired another incarnation's Create"
            );
            assert_eq!(std::fs::read(path).unwrap(), committed);
            let record: Value = serde_json::from_slice(&committed).unwrap();
            assert_eq!(record["incarnationId"], original.spec["incarnationId"]);
        })
    });
}

#[test]
fn r2_01_second_run_conflicts_at_request_admission() {
    use crate::boundary_tests::host_u3_cases_a_tests as h;
    use crate::contract::HostDesiredObject;

    witness(|| {
        Box::pin(async {
            for field in ["createRequestId", "deleteRequestId"] {
                let root = WitnessRoot::new(field);
                let run = root.run(1);
                let receipts = receipt_root(&root.0);
                let host = witness_coordinator(&receipts, &run);
                let mut s = open_session(&run, &receipts, &host);
                let (request, body) = retained_command(129, 129);
                let original: HostDesiredObject =
                    serde_json::from_value(sandbox_object(body, EPOCH)).unwrap();
                h::send(&mut s, 1, vec![original.clone()]).await;
                h::join(&mut s).await;
                assert_eq!(s.shared_receipts.lookup_receipt(&request).0, "settled");
                let mut other: HostDesiredObject =
                    serde_json::from_value(sandbox_object(retained_command(130, 130).1, EPOCH))
                        .unwrap();
                assert_ne!(original.spec["incarnationId"], other.spec["incarnationId"]);
                assert_ne!(original.spec[field], other.spec[field]);
                other.spec[field] = original.spec[field].clone();
                h::send(&mut s, 2, vec![original.clone(), other.clone()]).await;
                let report = h::status(&mut s, &other.id);
                assert_eq!(report["cause"], "receipt_request_id_conflict", "{field}");
                assert_eq!(report["phase"], "failed");
                assert_eq!(report["detail"]["requestId"], original.spec[field]);
                assert_eq!(report["detail"]["ownerObjectId"], original.id);
                assert_eq!(
                    report["detail"]["ownerIncarnationId"],
                    original.spec["incarnationId"]
                );
                assert_eq!(s.attempt_runtime.active_attempt_count(), 0);
                assert_eq!(s.shared_receipts.lookup_receipt(&request).0, "settled");
            }
        })
    });
}

async fn drive_first_session(
    tag: &str,
    observe: impl FnOnce(CorePeer) -> tokio::task::JoinHandle<()>,
) {
    use crate::boundary_tests::host_u3_cases_a_tests::root;
    use crate::exec_core::test_points as points;

    points::reset_outer_session_close_sent_count();
    points::reset_outer_session_reconnect_decision_count();
    points::clear_session_connected_generations();
    let dir = root(tag);
    let receipts = receipt_root(&dir.0);
    let (coordinator, _gateway, _) = reconnect_fixture(&receipts, &dir.0).await;
    let peer = CorePeer::start(|seen, _| exchange(seen, 1, &[])).await;
    let mut host = witness_host(&receipts, &dir.0, &peer.url, coordinator);
    let observer = observe(peer);
    tokio::select! {
        _ = host.future.as_mut().unwrap().as_mut() => panic!("Host ended before restart"),
        result = observer => result.unwrap(),
    }
}

async fn wait_for_driver_event(count: fn() -> usize, label: &str) {
    use crate::boundary_tests::host_u3_cases_a_tests::LIMIT;
    tokio::time::timeout(LIMIT, async {
        while count() == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect(label);
}

#[tokio::test]
async fn r2_04_restart_observes_peer_end_during_readiness_commit() {
    use crate::boundary_tests::host_u3_cases_a_tests::{LIMIT, run_in_child};
    use crate::exec_core::test_points as points;

    if run_in_child() {
        return;
    }
    let (started, ready) = tokio::sync::oneshot::channel();
    let (release, wait) = std::sync::mpsc::channel::<()>();
    crate::tests::install_readiness_commit_hook(move || {
        started.send(()).unwrap();
        let _ = wait.recv_timeout(3 * LIMIT);
    });
    drive_first_session("commit-end", |peer| {
        tokio::spawn(async move {
            tokio::time::timeout(LIMIT, ready).await.unwrap().unwrap();
            assert!(points::observed_session_connected_generations().is_empty());
            drop(peer);
            wait_for_driver_event(
                points::outer_session_close_sent_count,
                "H2 end during commit",
            )
            .await;
            let initial = points::completed_ticks();
            tokio::time::sleep(Duration::from_millis(1050)).await;
            let ticks = points::completed_ticks() - initial;
            let restarted = points::outer_session_reconnect_decision_count() > 0;
            release.send(()).unwrap();
            wait_for_driver_event(
                points::outer_session_reconnect_decision_count,
                "restart after commit",
            )
            .await;
            assert!(
                restarted && points::observed_session_connected_generations().is_empty(),
                "peer ended during commit: ticks={ticks}, restart while held={restarted}, connected={:?}",
                points::observed_session_connected_generations()
            );
        })
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r2_04_peer_end_during_event_drain_precludes_connected() {
    use crate::boundary_tests::host_u3_cases_a_tests::{LIMIT, run_in_child};
    use crate::exec_core::test_points as points;

    if run_in_child() {
        return;
    }
    let (guard, pause) = points::arm_pre_connect_drain();
    drive_first_session("drain-end", |peer| {
        // The driver is paused on the test thread. End the real H2 session
        // on a runtime worker and resume only once the end is observable.
        tokio::spawn(async move {
            let _guard = guard;
            tokio::time::timeout(LIMIT, pause.wait_arrived())
                .await
                .expect("pre-connect event drain");
            assert!(points::observed_session_connected_generations().is_empty());
            drop(peer);
            wait_for_driver_event(
                points::outer_session_close_sent_count,
                "H2 end during event drain",
            )
            .await;
            // The H2 counter is recorded immediately before the close send.
            tokio::time::sleep(Duration::from_millis(50)).await;
            pause.release();
            wait_for_driver_event(
                points::outer_session_reconnect_decision_count,
                "restart after event drain",
            )
            .await;
            assert!(
                points::observed_session_connected_generations().is_empty(),
                "SessionConnected issued after H2 ended"
            );
        })
    })
    .await;
}

#[test]
fn r2_01_restart_preserves_both_receipt_names() {
    check_durable_owner(false);
}

#[test]
fn r2_01_successor_preserves_both_receipt_names() {
    check_durable_owner(true);
}

fn check_durable_owner(successor: bool) {
    use crate::boundary_tests::host_u3_cases_a_tests as h;

    witness(move || {
        Box::pin(async move {
            let mut missed = Vec::new();
            for field in ["createRequestId", "deleteRequestId"] {
                let root = WitnessRoot::new(field);
                let receipts = receipt_root(&root.0);
                let run = root.run(1);
                let host = witness_coordinator(&receipts, &run);
                let mut s = open_session(&run, &receipts, &host);
                let (q, body) = retained_command(129, 129);
                let original: HostDesiredObject =
                    serde_json::from_value(sandbox_object(body, EPOCH)).unwrap();
                assert_eq!(original.id, original.spec["incarnationId"]);
                h::send(&mut s, 1, vec![original.clone()]).await;
                h::join(&mut s).await;
                assert_eq!(s.shared_receipts.lookup_receipt(&q).0, "settled");
                let path = receipts.join(format!("{q}.json"));
                let committed = std::fs::read(&path).unwrap();
                let store_id = s.shared_receipts.instance_id().unwrap();
                drop(s);
                drop(host);

                let next = root.run(2);
                let mut host = witness_coordinator(&receipts, &next);
                if successor {
                    host.fixture_successor_epoch();
                }
                let mut s = open_session(&next, &receipts, &host);
                assert_eq!(s.shared_receipts.instance_id().unwrap(), store_id);
                assert_eq!(s.worker_env.physical_epoch != EPOCH, successor);
                assert_eq!(s.shared_receipts.lookup_receipt(&q).0, "settled");
                let mut other: HostDesiredObject = serde_json::from_value(sandbox_object(
                    retained_command(130, 130).1,
                    &s.worker_env.physical_epoch,
                ))
                .unwrap();
                assert_eq!(other.id, other.spec["incarnationId"]);
                assert_ne!(other.id, original.id);
                other.spec[field] = json!(q);
                let event = h::frame(&mut s, 1, vec![other.clone()]).await;
                let actions = s.control.step(event, s.clock.now());
                let report = h::status(&mut s, &other.id);
                if actions
                    .iter()
                    .any(|a| matches!(a, ControlAction::SpawnAttempt { .. }))
                    || report["phase"] != "failed"
                    || report["cause"] != "receipt_request_id_conflict"
                {
                    missed.push(field);
                }
                assert_eq!(std::fs::read(&path).unwrap(), committed);
            }
            assert!(missed.is_empty(), "durable owner lost for {missed:?}");
        })
    });
}

#[test]
fn r2_01_equal_create_and_delete_names_conflict_before_dispatch() {
    use crate::boundary_tests::host_u3_cases_a_tests as h;

    witness(|| {
        Box::pin(async {
            let root = WitnessRoot::new("equal-names");
            let run = root.run(1);
            let receipts = receipt_root(&root.0);
            let host = witness_coordinator(&receipts, &run);
            let mut s = open_session(&run, &receipts, &host);
            let (q, body) = retained_command(129, 129);
            let mut obj: HostDesiredObject =
                serde_json::from_value(sandbox_object(body, EPOCH)).unwrap();
            obj.spec["deleteRequestId"] = json!(q);
            let event = h::frame(&mut s, 1, vec![obj.clone()]).await;
            let actions = s.control.step(event, s.clock.now());
            let report = h::status(&mut s, &obj.id);
            assert_eq!(report["cause"], "receipt_request_id_conflict");
            assert_eq!(report["phase"], "failed");
            assert!(
                !actions
                    .iter()
                    .any(|a| matches!(a, ControlAction::SpawnAttempt { .. }))
            );
            assert_eq!(s.shared_receipts.lookup_receipt(&q).0, "absent");
        })
    });
}

#[test]
fn r2_01_conflict_then_absent_never_starts_stop() {
    check_conflict_withdrawal(crate::contract::HostObjectWant::Absent);
}

#[test]
fn r2_01_conflict_then_forget_never_starts_stop() {
    check_conflict_withdrawal(crate::contract::HostObjectWant::Forget);
}

fn check_conflict_withdrawal(want: crate::contract::HostObjectWant) {
    use crate::boundary_tests::host_u3_cases_a_tests as h;

    witness(move || {
        Box::pin(async move {
            let root = WitnessRoot::new("conflict-withdraw");
            let run = root.run(1);
            let receipts = receipt_root(&root.0);
            let host = witness_coordinator(&receipts, &run);
            let mut s = open_session(&run, &receipts, &host);
            let (q, body) = retained_command(129, 129);
            let owner: HostDesiredObject =
                serde_json::from_value(sandbox_object(body, EPOCH)).unwrap();
            h::send(&mut s, 1, vec![owner.clone()]).await;
            h::join(&mut s).await;
            assert_eq!(s.shared_receipts.lookup_receipt(&q).0, "settled");
            let mut refused: HostDesiredObject =
                serde_json::from_value(sandbox_object(retained_command(130, 130).1, EPOCH))
                    .unwrap();
            refused.spec["deleteRequestId"] = owner.spec["deleteRequestId"].clone();
            assert_ne!(owner.id, refused.id);
            assert_ne!(
                owner.spec["createRequestId"],
                refused.spec["createRequestId"]
            );
            h::send(&mut s, 2, vec![owner.clone(), refused.clone()]).await;
            assert_eq!(
                h::status(&mut s, &refused.id)["cause"],
                "receipt_request_id_conflict"
            );
            refused.want = want;
            let event = h::frame(&mut s, 3, vec![owner, refused.clone()]).await;
            let actions = s.control.step(event, s.clock.now());
            assert!(
                !actions.iter().any(|a| matches!(
                    a,
                    ControlAction::SpawnAttempt { grant, .. } if grant.key.object_id == refused.id
                )),
                "withdrawal dispatched Stop for a refused object"
            );
            s.apply_control_actions(actions, None, None).unwrap();
            s.shared_receipts.check_identity().unwrap();
            assert_eq!(s.shared_receipts.lookup_receipt(&q).0, "settled");
        })
    });
}

#[test]
fn r2_01_current_epoch_waits_for_unpublished_names() {
    check_unpublished_names(EPOCH);
}

#[test]
fn r2_01_prior_epoch_waits_for_unpublished_names() {
    check_unpublished_names("hepoch_019af583-ffff-7abc-8123-456789abcdef");
}

fn check_unpublished_names(epoch: &'static str) {
    use crate::boundary_tests::host_u3_cases_a_tests as h;
    use crate::exec_core::test_points as points;

    if h::run_in_child() {
        return;
    }
    witness(move || {
        Box::pin(async move {
            let mut premature = Vec::new();
            for field in ["createRequestId", "deleteRequestId"] {
                let root = WitnessRoot::new("pending-bind");
                let run = root.run(1);
                let receipts = receipt_root(&root.0);
                let host = witness_coordinator(&receipts, &run);
                let mut writer = open_session(&run, &receipts, &host);
                let (q, body) = retained_command(129, 129);
                let owner: HostDesiredObject =
                    serde_json::from_value(sandbox_object(body, EPOCH)).unwrap();
                let mut other: HostDesiredObject =
                    serde_json::from_value(sandbox_object(retained_command(130, 130).1, epoch))
                        .unwrap();
                assert_ne!(owner.id, other.id);
                other.spec[field] = json!(q);

                let (_guard, pause) = points::arm_writer_before_index_publish();
                h::send(&mut writer, 1, vec![owner.clone()]).await;
                tokio::time::timeout(h::LIMIT, pause.wait_arrived())
                    .await
                    .unwrap();
                assert!(receipts.join(format!("{q}.json")).is_file());
                let store = &writer.shared_receipts;
                assert_eq!(store.lookup_receipt(&q).0, "unknown");
                let mut reader = session_with_store(&host, store.clone());
                let event = h::frame(&mut reader, 1, vec![other.clone()]).await;
                let initial = reader.control.step(event, reader.clock.now());
                let waiting = h::status(&mut reader, &other.id);
                pause.release();
                h::join(&mut writer).await;
                assert_eq!(writer.shared_receipts.lookup_receipt(&q).0, "settled");

                let event = h::frame(&mut reader, 2, vec![other.clone(), owner.clone()]).await;
                let actions = reader.control.step(event, reader.clock.now());
                let actual = h::status(&mut reader, &owner.id);
                let refused = h::status(&mut reader, &other.id);
                if initial
                    .iter()
                    .any(|a| matches!(a, ControlAction::SpawnAttempt { .. }))
                    || waiting["phase"] != "queued"
                    || waiting["waitsFor"] != json!(["receipt_index"])
                    || actual["phase"] != "attempting"
                {
                    premature.push((field, waiting["phase"].clone(), actual["cause"].clone()));
                    continue;
                }
                assert_eq!(refused["phase"], "failed");
                assert_eq!(refused["cause"], "receipt_request_id_conflict");
                assert_eq!(refused["detail"]["requestId"], q);
                assert!(!actions.iter().any(|a| matches!(
                    a, ControlAction::SpawnAttempt { grant, .. } if grant.key.object_id == other.id
                )));
            }
            assert!(premature.is_empty(), "unpublished binding: {premature:?}");
        })
    });
}
