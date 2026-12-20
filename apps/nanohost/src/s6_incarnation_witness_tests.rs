//! S6 Host incarnation ownership and exact-stop witnesses (M8).
//!
//! Governing specification: S6 incarnation ownership and exact-stop invariants (W1-W10).
//! Deterministic witnesses (W1, W2, W3, W6, W10) run under normal `cargo test`.
//! Physical witnesses (`*_lab_*`) require `OPENKIT_S6_PHYSICAL_LAB=1` and execute inside an
//! isolated `unshare --mount --propagation private --net --pid --fork --mount-proc` lab with
//! `before` / `ready` / `teardown` host `mountinfo`, route, and resolver SHA-256 guards.

use std::collections::HashMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

use crate::contract::{BoundAddress, IncarnationRow, ProviderScope};
use crate::contract::{StorageAttachmentRequest, StorageTargetBinding};
use crate::durable_store::tests::{stored_association, stored_layout, test_store};
use crate::epoch_runtime::EpochCoordinator;
use crate::epoch_runtime::tests::on_create_fixture_stack;
use crate::exec_core::WriterAbsenceProof;

#[cfg(target_os = "linux")]
#[path = "s6_physical_lab_tests.rs"]
mod s6_physical_lab_tests;

const VECTOR_SBXI: &str = "sbxi_019af584-1234-7abc-8123-456789abcdef";
const VECTOR_NH_NAME: &str = "nh-keplbp5c6sa3ohuf";
const SECOND_SBXI: &str = "sbxi_019af584-1234-7abc-8123-456789abcdee";
const EPOCH_ONE: &str = "hepoch_019af584-8888-7abc-8123-456789abcdef";
const WORKER_ENTRY_MARKER: &[u8] = b"OPENKIT_WORKER_SHIM_ENTRY_V1\n";

/// R0-P11, Fault Tolerance: an older-Epoch Delete has no effect on the current writer.
#[test]
fn older_epoch_delete_on_a_successor_fails_without_effect() {
    // The scripted Host session needs the large fixture stack, as in the other session witnesses.
    on_create_fixture_stack(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()
            .unwrap()
            .block_on(older_epoch_delete_on_a_successor_body());
    });
}

async fn older_epoch_delete_on_a_successor_body() {
    const ORIGIN: &str = "hepoch_019af583-ffff-7abc-8123-456789abcdef";

    let root = S6Root::new("older-epoch-delete-no-effect");
    let (mut coordinator, worktree) =
        EpochCoordinator::collection_fixture_for(&root.0, VECTOR_NH_NAME);
    // A live member monitor, as in the other Host session witnesses; otherwise readiness fails.
    coordinator.fixture_invalidation_reports(&root.0);
    let retained = worktree.join("retained.txt");
    let bytes = b"keep the current writer's bytes\n";
    fs::write(&retained, bytes).unwrap();
    let create = create_command_for(&coordinator, VECTOR_SBXI, VECTOR_SBXI, 1, "storage-one", 1);
    let object = absent(standing(create, ORIGIN));
    let before = coordinator.inspect_storage("storage-one", 1);
    assert!(before["attachment"].is_object());
    let (outcome, readiness, results, _) = run_plan(
        &root,
        coordinator,
        vec![step(vec![object], VECTOR_SBXI, "stopped")],
        Duration::from_secs(5),
    )
    .await;
    assert!(
        outcome.is_ok(),
        "wrong-Epoch Delete must not fault the successor: {outcome:?}"
    );
    assert_ne!(readiness[0]["physicalEpoch"].as_str().unwrap(), ORIGIN);
    assert_eq!(results.len(), 1);
    // Core has not approved the predecessor's close and successor's Ready.
    // Different Epoch IDs alone cannot prove absence.
    let result = &results[0];
    assert_eq!(result["phase"], "unknown");
    assert_eq!(result["what"], "prior_epoch_absence_unproved");
    assert_eq!(result["inspection"], "epoch_replacement_required");
    assert!(
        result.get("proof").is_none(),
        "Host supplied a replacement proof"
    );
    // Free-space counters are shared with other processes; compare only owned facts.
    let after = test_store(&root.0.join("volumes")).inspect("storage-one", 1);
    for field in [
        "state",
        "scopeDigest",
        "layoutDigest",
        "attachment",
        "targets",
    ] {
        assert_eq!(
            after[field], before[field],
            "wrong-Epoch Delete changed {field}"
        );
    }
    assert_eq!(fs::read(retained).unwrap().as_slice(), bytes);
}

static NEXT_S6_ROOT: AtomicU64 = AtomicU64::new(0);

pub(super) struct S6Root(pub(super) PathBuf);

impl S6Root {
    pub(super) fn new(tag: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "nanohost-s6-{tag}-{}-{}",
            std::process::id(),
            NEXT_S6_ROOT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&root).unwrap();
        Self(root)
    }
}

impl Drop for S6Root {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Derives the authoritative v1 `nh-` name through `BoundAddress` without duplicating its hash.
pub(super) fn v1_address_for(sbxi: &str) -> String {
    let scope = ProviderScope {
        gateway: "s6-witness-gateway",
        workspace: "default",
        host_epoch: EPOCH_ONE,
    };
    let mut rows = [IncarnationRow {
        scope,
        incarnation: sbxi,
        mapping_version: 1,
        create_intent: "s6-address-derivation",
        native_id: None,
        attachment_generation: 1,
        stopped: false,
    }];
    BoundAddress::from_rows(scope, &mut rows, sbxi)
        .unwrap()
        .name()
        .to_owned()
}

/// Serializes canonical JSON in UTF-16 code-unit key order, matching Core `stableNanoHostEffectJson`.
pub(super) fn canonical_effect_json(value: &Value) -> String {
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
        other => serde_json::to_string(other).unwrap(),
    }
}

pub(super) fn effect_request_id(operation: &str, input: &Value) -> String {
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

pub(super) fn create_command_for(
    coordinator: &EpochCoordinator,
    incarnation_id: &str,
    sandbox_id: &str,
    attempt_seq: u64,
    storage_ref: &str,
    generation: u64,
) -> Value {
    let fixture: Value =
        serde_json::from_str(include_str!("core-effect-command-fixture.json")).unwrap();
    let mut input = fixture
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["kind"] == "sandbox.create")
        .unwrap()["command"]
        .clone();
    let scope_digest = coordinator
        .inspect_storage(storage_ref, 1)
        .get("scopeDigest")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| format!("sha256:{}", "b".repeat(64)));
    let package_snapshot_id = format!("aepsnap_s6_{attempt_seq}");
    let obj = input.as_object_mut().unwrap();
    obj.remove("requestId");
    if coordinator.has_s0_docker() {
        obj.insert(
            "imageDigest".into(),
            json!(s6_physical_lab_tests::WORKER_IMAGE_ID),
        );
    }
    obj.insert("credentialBindings".into(), json!([]));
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

