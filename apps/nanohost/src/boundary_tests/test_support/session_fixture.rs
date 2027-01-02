//! Shared session/HTTP2 test fixtures for retained NanoHost Tier 1/2 boundary tests.
#![allow(dead_code, unused_imports, unused_variables)]

use std::collections::{HashMap, HashSet};
use std::future::poll_fn;
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::Poll;
use std::time::Duration;

use bytes::Bytes;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::SessionControlLoop;
use crate::contract::{
    BoundAddress, FailureResidue, HostDesiredObject, HostDesiredSet, HostObjectKind,
    HostObjectWant::{self, Absent, Forget, Run},
    HostSessionRef, IncarnationRow, NANOHOST_TRANSPORT_REVISION,
    NANOHOST_TRANSPORT_REVISION_HEADER, OBJECT_SCHEMA_VERSION, ProviderScope,
    StorageAttachmentRequest, StorageTargetBinding,
};
use crate::durable_store::tests::{stored_association, stored_layout, test_store};
use crate::epoch_runtime::EpochCoordinator;
use crate::exec_core::{
    AttemptExitNotice, AttemptGrant, AttemptLoans, AttemptOp, AttemptResidue, AttemptReturns,
    Clock, ControlAction, ControlEvent, CredentialSelectionContext, ExecutorOutcome, HostControl,
    ManualClock, PublicationDecision, PublicationProposal, ReceiptStore, SandboxFacts,
    SandboxStorageTuple, SharedReceiptStore, SystemClock, WriterAbsenceProof,
};
use crate::workers::OwnerControlBridge;

const ADMIT: &str = "/api/nanohost/transport/session/admit";
const READINESS: &str = "/api/nanohost/transport/session/readiness";
const EXCHANGE: &str = "/api/nanohost/transport/objects/exchange";
const INCARNATION: &str = "sbxi_00000000-0000-7000-8000-000000000001";
const SANDBOX: &str = INCARNATION;
const LOCATOR: &str = "nh-asjzlhxwhcrey2dr";
const EPOCH: &str = "hepoch_019af584-0000-7abc-8123-456789abcdef";
const ORIGINAL: &str = EpochCoordinator::COLLECTION_FIXTURE_ID;
const VECTOR_SBXI: &str = "sbxi_019af584-1234-7abc-8123-456789abcdef";
const LIMIT: Duration = Duration::from_secs(5);
const WORKER_ENTRY_MARKER: &[u8] = b"OPENKIT_WORKER_SHIM_ENTRY_V1\n";

impl EpochCoordinator {
    /// Read physical identity from the fixture's original reservation, not from a provider name.
    pub(crate) fn fixture_native_id(&self, id: &str) -> String {
        self.incarnation_bindings()
            .and_then(|bindings| bindings.admitted_slots.get(id))
            .and_then(|entry| entry.native_id.clone())
            .expect("fixture has no admitted native Sandbox")
    }
}

fn canonical_effect_json(value: &Value) -> String {
    match value {
        Value::Array(items) => format!(
            "[{}]",
            items
                .iter()
                .map(canonical_effect_json)
                .collect::<Vec<_>>()
                .join(",")
        ),
        Value::Object(map) => {
            let mut entries = map.iter().collect::<Vec<_>>();
            entries.sort_by(|(l, _), (r, _)| l.encode_utf16().cmp(r.encode_utf16()));
            format!(
                "{{{}}}",
                entries
                    .iter()
                    .map(|(k, v)| format!(
                        "{}:{}",
                        serde_json::to_string(k).unwrap(),
                        canonical_effect_json(v)
                    ))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
        _ => serde_json::to_string(value).unwrap(),
    }
}

fn effect_request_id(operation: &str, input: &Value) -> String {
    let envelope = json!({
        "backendSessionId": input["backendSessionId"],
        "input": input,
        "leaseId": input["leaseId"],
        "operation": operation,
        "packageSnapshotId": input["packageSnapshotId"],
    });
    format!(
        "{:x}",
        Sha256::digest(canonical_effect_json(&envelope).as_bytes())
    )
}

fn stop_command(input: &Value) -> Value {
    let mut stop = json!({
        "backendSessionId": input["backendSessionId"],
        "incarnationId": input["incarnationId"],
        "leaseId": input["leaseId"],
        "packageSnapshotId": input["packageSnapshotId"],
        "sandboxId": input["sandboxId"],
    });
    let hash = Sha256::digest(
        canonical_effect_json(&json!({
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

fn is_hex64(value: &Value) -> bool {
    value.as_str().is_some_and(|text| {
        text.len() == 64
            && text
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    })
}

// --- read_session_fixture_body (from s5_h2_fixture_witness_tests.rs) ---
pub(crate) async fn read_session_fixture_body<T>(
    connection: &mut h2::server::Connection<T, Bytes>,
    body: &mut h2::RecvStream,
    trailing_exchange: bool,
) -> Result<Option<Vec<u8>>, h2::Error>
where
    T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let mut bytes = Vec::new();
    loop {
        let read = poll_fn(|cx| {
            if let Poll::Ready(chunk) = body.poll_data(cx) {
                return Poll::Ready(Some(chunk));
            }
            match connection.poll_closed(cx) {
                Poll::Pending => body.poll_data(cx).map(Some),
                Poll::Ready(result) => {
                    if let Err(error) = result {
                        return Poll::Ready(Some(Some(Err(error))));
                    }
                    Poll::Ready(match body.poll_data(cx) {
                        Poll::Ready(chunk) => Some(chunk),
                        Poll::Pending => None,
                    })
                }
            }
        })
        .await;
        let Some(read) = read else {
            return Ok(None);
        };
        match read {
            Some(Ok(chunk)) => {
                body.flow_control().release_capacity(chunk.len()).unwrap();
                bytes.extend_from_slice(&chunk);
            }
            Some(Err(error))
                if trailing_exchange
                    && error.is_reset()
                    && error.is_remote()
                    && error.reason() == Some(h2::Reason::CANCEL) =>
            {
                return Ok(None);
            }
            Some(Err(error)) => return Err(error),
            None => return Ok(Some(bytes)),
        }
    }
}

// --- run_in_child (from host_u3_cases_a_tests.rs) ---
pub(crate) fn run_in_child() -> bool {
    const MARKER: &str = "NANOHOST_U3_TEST";
    let thread = std::thread::current();
    let name = thread.name().expect("libtest case name");
    if std::env::var(MARKER).as_deref() == Ok(name) {
        return false;
    }
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .env(MARKER, name)
        .args(["--exact", name, "--test-threads=1", "--show-output"])
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let reader = std::thread::spawn(move || std::io::read_to_string(&mut stdout).unwrap());
    let start = std::time::Instant::now();
    while child.try_wait().unwrap().is_none() {
        if start.elapsed() > 6 * LIMIT {
            let _ = child.kill();
            let _ = child.wait();
            panic!("{name} exceeded its cleanup deadline");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let status = child.wait().unwrap();
    let output = reader.join().unwrap();
    for line in output.lines().filter(|line| line.starts_with("U3 case=")) {
        eprintln!("{line}");
    }
    assert!(status.success() && output.contains("1 passed"), "{output}");
    true
}

// --- Dispatch, Observation, sandbox (from release_recut_tests.rs) ---
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Dispatch {
    StartObject {
        id: String,
        kind: HostObjectKind,
        spec: Value,
        attempt: u64,
        deadline_ms: u64,
    },
    StopObject {
        id: String,
        kind: HostObjectKind,
        spec: Value,
        attempt: u64,
        deadline_ms: u64,
    },
    CancelAttempt {
        id: String,
        kind: HostObjectKind,
    },
}

#[derive(Debug)]
pub(crate) enum Observation {
    DesiredReceived {
        desired: HostDesiredSet,
    },
    ExecutorFinished {
        id: String,
        attempt: u64,
        outcome: ExecutorOutcome,
    },
    ExecutorRunning {
        id: String,
        attempt: u64,
        facts: Value,
    },
    StandingHealthLost {
        id: String,
        attempt: u64,
        what: String,
        inspection: String,
        detail: Option<Value>,
    },
    Tick,
}

pub(crate) fn sandbox(id: &str, want: HostObjectWant) -> HostDesiredObject {
    let first = id == ORIGINAL;
    HostDesiredObject {
        id: id.into(),
        kind: HostObjectKind::Sandbox,
        want,
        spec: json!({
            "incarnationId": id, "sandboxId": id, "backendSessionId": id,
            "attemptId": id, "leaseId": "collection-fixture", "packageSnapshotId": "pkg",
            "originPhysicalEpoch": EPOCH,
            "createRequestId": if first { "ab".repeat(32) } else { "cd".repeat(32) },
            "deleteRequestId": if first { "12".repeat(32) } else { "34".repeat(32) },
            "imageDigest": format!("sha256:{}", "a".repeat(64)),
            "sandboxBindingRef": format!("binding-{id}"), "sandboxIntegrationBindingRef": id,
            "policyIntent": {},
            "storage": {
                "attachmentGeneration": 1,
                "layoutDigest": crate::durable_store::tests::stored_layout().layout_digest(),
                "scopeDigest": format!("sha256:{}", "b".repeat(64)),
                "storageRef": if first { "storage-one" } else { "storage-two" },
                "targets": [{"target": "/workspace", "volumeRef": if first { "storage-one-volume" } else { "storage-two-volume" }}]
            },
            "createInput": {}
        }),
    }
}

// --- CorePeer, Seen, Reply, exchange, status, sandbox_object (from create_receipt_witness_tests.rs) ---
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
/// Core's reply to the admission of one connection. It gets the ordinary answer.
type Admission = Arc<dyn Fn(usize, Value) -> Reply + Send + Sync>;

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

    /// Lets the test change what Core answers to each new connection.
    pub(crate) async fn start_admitting(
        admission: impl Fn(usize, Value) -> Reply + Send + Sync + 'static,
        mut script: impl FnMut(&Seen, &[Seen]) -> Reply + Send + 'static,
    ) -> Self {
        Self::listen(0, false, Arc::new(admission), move |request, prior| {
            if request.path == READINESS {
                Reply::Status(204)
            } else {
                script(request, prior)
            }
        })
        .await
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
        Self::listen(
            previous_generation,
            false,
            Arc::new(|_, answer| Reply::Json(answer)),
            script,
        )
        .await
    }

    async fn listen(
        previous_generation: usize,
        single: bool,
        admission: Admission,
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
                    admission.clone(),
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
    admission: Admission,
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
                let admission = admission.clone();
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
                        let answer = json!({
                            "connectionGeneration": generation,
                            "deploymentId": "deployment-main",
                            "identityId": "integration_nanohost_main",
                            "mayCarryWork": true,
                            "role": "authoritative"
                        });
                        admission(index, answer)
                    } else {
                        let previous = log.lock().unwrap().clone();
                        let mut script = script.lock().unwrap();
                        (script.as_mut())(&seen, &previous)
                    };
                    let collect_object_id = path
                        .ends_with("/collect-checks")
                        .then(|| seen.body["objectId"].as_str().map(str::to_owned))
                        .flatten();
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
                    if let Some(object_id) = collect_object_id {
                        response = response.header("x-openkit-object-id", object_id);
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

pub(crate) fn sandbox_object(mut input: Value, origin: &str) -> Value {
    let q = input.as_object_mut().unwrap().remove("requestId").unwrap();
    let mut spec = input.clone();
    if let Some(obj) = spec.as_object_mut() {
        obj.remove("credentialBindings");
        obj.remove("environment");
    }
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

/// Core answers the first poll on each connection, and has no work for the next one.
///
/// The Host needs one answered poll before it reports that the Worker runs.
pub(crate) fn idle_poll_answer(seen: &Seen, earlier: &[Seen]) -> Reply {
    let answered = earlier
        .iter()
        .any(|request| request.connection == seen.connection && request.path == seen.path);
    if answered {
        Reply::Pending
    } else {
        Reply::Status(204)
    }
}

pub(crate) fn status<'a>(seen: &'a Seen, id: &str) -> Option<&'a Value> {
    seen.body["objects"]
        .as_array()?
        .iter()
        .find(|entry| entry["id"] == id)
}

// --- SessionControlLoop fixture helpers (from create_receipt_witness_tests.rs) ---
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
        2,
        bridge,
        rx,
        deps,
        crate::RootWorkerPorts::from_coordinator(host),
        receipts,
        Arc::new(SystemClock::new()),
        host.gateway_health_signals(),
        crate::epoch_runtime::HostResourcePressureSignals::new(),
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
    session
        .control
        .step(ControlEvent::DesiredReceived { desired }, now)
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
    let (grant, _) = admit(session, sandbox(INCARNATION, HostObjectWant::Run));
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
    pub ctx: crate::exec_core::ExecCtx,
}

impl From<&AttemptGrant> for DispatchedAttempt {
    fn from(grant: &AttemptGrant) -> Self {
        Self {
            key: grant.key.clone(),
            kind: grant.kind,
            op: grant.op,
            spec: grant.spec.clone(),
            ctx: grant.ctx.clone(),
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
        session
            .control
            .step(ControlEvent::Tick, grant.ctx.deadline_at());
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

/// One Sandbox command with every field that the Host reads. `core_command_tests` asks whether Core's
/// own commands are accepted, so a case that only needs some command can take this one.
pub(crate) fn create_command() -> Value {
    const ID: &str = "sbxi_00000000-0000-7000-8000-000000000001";
    let volume = |target: &str, number: u8| json!({"target": target, "volumeRef": format!("wsv_{number:032}")});
    json!({
        "incarnationId": ID, "sandboxId": ID, "backendSessionId": ID,
        "leaseId": "attempt_00000000-0000-7000-8000-000000000001",
        "packageSnapshotId": "snapshot-1",
        "credentialBindings": [],
        "environment": {},
        "imageDigest": format!("sha256:{}", "a".repeat(64)),
        "policyIntent": {"additionalFilesystemGrants": [], "additionalNetworkEndpoints": []},
        "storage": {
            "storageRef": "wst_00000000-0000-7000-8000-000000000001",
            "attachmentGeneration": 1,
            "layoutDigest": format!("sha256:{}", "b".repeat(64)),
            "scopeDigest": format!("sha256:{}", "c".repeat(64)),
            "targets": [volume("/openkit/threads", 1), volume("/sandbox", 2), volume("/workspace", 3)],
        },
    })
}

// --- slow_pull_sibling fixture helpers (from s6_incarnation_witness_tests.rs) ---
pub(super) fn create_command_for(
    coordinator: &EpochCoordinator,
    incarnation_id: &str,
    sandbox_id: &str,
    attempt_seq: u64,
    storage_ref: &str,
    generation: u64,
) -> Value {
    let mut input = create_command();
    let scope_digest = coordinator
        .inspect_storage(storage_ref, 1)
        .get("scopeDigest")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| format!("sha256:{}", "b".repeat(64)));
    let package_snapshot_id = format!("aepsnap_s6_{attempt_seq}");
    let obj = input.as_object_mut().unwrap();
    if coordinator.has_s0_docker() {
        obj.insert("imageDigest".into(), json!("openkit-worker-test-image"));
    }
    obj.insert("incarnationId".into(), json!(incarnation_id));
    obj.insert("sandboxId".into(), json!(sandbox_id));
    obj.insert("backendSessionId".into(), json!(incarnation_id));
    obj.insert(
        "leaseId".into(),
        json!(format!(
            "attempt_019af584-0000-7abc-8123-{attempt_seq:012x}"
        )),
    );
    obj.insert("packageSnapshotId".into(), json!(package_snapshot_id));
    obj.insert(
        "storage".into(),
        json!({
            "storageRef": storage_ref,
            "scopeDigest": scope_digest,
            "attachmentGeneration": generation,
            "layoutDigest": stored_layout().layout_digest(),
            "targets": [{"target": "/workspace", "volumeRef": format!("{storage_ref}-volume")}],
        }),
    );
    let req_id = effect_request_id("sandbox.create", &input);
    input["requestId"] = json!(req_id);
    input
}

pub(super) fn open_bridge_command_for(
    incarnation_id: &str,
    attachment_generation: u64,
    integration_ref: &str,
    binding_ref: &str,
) -> Value {
    let mut input = json!({
        "attachmentGeneration": attachment_generation,
        "incarnationId": incarnation_id,
        "sandboxBindingRef": binding_ref,
        "sandboxIntegrationBindingRef": integration_ref,
    });
    let envelope = json!({
        "input": input,
        "operation": "bridge.open",
    });
    let req_id = format!(
        "{:x}",
        Sha256::digest(canonical_effect_json(&envelope).as_bytes())
    );
    input["requestId"] = json!(req_id);
    input
}

pub(super) fn close_bridge_command_for(create_cmd: &Value) -> Value {
    let mut input = json!({
        "attachmentGeneration": create_cmd["storage"]["attachmentGeneration"],
        "backendSessionId": create_cmd["backendSessionId"],
        "incarnationId": create_cmd["incarnationId"],
        "leaseId": create_cmd["leaseId"],
        "packageSnapshotId": create_cmd["packageSnapshotId"],
        "sandboxId": create_cmd["sandboxId"],
    });
    let req_id = effect_request_id("bridge.close", &input);
    input["requestId"] = json!(req_id);
    input
}

/// How the Gateway leaves the result of one Create open.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum CreateFault {
    /// The Gateway keeps the Sandbox, and its answer to the Create is lost.
    AnswerLost,
    /// The Gateway never records the Sandbox (`GetSandbox` returns NotFound) and drops the Create.
    NeverShown,
    /// The Gateway holds `CreateSandbox` open without answering while Core withdraws the Sandbox.
    HangCreate,
    /// The Gateway creates a container through `DockerIngress` (`g.sock`) and then drops Create without recording it.
    NeverShownWithContainer {
        ingress_socket: std::path::PathBuf,
        native_id: String,
    },
    /// The Gateway creates a container through `DockerIngress` with `ingress_native_id`, then records a different `gateway_native_id`.
    ConflictingNativeId {
        ingress_socket: std::path::PathBuf,
        ingress_native_id: String,
        gateway_native_id: String,
    },
    /// The Sandbox reports an error instead of becoming ready.
    SandboxError,
    /// The Sandbox stays in creation.
    NeverReady,
    /// The Gateway refuses the Create, and cannot list its Sandboxes from the second time on.
    RefusedThenUnlisted,
}

/// Behaviour of `/openshell.v1.OpenShell/Health` on `StockGatewayPeer`.
#[derive(Clone, Default, PartialEq, Eq)]
pub(crate) enum HealthMode {
    #[default]
    Healthy,
    Silent,
    NotServing,
    Refused,
    WrongVersion(String),
}

/// What the Gateway reports about a created Sandbox that is not the one of the Create.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ForeignReady {
    NativeId,
    Name,
}

/// How the Gateway leaves the byte stream into a Sandbox without a Worker that answers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ForwardFault {
    /// It refuses each stream.
    Refused,
    /// It opens the stream, and nobody speaks on it.
    Silent,
}

/// One of the two streams that the Host keeps open as long as a Sandbox runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum StandingStream {
    /// The answer to `ExecSandbox`, where the Worker started.
    Response,
    /// `ForwardTcp`, which carries the requests of the Worker.
    Route,
}

#[derive(Default)]
pub(super) struct GatewayFaultConfig {
    /// The provider name of the Sandbox whose Create stays open, and how.
    create_fault: Option<(String, CreateFault)>,
    /// The Sandbox whose readiness carries a foreign identity, and which part is foreign.
    foreign_ready: Option<(String, ForeignReady)>,
    forward_fault: Option<ForwardFault>,
    /// `ForwardTcp` runs a Worker that polls Core with this body over nested H2, without end.
    worker_poll: Option<bytes::Bytes>,
    /// Behaviour of `/Health` RPC calls on fresh connections.
    health_mode: HealthMode,
}

type GatewayCallRecord = (String, String, HashMap<String, String>);
type LiveSandboxRecord = (String, HashMap<String, String>);

/// Chronological bridge authorization event recorded by `StockGatewayPeer`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum BridgeTokenEvent {
    Issued {
        sandbox: String,
        token: String,
    },
    Forward {
        sandbox: String,
        token: Option<String>,
    },
    Revoked {
        token: String,
    },
}

/// Stock OpenShell gRPC protocol peer supporting Create/Get/List/Delete/Exec/SSH/ForwardTcp.
pub(crate) struct StockGatewayPeer {
    pub(super) task: tokio::task::JoinHandle<()>,
    pub(crate) endpoint: String,
    calls: Arc<Mutex<Vec<GatewayCallRecord>>>,
    health_notify: Arc<tokio::sync::Notify>,
    /// Chronological trace of SSH token issuance, ForwardTcp use, and revocation.
    bridge_events: Arc<Mutex<Vec<BridgeTokenEvent>>>,
    ended_streams: tokio::sync::watch::Sender<HashSet<(StandingStream, String)>>,
    /// How many polls of the Worker got a successful answer from Core.
    pub(crate) answered_polls: Arc<AtomicU64>,

    pub(super) exec_stream_alive: Arc<AtomicBool>,
    pub(crate) forward_stream_closed: Arc<AtomicBool>,
    faults: Arc<Mutex<GatewayFaultConfig>>,
    state: Arc<Mutex<HashMap<String, LiveSandboxRecord>>>,
}

impl StockGatewayPeer {
    /// Changes the reply mode of `/openshell.v1.OpenShell/Health`.
    pub(crate) fn set_health_mode(&self, mode: HealthMode) {
        self.faults.lock().unwrap().health_mode = mode;
    }

    /// Waits deterministically until at least `at_least` fresh `/Health` probes have arrived.
    pub(crate) async fn wait_for_health_calls(&self, at_least: usize) {
        loop {
            let notified = self.health_notify.notified();
            if self.calls_of("Health") >= at_least {
                return;
            }
            notified.await;
        }
    }
    /// How often the Host called one method of the Gateway.
    pub(crate) fn calls_of(&self, method: &str) -> usize {
        let calls = self.calls.lock().unwrap();
        calls.iter().filter(|(name, ..)| name == method).count()
    }

    /// How often the Host called one method for one Sandbox.
    pub(crate) fn calls_for(&self, method: &str, sandbox: &str) -> usize {
        let calls = self.calls.lock().unwrap();
        let of_sandbox = |call: &&GatewayCallRecord| call.0 == method && call.1 == sandbox;
        calls.iter().filter(of_sandbox).count()
    }

    /// Leaves the result of the Create of this Sandbox open.
    pub(crate) fn leave_create_open(&self, sandbox: &str, fault: CreateFault) {
        self.faults.lock().unwrap().create_fault = Some((sandbox.to_owned(), fault));
    }

    /// Reports the created Sandbox with a foreign identity when the Host asks if it is ready.
    pub(crate) fn report_foreign_ready(&self, sandbox: &str, foreign: ForeignReady) {
        self.faults.lock().unwrap().foreign_ready = Some((sandbox.to_owned(), foreign));
    }

    /// Stops reporting a foreign identity for GetSandbox calls.
    pub(crate) fn clear_foreign_ready(&self) {
        self.faults.lock().unwrap().foreign_ready = None;
    }

    /// Removes a recorded Sandbox from the stand-in Gateway state and returns its previous record.
    pub(crate) fn remove_sandbox(&self, name: &str) -> Option<(String, HashMap<String, String>)> {
        self.state.lock().unwrap().remove(name)
    }

    /// Leaves each later stream into a Sandbox without a Worker that answers.
    pub(crate) fn fail_forwards(&self, fault: ForwardFault) {
        self.faults.lock().unwrap().forward_fault = Some(fault);
    }

    /// Ends one standing stream of a running Sandbox from the side of the Gateway.
    pub(crate) fn end_stream(&self, sandbox: &str, stream: StandingStream) {
        self.ended_streams.send_modify(|ended| {
            ended.insert((stream, sandbox.to_owned()));
        });
    }

    pub(crate) fn forward_tokens(&self) -> Vec<Option<String>> {
        self.bridge_events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|event| match event {
                BridgeTokenEvent::Forward { token, .. } => Some(token.clone()),
                _ => None,
            })
            .collect()
    }

    pub(crate) fn bridge_events(&self) -> Vec<BridgeTokenEvent> {
        self.bridge_events.lock().unwrap().clone()
    }

    /// Lets the Gateway answer every later call.
    pub(crate) fn end_fault(&self) {
        self.faults.lock().unwrap().create_fault = None;
    }

    /// Inserts a late Sandbox record into Gateway inventory (without creating any Docker container).
    pub(crate) fn insert_late_sandbox(
        &self,
        name: &str,
        id: &str,
        labels: HashMap<String, String>,
    ) {
        self.state
            .lock()
            .unwrap()
            .insert(name.to_owned(), (id.to_owned(), labels));
    }
}

/// Sends one HTTP/1.1 `POST /v1.44/containers/create` to a Docker UNIX socket (for example `g.sock`).
pub(crate) async fn post_docker_container_create(
    socket_path: &std::path::Path,
    container_name: &str,
    sandbox_name: &str,
    native_id: &str,
) -> http::StatusCode {
    let stream = tokio::net::UnixStream::connect(socket_path).await.unwrap();
    let (mut sender, conn) =
        hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(stream))
            .await
            .unwrap();
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let payload = serde_json::json!({
        "Image": "openkit-worker-test",
        "Labels": {
            "openshell.ai/managed-by": "openshell",
            "openshell.ai/sandbox-name": sandbox_name,
            "openshell.ai/sandbox-id": native_id,
            "openshell.ai/isolation-role": "sandbox",
        }
    });
    let body = bytes::Bytes::from(serde_json::to_vec(&payload).unwrap());
    let req = http::Request::builder()
        .method(http::Method::POST)
        .uri(format!("/v1.44/containers/create?name={container_name}"))
        .header(http::header::HOST, "localhost")
        .header(http::header::CONTENT_TYPE, "application/json")
        .body(http_body_util::Full::new(body))
        .unwrap();
    let resp = sender.send_request(req).await.unwrap();
    let status = resp.status();
    let _ = http_body_util::BodyExt::collect(resp.into_body()).await;
    status
}

impl Drop for StockGatewayPeer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn proto_varint(mut v: usize) -> Vec<u8> {
    let mut out = Vec::new();
    while v >= 0x80 {
        out.push(((v & 0x7f) as u8) | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
    out
}

fn proto_len_field(tag: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = vec![tag];
    out.extend_from_slice(&proto_varint(payload.len()));
    out.extend_from_slice(payload);
    out
}

fn grpc_frame(payload: &[u8]) -> Vec<u8> {
    let mut frame = vec![0];
    frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    frame.extend_from_slice(payload);
    frame
}

fn encode_sandbox_response(
    id: &str,
    name: &str,
    workspace: &str,
    labels: &HashMap<String, String>,
    phase: u8,
) -> Vec<u8> {
    let mut meta = Vec::new();
    meta.extend_from_slice(&proto_len_field(0x0a, id.as_bytes()));
    meta.extend_from_slice(&proto_len_field(0x12, name.as_bytes()));
    for (k, v) in labels {
        let mut entry = proto_len_field(0x0a, k.as_bytes());
        entry.extend_from_slice(&proto_len_field(0x12, v.as_bytes()));
        meta.extend_from_slice(&proto_len_field(0x22, &entry));
    }
    meta.extend_from_slice(&proto_len_field(0x3a, workspace.as_bytes()));
    let status = [0x30, phase];
    let mut sb = proto_len_field(0x0a, &meta);
    sb.extend_from_slice(&proto_len_field(0x1a, &status));
    proto_len_field(0x0a, &sb)
}

/// How each authorization token of the Gateway begins.
const TOKEN: &str = "s6-ssh-tok-";

/// Takes the first complete gRPC message out of the received bytes.
fn take_grpc_message(pending: &mut Vec<u8>) -> Option<Vec<u8>> {
    let length = u32::from_be_bytes(pending.get(1..5)?.try_into().ok()?) as usize;
    let message = pending.get(5..5 + length)?.to_vec();
    pending.drain(..5 + length);
    Some(message)
}

fn decode_proto_strings(mut buf: &[u8]) -> Vec<(u32, Vec<u8>)> {
    let mut fields = Vec::new();
    while !buf.is_empty() {
        let mut tag: u32 = 0;
        let mut shift = 0;
        loop {
            if buf.is_empty() {
                return fields;
            }
            let b = buf[0];
            buf = &buf[1..];
            tag |= u32::from(b & 0x7f) << shift;
            if b & 0x80 == 0 {
                break;
            }
            shift += 7;
        }
        let wire = tag & 7;
        let field_num = tag >> 3;
        match wire {
            0 => {
                while !buf.is_empty() {
                    let b = buf[0];
                    buf = &buf[1..];
                    if b & 0x80 == 0 {
                        break;
                    }
                }
            }
            1 if buf.len() >= 8 => {
                buf = &buf[8..];
            }
            2 => {
                let mut len: usize = 0;
                let mut lshift = 0;
                loop {
                    if buf.is_empty() {
                        return fields;
                    }
                    let b = buf[0];
                    buf = &buf[1..];
                    len |= usize::from(b & 0x7f) << lshift;
                    if b & 0x80 == 0 {
                        break;
                    }
                    lshift += 7;
                }
                if buf.len() < len {
                    return fields;
                }
                fields.push((field_num, buf[..len].to_vec()));
                buf = &buf[len..];
            }
            5 if buf.len() >= 4 => {
                buf = &buf[4..];
            }
            _ => break,
        }
    }
    fields
}

/// Decodes `TcpForwardInit.sandbox` (field 1) and `TcpForwardInit.authorization_token` (field 7) from a `TcpForwardFrame` (field 1 = `init`).
fn decode_forward_tcp_init(frame: &[u8]) -> (String, Option<String>) {
    let init_fields = decode_proto_strings(frame)
        .into_iter()
        .find(|(field, _)| *field == 1)
        .map(|(_, bytes)| decode_proto_strings(&bytes))
        .unwrap_or_default();
    let sandbox = init_fields
        .iter()
        .rev()
        .find(|(field, _)| *field == 1)
        .map(|(_, bytes)| String::from_utf8_lossy(bytes).into_owned())
        .unwrap_or_default();
    let token = init_fields
        .iter()
        .rev()
        .find(|(field, _)| *field == 7)
        .map(|(_, bytes)| String::from_utf8_lossy(bytes).into_owned())
        .filter(|value| !value.is_empty());
    (sandbox, token)
}

pub(super) async fn start_stock_gateway_peer(
    faults: GatewayFaultConfig,
) -> (openshell_sdk::OpenShellClient, StockGatewayPeer) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let calls = Arc::new(Mutex::new(Vec::new()));
    let health_notify = Arc::new(tokio::sync::Notify::new());
    let bridge_events = Arc::new(Mutex::new(Vec::new()));
    let (ended_streams, ended_rx) = tokio::sync::watch::channel(HashSet::new());
    let answered_polls = Arc::new(AtomicU64::new(0));
    let faults = Arc::new(Mutex::new(faults));
    let exec_stream_alive = Arc::new(AtomicBool::new(false));
    let forward_stream_closed = Arc::new(AtomicBool::new(false));

    let calls_ref = Arc::clone(&calls);
    let health_notify_ref = Arc::clone(&health_notify);
    let bridge_events_ref = Arc::clone(&bridge_events);
    let answered_ref = Arc::clone(&answered_polls);
    let faults_ref = Arc::clone(&faults);
    let exec_alive_ref = Arc::clone(&exec_stream_alive);
    let fwd_closed_ref = Arc::clone(&forward_stream_closed);

    let state: Arc<Mutex<HashMap<String, LiveSandboxRecord>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let state_peer = Arc::clone(&state);
    let next_id = Arc::new(AtomicU64::new(1));
    let next_tok = Arc::new(AtomicU64::new(1));

    let task = tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let calls_conn = Arc::clone(&calls_ref);
            let health_notify_conn = Arc::clone(&health_notify_ref);
            let bridge_events_conn = Arc::clone(&bridge_events_ref);
            let ended_conn = ended_rx.clone();
            let answered_conn = Arc::clone(&answered_ref);
            let faults_conn = Arc::clone(&faults_ref);
            let exec_alive_conn = Arc::clone(&exec_alive_ref);
            let fwd_closed_conn = Arc::clone(&fwd_closed_ref);
            let state_conn = Arc::clone(&state);
            let next_id_conn = Arc::clone(&next_id);
            let next_tok_conn = Arc::clone(&next_tok);
            tokio::spawn(async move {
                let mut builder = h2::server::Builder::new();
                builder
                    .initial_connection_window_size(1024 * 1024)
                    .initial_window_size(1024 * 1024);
                let Ok(mut conn) = builder.handshake(socket).await else {
                    return;
                };
                while let Some(Ok((req, mut respond))) = conn.accept().await {
                    let method = req.uri().path().rsplit('/').next().unwrap_or("").to_owned();
                    let calls_req = Arc::clone(&calls_conn);
                    let health_notify_req = Arc::clone(&health_notify_conn);
                    let bridge_events_req = Arc::clone(&bridge_events_conn);
                    let mut ended_req = ended_conn.clone();
                    let answered_req = Arc::clone(&answered_conn);
                    let faults_req = Arc::clone(&faults_conn);
                    let exec_alive_req = Arc::clone(&exec_alive_conn);
                    let fwd_closed_req = Arc::clone(&fwd_closed_conn);
                    let state_req = Arc::clone(&state_conn);
                    let next_id_req = Arc::clone(&next_id_conn);
                    let next_tok_req = Arc::clone(&next_tok_conn);
                    tokio::spawn(async move {
                        if method == "ExecSandbox" {
                            let mut body = req.into_body();
                            let mut raw = Vec::new();
                            while let Some(Ok(chunk)) = body.data().await {
                                let _ = body.flow_control().release_capacity(chunk.len());
                                raw.extend_from_slice(&chunk);
                            }
                            let msg = if raw.len() >= 5 { &raw[5..] } else { &[][..] };
                            let top = decode_proto_strings(msg);
                            let name = top
                                .iter()
                                .find(|(f, _)| *f == 1)
                                .map(|(_, v)| String::from_utf8_lossy(v).into_owned())
                                .unwrap_or_default();
                            calls_req
                                .lock()
                                .unwrap()
                                .push((method, name.clone(), HashMap::new()));
                            let Ok(mut stream) = respond.send_response(
                                http::Response::builder()
                                    .status(200)
                                    .header("content-type", "application/grpc")
                                    .body(())
                                    .unwrap(),
                                false,
                            ) else {
                                return;
                            };
                            exec_alive_req.store(true, Ordering::SeqCst);
                            let stdout_event =
                                proto_len_field(0x0a, &proto_len_field(0x0a, WORKER_ENTRY_MARKER));
                            let _ = stream
                                .send_data(bytes::Bytes::from(grpc_frame(&stdout_event)), false);
                            // Keep the ExecSandbox stream open like a live worker-shim until client closes/resets.
                            let ended = tokio::select! {
                                _ = std::future::poll_fn(|cx| stream.poll_reset(cx)) => false,
                                _ = ended_req.wait_for(|ended| {
                                    ended.contains(&(StandingStream::Response, name.clone()))
                                }) => true,
                            };
                            if ended {
                                let mut trailers = http::HeaderMap::new();
                                trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
                                let _ = stream.send_trailers(trailers);
                            }
                            exec_alive_req.store(false, Ordering::SeqCst);
                            return;
                        }
                        if method == "ForwardTcp" {
                            let mut body = req.into_body();
                            // The first message names the Sandbox and carries the authorization token.
                            let mut pending = Vec::<u8>::new();
                            let init = loop {
                                if let Some(init) = take_grpc_message(&mut pending) {
                                    break init;
                                }
                                let Some(Ok(chunk)) = body.data().await else {
                                    return;
                                };
                                let _ = body.flow_control().release_capacity(chunk.len());
                                pending.extend_from_slice(&chunk);
                            };
                            let (name, token) = decode_forward_tcp_init(&init);
                            bridge_events_req
                                .lock()
                                .unwrap()
                                .push(BridgeTokenEvent::Forward {
                                    sandbox: name.clone(),
                                    token,
                                });
                            calls_req
                                .lock()
                                .unwrap()
                                .push((method, name.clone(), HashMap::new()));
                            let (worker_poll, forward_fault) = {
                                let faults = faults_req.lock().unwrap();
                                (faults.worker_poll.clone(), faults.forward_fault)
                            };
                            if forward_fault == Some(ForwardFault::Refused) {
                                let _ = respond.send_response(
                                    http::Response::builder()
                                        .status(200)
                                        .header("content-type", "application/grpc")
                                        .header("grpc-status", "14")
                                        .body(())
                                        .unwrap(),
                                    true,
                                );
                                return;
                            }
                            let worker_poll = worker_poll.filter(|_| forward_fault.is_none());
                            let Ok(mut stream) = respond.send_response(
                                http::Response::builder()
                                    .status(200)
                                    .header("content-type", "application/grpc")
                                    .body(())
                                    .unwrap(),
                                false,
                            ) else {
                                return;
                            };
                            let (relay_side, shim_side) = tokio::io::duplex(64 * 1024);
                            let (mut relay_read, mut relay_write) = tokio::io::split(relay_side);
                            // Pump nested shim bytes into gRPC TcpForwardFrame::data (field 2 = 0x12).
                            let writer_task = tokio::spawn(async move {
                                let mut buf = [0_u8; 8192];
                                loop {
                                    match relay_read.read(&mut buf).await {
                                        Ok(0) | Err(_) => break,
                                        Ok(n) => {
                                            let frame = proto_len_field(0x12, &buf[..n]);
                                            let raw = bytes::Bytes::from(grpc_frame(&frame));
                                            let mut off = 0;
                                            while off < raw.len() {
                                                stream.reserve_capacity(raw.len() - off);
                                                let Some(Ok(cap)) = std::future::poll_fn(|cx| {
                                                    stream.poll_capacity(cx)
                                                })
                                                .await
                                                else {
                                                    return;
                                                };
                                                let take = cap.min(raw.len() - off);
                                                if stream
                                                    .send_data(raw.slice(off..off + take), false)
                                                    .is_err()
                                                {
                                                    return;
                                                }
                                                off += take;
                                            }
                                        }
                                    }
                                }
                            });
                            // The Worker polls over nested H2, also after a poll without an answer.
                            let shim_task = worker_poll.map(|payload| {
                                tokio::spawn(async move {
                                    let (mut send_req, conn) =
                                        match h2::client::handshake(shim_side).await {
                                            Ok(pair) => pair,
                                            Err(err) => {
                                                eprintln!("s6-gw: nested h2 handshake err={err}");
                                                return;
                                            }
                                        };
                                    let driver = tokio::spawn(async move {
                                        let _ = conn.await;
                                    });
                                    while !driver.is_finished() {
                                        let request = http::Request::builder()
                                            .method(http::Method::POST)
                                            .uri("http://sandbox-integration:80/worker-control/harness/poll")
                                            .header("content-type", "application/json")
                                            .body(())
                                            .unwrap();
                                        if let Ok((response, mut send_stream)) =
                                            send_req.send_request(request, false)
                                        {
                                            let _ = send_stream.send_data(payload.clone(), true);
                                            if let Ok(response) = response.await
                                                && response.status().is_success()
                                            {
                                                answered_req.fetch_add(1, Ordering::SeqCst);
                                            }
                                        }
                                        tokio::time::sleep(Duration::from_millis(20)).await;
                                    }
                                    // Keep nested H2 bridge open until NanoHost closes ForwardTcp on bridge.close.
                                    let _ = driver.await;
                                })
                            });
                            loop {
                                while let Some(msg) = take_grpc_message(&mut pending) {
                                    for (field, val) in decode_proto_strings(&msg) {
                                        if field == 2 {
                                            let _ = relay_write.write_all(&val).await;
                                        }
                                    }
                                }
                                let chunk = tokio::select! {
                                    chunk = body.data() => chunk,
                                    _ = ended_req.wait_for(|ended| {
                                        ended.contains(&(StandingStream::Route, name.clone()))
                                    }) => None,
                                };
                                let Some(Ok(chunk)) = chunk else {
                                    break;
                                };
                                let _ = body.flow_control().release_capacity(chunk.len());
                                pending.extend_from_slice(&chunk);
                            }
                            fwd_closed_req.store(true, Ordering::SeqCst);
                            drop(relay_write);
                            if let Some(t) = shim_task {
                                t.abort();
                            }
                            writer_task.abort();
                            return;
                        }

                        let mut body = req.into_body();
                        let mut raw = Vec::new();
                        while let Some(Ok(chunk)) = body.data().await {
                            let _ = body.flow_control().release_capacity(chunk.len());
                            raw.extend_from_slice(&chunk);
                        }
                        let msg = if raw.len() >= 5 { &raw[5..] } else { &[][..] };
                        let top = decode_proto_strings(msg);
                        let name_tag = if method == "CreateSandbox" { 2 } else { 1 };
                        let name = top
                            .iter()
                            .find(|(f, _)| *f == name_tag)
                            .map(|(_, v)| String::from_utf8_lossy(v).into_owned())
                            .unwrap_or_default();
                        let mut labels = HashMap::new();
                        for (f, v) in &top {
                            if *f == 3 && method == "CreateSandbox" {
                                let entry = decode_proto_strings(v);
                                let k = entry
                                    .iter()
                                    .find(|(ef, _)| *ef == 1)
                                    .map(|(_, ev)| String::from_utf8_lossy(ev).into_owned())
                                    .unwrap_or_default();
                                let val = entry
                                    .iter()
                                    .find(|(ef, _)| *ef == 2)
                                    .map(|(_, ev)| String::from_utf8_lossy(ev).into_owned())
                                    .unwrap_or_default();
                                if !k.is_empty() {
                                    labels.insert(k, val);
                                }
                            }
                        }
                        calls_req.lock().unwrap().push((
                            method.clone(),
                            name.clone(),
                            labels.clone(),
                        ));
                        if method == "Health" {
                            health_notify_req.notify_waiters();
                        }
                        let (create_fault, health_mode) = {
                            let guard = faults_req.lock().unwrap();
                            (guard.create_fault.clone(), guard.health_mode.clone())
                        };
                        let fault_of_this = create_fault
                            .as_ref()
                            .filter(|(sandbox, _)| *sandbox == name)
                            .map(|(_, fault)| fault.clone());
                        let (grpc_status, payload) = match method.as_str() {
                            "Health" => match health_mode {
                                HealthMode::Silent => {
                                    let _ = std::future::poll_fn(|cx| respond.poll_reset(cx)).await;
                                    return;
                                }
                                HealthMode::Refused => ("14", Vec::new()),
                                HealthMode::NotServing => {
                                    let version =
                                        crate::contract::Contract::version().unwrap_or_default();
                                    let mut out = vec![0x08, 3];
                                    out.extend_from_slice(&proto_len_field(
                                        0x12,
                                        version.as_bytes(),
                                    ));
                                    ("0", out)
                                }
                                HealthMode::WrongVersion(version) => {
                                    let mut out = vec![0x08, 1];
                                    out.extend_from_slice(&proto_len_field(
                                        0x12,
                                        version.as_bytes(),
                                    ));
                                    ("0", out)
                                }
                                HealthMode::Healthy => {
                                    let version =
                                        crate::contract::Contract::version().unwrap_or_default();
                                    let mut out = vec![0x08, 1];
                                    out.extend_from_slice(&proto_len_field(
                                        0x12,
                                        version.as_bytes(),
                                    ));
                                    ("0", out)
                                }
                            },
                            "CreateSandbox"
                                if fault_of_this == Some(CreateFault::RefusedThenUnlisted) =>
                            {
                                ("3", Vec::new())
                            }
                            "CreateSandbox" if fault_of_this == Some(CreateFault::NeverShown) => {
                                respond.send_reset(h2::Reason::INTERNAL_ERROR);
                                return;
                            }
                            "CreateSandbox" if fault_of_this == Some(CreateFault::HangCreate) => {
                                std::future::pending::<()>().await;
                                return;
                            }
                            "CreateSandbox"
                                if matches!(
                                    fault_of_this,
                                    Some(CreateFault::NeverShownWithContainer { .. })
                                ) =>
                            {
                                if let Some(CreateFault::NeverShownWithContainer {
                                    ingress_socket,
                                    native_id,
                                }) = fault_of_this.clone()
                                {
                                    let _ = post_docker_container_create(
                                        &ingress_socket,
                                        "sbx-open-ctr",
                                        &name,
                                        &native_id,
                                    )
                                    .await;
                                }
                                respond.send_reset(h2::Reason::INTERNAL_ERROR);
                                return;
                            }
                            "CreateSandbox"
                                if matches!(
                                    fault_of_this,
                                    Some(CreateFault::ConflictingNativeId { .. })
                                ) =>
                            {
                                if let Some(CreateFault::ConflictingNativeId {
                                    ingress_socket,
                                    ingress_native_id,
                                    gateway_native_id,
                                }) = fault_of_this.clone()
                                {
                                    let _ = post_docker_container_create(
                                        &ingress_socket,
                                        "sbx-conflict-ctr",
                                        &name,
                                        &ingress_native_id,
                                    )
                                    .await;
                                    state_req
                                        .lock()
                                        .unwrap()
                                        .insert(name.clone(), (gateway_native_id, labels.clone()));
                                }
                                respond.send_reset(h2::Reason::INTERNAL_ERROR);
                                return;
                            }
                            "ListSandboxes"
                                if create_fault.as_ref().is_some_and(|(_, fault)| {
                                    *fault == CreateFault::RefusedThenUnlisted
                                }) && calls_req
                                    .lock()
                                    .unwrap()
                                    .iter()
                                    .filter(|(called, ..)| called == "ListSandboxes")
                                    .count()
                                    > 1 =>
                            {
                                ("14", Vec::new())
                            }
                            "CreateSandbox" => {
                                let id = format!(
                                    "native-{}",
                                    next_id_req.fetch_add(1, Ordering::SeqCst)
                                );
                                state_req
                                    .lock()
                                    .unwrap()
                                    .insert(name.clone(), (id.clone(), labels.clone()));
                                if fault_of_this == Some(CreateFault::AnswerLost) {
                                    respond.send_reset(h2::Reason::INTERNAL_ERROR);
                                    return;
                                }
                                (
                                    "0",
                                    encode_sandbox_response(&id, &name, "default", &labels, 1),
                                )
                            }
                            "GetSandbox" => {
                                let guard = state_req.lock().unwrap();
                                if let Some((id, labels)) = guard.get(&name) {
                                    let faults = faults_req.lock().unwrap();
                                    let foreign = faults
                                        .foreign_ready
                                        .as_ref()
                                        .filter(|(sandbox, _)| *sandbox == name)
                                        .map(|(_, foreign)| *foreign);
                                    let (id, shown) = match foreign {
                                        Some(ForeignReady::NativeId) => {
                                            ("foreign-native-999", name.as_str())
                                        }
                                        Some(ForeignReady::Name) => (id.as_str(), "nh-foreign"),
                                        None => (id.as_str(), name.as_str()),
                                    };
                                    // The phases of `openshell.proto`: 1 in creation, 2 ready, 3 error.
                                    let phase = match fault_of_this {
                                        Some(CreateFault::NeverReady) => 1,
                                        Some(CreateFault::SandboxError) => 3,
                                        _ => 2,
                                    };
                                    (
                                        "0",
                                        encode_sandbox_response(
                                            id, shown, "default", labels, phase,
                                        ),
                                    )
                                } else {
                                    ("5", Vec::new())
                                }
                            }
                            "DeleteSandbox" => {
                                if let Some((id, _)) = state_req.lock().unwrap().remove(&name) {
                                    let mut del = vec![0x10, 0x01];
                                    del.extend_from_slice(&proto_len_field(0x1a, id.as_bytes()));
                                    ("0", del)
                                } else {
                                    ("5", Vec::new())
                                }
                            }
                            "ListSandboxes" => {
                                let guard = state_req.lock().unwrap();
                                let mut out = Vec::new();
                                for (sbx_name, (id, labels)) in guard.iter() {
                                    out.extend_from_slice(&encode_sandbox_response(
                                        id, sbx_name, "default", labels, 2,
                                    ));
                                }
                                ("0", out)
                            }
                            "CreateSshSession" => {
                                let id = state_req
                                    .lock()
                                    .unwrap()
                                    .get(&name)
                                    .map(|(id, _)| id.clone())
                                    .unwrap_or_else(|| "missing".into());
                                let tok = format!(
                                    "{TOKEN}{}",
                                    next_tok_req.fetch_add(1, Ordering::SeqCst)
                                );
                                bridge_events_req
                                    .lock()
                                    .unwrap()
                                    .push(BridgeTokenEvent::Issued {
                                        sandbox: name.clone(),
                                        token: tok.clone(),
                                    });
                                let mut out = proto_len_field(0x0a, id.as_bytes());
                                out.extend_from_slice(&proto_len_field(0x12, tok.as_bytes()));
                                ("0", out)
                            }
                            "RevokeSshSession" => {
                                bridge_events_req
                                    .lock()
                                    .unwrap()
                                    .push(BridgeTokenEvent::Revoked {
                                        token: name.clone(),
                                    });
                                ("0", vec![0x10, 0x01])
                            }
                            _ => ("12", Vec::new()),
                        };
                        if grpc_status != "0" {
                            let _ = respond.send_response(
                                http::Response::builder()
                                    .status(200)
                                    .header("content-type", "application/grpc")
                                    .header("grpc-status", grpc_status)
                                    .body(())
                                    .unwrap(),
                                true,
                            );
                        } else if let Ok(mut stream) = respond.send_response(
                            http::Response::builder()
                                .status(200)
                                .header("content-type", "application/grpc")
                                .body(())
                                .unwrap(),
                            false,
                        ) {
                            let _ =
                                stream.send_data(bytes::Bytes::from(grpc_frame(&payload)), false);
                            let mut trailers = http::HeaderMap::new();
                            trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
                            let _ = stream.send_trailers(trailers);
                        }
                    });
                }
            });
        }
    });
    let channel = tonic::transport::Endpoint::from_shared(format!("http://{addr}"))
        .unwrap()
        .connect()
        .await
        .unwrap();
    (
        openshell_sdk::OpenShellClient::from_parts(
            channel,
            openshell_sdk::EdgeAuthInterceptor::noop(),
        ),
        StockGatewayPeer {
            task,
            endpoint: format!("http://{addr}"),
            calls,
            health_notify,
            bridge_events,
            ended_streams,
            answered_polls,
            exec_stream_alive,
            forward_stream_closed,
            faults,
            state: state_peer,
        },
    )
}