#[derive(Default)]
pub(super) struct GatewayFaultConfig {
    /// Return a foreign native ID while proving readiness for this original.
    pub(super) foreign_ready: Option<String>,
    /// If true, `ForwardTcp` sends the first authenticated shim `/worker-control/harness/poll` over nested H2.
    pub(super) drive_initial_shim_poll: bool,
    initial_poll_body: Option<bytes::Bytes>,
}

type GatewayCallRecord = (String, String, HashMap<String, String>);
type LiveSandboxRecord = (String, HashMap<String, String>);

/// Stock OpenShell gRPC protocol peer supporting Create/Get/List/Delete/Exec/SSH/ForwardTcp.
pub(super) struct StockGatewayPeer {
    pub(super) task: tokio::task::JoinHandle<()>,
    pub(super) calls: Arc<Mutex<Vec<GatewayCallRecord>>>,
    pub(super) revoked_tokens: Arc<Mutex<Vec<String>>>,
    pub(super) initial_shim_poll_status: Arc<Mutex<Option<u16>>>,

    pub(super) exec_stream_alive: Arc<AtomicBool>,
    pub(super) forward_stream_closed: Arc<AtomicBool>,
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

pub(super) async fn start_stock_gateway_peer(
    faults: GatewayFaultConfig,
) -> (openshell_sdk::OpenShellClient, StockGatewayPeer) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let calls = Arc::new(Mutex::new(Vec::new()));
    let revoked_tokens = Arc::new(Mutex::new(Vec::new()));
    let initial_shim_poll_status = Arc::new(Mutex::new(None));
    let faults = Arc::new(Mutex::new(faults));
    let exec_stream_alive = Arc::new(AtomicBool::new(false));
    let forward_stream_closed = Arc::new(AtomicBool::new(false));

    let calls_ref = Arc::clone(&calls);
    let revoked_ref = Arc::clone(&revoked_tokens);
    let poll_status_ref = Arc::clone(&initial_shim_poll_status);
    let faults_ref = Arc::clone(&faults);
    let exec_alive_ref = Arc::clone(&exec_stream_alive);
    let fwd_closed_ref = Arc::clone(&forward_stream_closed);

    let state: Arc<Mutex<HashMap<String, LiveSandboxRecord>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let next_id = Arc::new(AtomicU64::new(1));
    let next_tok = Arc::new(AtomicU64::new(1));