/// Each step is a complete desired snapshot. Observe the deciding status in
/// the next inventory, never infer completion from having sent the response.
struct Step {
    objects: Vec<Value>,
    id: &'static str,
    expect: &'static str,
    observed: Option<Box<dyn Fn() + Send>>,
}

fn step(objects: Vec<Value>, id: &'static str, expect: &'static str) -> Step {
    Step {
        objects,
        id,
        expect,
        observed: None,
    }
}

fn standing(create: Value, epoch: &str) -> Value {
    let open = open_bridge_command_for(
        create["incarnationId"].as_str().unwrap(),
        create["storage"]["attachmentGeneration"].as_u64().unwrap(),
        "integration-binding-w2-1",
        "sandbox-binding-w2-1",
    );
    let close = close_bridge_command_for(&create);
    let mut object = sandbox_object(create, epoch);
    let spec = &mut object["spec"];
    spec["bridgeOpenRequestId"] = open["requestId"].clone();
    spec["bridgeCloseRequestId"] = close["requestId"].clone();
    spec["sandboxBindingRef"] = open["sandboxBindingRef"].clone();
    spec["sandboxIntegrationBindingRef"] = open["sandboxIntegrationBindingRef"].clone();
    object
}

/// Prepares one Sandbox with a Worker that polls Core, and the Gateway that runs it.
///
/// Returns the object that Core wants, the ID of a Create that never ran, and the Gateway.
pub(crate) async fn sandbox_with_polling_worker(
    coordinator: &mut EpochCoordinator,
    root: &std::path::Path,
) -> (Value, String, StockGatewayPeer) {
    coordinator.fixture_storage_layout = Some(stored_layout());
    test_store(&root.join("volumes"))
        .release_writer(&WriterAbsenceProof::fixture(Some("sandbox-one")))
        .unwrap();
    let poll = json!({
        "schemaVersion": 2,
        "releaseIdentity": {"sourceCommit": "a".repeat(40), "releaseTag": null}
    });
    let (sdk, gateway) = start_stock_gateway_peer(GatewayFaultConfig {
        worker_poll: Some(poll.to_string().into()),
        ..Default::default()
    })
    .await;
    coordinator.fixture_gateway(sdk);
    let create = create_command_for(coordinator, VECTOR_SBXI, VECTOR_SBXI, 1, "storage-one", 2);
    let unused = create_command_for(coordinator, VECTOR_SBXI, VECTOR_SBXI, 2, "storage-one", 2);
    let unused_id = unused["requestId"].as_str().unwrap().to_owned();
    assert_ne!(create["requestId"], unused_id);
    (
        standing(create, coordinator.physical_epoch()),
        unused_id,
        gateway,
    )
}

/// Prepares a second Sandbox on the same Host, with its own files. Returns the object that Core
/// wants, and the name of the Sandbox at the Gateway.
pub(crate) fn second_sandbox(
    coordinator: &mut EpochCoordinator,
    root: &std::path::Path,
) -> (Value, String) {
    let name = crate::contract::sandbox_name(INCARNATION).unwrap();
    let mut volumes = test_store(&root.join("volumes"));
    stored_association(&volumes, "storage-two", "sandbox-two", 1);
    volumes
        .release_writer(&WriterAbsenceProof::fixture(Some("sandbox-two")))
        .unwrap();
    let create = create_command_for(coordinator, INCARNATION, INCARNATION, 3, "storage-two", 2);
    (standing(create, coordinator.physical_epoch()), name)
}

/// Prepares a third Sandbox on the same Host targeting the same `storage-two` Volume (generation 3).
pub(crate) fn third_sandbox_on_storage_two(coordinator: &EpochCoordinator) -> (Value, String) {
    let third_id = "sbxi_019af584-0000-7abc-8123-000000000003";
    let name = crate::contract::sandbox_name(third_id).unwrap();
    let create = create_command_for(coordinator, third_id, third_id, 4, "storage-two", 3);
    (standing(create, coordinator.physical_epoch()), name)
}