    let task = tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let calls_conn = Arc::clone(&calls_ref);
            let revoked_conn = Arc::clone(&revoked_ref);
            let poll_conn = Arc::clone(&poll_status_ref);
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
                    let revoked_req = Arc::clone(&revoked_conn);
                    let poll_req = Arc::clone(&poll_conn);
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
                                .push((method, name, HashMap::new()));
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
                            let _ = std::future::poll_fn(|cx| stream.poll_reset(cx)).await;
                            exec_alive_req.store(false, Ordering::SeqCst);
                            return;
                        }
                        if method == "ForwardTcp" {
                            calls_req
                                .lock()
                                .unwrap()
                                .push((method, String::new(), HashMap::new()));
                            let (drive_poll, poll_body) = {
                                let config = faults_req.lock().unwrap();
                                (
                                    config.drive_initial_shim_poll,
                                    config.initial_poll_body.clone(),
                                )
                            };
                            let mut body = req.into_body();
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
                            // Drive nested H2 client sending the first authenticated shim poll.
                            let shim_task = if drive_poll {
                                Some(tokio::spawn(async move {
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
                                    let request = http::Request::builder()
                                        .method(http::Method::POST)
                                        .uri("http://sandbox-integration:80/worker-control/harness/poll")
                                        .header("content-type", "application/json")
                                        .body(())
                                        .unwrap();
                                    let payload = poll_body.unwrap_or_else(|| {
                                        bytes::Bytes::from_static(br#"{"schemaVersion":2}"#)
                                    });
                                    if let Ok((resp_fut, mut send_stream)) =
                                        send_req.send_request(request, false)
                                    {
                                        send_stream.reserve_capacity(payload.len());
                                        let _ = std::future::poll_fn(|cx| {
                                            send_stream.poll_capacity(cx)
                                        })
                                        .await;
                                        let _ = send_stream.send_data(payload, true);
                                        if let Ok(resp) = resp_fut.await {
                                            *poll_req.lock().unwrap() =
                                                Some(resp.status().as_u16());
                                        }
                                    }
                                    // Keep nested H2 bridge open until NanoHost closes ForwardTcp on bridge.close.
                                    let _ = driver.await;
                                }))
                            } else {
                                None
                            };
                            let mut pending = Vec::<u8>::new();
                            while let Some(Ok(chunk)) = body.data().await {
                                let _ = body.flow_control().release_capacity(chunk.len());
                                pending.extend_from_slice(&chunk);
                                while pending.len() >= 5 {
                                    let msg_len = u32::from_be_bytes([
                                        pending[1], pending[2], pending[3], pending[4],
                                    ]) as usize;
                                    if pending.len() < 5 + msg_len {
                                        break;
                                    }
                                    let msg = pending[5..5 + msg_len].to_vec();
                                    pending.drain(..5 + msg_len);
                                    for (field, val) in decode_proto_strings(&msg) {
                                        if field == 2 {
                                            let _ = relay_write.write_all(&val).await;
                                        }
                                    }
                                }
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
                        let (grpc_status, payload) = match method.as_str() {
                            "CreateSandbox" => {
                                let id = format!(
                                    "native-{}",
                                    next_id_req.fetch_add(1, Ordering::SeqCst)
                                );
                                state_req
                                    .lock()
                                    .unwrap()
                                    .insert(name.clone(), (id.clone(), labels.clone()));
                                (
                                    "0",
                                    encode_sandbox_response(&id, &name, "default", &labels, 1),
                                )
                            }
                            "GetSandbox" => {
                                let guard = state_req.lock().unwrap();
                                if let Some((id, labels)) = guard.get(&name) {
                                    let faults = faults_req.lock().unwrap();
                                    let id = if faults.foreign_ready.as_ref() == Some(&name) {
                                        "foreign-native-999"
                                    } else {
                                        id.as_str()
                                    };
                                    (
                                        "0",
                                        encode_sandbox_response(id, &name, "default", labels, 2),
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
                            "ListSandboxes" => ("0", Vec::new()),
                            "CreateSshSession" => {
                                let id = state_req
                                    .lock()
                                    .unwrap()
                                    .get(&name)
                                    .map(|(id, _)| id.clone())
                                    .unwrap_or_else(|| "missing".into());
                                let tok = format!(
                                    "s6-ssh-tok-{}",
                                    next_tok_req.fetch_add(1, Ordering::SeqCst)
                                );
                                let mut out = proto_len_field(0x0a, id.as_bytes());
                                out.extend_from_slice(&proto_len_field(0x12, tok.as_bytes()));
                                ("0", out)
                            }
                            "RevokeSshSession" => {
                                revoked_req.lock().unwrap().push(name.clone());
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
            calls,
            revoked_tokens,
            initial_shim_poll_status,
            exec_stream_alive,
            forward_stream_closed,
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
    let mut object =
        crate::boundary_tests::create_receipt_witness_tests::sandbox_object(create, epoch);
    let spec = &mut object["spec"];
    spec["bridgeOpenRequestId"] = open["requestId"].clone();
    spec["bridgeCloseRequestId"] = close["requestId"].clone();
    spec["sandboxBindingRef"] = open["sandboxBindingRef"].clone();
    spec["sandboxIntegrationBindingRef"] = open["sandboxIntegrationBindingRef"].clone();
    object
}

/// Share the standing Sandbox and scripted Gateway with the native H1 session witness.
pub(crate) async fn slow_pull_sibling(
    coordinator: &mut EpochCoordinator,
    root: &std::path::Path,
) -> (Value, String, impl Drop + use<>) {
    coordinator.fixture_storage_layout = Some(stored_layout());
    test_store(&root.join("volumes"))
        .release_writer(&WriterAbsenceProof::fixture(Some("sandbox-one")))
        .unwrap();
    let (sdk, gateway) = start_stock_gateway_peer(GatewayFaultConfig {
        drive_initial_shim_poll: true,
        initial_poll_body: Some(bytes::Bytes::from(
            json!({
                "schemaVersion": 2,
                "releaseIdentity": {"sourceCommit": "a".repeat(40), "releaseTag": null}
            })
            .to_string(),
        )),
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

fn absent(mut entry: Value) -> Value {
    entry["want"] = json!("absent");
    entry
}

async fn run_plan(
    root: &S6Root,
    coordinator: EpochCoordinator,
    plan: Vec<Step>,
    timeout: Duration,
) -> (Result<(), String>, Vec<Value>, Vec<Value>, bool) {
    use crate::boundary_tests::create_receipt_witness_tests::{CorePeer, Reply, exchange, status};
    let expected = plan.len();
    let captured = Arc::new(Mutex::new(Vec::new()));
    let mut peer = CorePeer::start({
        let captured = captured.clone();
        let mut sent = false;
        move |seen, prior| {
            if seen.path == "/worker-control/harness/poll" {
                assert_eq!(seen.body["schemaVersion"], 2);
                return Reply::Status(204);
            }
            let mut log = captured.lock().unwrap();
            let index = log.len().min(expected - 1);
            let revision = index as u64 + 1;
            let current = &plan[index];
            if sent
                && log.len() < expected
                && let Some(entry) = status(seen, current.id)
            {
                let accepted = seen.body["appliedRevision"] == revision;
                let terminal = matches!(
                    entry["phase"].as_str(),
                    Some("failed" | "unknown" | "running" | "absent")
                );
                let matched = match current.expect {
                    "rejected" => seen.body["appliedRevision"] == revision - 1 && terminal,
                    "poll" => {
                        accepted
                            && terminal
                            && prior
                                .iter()
                                .any(|p| p.path == "/worker-control/harness/poll")
                    }
                    "stopped" => accepted && terminal && entry["phase"] != "running",
                    "standing" | "conflict" => accepted && terminal,
                    other => panic!("unknown observation: {other}"),
                };
                if matched {
                    if let Some(observe) = &current.observed {
                        observe();
                    }
                    log.push(entry.clone());
                }
            }
            let next = log.len().min(expected - 1);
            sent = true;
            exchange(seen, next as u64 + 1, &plan[next].objects)
        }
    })
    .await;
    let inputs = crate::tests::loopback_session_inputs(&root.0, &peer.url);
    let host = crate::run_sessions_fixture(
        inputs,
        coordinator,
        None,
        tokio::time::Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
    );
    tokio::pin!(host);
    let outcome = tokio::select! {
        res = &mut host => Err(format!("{}", res.unwrap_err())),
        waited = tokio::time::timeout(timeout, async {
            while captured.lock().unwrap().len() < expected {
                peer.version.changed().await.unwrap();
            }
        }) => waited.map_err(|_| format!("last inventory: {:?}", peer.seen().last().map(|s| &s.body["objects"]))),
    };
    let seen = peer.seen();
    let readiness = seen
        .iter()
        .filter(|s| s.path.ends_with("/session/readiness"))
        .map(|s| s.body.clone())
        .collect();
    let poll = seen
        .iter()
        .any(|s| s.path == "/worker-control/harness/poll");
    let captured = captured.lock().unwrap().clone();
    (outcome, readiness, captured, poll)
}

/// W1a cross-language witness: real Core producer (`turn-executor-factory.ts`) -> authenticated
/// HTTP/2 TLS transport -> real Rust Host decoder (`crate::run_sessions`) -> guarded provider.
/// No peer supplies missing identity; verifies canonical `sbxi_`, `hepoch_`, provider labels,
/// and cold Core reopen readback at both ends.
#[test]
fn w1_real_core_producer_to_host_decoder_and_guarded_provider() {
    on_create_fixture_stack(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let root = S6Root::new("w1-cross");
                let core_dir = root.0.join("core");
                fs::create_dir_all(&core_dir).unwrap();

                // Seed one real verified OCI archive into the Host's ImageStore so real Core's
                // `image.acquire` succeeds locally through `EpochCoordinator::acquire_image` and
                // Core proceeds directly to `sandbox.create` over authenticated TLS HTTP/2.
                let archive_bytes = crate::durable_store::test_oci_archive(b"s6-w1-worker");
                let image_digest =
                    crate::durable_store::oci_manifest_digest(&archive_bytes).unwrap();
                let archive_path = root.0.join("w1-image.tar");
                fs::write(&archive_path, &archive_bytes).unwrap();
                let image_store = crate::durable_store::ImageStore::open(
                    root.0.join("images"),
                    root.0.join("epoch"),
                    &[],
                )
                .unwrap();
                let archive_file = fs::File::open(&archive_path).unwrap();
                image_store
                    .admit_local_archive(&image_digest, archive_file, 1)
                    .unwrap();
                let docker_stub = root.0.join("docker-stub.sh");
                fs::write(
                    &docker_stub,
                    format!("#!/bin/sh\nif [ \"$1\" = \"--host\" ]; then shift 2; fi\ncase \"$1 $2\" in\n  \"image inspect\") printf '%s\\n' '{image_digest}' ;;\n  *) exit 0 ;;\nesac\n"),
                )
                .unwrap();
                fs::set_permissions(&docker_stub, fs::Permissions::from_mode(0o755)).unwrap();

                struct KillChildOnDrop(std::process::Child);
                impl Drop for KillChildOnDrop {
                    fn drop(&mut self) {
                        let _ = self.0.kill();
                        let _ = self.0.wait();
                    }
                }
                let nanocore = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../nanocore");
                let mut child = KillChildOnDrop(
                    std::process::Command::new("node")
                        .arg("--import")
                        .arg(nanocore.join("node_modules/tsx/dist/loader.mjs"))
                        .arg(nanocore.join("src/test-support/s6-core-producer-peer.ts"))
                        .arg(&core_dir)
                        .arg(&image_digest)
                        .stdin(Stdio::piped())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::inherit())
                        .spawn()
                        .expect("real NanoCore producer peer must start"),
                );
                let mut child_stdin = child.0.stdin.take().unwrap();
                let stdout: std::os::fd::OwnedFd = child.0.stdout.take().unwrap().into();
                let mut lines = BufReader::new(tokio::fs::File::from_std(stdout.into())).lines();
                let startup_line = tokio::time::timeout(Duration::from_secs(20), lines.next_line())
                    .await
                    .expect("Core peer startup timeout")
                    .unwrap()
                    .expect("Core peer startup JSON");
                let startup: Value = serde_json::from_str(&startup_line).unwrap();

                let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
                coordinator.fixture_invalidation_reports(&root.0);
                coordinator.fixture_empty_stop_daemon(&root.0);
                coordinator.fixture_image_probe(docker_stub);
                let mut w1_layout = stored_layout();
                w1_layout.targets = vec![
                    "/openkit/threads".into(),
                    "/sandbox".into(),
                    "/workspace".into(),
                ];
                let w1_uid = w1_layout.uid;
                let w1_gid = w1_layout.gid;
                coordinator.fixture_storage_layout = Some(w1_layout);
                let (sdk, gateway) = start_stock_gateway_peer(GatewayFaultConfig {
                    drive_initial_shim_poll: true,
                    ..Default::default()
                }).await;
                coordinator.fixture_gateway(sdk);
                let host_epoch = coordinator.physical_epoch().to_owned();

                let origin = format!("https://localhost:{}", startup["port"].as_u64().unwrap());
                let transport = crate::session::prepare_verified_session_transport(
                    &origin,
                    &crate::session::TlsTrustMaterial::ConfiguredRef {
                        reference: core_dir.join("ca.pem").to_str().unwrap().to_owned(),
                    },
                )
                .unwrap();
                let slot_paths = crate::exec_core::SlotPairPaths {
                    slot_a_secret: core_dir.join("w1-token-a"),
                    slot_a_companion: core_dir.join("w1-token-a-meta"),
                    slot_b_secret: core_dir.join("w1-token-b"),
                    slot_b_companion: core_dir.join("w1-token-b-meta"),
                };
                let selection_context = crate::CredentialSelectionContext {
                    identity_id: startup["identityId"].as_str().unwrap().to_owned(),
                    deployment_id: startup["deploymentId"].as_str().unwrap().to_owned(),
                };
                let inputs = crate::NanoHostSessionInputs {
                    rebuild_marker: root.0.join("fence-started"),
                    transport,
                    rendezvous_url: origin,
                    slot_paths,
                    selection_context,
                };
                let host = crate::run_sessions_fixture(
                    inputs,
                    coordinator,
                    None,
                    tokio::time::Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
                );
                tokio::pin!(host);
                let volumes_root = root.0.join("volumes");
                let observed: Value = loop {
                    let next_line = tokio::select! {
                        // W1 HOST-SYNC-BUSY: overlapping Native writes are not a terminal
                        // refusal. Observe the actual Host disposition before the peer times out.
                        res = &mut host => panic!(
                            "W1: Host ended before Core observation: {}", res.unwrap_err()
                        ),
                        line = tokio::time::timeout(Duration::from_secs(20), lines.next_line()) => {
                            line.expect("timed out waiting for Core sandbox.create observation")
                                .unwrap()
                                .expect("Core observation JSON line")
                        }
                    };
                    let msg: Value = serde_json::from_str(&next_line).unwrap();
                    if msg["event"] == "create-enqueued" {
                        // Seed initialized target directories for Core's freshly minted storageRef
                        // so unit-test PersistentVolumeStore::attach does not invoke `/usr/bin/docker`
                        // against `unix:///missing` before reaching the guarded Gateway CreateSandbox.
                        let storage = &msg["storage"];
                        let storage_ref = storage["storageRef"].as_str().unwrap();
                        let storage_key = format!("{:x}", Sha256::digest(storage_ref.as_bytes()));
                        let assoc_dir = volumes_root.join(storage_key);
                        let vol_parent = assoc_dir.join("volumes");
                        fs::create_dir_all(&vol_parent).unwrap();
                        fs::set_permissions(&assoc_dir, fs::Permissions::from_mode(0o700)).unwrap();
                        fs::set_permissions(&vol_parent, fs::Permissions::from_mode(0o700))
                            .unwrap();
                        let mut targets_meta = Vec::new();
                        for entry in storage["targets"].as_array().unwrap() {
                            let target = entry["target"].as_str().unwrap();
                            let volume_ref = entry["volumeRef"].as_str().unwrap();
                            let volume_key =
                                format!("{:x}", Sha256::digest(volume_ref.as_bytes()));
                            let vdir = vol_parent.join(volume_key);
                            fs::create_dir_all(&vdir).unwrap();
                            fs::set_permissions(&vdir, fs::Permissions::from_mode(0o700)).unwrap();
                            targets_meta.push(json!({
                                "initialized": true,
                                "target": target,
                                "volumeRef": volume_ref,
                            }));
                        }
                        let sandbox_id = msg["sandboxId"].as_str().unwrap();
                        let locator = v1_address_for(sandbox_id);
                        let meta_path = assoc_dir.join("identity.json");
                        fs::write(
                            &meta_path,
                            serde_json::to_vec_pretty(&json!({
                                "schemaVersion": 1,
                                "storageRef": storage_ref,
                                "scopeDigest": storage["scopeDigest"],
                                "layoutDigest": storage["layoutDigest"],
                                "uid": w1_uid,
                                "gid": w1_gid,
                                "family": "openkit-worker",
                                "version": "1",
                                "os": "linux",
                                "architecture": "arm64",
                                "attachmentGeneration": storage["attachmentGeneration"],
                                "state": "attached",
                                "attachment": {
                                    "generation": storage["attachmentGeneration"],
                                    "sandboxId": locator,
                                },
                                "targets": targets_meta,
                            }))
                            .unwrap(),
                        )
                        .unwrap();
                        fs::set_permissions(&meta_path, fs::Permissions::from_mode(0o600)).unwrap();
                        use std::io::Write as _;
                        child_stdin.write_all(b"ok\n").unwrap();
                        child_stdin.flush().unwrap();
                        continue;
                    }
                    break msg;
                };
                drop(child);
                assert_eq!(observed["event"], "create-observed");
                let wire_create = &observed["wireCreatePayload"];
                let wire_sbxi = wire_create.get("incarnationId").and_then(Value::as_str);
                assert!(
                    wire_sbxi.is_some_and(|v| v.starts_with("sbxi_") && v.len() == 41),
                    "S6 W1: real Core sandbox.create must carry canonical sbxi_<uuidv7> before provider contact"
                );
                assert!(
                    host_epoch.starts_with("hepoch_"),
                    "S6 W1: Host physicalEpoch must be canonical hepoch_<uuidv7>, got {host_epoch}"
                );
                let gw_create = gateway
                    .calls
                    .lock()
                    .unwrap()
                    .iter()
                    .find(|(m, _, _)| m == "CreateSandbox")
                    .cloned()
                    .expect("Host must decode Core command and dispatch CreateSandbox");
                assert_eq!(
                    gw_create.2.get("openkit.dev/sbxi").map(String::as_str),
                    wire_sbxi,
                    "S6 W1: provider CreateSandbox must receive openkit.dev/sbxi matching Core's canonical sbxi_"
                );
                assert_eq!(
                    gw_create.2.get("openkit.dev/hepoch").map(String::as_str),
                    Some(host_epoch.as_str()),
                    "S6 W1: provider CreateSandbox must receive openkit.dev/hepoch matching Host physicalEpoch"
                );
                assert_eq!(
                    observed["beforeReopen"]["backendSessions"],
                    observed["afterReopen"]["backendSessions"],
                    "S6 W1: cold Core reopen must preserve the exact original incarnation binding"
                );
            });
    });
}

/// R6/W1: Stop targets the Docker incarnation, not a provider Delete RPC.
/// Exercise a foreign provider ID where the standing object proves it: GetSandbox.
#[test]
fn w1_provider_discrepancy_fences_the_epoch_without_foreign_mutation() {
    on_create_fixture_stack(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let root = S6Root::new("w1-provider");
                let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
                coordinator.fixture_invalidation_reports(&root.0);
                coordinator.fixture_empty_stop_daemon(&root.0);
                coordinator.fixture_image_probe("/usr/bin/true".into());
                coordinator.fixture_storage_layout = Some(stored_layout());
                let volumes = root.0.join("volumes");
                test_store(&volumes)
                    .release_writer(&WriterAbsenceProof::fixture(Some("sandbox-one")))
                    .unwrap();
                let (sdk, gateway) = start_stock_gateway_peer(GatewayFaultConfig {
                    foreign_ready: Some(VECTOR_NH_NAME.into()),
                    ..Default::default()
                })
                .await;
                coordinator.fixture_gateway(sdk);
                let create =
                    create_command_for(&coordinator, VECTOR_SBXI, VECTOR_SBXI, 1, "storage-one", 2);
                let a = standing(create, coordinator.physical_epoch());
                let (outcome, _, observed, _) = run_plan(
                    &root,
                    coordinator,
                    vec![step(vec![a], VECTOR_SBXI, "standing")],
                    Duration::from_secs(5),
                )
                .await;
                assert!(
                    outcome
                        .unwrap_err()
                        .contains("nanohost_epoch_member_failed")
                );
                assert!(root.0.join("fence-started").exists());
                assert!(observed.is_empty());
                let calls = gateway.calls.lock().unwrap();
                let methods: Vec<_> = calls.iter().map(|(m, _, _)| m.as_str()).collect();
                assert_eq!(methods, ["CreateSandbox", "GetSandbox"]);
                assert_eq!(
                    test_store(&volumes).inspect("storage-one", 2)["state"],
                    "attached"
                );
            });
    });
}

/// W1b: a distinct incarnation claiming the original's name is refused
/// without affecting the standing writer. Use a disjoint Volume so scheduling
/// cannot hide a missing identity check.
#[test]
fn w1_input_conflicts_and_provider_discrepancies_refuse_with_zero_foreign_mutation() {
    on_create_fixture_stack(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let root = S6Root::new("w1-conflicts");
                let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
                coordinator.fixture_invalidation_reports(&root.0);
                coordinator.fixture_empty_stop_daemon(&root.0);
                coordinator.fixture_image_probe("/usr/bin/true".into());
                coordinator.fixture_storage_layout = Some(stored_layout());
                test_store(&root.0.join("volumes"))
                    .release_writer(&WriterAbsenceProof::fixture(Some("sandbox-one")))
                    .unwrap();

                // Verify the pinned v1 address vector matches the S6 card.
                assert_eq!(v1_address_for(VECTOR_SBXI), VECTOR_NH_NAME);
                assert_ne!(v1_address_for(SECOND_SBXI), VECTOR_NH_NAME);

                let (sdk, gateway) = start_stock_gateway_peer(GatewayFaultConfig { drive_initial_shim_poll: true, ..Default::default() }).await;

                coordinator.fixture_gateway(sdk);

                // Step 1: Admit original incarnation A on VECTOR_NH_NAME at G = 2.
                let create_a = create_command_for(
                    &coordinator,
                    VECTOR_SBXI,
                    VECTOR_SBXI,
                    1,
                    "storage-one",
                    2,
                );
                // Step 2: Inject a distinct actionable original mapping to the SAME short name
                // VECTOR_NH_NAME (short-name collision) while A is active.
                let colliding_create = create_command_for(
                    &coordinator,
                    SECOND_SBXI,
                    VECTOR_SBXI,
                    99,
                    "storage-conflict",
                    1,
                );

            let epoch = coordinator.physical_epoch();
            let a = standing(create_a, epoch);
            let collision = standing(colliding_create, epoch);
            let (outcome, _, results, _) = run_plan(
                &root, coordinator,
                vec![
                    step(vec![a.clone()], VECTOR_SBXI, "standing"),
                    step(vec![a, collision], SECOND_SBXI, "conflict"),
                ], Duration::from_secs(5)
            ).await;

                // Input short-name collision must get a typed conflict BEFORE provider CreateSandbox.
                let create_rpcs: Vec<_> = gateway
                    .calls
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|(m, _, _)| m == "CreateSandbox")
                    .cloned()
                    .collect();
                // S6 W1: colliding Create must return a typed conflict WITHOUT fencing the Epoch
                // (base rejects canonical L2 incarnationId / fences on collision), and the single
                // CreateSandbox must bind full `openkit.dev/sbxi` label!
                assert!(
                outcome.is_ok() && results.len() == 2 && results[0]["phase"] == "running" && results[1]["detail"]["failureCode"] == "effect_failed",
                    "S6 W1: colliding Create must return a typed conflict without fencing the Epoch, got outcome={outcome:?} results={results:?}"
                );
                assert_eq!(
                    create_rpcs.len(),
                    1,
                    "S6 W1: short-name collision must refuse before provider contact"
                );

                let store = test_store(&root.0.join("volumes"));
                let inspected = store.inspect("storage-one", 2);
                assert_eq!(
                    inspected["state"], "attached",
                "S6 W1: conflict must leave the original writer attached"
                );
                // And S6 requires typed canonical `openkit.dev/sbxi` label binding on the single CreateSandbox.
            assert_eq!(create_rpcs[0].2.get("openkit.dev/sbxi").map(String::as_str), Some(VECTOR_SBXI));

            assert!(results.iter().all(|entry| entry["phase"] != "absent"));
            });
    });
}

/// R6/W2: authenticated initial Shim stream, stale lineage refusal,
/// then a valid Stop joins the route, revokes once and releases the writer.
#[test]
fn w2_lifecycle_receiver_open_poll_close_and_lineage_guards() {
    on_create_fixture_stack(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let root = S6Root::new("w2-lifecycle");
                let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
                coordinator.fixture_invalidation_reports(&root.0);
                coordinator.fixture_empty_stop_daemon(&root.0);
                coordinator.fixture_image_probe("/usr/bin/true".into());
                coordinator.fixture_storage_layout = Some(stored_layout());
                test_store(&root.0.join("volumes"))
                    .release_writer(&WriterAbsenceProof::fixture(Some("sandbox-one")))
                    .unwrap();

                let (sdk, gateway) = start_stock_gateway_peer(GatewayFaultConfig {
                    drive_initial_shim_poll: true,
                    ..Default::default()
                })
                .await;
                coordinator.fixture_gateway(sdk);

                let create_a = create_command_for(
                    &coordinator,
                    VECTOR_SBXI,
                    VECTOR_SBXI,
                    1,
                    "storage-one",
                    2,
                );
            let a = standing(create_a, coordinator.physical_epoch());
            let mut stale = absent(a.clone());
            // Exercise stale target rejection after object identity decoding.
            assert_eq!(stale["id"], stale["spec"]["incarnationId"]);
            stale["spec"]["sandboxId"] = json!(SECOND_SBXI);
            stale["spec"]["storage"]["attachmentGeneration"] = json!(1);
            let mut rejected = step(vec![stale], VECTOR_SBXI, "rejected");
            rejected.observed = Some(Box::new({
                let exec = gateway.exec_stream_alive.clone();
                let closed = gateway.forward_stream_closed.clone();
                let revoked = gateway.revoked_tokens.clone();
                let volumes = root.0.join("volumes");
                move || {
                    assert!(exec.load(Ordering::SeqCst));
                    assert!(!closed.load(Ordering::SeqCst));
                    assert!(revoked.lock().unwrap().is_empty());
                    assert_eq!(test_store(&volumes).inspect("storage-one", 2)["state"], "attached");
                }
            }));
            let (outcome, _, results, saw_harness_poll) = run_plan(
                &root, coordinator,
                vec![
                    step(vec![a.clone()], VECTOR_SBXI, "poll"),
                    rejected,
                    step(vec![absent(a)], VECTOR_SBXI, "stopped"),
                ], Duration::from_secs(5)
            ).await;
            assert!(outcome.is_ok(), "W2 bridge session: {outcome:?} {results:?}");
            assert_eq!(results[0]["phase"], "running");
            assert_eq!(results[0], results[1], "stale lineage closed the live route");
            assert_eq!(results[2]["proof"]["kind"], "exact_stop");
                assert!(
                    saw_harness_poll,
                    "S6 W2: valid bridge.open must forward the first authenticated shim poll"
                );
                assert_eq!(
                    *gateway.initial_shim_poll_status.lock().unwrap(),
                    Some(204),
                    "S6 W2: first authenticated shim poll must observe 204"
                );
                assert!(
                    gateway.forward_stream_closed.load(Ordering::SeqCst),
                    "S6 W2: valid bridge.close must join/close its ForwardTcp route"
                );
            // Stop, unlike a former bridge-only Close, must also join the monitor.
            assert!(!gateway.exec_stream_alive.load(Ordering::SeqCst));
                assert_eq!(
                    gateway.revoked_tokens.lock().unwrap().len(),
                    1,
                    "S6 W2: exactly one RevokeSshSession must occur (stale Close must not dispatch SDK)"
                );
            let inspected = test_store(&root.0.join("volumes")).inspect("storage-one", 2);
            assert_eq!(inspected["state"], "available");
            assert_eq!(inspected["attachment"], Value::Null);
            });
    });
}