/// Returns the mounted target directory of `storage-two` inside `volumes_root`.
pub(crate) fn storage_two_target_dir(volumes_root: &Path) -> std::path::PathBuf {
    let assoc_dir = std::fs::read_dir(volumes_root)
        .unwrap()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .find(|dir| {
            std::fs::read_to_string(dir.join("identity.json"))
                .ok()
                .and_then(|text| serde_json::from_str::<Value>(&text).ok())
                .is_some_and(|meta| meta["storageRef"] == "storage-two")
        })
        .expect("storage-two association directory");
    std::fs::read_dir(assoc_dir.join("volumes"))
        .unwrap()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .find(|path| path.is_dir())
        .expect("storage-two mounted target directory")
}

/// Starts a `CorePeer` serving `/worker-control/harness/poll` (204) and `/collect-checks` with `collect_checks_reply`, and binds it to `coordinator.outer_route_projection()`.
pub(crate) async fn bind_collect_poll_peer(
    coordinator: &EpochCoordinator,
    collect_checks_reply: Value,
) -> (
    CorePeer,
    tokio::task::JoinHandle<()>,
    crate::session::SessionSender,
) {
    let peer = CorePeer::start(move |seen, _| {
        if seen.path.ends_with("/worker-control/harness/poll") {
            Reply::Status(204)
        } else if seen.path.ends_with("/collect-checks") {
            Reply::Json(collect_checks_reply.clone())
        } else {
            Reply::Status(404)
        }
    })
    .await;
    let authority = peer.url.strip_prefix("http://").unwrap().to_owned();
    let stream = tokio::net::TcpStream::connect(&authority).await.unwrap();
    let (send_req, conn) = h2::client::handshake(stream).await.unwrap();
    let session_sender = crate::session::SessionSender::for_test(send_req.clone());
    let driver = tokio::spawn(async move {
        let _ = conn.await;
    });
    let bound = coordinator.outer_route_projection().bind_transport(
        1,
        &peer.url,
        Arc::new(AtomicU64::new(0)),
        crate::exec_core::EpochCancelToken::new(),
        move |req, eos| {
            let client = send_req.clone();
            async move {
                let mut ready = client.ready().await.map_err(|_| "not ready")?;
                ready.send_request(req, eos).map_err(|_| "send failed")
            }
        },
    );
    assert!(bound);
    (peer, driver, session_sender)
}