/// R2/R7 scenario 4: a healthy Host continues reviewing and can both start
/// and release an unrelated Sandbox during a real registry wait. The peer is
/// an exchange observer; only the separate App test exercises Core's lease.
#[cfg(target_os = "linux")]
#[test]
fn r7_h1_slow_pull_allows_independent_create_and_exact_stop() {
    on_create_fixture_stack(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()
            .unwrap()
            .block_on(slow_pull_overlap());
    });
}

#[cfg(target_os = "linux")]
async fn slow_pull_overlap() {
    use crate::boundary_tests::create_receipt_witness_tests::{CorePeer, Reply, exchange, status};
    use tokio::time::Instant;
    let delay = match std::env::var("OPENKIT_SLOW_PULL") {
        Err(std::env::VarError::NotPresent) => Duration::ZERO,
        Ok(value) if value == "1" => Duration::from_secs(75),
        _ => panic!("set OPENKIT_SLOW_PULL=1 for H1 qualification"),
    };
    let root = S6Root::new("pull-overlap");
    let (mut coordinator, mut gateway, _) =
        physical_order_coordinator(&root, None, "pull-overlap").await;
    let (entered, mut manifest) = tokio::sync::oneshot::channel();
    let (digest, _registry_lock, _registry) =
        crate::workers::session_registry(delay, entered).await;
    let image_probe = root.0.join("image-probe");
    fs::write(
        &image_probe,
        format!("#!/bin/sh\nprintf '%s\\n' '{digest}'\n"),
    )
    .unwrap();
    fs::set_permissions(&image_probe, fs::Permissions::from_mode(0o700)).unwrap();
    coordinator.fixture_image_probe(image_probe);
    let create = create_command_for(&coordinator, VECTOR_SBXI, VECTOR_SBXI, 1, "storage-one", 2);
    let sandbox = standing(create, coordinator.physical_epoch());
    let pull_id = "f1".repeat(32);
    let pull = json!({
        "kind":"image","id":pull_id,"want":"run",
        "spec":{"operation":"acquire","imageReference":format!("ghcr.io/openkit/worker@{digest}")},
    });
    let elapsed = Arc::new(Mutex::new(Vec::new()));
    let mut peer = CorePeer::start({
        let elapsed = elapsed.clone();
        let mut revision = 1;
        move |seen, prior| {
            if seen.path == "/worker-control/harness/poll" {
                return Reply::Status(204);
            }
            elapsed.lock().unwrap().push(Instant::now());
            if revision == 1 && manifest.try_recv().is_ok() {
                revision = 2;
            }
            if revision == 2
                && status(seen, VECTOR_SBXI).is_some_and(|s| s["phase"] == "running")
                && prior
                    .iter()
                    .any(|s| s.path == "/worker-control/harness/poll")
            {
                revision = 3;
            }
            let mut objects = vec![pull.clone()];
            if revision >= 2 {
                objects.push(if revision == 2 {
                    sandbox.clone()
                } else {
                    absent(sandbox.clone())
                });
            }
            exchange(seen, revision, &objects)
        }
    })
    .await;
    let inputs = crate::tests::loopback_session_inputs(&root.0, &peer.url);
    let start = Instant::now();
    let host = crate::run_sessions_fixture(
        inputs,
        coordinator,
        None,
        start + crate::STARTUP_READINESS_HARD_LIMIT,
    );
    tokio::pin!(host);
    let complete = tokio::time::timeout(delay + Duration::from_secs(20), async {
        loop {
            peer.version.changed().await.unwrap();
            let log = peer.seen();
            if log.iter().any(|seen| {
                status(seen, &pull_id).is_some_and(|s| s["phase"] == "succeeded")
                    && status(seen, VECTOR_SBXI).is_some_and(|s| s["proof"]["kind"] == "exact_stop")
            }) {
                return log;
            }
        }
    });
    let log = tokio::select! {
        end = &mut host => panic!("Host ended during acquisition: {}", end.unwrap_err()),
        outcome = complete => outcome.expect("pull and exact Stop must both settle"),
    };
    assert!(start.elapsed() >= delay);
    assert!(log.iter().all(|seen| seen.connection == 0));
    let inventories: Vec<_> = log
        .iter()
        .filter(|s| s.path.ends_with("/exchange"))
        .collect();
    for seen in &inventories {
        assert_eq!(seen.body["health"]["status"], "healthy");
        assert!(seen.body["health"]["ownerReviewLagMs"].as_u64().unwrap() <= 5000);
        if let Some(image) = status(seen, &pull_id) {
            assert_eq!(image["attempt"], 1);
            if image["phase"] == "succeeded" {
                assert_eq!(image["result"]["digest"], digest);
            }
        }
    }
    assert_eq!(
        gateway
            .calls()
            .iter()
            .filter(|(op, _, _)| op == "CreateSandbox")
            .count(),
        1
    );
    if !delay.is_zero() {
        for phase in ["running", "absent"] {
            assert!(
                inventories.iter().any(|s| {
                    status(s, VECTOR_SBXI).is_some_and(|v| v["phase"] == phase)
                        && status(s, &pull_id).is_some_and(|v| v["phase"] == "attempting")
                }),
                "Sandbox did not reach {phase} during the registry wait"
            );
        }
    }
    let times = elapsed.lock().unwrap();
    let max_gap = times
        .windows(2)
        .map(|pair| pair[1] - pair[0])
        .max()
        .unwrap();
    assert!(max_gap <= Duration::from_secs(10));
    eprintln!(
        "H1 overlap: delay={delay:?} inventories={} max_gap={max_gap:?}",
        inventories.len()
    );
}

enum PhysicalOrderGateway {
    Scripted(StockGatewayPeer),
    Stock(tokio::sync::mpsc::UnboundedReceiver<String>),
}

impl PhysicalOrderGateway {
    fn calls(&mut self) -> Vec<GatewayCallRecord> {
        match self {
            Self::Scripted(peer) => peer.calls.lock().unwrap().clone(),
            Self::Stock(dispatches) => std::iter::from_fn(|| dispatches.try_recv().ok())
                .map(|name| ("CreateSandbox".into(), name, HashMap::new()))
                .collect(),
        }
    }
}

async fn physical_order_coordinator(
    root: &S6Root,
    lab: Option<&mut s6_physical_lab_tests::S0LabEnv>,
    label: &str,
) -> (EpochCoordinator, PhysicalOrderGateway, Duration) {
    if let Some(lab) = lab {
        let (mut coordinator, _, _) = lab.start_stock_coordinator(label, 17671).await;
        let calls = coordinator.fixture_track_create_dispatch();
        return (
            coordinator,
            PhysicalOrderGateway::Stock(calls),
            Duration::from_secs(150),
        );
    }
    let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
    coordinator.fixture_invalidation_reports(&root.0);
    coordinator.fixture_empty_stop_daemon(&root.0);
    coordinator.fixture_image_probe("/usr/bin/true".into());
    coordinator.fixture_storage_layout = Some(stored_layout());
    test_store(&root.0.join("volumes"))
        .release_writer(&WriterAbsenceProof::fixture(Some("sandbox-one")))
        .unwrap();
    let (sdk, gateway) = start_stock_gateway_peer(GatewayFaultConfig {
        drive_initial_shim_poll: true,
        ..Default::default()
    })
    .await;
    coordinator.fixture_gateway(sdk);
    (
        coordinator,
        PhysicalOrderGateway::Scripted(gateway),
        Duration::from_secs(5),
    )
}