/// Runs one live `TransferCollectWorkerDeps::run_attempt` (`run_transfer_collect_attempt`) through `AttemptRuntime` for the given `SandboxFacts`, optional `sandbox_facts` override, and provider views.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_live_collect_attempt(
    coordinator: &EpochCoordinator,
    poll_peer: &CorePeer,
    session_sender: &crate::session::SessionSender,
    spec_facts: &SandboxFacts,
    req_id: String,
    attempt_num: u64,
    scan_root: std::path::PathBuf,
    sandbox_facts: Option<SandboxFacts>,
    provider_views: Vec<crate::exec_core::RevocableView>,
) -> AttemptExitNotice {
    let deps = crate::workers::TransferCollectWorkerDeps::for_session(
        coordinator.openshell_client_handle(),
        coordinator.physical_epoch().to_owned(),
        coordinator.docker_socket_path().to_path_buf(),
        coordinator.persistent_volumes_handle(),
        scan_root,
        Some((poll_peer.url.as_str(), session_sender)),
    );
    let spec = json!({
        "operation": "collect",
        "incarnationId": spec_facts.incarnation_id,
        "sandboxId": spec_facts.sandbox_id,
        "mode": "baseline",
        "storageRef": spec_facts.storage.storage_ref,
        "scopeDigest": spec_facts.storage.scope_digest,
        "attachmentGeneration": spec_facts.storage.attachment_generation,
        "workSlot": "slotA",
        "collectionId": "col-live-proof",
        "acceptedBase": null,
        "lastCaptured": null,
        "attemptNonce": format!("nonce-{req_id}"),
        "hasCredentialChecks": true
    });
    let clock: Arc<dyn Clock> = Arc::new(SystemClock::new());
    let ctx = crate::exec_core::ExecCtx::bind(
        crate::exec_core::AttemptId::for_test(attempt_num),
        crate::exec_core::OwnerBudget::new(10_000, None, None),
        clock.now(),
        clock,
        crate::exec_core::AttemptCancelHandle::new(),
        crate::exec_core::EpochCancelToken::new(),
    );
    let grant = AttemptGrant::for_unit_test(
        crate::exec_core::AttemptKey::new(
            req_id,
            crate::exec_core::AttemptId::for_test(attempt_num),
        ),
        HostObjectKind::Transfer,
        AttemptOp::StartObject,
        spec,
        ctx,
        sandbox_facts,
    );
    let mut loans = crate::exec_core::test_points::empty_loans_for_test();
    loans.provider_secret_views = provider_views;
    let (runtime, mut exit_rx, reaper_rx) =
        crate::exec_core::AttemptRuntime::new(crate::exec_core::LaneConfig::new(1, 1));
    runtime.spawn_reaper(reaper_rx);
    assert!(matches!(
        runtime.spawn(grant, loans, move |g, l, h| deps.run_attempt(g, l, h)),
        crate::exec_core::SpawnOutcome::Registered { .. }
    ));
    tokio::time::timeout(Duration::from_secs(15), exit_rx.recv())
        .await
        .expect("collect attempt must finish")
        .expect("exit notice")
}