/// R6/W3: no late run with a changed storage generation can reopen a stopped original.
#[test]
fn w3_create_receipt_resident_reservation_and_closed_ingress_race() {
    s6_physical_lab_tests::run_stock_witness(
        "w3_create_receipt_resident_reservation_and_closed_ingress_race",
        |lab| {
            tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let root = S6Root::new("w3-create-race");
                let (coordinator, mut gateway, timeout) =
                    physical_order_coordinator(&root, lab, "coord-w3").await;

                let create_a = create_command_for(
                    &coordinator,
                    VECTOR_SBXI,
                    VECTOR_SBXI,
                    1,
                    "storage-one",
                    2,
                );
                let epoch = coordinator.physical_epoch().to_owned();
                let mut late_create_after_stop = create_command_for(
                    &coordinator,
                    VECTOR_SBXI,
                    VECTOR_SBXI,
                    1,
                    "storage-one",
                    3,
                );
                late_create_after_stop["leaseId"] = create_a["leaseId"].clone();
                late_create_after_stop["backendSessionId"] = create_a["backendSessionId"].clone();
                late_create_after_stop["packageSnapshotId"] = create_a["packageSnapshotId"].clone();
                let late_req_id = effect_request_id("sandbox.create", &{
                    let mut c = late_create_after_stop.clone();
                    c.as_object_mut().unwrap().remove("requestId");
                    c
                });
                late_create_after_stop["requestId"] = json!(late_req_id);

                let original = standing(create_a, &epoch);
                let late = standing(late_create_after_stop, &epoch);
                let (outcome, _, results, _) = run_plan(
                    &root, coordinator, vec![
                        step(vec![original.clone()], VECTOR_SBXI, "standing"),
                        step(vec![absent(original)], VECTOR_SBXI, "stopped"),
                        step(vec![late], VECTOR_SBXI, "rejected"),
                    ], timeout,
                ).await;
                assert_eq!(results.get(1).map(|s| &s["proof"]["kind"]), Some(&json!("exact_stop")), "{outcome:?} {results:?}");
                assert_eq!(results.get(1), results.get(2), "late run replaced Stop proof");

                let create_rpcs: Vec<_> = gateway.calls().into_iter()
                    .filter(|(m, _, _)| m == "CreateSandbox")
                    .collect();
                // S6 W3: at most ONE provider CreateSandbox for the stopped original incarnation;
                // closed ingress must persist after stop and refuse late Create replay!
                assert!(
                    outcome.is_ok() && create_rpcs.len() == 1,
                    "S6 W3: late Create replay for a stopped original must invoke at most one provider CreateSandbox (closed ingress must persist after stop), got outcome={outcome:?} creates={} results={results:?}",
                    create_rpcs.len()
                );
            });
        },
    );
}

/// W6 deterministic physical store witness: generation G vs G+1 fence, unreadable subject metadata
/// must not return detached, purging tomb must not be purged by stop, and detached writer with
/// unknown bytes must stay quarantined instead of becoming `"available"`.
#[test]
fn w6_physical_store_and_receiver_generation_and_identity_fences() {
    let root = S6Root::new("w6-store");
    let store_root = root.0.join("volumes");
    let mut store = test_store(&store_root);

    // 1. Seed storage-one at G = 1 owned by A, write sentinel bytes, then advance to G = 2 owned by B.
    let (assoc_dir, vol_dir) = stored_association(&store, "storage-one", VECTOR_NH_NAME, 1);
    let sentinel = vol_dir.join("sentinel.txt");
    fs::write(&sentinel, b"w6-retained-sentinel-bytes").unwrap();
    store
        .release_writer(&WriterAbsenceProof::fixture(Some(VECTOR_NH_NAME)))
        .unwrap();
    let address_b = v1_address_for(SECOND_SBXI);
    let layout = stored_layout();
    store
        .attach(
            &address_b,
            &StorageAttachmentRequest {
                storage_ref: "storage-one".into(),
                scope_digest: format!("sha256:{}", "b".repeat(64)),
                attachment_generation: 2,
                layout_digest: layout.layout_digest(),
                targets: vec![StorageTargetBinding {
                    target: "/workspace".into(),
                    volume_ref: "storage-one-volume".into(),
                }],
            },
            &layout,
        )
        .unwrap();

    // Replay stop of old G=1 (VECTOR_NH_NAME) while G=2 (address_b) is attached: must spare G=2 and bytes.
    store
        .release_writer(&WriterAbsenceProof::fixture(Some(VECTOR_NH_NAME)))
        .unwrap();
    let inspected_b = store.inspect("storage-one", 2);
    assert_eq!(inspected_b["state"], "attached");
    assert_eq!(inspected_b["attachment"]["sandboxId"], address_b);
    assert_eq!(fs::read(&sentinel).unwrap(), b"w6-retained-sentinel-bytes");

    // 2. Inject `.purging` tomb and verify stop never destructively purges it.
    let purging_tomb = store_root.join("storage-one.purging");
    fs::create_dir_all(&purging_tomb).unwrap();
    store
        .release_writer(&WriterAbsenceProof::fixture(Some(VECTOR_NH_NAME)))
        .unwrap();
    assert!(
        purging_tomb.is_dir(),
        "S6 W6: physical stop must never destructively purge a .purging association"
    );
    let _ = fs::remove_dir_all(&purging_tomb);

    // 3. Inject subject metadata read error (corrupt/unreadable identity.json):
    // Card B stage 5: "A successful directory scan that skipped unreadable metadata proves no detach."
    // Base persistent_volume.rs:614 has `let Ok(metadata) = self.read_metadata(&path) else { continue; };`
    // which silently returns Ok(())!
    let identity_path = assoc_dir.join("identity.json");
    let original_identity = fs::read(&identity_path).unwrap();
    fs::write(&identity_path, b"{not-valid-json").unwrap();
    let read_error_release = store.release_writer(&WriterAbsenceProof::fixture(Some(&address_b)));
    // Restore valid identity so subsequent assertions and cleanup run cleanly.
    fs::write(&identity_path, &original_identity).unwrap();
    let _ = fs::set_permissions(&identity_path, fs::Permissions::from_mode(0o600));
    assert!(
        read_error_release.is_err(),
        "S6 W6: unreadable/corrupt subject metadata must fail closed and never prove detach, got {read_error_release:?}"
    );

    // 4. Differentiate a detached writer with unknown bytes from an available Volume.
    // Base persistent_volume.rs:627 unconditionally sets `metadata.state = "available"`.
    let mut unknown_meta: Value = serde_json::from_slice(&original_identity).unwrap();
    unknown_meta["state"] = json!("unknown");
    fs::write(
        &identity_path,
        serde_json::to_vec_pretty(&unknown_meta).unwrap(),
    )
    .unwrap();
    store
        .release_writer(&WriterAbsenceProof::fixture(Some(&address_b)))
        .unwrap();
    let after_detach: Value = serde_json::from_slice(&fs::read(&identity_path).unwrap()).unwrap();
    assert_eq!(
        after_detach["state"], "unknown",
        "S6 W6: detaching a writer whose retained bytes are state='unknown' must keep bytes quarantined, not reset to 'available'"
    );
}

/// W10 Host witness: stop A with exact absence without changing the Host Epoch, then admit B
/// under its own fresh canonical incarnation claim on the same Epoch.
#[test]

fn w10_serial_same_epoch_stop_preserves_epoch_and_admits_fresh_incarnation() {
    s6_physical_lab_tests::run_stock_witness(
        "w10_serial_same_epoch_stop_preserves_epoch_and_admits_fresh_incarnation",
        |lab| {
            tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let root = S6Root::new("w10-serial");
                let (coordinator, mut gateway, timeout) =
                    physical_order_coordinator(&root, lab, "coord-w10").await;
                let epoch_before = coordinator.physical_epoch().to_owned();

                let address_a = v1_address_for(VECTOR_SBXI);
                assert_eq!(address_a, VECTOR_NH_NAME);
                let address_b = v1_address_for(SECOND_SBXI);
                assert_ne!(address_a, address_b);

                let create_a = create_command_for(
                    &coordinator,
                    VECTOR_SBXI,
                    VECTOR_SBXI,
                    1,
                    "storage-one",
                    2,
                );
                let create_b = create_command_for(
                    &coordinator,
                    SECOND_SBXI,
                    SECOND_SBXI,
                    2,
                    "storage-one",
                    3,
                );

                let original = standing(create_a, &epoch_before);
                let stopped = absent(original.clone());
                let next = standing(create_b, &epoch_before);
                let mut successor = step(vec![stopped.clone(), next], SECOND_SBXI, "standing");
                // Observe before run_plan drops the driver: outer cancellation
                // deliberately ends the Epoch, unlike a same-Epoch Stop.
                let marker = root.0.join("fence-started");
                successor.observed = Some(Box::new(move || {
                    assert!(!marker.exists(), "exact stop must not fence the Epoch");
                }));
                let (outcome, readiness, captured, _) = run_plan(
                    &root, coordinator, vec![
                        step(vec![original], VECTOR_SBXI, "standing"),
                        step(vec![stopped], VECTOR_SBXI, "stopped"),
                        successor,
                    ], timeout,
                ).await;
                let stop_reply = captured.get(1);
                assert_eq!(stop_reply.map(|s| &s["proof"]["kind"]), Some(&json!("exact_stop")),
                    "S6 W10: exact same-Epoch Stop required, got {outcome:?} {captured:?}");
                assert!(
                    outcome.is_ok(),
                    "serial A -> stop -> B failed: {outcome:?} results={captured:?}"
                );
                assert_eq!(
                    readiness.len(),
                    1,
                    "same-Epoch serial stop must not rebuild or re-ready the Epoch"
                );
                assert_eq!(readiness[0]["physicalEpoch"], epoch_before);
                assert_eq!(captured.len(), 3);
                let gw_calls = gateway.calls();
                assert!(
                    gw_calls
                        .iter()
                        .any(|(m, n, _)| m == "CreateSandbox" && n == &address_b),
                    "B must be admitted on the same Epoch after A stops"
                );
                assert!(
                    epoch_before.starts_with("hepoch_"),
                    "S6 W10: physicalEpoch must be a canonical hepoch_ identifier, got {epoch_before}"
                );
            });
        },
    );
}
